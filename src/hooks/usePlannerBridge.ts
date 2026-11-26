import { useEffect } from "react";
import { probeEnvironment } from "../lib/backend";
import { useStore } from "../store/useStore";

/** 启动引导：探测运行环境、恢复上一次的结果库与站址 */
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
            ? "运行环境就绪：Tauri + Python（" + environment.pythonPath + "）"
            : "运行环境就绪：Tauri，但未检测到 Python 解释器",
          "env",
        );
      } else {
        pushLog("warn", "浏览器预览：没有 Tauri IPC，数据来自预览兜底，计算与分页以桌面端为准", "env");
      }
    });

    return () => {
      cancelled = true;
    };
  }, [setEnvironment, pushLog]);
}