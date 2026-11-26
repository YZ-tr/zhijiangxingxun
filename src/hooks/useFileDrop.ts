import { useEffect } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauriRuntime } from "../lib/backend";
import { importByPath } from "../lib/importFiles";
import { useStore } from "../store/useStore";

/**
 * Tauri 原生拖拽：拿到的是**绝对路径**（浏览器 HTML5 拖拽只能拿到 File 对象）。
 * 这些路径会原样交给 Rust -> Python 引擎。
 */
export function useFileDrop(): void {
  const pushLog = useStore((state) => state.pushLog);

  useEffect(() => {
    if (!isTauriRuntime) return;

    let disposed = false;
    let unlisten: (() => void) | undefined;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "over") {
          pushLog("info", "检测到拖拽文件，松开即可导入", "import");
          return;
        }
        if (event.payload.type !== "drop") return;
        const paths = event.payload.paths ?? [];
        if (paths.length === 0) return;
        pushLog("info", "拖入 " + paths.length + " 个文件", "import");
        void (async () => {
          for (const path of paths) {
            await importByPath(path);
          }
        })();
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch((error) => {
        pushLog("warn", "注册拖拽监听失败：" + String(error), "import");
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [pushLog]);
}
