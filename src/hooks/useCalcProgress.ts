import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ProgressPayload } from "../types";
import { isTauriRuntime } from "../lib/backend";
import { useStore } from "../store/useStore";

/**
 * 监听 Rust 的 calc-progress 事件并写回 Zustand。
 * 事件载荷只有 current / total（需求 2·任务 3），阶段文案与耗时由 Store 派生。
 */
export function useCalcProgress(): void {
  const setCalcProgress = useStore((state) => state.setCalcProgress);
  const finishCalc = useStore((state) => state.finishCalc);

  useEffect(() => {
    if (!isTauriRuntime) return;

    let unlisten: UnlistenFn | undefined;
    let disposed = false;

    void listen<ProgressPayload>("calc-progress", (event) => {
      const { current, total } = event.payload;
      setCalcProgress(current, total);
      if (current >= total) finishCalc();
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [setCalcProgress, finishCalc]);
}
