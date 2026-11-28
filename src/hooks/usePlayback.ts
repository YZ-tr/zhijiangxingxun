import { useEffect } from "react";
import { useStore } from "../store/useStore";

/**
 * 时间游标播放：按 playbackRate 倍速推进 timeCursorMs，
 * 到窗口末尾自动回到起点循环。只写 store，具体的画面更新由甘特图 / Cesium 各自监听。
 */
export function usePlayback(): void {
  const isPlaying = useStore((state) => state.isPlaying);
  const playbackRate = useStore((state) => state.playbackRate);
  const selectedWindow = useStore((state) => state.selectedWindow);

  useEffect(() => {
    if (!isPlaying || !selectedWindow) return;

    const startMs = Date.parse(selectedWindow.startTime);
    const endMs = startMs + selectedWindow.duration * 1000;
    let frame = 0;
    let last = performance.now();

    const tick = (now: number) => {
      const deltaSeconds = (now - last) / 1000;
      last = now;
      const store = useStore.getState();
      const current = store.timeCursorMs;
      let next = (current ?? startMs) + deltaSeconds * 1000 * playbackRate;
      if (next >= endMs) next = startMs; // 循环演示
      if (next < startMs) next = startMs;
      store.setTimeCursor(next);
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying, playbackRate, selectedWindow]);
}
