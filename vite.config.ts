import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;

/**
 * Cesium 离线资源。
 *   · 开发：下面的中间件把 node_modules/cesium/Build/Cesium 挂到 /cesium（不额外占地）；
 *   · 构建：build 结束时把 Workers/ThirdParty/Assets/Widgets 复制到 dist/cesium；
 *   · 运行时：CESIUM_BASE_URL = /cesium，全部本地文件，不访问 Cesium Ion。
 */
const CESIUM_ROOT = path.resolve("node_modules/cesium/Build/Cesium");
const CESIUM_DIRS = ["Workers", "ThirdParty", "Assets", "Widgets"];

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".xml": "application/xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ktx2": "image/ktx2",
  ".glb": "model/gltf-binary",
  ".wasm": "application/wasm",
};

function cesiumBuildAssets(): Plugin {
  return {
    name: "cesium-build-assets",
    apply: "build",
    closeBundle() {
      for (const dir of CESIUM_DIRS) {
        fs.cpSync(path.join(CESIUM_ROOT, dir), path.resolve("dist/cesium", dir), { recursive: true });
      }
    },
  };
}

function cesiumDevAssets(): Plugin {
  return {
    name: "cesium-dev-assets",
    configureServer(server) {
      server.middlewares.use("/cesium", (request, response, next) => {
        const rawPath = decodeURIComponent((request.url ?? "").split("?")[0]);
        const file = path.join(CESIUM_ROOT, rawPath);
        if (!file.startsWith(CESIUM_ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
          next();
          return;
        }
        response.setHeader("Content-Type", MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream");
        fs.createReadStream(file).pipe(response);
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [
    react(),
    tailwindcss(),
    cesiumDevAssets(),
    cesiumBuildAssets(),
  ],
  define: {
    CESIUM_BASE_URL: JSON.stringify("/cesium"),
  },
  optimizeDeps: {
    include: ["cesium", "echarts-for-react"],
  },

  // Vite options tailored for Tauri development and only applied in tauri dev or tauri build
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));