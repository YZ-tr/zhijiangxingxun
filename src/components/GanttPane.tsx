import { useEffect, useMemo, useState } from "react";
import { Chart } from "./Chart";
import type { ChartOption } from "../lib/echarts";
import { useStore } from "../store/useStore";
import type { OccupancyCell } from "../types";
import { EPOCH_UTC } from "../data/mock";
import { mockFetchOccupancy } from "../mocks/windowApi";
import { fmtHour, fmtNumber } from "../lib/format";

const CELL_MS = 3600 * 1000;

function densityColor(ratio: number): string {
  const from = [26, 43, 55];
  const to = [103, 185, 213];
  const mixed = from.map((value, index) => Math.round(value + (to[index] - value) * ratio));
  return "rgb(" + mixed.join(",") + ")";
}

/**
 * 下半部分：地面站资源占用甘特图。
 * 600,000 条窗口不会下发到前端，这里只吃「站 × 1 小时」的服务端聚合结果（mockFetchOccupancy）。
 */
export function GanttPane({ className }: { className?: string }) {
  const stations = useStore((state) => state.stations);
  const horizonHours = useStore((state) => state.activeTask.horizonHours);

  const [cells, setCells] = useState<OccupancyCell[] | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setCells(null);
    void mockFetchOccupancy(
      stations.map((station) => station.name),
      horizonHours,
    ).then((data) => {
      if (cancelled) return;
      setCells(data);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [stations, horizonHours]);

  const horizonStart = EPOCH_UTC;
  const horizonEnd = horizonStart + horizonHours * CELL_MS;

  const stats = useMemo(() => {
    const list = cells ?? [];
    let maxCount = 1;
    let conflictCells = 0;
    let totalWindows = 0;
    for (const cell of list) {
      if (cell.count > maxCount) maxCount = cell.count;
      if (cell.conflicts > 0) conflictCells += 1;
      totalWindows += cell.count;
    }
    return { maxCount, conflictCells, totalWindows };
  }, [cells]);

  const stationIndex = useMemo(() => {
    const map = new Map<string, number>();
    stations.forEach((station, index) => map.set(station.name, index));
    return map;
  }, [stations]);

  const option = useMemo<ChartOption>(() => {
    const seriesData = (cells ?? []).map((cell) => {
      const startMs = Date.parse(cell.hourStart);
      return {
        value: [startMs, stationIndex.get(cell.station) ?? 0, startMs + CELL_MS, cell.count, cell.conflicts > 0 ? 1 : 0],
        name: cell.station,
      };
    });

    return {
      animation: false,
      grid: { left: 78, right: 14, top: 12, bottom: 24 },
      tooltip: {
        trigger: "item",
        backgroundColor: "#0f151b",
        borderColor: "#2b3844",
        borderWidth: 1,
        padding: [6, 8],
        textStyle: { color: "#dce4eb", fontSize: 11 },
        formatter: (params: unknown) => {
          const payload = params as { name?: string; value?: number[]; marker?: string };
          const value = payload.value ?? [0, 0, 0, 0, 0];
          const stamp = (ms: number) => {
            const date = new Date(ms);
            const pad = (input: number) => String(input).padStart(2, "0");
            return pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) + " " + pad(date.getUTCHours()) + ":00";
          };
          return (
            (payload.marker ?? "") +
            "<b>" +
            (payload.name ?? "") +
            "</b><br/><span style='font-family:monospace'>" +
            stamp(value[0]) +
            " – " +
            stamp(value[2]) +
            "</span><br/>占用窗口 <b>" +
            fmtNumber(value[3]) +
            "</b> 个" +
            (value[4] ? "<br/><span style='color:#c66f68'>存在排程冲突</span>" : "")
          );
        },
      },
      xAxis: {
        type: "time",
        min: horizonStart,
        max: horizonEnd,
        axisLine: { lineStyle: { color: "#1e2832" } },
        axisTick: { show: false },
        axisLabel: { color: "#7e8b98", fontSize: 9, hideOverlap: true, formatter: (value: number) => fmtHour(value) },
        splitLine: { show: true, lineStyle: { color: "rgba(30,40,50,0.9)" } },
      },
      yAxis: {
        type: "category",
        inverse: true,
        data: stations.map((station) => station.name),
        axisLine: { lineStyle: { color: "#1e2832" } },
        axisTick: { show: false },
        axisLabel: { color: "#8694a1", fontSize: 10, margin: 8 },
        splitLine: { show: true, lineStyle: { color: "rgba(30,40,50,0.9)" } },
      },
      dataZoom: [{ type: "inside", xAxisIndex: 0, filterMode: "none" }],
      series: [
        {
          type: "custom",
          name: "资源占用",
          renderItem: (params: unknown, api: any): any => {
            const coordSys = (params as { coordSys: { x: number; y: number; width: number; height: number } }).coordSys;
            const startPoint = api.coord([api.value(0), api.value(1)]);
            const endPoint = api.coord([api.value(2), api.value(1)]);
            const band = api.size([0, 1])[1] as number;
            const height = Math.max(5, band * 0.62);
            const left = Math.max(startPoint[0], coordSys.x);
            const right = Math.min(endPoint[0], coordSys.x + coordSys.width);
            if (right <= left) return null;
            const width = Math.max(2, right - left);
            const count = api.value(3) as number;
            const conflict = api.value(4) as number;
            const ratio = Math.min(1, Math.max(0.08, count / stats.maxCount));
            const top = startPoint[1] - height / 2;
            const base = {
              type: "rect",
              shape: { x: left, y: top, width, height },
              style: { fill: densityColor(ratio), opacity: 0.95 },
            };
            if (!conflict) return base;
            return {
              type: "group",
              children: [
                base,
                { type: "rect", shape: { x: left, y: top, width, height }, style: { fill: "#c66f68", opacity: 0.22 } },
                { type: "rect", shape: { x: left, y: top + height - 2.4, width, height: 2.4 }, style: { fill: "#c66f68", opacity: 0.95 } },
              ],
            };
          },
          encode: { x: [0, 2], y: 1 },
          data: seriesData,
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { color: "#c9a24f", type: "dashed", width: 1, opacity: 0.7 },
            label: { formatter: "T+0", color: "#c9a24f", fontSize: 9, position: "insideEndTop" },
            data: [{ xAxis: horizonStart + horizonHours * CELL_MS * 0.28 }],
          },
        },
      ],
    };
  }, [cells, stationIndex, stations, horizonStart, horizonEnd, horizonHours, stats.maxCount]);

  return (
    <section className={"flex min-h-0 min-w-0 flex-col border-t border-line-strong " + (className ?? "")} aria-label="地面站资源占用甘特图">
      <div className="flex h-[36px] flex-none items-center gap-2 overflow-hidden border-b border-line bg-panel px-3">
        <span className="whitespace-nowrap text-[12px] font-semibold tracking-[0.03em]">地面站资源占用</span>
        <span className="num whitespace-nowrap text-[11px] text-faint">UTC · {horizonHours} h · 1 h/格</span>
        <span className="min-w-[8px] flex-1" />
        <div className="hidden flex-none items-center gap-2 pr-1 min-[1280px]:flex">
          <span className="whitespace-nowrap text-[11px] text-muted">占用密度</span>
          <span className="h-[6px] w-[52px] flex-none rounded-[1px]" style={{ background: "linear-gradient(90deg,#1a2b37,#67b9d5)" }} />
          <span className="num whitespace-nowrap text-[11px] text-faint">1–{fmtNumber(stats.maxCount)}</span>
          <span className="mx-1 h-[10px] w-px flex-none bg-line-strong" />
          <span className="flex flex-none items-center gap-1.5 whitespace-nowrap text-[11px] text-muted">
            <i className="inline-block h-[2px] w-[8px] rounded-[1px] bg-danger" />
            冲突
          </span>
        </div>
        <span className="h-[12px] w-px flex-none bg-line-strong" />
        <span className="num hidden whitespace-nowrap text-[11px] text-faint min-[1280px]:inline">
          聚合 {fmtNumber(stats.totalWindows)} 窗口 · {fmtNumber(stats.conflictCells)} 冲突格
        </span>
      </div>

      <div className="relative min-h-0 flex-1 bg-panel">
        <Chart option={option} className="h-full w-full" ariaLabel="地面站资源占用甘特图" />
        {loading || cells === null ? (
          <div className="absolute inset-0 grid place-items-center bg-panel/80">
            <div className="flex items-center gap-2 text-[11px] text-faint">
              <span className="inline-block h-[10px] w-[10px] animate-spin rounded-full border border-line-strong border-t-primary" />
              正在聚合 {stations.length} 站 × {horizonHours} 小时占用…
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
