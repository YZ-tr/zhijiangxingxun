import { useEffect } from "react";
import { probeEarthModel, probeEnvironment } from "../lib/backend";
import { useStore } from "../store/useStore";

/** 启动引导：探测运行环境、恢复上一次的结果库与站址 */
export function usePlannerBridge(): void {
  const setEnvironment = useStore((state) => state.setEnvironment);
  const setEarthModel = useStore((state) => state.setEarthModel);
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

    // 随包内置的“观测排程环境改造”包：启动时自动探测，避免用户先开抽屉才能启用。
    void probeEarthModel(null).then((status) => {
      if (cancelled) return;
      setEarthModel({ ...status, checking: false });
    });

    return () => {
      cancelled = true;
    };
  }, [setEnvironment, pushLog]);
}