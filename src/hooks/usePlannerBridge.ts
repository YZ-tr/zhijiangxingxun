import { useEffect } from "react";
import { probeEnvironment } from "../lib/backend";
import { useStore } from "../store/useStore";

/** 启动时探测运行环境（Tauri / Python / Sidecar），结果写进 Store 供状态栏显示 */
export function usePlannerBridge(): void {
  const setEnvironment = useStore((state) => state.setEnvironment);
  const pushLog = useStore((state) => state.pushLog);

  useEffect(() => {
    let cancelled = false;
    void probeEnvironment().then((environment) => {
      if (cancelled) return;
      setEnvironment(environment);
      if (environment.tauri) {
        pushLog(
          "info",
          environment.pythonPath
            ? "运行环境就绪：Tauri + Python " + environment.pythonPath
            : "运行环境就绪：Tauri（未检测到 Python，Sidecar 不可用）",
          "env",
        );
      } else {
        pushLog("warn", "浏览器预览：Tauri IPC 不可用，计算进度与分页均使用前端模拟", "env");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [setEnvironment, pushLog]);
}
