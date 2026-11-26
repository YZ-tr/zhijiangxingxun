import { useEffect, useRef } from "react";
import { saveTaskConfig } from "../lib/tasks";
import { useStore } from "../store/useStore";

/**
 * 工作区里的 currentTask 一变（改名 / 导入文件 / 改时域 / 改计算规模 / 状态流转），
 * 防抖 500 ms 后写进 app_data/tasks/<id>.json。
 */
export function useTaskPersistence(): void {
  const currentTask = useStore((state) => state.currentTask);
  const isInWorkspace = useStore((state) => state.isInWorkspace);
  const lastSaved = useRef<string>("");

  useEffect(() => {
    // 退出工作区时把还没落盘的改动立刻写一次（防抖计时器会被清理）
    if (!isInWorkspace) {
      const pending = useStore.getState().currentTask;
      if (pending) void saveTaskConfig(pending).catch(() => undefined);
      return;
    }
    if (!currentTask) return;
    const snapshot = JSON.stringify(currentTask);
    if (snapshot === lastSaved.current) return;

    const timer = window.setTimeout(() => {
      lastSaved.current = snapshot;
      void saveTaskConfig(currentTask).catch((error) => {
        useStore.getState().pushLog("error", "保存任务失败：" + String(error), "task");
      });
    }, 500);

    return () => window.clearTimeout(timer);
  }, [currentTask, isInWorkspace]);
}