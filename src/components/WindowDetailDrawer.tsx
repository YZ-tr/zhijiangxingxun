import { useMemo } from "react";
import { Check, Crosshair, X } from "lucide-react";
import { Chart } from "./Chart";
import type { ChartOption } from "../lib/echarts";
import { useStore } from "../store/useStore";
import { buildWindowDetail } from "../data/detail";
import { SCORE_KEYS, SCORE_LABELS } from "../data/mock";
import { fmtDateTimeIso, fmtDuration } from "../lib/format";

/** 赛题：单次观测超过 240 s 按满分计，引擎也按这个上限裁剪观测区间 */
const MAX_OBS_SECONDS = 240;

/**
 * 详情抽屉：点击结果列表的行后从右侧滑出。
 * 分页架构下，详情只针对「已加载的当前行」派生（仰角曲线 / 得分构成），不额外拉全量。
 */
export function WindowDetailDrawer() {
  const open = useStore((state) => state.drawers.detail);
  const selectedWindowId = useStore((state) => state.selectedWindowId);
  const windowsList = useStore((state) => state.windowsList);
  const constraints = useStore((state) => state.constraints);
  const windowFilters = useStore((state) => state.windowFilters);
  const selectWindow = useStore((state) => state.selectWindow);
  const setDrawer = useStore((state) => state.setDrawer);

  const selectedWindow = useStore((state) => state.selectedWindow);
  const item = useMemo(() => {
    // 甘特图里点击的窗口可能不在已加载分页里，优先用 store 里的选中对象
    if (selectedWindow && (!selectedWindowId || selectedWindow.id === selectedWindowId)) return selectedWindow;
    if (!selectedWindowId) return null;
    return windowsList.find((row) => row.id === selectedWindowId) ?? null;
  }, [selectedWindow, selectedWindowId, windowsList]);
  const detail = useMemo(() => (item ? buildWindowDetail(item) : null), [item]);

  const option = useMemo<ChartOption>(() => {
    if (!detail) return {};
    const ceiling = Math.max(10, Math.ceil(detail.maxElevDeg / 10) * 10);
    return {
      animation: false,
      grid: { left: 33, right: 22, top: 18, bottom: 20 },
      tooltip: {
        trigger: "axis",
        backgroundColor: "#0f151b",
        borderColor: "#2b3844",
        borderWidth: 1,
        textStyle: { color: "#dce4eb", fontSize: 11 },
        formatter: (params: unknown) => {
          const list = params as { value?: [number, number] }[];
          const point = list?.[0]?.value;
          if (!point) return "";
          return "T+" + Math.round(point[0]) + " s<br/>仰角 <b>" + point[1].toFixed(1) + "°</b>";
        },
      },
      xAxis: {
        type: "value",
        min: 0,
        max: detail.window.duration,
        axisLine: { lineStyle: { color: "#1e2832" } },
        axisTick: { show: false },
        axisLabel: { color: "#7e8b98", fontSize: 9, formatter: (value: number) => value + "s" },
        splitLine: { show: true, lineStyle: { color: "rgba(43,56,68,0.45)", type: "dashed" } },
      },
      yAxis: {
        type: "value",
        min: 0,
        max: ceiling,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: "#7e8b98", fontSize: 9, formatter: (value: number) => value + "°" },
        splitLine: { show: true, lineStyle: { color: "rgba(43,56,68,0.45)", type: "dashed" } },
      },
      series: [
        {
          type: "line",
          smooth: true,
          symbol: "none",
          data: detail.curve.map((point) => [point.t, point.elev]),
          lineStyle: { color: "#67b9d5", width: 1.6 },
          areaStyle: { color: "rgba(79,163,192,0.22)" },
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { color: "#c9a24f", type: "dashed", width: 1 },
            label: {
              formatter: "仰角下限 " + constraints.minElevDeg + "°",
              color: "#c9a24f",
              fontSize: 9,
              position: "insideEndTop",
            },
            data: [{ yAxis: constraints.minElevDeg }],
          },
        },
      ],
    };
  }, [detail, constraints.minElevDeg]);

  const elevationOk = detail ? detail.maxElevDeg >= constraints.minElevDeg : false;
  // 未排程的行 duration 是整段可见弧（可能上万秒），真正提交的观测会被引擎裁到 240 s，
  // 所以展示与判定都按 min(窗口, 240) 算，避免出现"驻留 18943 s"这种数字。
  const cappedDwell = item ? Math.min(item.duration, MAX_OBS_SECONDS) : 0;
  const dwellOk = item ? cappedDwell >= constraints.dwellS : false;
  const scoreFloor = typeof windowFilters.minScore === "number" ? windowFilters.minScore : 0;
  const scoreOk = item ? item.score >= scoreFloor : false;

  if (!open) return null;

  return (
    <section
      aria-label="选中窗口详情"
      className="drawer-right fixed bottom-[32px] right-0 top-[54px] z-40 flex w-[384px] flex-col border-l border-line-strong bg-panel shadow-[-20px_0_46px_-24px_rgba(0,0,0,0.9)]"
    >
      <div className="flex h-[34px] flex-none items-center gap-2 border-b border-line bg-panel-2 px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">窗口详情</span>
        <span className="num text-[11px] text-ink-2">{item ? item.id : "—"}</span>
        {item ? (
          <span className="tag-badge" data-tone={scoreOk ? "ok" : "warn"}>
            {item.score.toFixed(1)} 分
          </span>
        ) : null}
        <span className="flex-1" />
        <span className="num text-[15px] leading-none text-primary-hi">{item ? item.score.toFixed(1) : "—"}</span>
        <button type="button" className="icon-btn" aria-label="关闭详情" onClick={() => setDrawer("detail", false)}>
          <X size={13} />
        </button>
      </div>

      {item && detail ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 border-b border-line px-3 py-3">
            <Meta label="卫星" value={item.satellite} mono />
            <Meta label="编目号" value={item.satId} mono small />
            <Meta label="地面站" value={item.station} />
            <Meta label="开始时间" value={fmtDateTimeIso(item.startTime)} mono small />
            <Meta
              label={item.duration > MAX_OBS_SECONDS ? "观测时长（240 s 封顶）" : "观测时长"}
              value={fmtDuration(cappedDwell) + (item.duration > MAX_OBS_SECONDS ? " / 窗口 " + fmtDuration(item.duration) : "")}
              mono
              small
            />
            <Meta label="峰值仰角" value={detail.maxElevDeg.toFixed(1) + "°"} mono small />
            <Meta label="窗口 ID" value={item.id} mono small />
          </div>

          <div className="border-b border-line px-3 py-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-[11px] tracking-[0.06em] text-faint">仰角曲线</span>
              <span className="num text-[10px] text-faint">ELEVATION / {item.duration} s</span>
              <span className="flex-1" />
              <span className="tag-badge" data-tone={elevationOk ? "ok" : "warn"}>
                {elevationOk ? "约束满足" : "需要复核"}
              </span>
            </div>
            <Chart option={option} className="h-[150px] w-full" ariaLabel="仰角曲线" />
          </div>

          <div className="border-b border-line px-3 py-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-[11px] tracking-[0.06em] text-faint">得分构成</span>
              <span className="num text-[10px] text-faint">SCORE / {item.score.toFixed(1)}</span>
            </div>
            <div className="grid gap-[6px]">
              {SCORE_KEYS.map((key, index) => {
                const value = detail.breakdown[key];
                const barWidth = Math.min(100, (value / 40) * 100);
                const colors = ["var(--color-bar-1)", "var(--color-bar-2)", "var(--color-bar-3)", "var(--color-bar-4)"];
                return (
                  <div key={key} className="grid grid-cols-[64px_minmax(0,1fr)_44px] items-center gap-2">
                    <span className="text-[11px] text-ink-2">{SCORE_LABELS[key]}</span>
                    <span className="relative h-[3px] bg-line">
                      <i className="absolute left-0 top-0 h-full" style={{ width: barWidth + "%", background: colors[index] }} />
                    </span>
                    <span className="num text-right text-[11px] text-ink">{value.toFixed(1)}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="border-b border-line px-3 py-3">
            <div className="mb-2 text-[11px] tracking-[0.06em] text-faint">约束校验</div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-[6px]">
              <CheckRow label="可见性" value="满足" ok />
              <CheckRow label="最小仰角" value={detail.maxElevDeg.toFixed(1) + "° ≥ " + constraints.minElevDeg + "°"} ok={elevationOk} />
              <CheckRow label="观测时长" value={cappedDwell + " s ≥ " + constraints.dwellS + " s"} ok={dwellOk} />
              <CheckRow label="得分下限" value={item.score.toFixed(1) + " ≥ " + scoreFloor} ok={scoreOk} />
            </div>
          </div>

          <div className="flex items-center gap-2 px-3 py-3">
            <button type="button" className="btn" data-variant="primary" onClick={() => setDrawer("detail", false)}>
              <Crosshair size={13} />
              在场景中追踪该目标
            </button>
            <button type="button" className="btn" onClick={() => selectWindow(null)}>
              取消选中
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-[12px] text-faint">
          在右侧列表中选择一个观测窗口
        </div>
      )}
    </section>
  );
}

function Meta({ label, value, mono, small }: { label: string; value: string; mono?: boolean; small?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] tracking-[0.04em] text-faint">{label}</div>
      <div className={(mono ? "num " : "") + (small ? "text-[11px] text-ink-2" : "text-[12px] text-ink") + " truncate"} title={value}>
        {value}
      </div>
    </div>
  );
}

function CheckRow({ label, value, ok }: { label: string; value: string; ok: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-2">
      <Check size={11} className={ok ? "text-ok" : "text-warn"} />
      <span className="whitespace-nowrap">{label}</span>
      <span className={"num ml-auto truncate " + (ok ? "text-ink" : "text-warn")}>{value}</span>
    </div>
  );
}