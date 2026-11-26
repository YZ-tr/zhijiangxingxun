import { useEffect } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CalcDonePayload, CalcErrorPayload, LogEventPayload, ProgressPayload } from "../types";
import { fetchStations, isTauriRuntime } from "../lib/backend";
import { useStore } from "../store/useStore";

/**
 * Sidecar 事件监听：
 *   calc-progress -> 计算中: current / total
 *   calc-log      -> 日志面板
 *   calc-error    -> 失败状态 + 告警
 *   calc-done     -> 写入 dbInfo、触发分页重载、刷新站址
 */
export function useCalcProgress(): void {
  const setCalcProgress = useStore((state) => state.setCalcProgress);
  const setDbInfo = useStore((state) => state.setDbInfo);
  const bumpDbRevision = useStore((state) => state.bumpDbRevision);
  const finishCalc = useStore((state) => state.finishCalc);
  const failCalc = useStore((state) => state.failCalc);
  const pushLog = useStore((state) => state.pushLog);
  const pushAlert = useStore((state) => state.pushAlert);
  const setStations = useStore((state) => state.setStations);

  useEffect(() => {
    if (!isTauriRuntime) return;

    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const register = async (stop: UnlistenFn) => {
      if (disposed) stop();
      else unlisteners.push(stop);
    };

    const setup = async () => {
      await register(
        await listen<ProgressPayload>("calc-progress", (event) => {
          setCalcProgress(event.payload.current, event.payload.total);
        }),
      );
      await register(
        await listen<LogEventPayload>("calc-log", (event) => {
          pushLog(event.payload.level, event.payload.message, event.payload.source ?? "engine");
        }),
      );
      await register(
        await listen<CalcErrorPayload>("calc-error", (event) => {
          failCalc(event.payload.message);
        }),
      );
      await register(
        await listen<CalcDonePayload>("calc-done", (event) => {
          const payload = event.payload;
          setDbInfo({
            dbPath: payload.dbPath,
            total: payload.total,
            scheduled: payload.scheduled,
            maxScore: payload.maxScore,
            stations: 0,
            mode: "real",
            generatedAt: new Date().toISOString(),
          });
          setCalcProgress(payload.total, payload.total);
          finishCalc();
          bumpDbRevision();
          pushAlert("info", "结果库已生成：" + payload.total.toLocaleString("en-US") + " 条窗口，耗时 " + (payload.elapsedMs / 1000).toFixed(1) + " s");
          void fetchStations()
            .then((rows) => {
              if (rows.length > 0) setStations(rows);
            })
            .catch(() => undefined);
        }),
      );
    };

    void setup();

    return () => {
      disposed = true;
      unlisteners.forEach((stop) => stop());
    };
  }, [setCalcProgress, setDbInfo, bumpDbRevision, finishCalc, failCalc, pushLog, pushAlert, setStations]);
}
