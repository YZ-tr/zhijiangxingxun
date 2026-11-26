import { useMemo } from "react";
import ReactEChartsCore from "echarts-for-react/lib/core";
import { echarts, type ChartOption } from "../lib/echarts";
import type { GanttRow, WindowData } from "../types";

type GanttChartProps = {
  rows: GanttRow[];
  stations: string[];
  selected: WindowData | null;
  onSelect: (windowId: string) => void;
};

const STATION_CELL_MS = 60 * 60 * 1000;

function scoreColor(score: number): string {
  // 0.6–5.0 分 → 深青到亮青
  const ratio = Math.min(1, Math.max(0.08, score / 5));
  const from = [40, 92, 112];
  const to = [126, 200, 224];
  const mixed = from.map((value, index) => Math.round(value + (to[index] - value) * ratio));
  return "rgb(" + mixed.join(",") + ")";
}

/**
 * 地面站资源甘特图（ECharts custom 系列）
 *   · X 轴 UTC 时间，Y 轴当前任务的地面站；
 *   · 已排程窗口画成色块，颜色随得分；
 *   · dataZoom 全部用 filterMode: "weakFilter"，初始只看 1/4 时间跨度，
 *     大任务（上万块）也只渲染可视范围内的色块；
 *   · 选中窗口时该块高亮，并画一条垂直游标线（markLine）。
 */
export function GanttChart({ rows, stations, selected, onSelect }: GanttChartProps) {
  const option = useMemo<ChartOption>(() => {
    const indexOfStation = new Map<string, number>();
    stations.forEach((name, index) => indexOfStation.set(name, index));

    const selectedId = selected?.id ?? null;
    const data = rows.map((row) => {
      const windowId = "W-" + String(row.id).padStart(6, "0");
      return {
        windowId,
        value: [
          Date.parse(row.startTime),
          indexOfStation.get(row.station) ?? Math.max(0, stations.length - 1),
          row.duration * 1000,
          row.score,
          windowId === selectedId ? 1 : 0,
        ] as number[],
      };
    });

    const firstMs = rows.length > 0 ? Date.parse(rows[0].startTime) : Date.now();
    const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
    const lastMs = lastRow ? Date.parse(lastRow.startTime) + lastRow.duration * 1000 : firstMs + STATION_CELL_MS;
    const selectedStartMs = selected ? Date.parse(selected.startTime) : null;

    return {
      animation: false,
      grid: { left: 78, right: 16, top: 10, bottom: 38 },
      tooltip: {
        trigger: "item",
        backgroundColor: "#0f151b",
        borderColor: "#2b3844",
        borderWidth: 1,
        padding: [6, 8],
        textStyle: { color: "#dce4eb", fontSize: 11 },
        formatter: (params: unknown) => {
          const payload = params as { name?: string; value?: number[]; data?: { windowId?: string } };
          const value = payload.value ?? [0, 0, 0, 0, 0];
          const start = new Date(value[0]);
          const end = new Date(value[0] + value[2]);
          const pad = (input: number) => String(input).padStart(2, "0");
          const stamp = (date: Date) =>
            pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) + " " +
            pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" + pad(date.getUTCSeconds());
          return (
            "<b>" + (payload.name ?? "") + "</b><br/>" +
            "<span style='font-family:monospace'>" + stamp(start) + " → " + stamp(end) + "</span><br/>" +
            "窗口 <b>" + (payload.data?.windowId ?? "") + "</b> · 得分 <b>" + value[3].toFixed(1) + "</b>"
          );
        },
      },
      xAxis: {
        type: "time",
        min: firstMs,
        max: lastMs,
        axisLine: { lineStyle: { color: "#1e2832" } },
        axisTick: { show: false },
        axisLabel: { color: "#7e8b98", fontSize: 9, hideOverlap: true },
        splitLine: { show: true, lineStyle: { color: "rgba(30,40,50,0.9)" } },
      },
      yAxis: {
        type: "category",
        inverse: true,
        data: stations,
        axisLine: { lineStyle: { color: "#1e2832" } },
        axisTick: { show: false },
        axisLabel: { color: "#8694a1", fontSize: 10, margin: 8 },
        splitLine: { show: true, lineStyle: { color: "rgba(30,40,50,0.9)" } },
      },
      dataZoom: [
        { type: "inside", xAxisIndex: 0, start: 0, end: 25, filterMode: "weakFilter" },
        {
          type: "slider",
          xAxisIndex: 0,
          start: 0,
          end: 25,
          filterMode: "weakFilter",
          height: 14,
          bottom: 6,
          borderColor: "#1e2832",
          backgroundColor: "#0b1218",
          fillerColor: "rgba(79,163,192,0.15)",
          handleStyle: { color: "#2b3844" },
          textStyle: { color: "#7e8b98", fontSize: 9 },
          dataBackground: { lineStyle: { color: "#2b3844" }, areaStyle: { color: "rgba(79,163,192,0.1)" } },
        },
      ],
      series: [
        {
          type: "custom",
          name: "已排程窗口",
          renderItem: (params: unknown, api: any): any => {
            const coordSys = (params as { coordSys: { x: number; y: number; width: number; height: number } }).coordSys;
            const startPoint = api.coord([api.value(0), api.value(1)]);
            const endPoint = api.coord([api.value(0) + api.value(2), api.value(1)]);
            const band = api.size([0, 1])[1] as number;
            const height = Math.max(4, band * 0.5);
            const left = Math.max(startPoint[0], coordSys.x);
            const right = Math.min(endPoint[0], coordSys.x + coordSys.width);
            if (right <= left) return null;
            const width = Math.max(1.5, right - left);
            const score = api.value(3) as number;
            const isSelected = (api.value(4) as number) === 1;
            const top = startPoint[1] - height / 2;
            return {
              type: "rect",
              shape: { x: left, y: top, width, height, r: 1 },
              style: {
                fill: isSelected ? "#c8a45c" : scoreColor(score),
                opacity: isSelected ? 1 : 0.92,
                stroke: isSelected ? "#f0d9a4" : "transparent",
                lineWidth: isSelected ? 1 : 0,
              },
            };
          },
          encode: { x: [0, 2], y: 1 },
          data,
          markLine: selectedStartMs
            ? {
                silent: true,
                symbol: "none",
                lineStyle: { color: "#c8a45c", type: "dashed", width: 1, opacity: 0.9 },
                label: {
                  formatter: "选中 " + new Date(selectedStartMs).toISOString().slice(11, 16),
                  color: "#c8a45c",
                  fontSize: 9,
                  position: "insideEndTop",
                },
                data: [{ xAxis: selectedStartMs }],
              }
            : undefined,
        },
      ],
    };
  }, [rows, stations, selected]);

  const onEvents = useMemo(
    () => ({
      click: (params: unknown) => {
        const payload = params as { data?: { windowId?: string } };
        const windowId = payload.data?.windowId;
        if (windowId) onSelect(windowId);
      },
    }),
    [onSelect],
  );

  return (
    <ReactEChartsCore
      echarts={echarts as never}
      option={option as never}
      notMerge={false}
      lazyUpdate
      style={{ height: "100%", width: "100%" }}
      onEvents={onEvents}
    />
  );
}
