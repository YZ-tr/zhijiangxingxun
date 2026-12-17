import { AlertTriangle, Ban, ScrollText, Terminal } from "lucide-react";
import { useStore } from "../store/useStore";
import { cancelCalculation } from "../lib/backend";
import { fmtElapsed, fmtNumber } from "../lib/format";

/** 结果库里记录的排程策略 -> 中文短名 */
const ALGORITHM_LABEL: Record<string, string> = {
  balanced: "均衡",
  coverage: "覆盖优先",
  priority: "优先级优先",
  aggressive: "激进",
};

/** 底部状态栏：计算进度 / 告警中心 / 日志开关 */
export function StatusBar() {
  const calc = useStore((state) => state.calc);
  const alerts = useStore((state) => state.alerts);
  const logs = useStore((state) => state.logs);
  const environment = useStore((state) => state.environment);
  const drawers = useStore((state) => state.drawers);
  const dbInfo = useStore((state) => state.dbInfo);
  const setDrawer = useStore((state) => state.setDrawer);

  const percent = calc.total > 0 ? Math.min(100, Math.round((calc.current / calc.total) * 100)) : 0;
  const runningLabel = calc.running ? "计算中" : calc.phase === "完成" ? "已完成" : calc.phase === "已取消" ? "已取消" : calc.phase === "失败" ? "已失败" : "待开始";
  const solver = environment.tauri
    ? environment.pythonPath
      ? "求解器在线 · Sidecar"
      : "求解器在线 · 内置模拟"
    : "浏览器预览 · 前端模拟";

  return (
    <footer className="flex h-[32px] flex-none items-center gap-3 border-t border-line-strong bg-panel-2 px-3" aria-label="状态栏">
      <div className="flex min-w-0 items-center gap-2">
        <span className="whitespace-nowrap text-[11px] text-ink-2">
          {runningLabel}: <b className="num font-normal text-ink">{fmtNumber(calc.current)}</b>
          <span className="text-faint"> / </span>
          <span className="num text-ink-2">{fmtNumber(calc.total)}</span>
        </span>
        <div className="progress-track w-[116px] flex-none" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="计算进度">
          <i style={{ width: percent + "%" }} />
        </div>
        <span className="num w-[30px] text-[11px] text-primary-hi">{percent}%</span>
        <button
          type="button"
          className="btn h-[24px] px-2 text-[11px]"
          data-variant="danger"
          onClick={() => void cancelCalculation()}
          disabled={!calc.running}
        >
          <Ban size={11} />
          取消
        </button>
        <span className="num hidden whitespace-nowrap text-[11px] text-faint xl:inline">
          {calc.phase} · {fmtElapsed(calc.elapsedMs)}
        </span>
      </div>

      <div className="mx-auto flex items-center gap-2">
        <button
          type="button"
          className={
            "inline-flex h-[24px] items-center gap-1.5 rounded-[2px] px-2 text-[11px] font-semibold transition-colors " +
            (alerts.length > 0 ? "bg-warn text-[#1b1506] hover:bg-[#d8b365]" : "border border-line text-muted hover:text-ink")
          }
          onClick={() => {
            setDrawer("alerts", true);
            setDrawer("logs", true);
          }}
        >
          <AlertTriangle size={11} />
          {fmtNumber(alerts.length)} 条数据告警
        </button>
      </div>

      <div className="flex flex-none items-center gap-3">
        <span className="num hidden items-center gap-1.5 whitespace-nowrap text-[11px] text-muted min-[1280px]:flex" title={dbInfo?.dbPath ?? "尚未生成结果库"}>
          <i className="h-[5px] w-[5px] rounded-full" style={{ background: dbInfo ? "var(--color-ok)" : "var(--color-faint)" }} />
          {dbInfo
            ? "结果库 " + fmtNumber(dbInfo.total) + " 条" +
              (dbInfo.algorithm ? " · " + (ALGORITHM_LABEL[dbInfo.algorithm] ?? dbInfo.algorithm) : "")
            : "无结果库"}
        </span>
        <span className="flex items-center gap-1.5 whitespace-nowrap text-[11px] text-muted">
          <i
            className="h-[5px] w-[5px] rounded-full"
            style={{ background: environment.tauri ? (environment.pythonPath ? "var(--color-ok)" : "var(--color-warn)") : "var(--color-faint)" }}
          />
          {solver}
        </span>
        <span className="num hidden whitespace-nowrap text-[11px] text-faint xl:inline">{environment.platform}</span>
        <button
          type="button"
          className={
            "inline-flex h-[24px] items-center gap-1.5 rounded-[2px] border px-2 text-[11px] transition-colors " +
            (drawers.logs ? "border-line-strong bg-raised text-ink" : "border-line text-ink-2 hover:border-line-strong hover:bg-raised")
          }
          onClick={() => setDrawer("logs", !drawers.logs)}
        >
          <ScrollText size={11} />
          日志
          <span className="num text-warn">{fmtNumber(logs.length)}</span>
        </button>
        <Terminal size={11} className="text-faint" />
      </div>
    </footer>
  );
}