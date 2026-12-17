import { BellOff, Trash2, X } from "lucide-react";
import { useStore } from "../store/useStore";
import type { LogEntry } from "../types";
import { fmtClock, fmtLocalDateTime, fmtNumber } from "../lib/format";

const LEVEL_TEXT: Record<LogEntry["level"], string> = { info: "INFO", warn: "WARN", error: "ERR" };
const LEVEL_CLASS: Record<LogEntry["level"], string> = {
  info: "text-muted",
  warn: "text-warn",
  error: "text-danger",
};

/** 日志面板：底部状态栏右侧开关拉起，日志与告警并排 */
export function LogPanel() {
  const open = useStore((state) => state.drawers.logs);
  const logs = useStore((state) => state.logs);
  const alerts = useStore((state) => state.alerts);
  const setDrawer = useStore((state) => state.setDrawer);
  const dismissAlert = useStore((state) => state.dismissAlert);
  const clearAlerts = useStore((state) => state.clearAlerts);
  const pushLog = useStore((state) => state.pushLog);

  if (!open) return null;

  return (
    <section
      aria-label="运行日志"
      className="sheet-bottom fixed bottom-[32px] left-0 right-0 z-30 flex h-[228px] flex-col border-t border-line-strong bg-panel-2 shadow-[0_-18px_40px_-26px_rgba(0,0,0,0.9)]"
    >
      <div className="flex h-[30px] flex-none items-center gap-3 border-b border-line px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">运行日志</span>
        <span className="num text-[11px] text-faint">{fmtNumber(logs.length)} 条</span>
        <span className="text-[10px] text-faint" title="行首时间是 UTC，和任务时域同一口径；鼠标悬停看本地时间">时间 UTC</span>
        <span className="h-[12px] w-px bg-line-strong" />
        <span className="text-[11px] text-warn">数据告警 {fmtNumber(alerts.length)} 条</span>
        <span className="flex-1" />
        <button
          type="button"
          className="icon-btn h-[22px] w-[22px]"
          aria-label="清空日志"
          onClick={() => {
            useStore.setState({ logs: [] });
            pushLog("info", "日志已清空", "ui");
          }}
        >
          <Trash2 size={11} />
        </button>
        <button type="button" className="icon-btn h-[22px] w-[22px]" aria-label="关闭日志面板" onClick={() => setDrawer("logs", false)}>
          <X size={12} />
        </button>
      </div>

      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 flex-[2] overflow-y-auto">
          {logs.length === 0 ? (
            <div className="flex h-full items-center justify-center text-[11px] text-faint">暂无日志</div>
          ) : (
            logs.map((entry) => (
              <div key={entry.id} className="flex items-start gap-2 border-b border-line/60 px-3 py-[5px] text-[11px] leading-[1.5]">
                <span className="num flex-none text-faint" title={fmtLocalDateTime(entry.atMs)}>
                  {fmtClock(entry.atMs)}
                </span>
                <span className={"num w-[30px] flex-none text-[10px] " + LEVEL_CLASS[entry.level]}>{LEVEL_TEXT[entry.level]}</span>
                <span className="num w-[54px] flex-none truncate text-faint">{entry.source}</span>
                <span className={"min-w-0 flex-1 " + (entry.level === "error" ? "text-danger" : entry.level === "warn" ? "text-warn" : "text-ink-2")}>
                  {entry.message}
                </span>
              </div>
            ))
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col border-l border-line">
          <div className="flex h-[24px] flex-none items-center gap-2 px-2">
            <span className="text-[11px] tracking-[0.04em] text-faint">数据告警</span>
            <span className="flex-1" />
            <button type="button" className="text-[10px] text-faint hover:text-ink" onClick={clearAlerts}>
              全部忽略
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {alerts.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1 text-[11px] text-faint">
                <BellOff size={14} />
                没有待处理告警
              </div>
            ) : (
              alerts.map((alert) => (
                <div key={alert.id} className="flex items-start gap-2 border-b border-line/60 px-2 py-[6px] text-[11px] leading-[1.5]">
                  <i
                    className="mt-[5px] h-[5px] w-[5px] flex-none rounded-full"
                    style={{
                      background:
                        alert.level === "error" ? "var(--color-danger)" : alert.level === "warn" ? "var(--color-warn)" : "var(--color-primary)",
                    }}
                  />
                  <span className={"min-w-0 flex-1 " + (alert.level === "error" ? "text-danger" : alert.level === "warn" ? "text-warn" : "text-ink-2")}>
                    {alert.message}
                  </span>
                  <span className="num flex-none text-[10px] text-faint" title={fmtLocalDateTime(alert.atMs)}>
              {fmtClock(alert.atMs)}
            </span>
                  <button type="button" className="icon-btn h-[18px] w-[18px]" aria-label="忽略该告警" onClick={() => dismissAlert(alert.id)}>
                    <X size={10} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}