import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactEChartsCore from "echarts-for-react/lib/core";
import { echarts, type ChartOption } from "../lib/echarts";
import type { GanttRow, WindowData } from "../types";

type GanttChartProps = {
  rows: GanttRow[];
  stations: string[];
  selected: WindowData | null;
  /** 时间游标（ms）：拖动/播放时联动 3D 场景 */
  cursorMs: number | null;
  onSelect: (windowId: string) => void;
  /** 拖动游标：把游标移到某个时刻 */
  onScrub: (ms: number) => void;
  /** 是否正在播放演示（播放时游标跑出视野会自动滚动时间窗） */
  isPlaying: boolean;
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

function clockLabel(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" + pad(date.getUTCSeconds());
}

/**
 * 地面站资源甘特图（ECharts custom 系列）
 *   · X 轴 UTC 时间，Y 轴当前任务的地面站；
 *   · 已排程窗口画成色块，颜色随得分，选中窗口的块高亮；
 *   · 金色游标是一条「时间轴」：可以拖动、也会跟着播放前进，
 *     位置由 DOM 覆盖层绘制（不动 ECharts option，拖动/播放都不掉帧）；
 *   · dataZoom 用 filterMode: "none" + series.clip，上万色块只做画布裁剪。
 */
export function GanttChart({ rows, stations, selected, cursorMs, onSelect, onScrub, isPlaying }: GanttChartProps) {
  /**
   * 记录当前 dataZoom 区间（百分比）。
   * 选中某条窗口时 option 会重建，如果不把区间带回去，视图会跳回初始的 0–25%。
   * 用 ref 而不是 state：拖动时不需要 React 重渲染，重建时才读取最新值。
   */
  const zoomRef = useRef({ start: 0, end: 25 });

  const chartRef = useRef<ReactEChartsCore | null>(null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const cursorRef = useRef<number | null>(cursorMs);
  cursorRef.current = cursorMs;
  const draggingRef = useRef(false);
  const playingRef = useRef(isPlaying);
  playingRef.current = isPlaying;
  const [cursorX, setCursorX] = useState<number | null>(null);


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

    return {
      // 拖动 / 缩放时逐帧重绘，补间动画只会让色块在两个位置之间来回跳，看起来像闪烁
      animation: false,
      animationDuration: 0,
      animationDurationUpdate: 0,
      // 网格边界都取整数，避免亚像素落点导致的 1px 抖动
      grid: { left: 78, right: 16, top: 10, bottom: 40 },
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
        {
          type: "inside",
          xAxisIndex: 0,
          start: zoomRef.current.start,
          end: zoomRef.current.end,
          // 轴范围已由 xAxis.min/max 固定，配合 series.clip 由画布裁剪即可；
          // 用 weakFilter 会在每次滚轮事件里重算上万条数据的映射，是卡顿/闪烁的主因
          filterMode: "none",
          // 拖拽留给金色游标（否则拖游标时整张图会跟着平移）；平移用底部滑块
          moveOnMouseMove: false,
        },
        {
          type: "slider",
          xAxisIndex: 0,
          start: zoomRef.current.start,
          end: zoomRef.current.end,
          filterMode: "none",
          height: 16,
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
          // 只在网格内绘制，超出可视窗口的色块由画布裁掉，不再重排数据
          clip: true,
          renderItem: (params: unknown, api: any): any => {
            const coordSys = (params as { coordSys: { x: number; y: number; width: number; height: number } }).coordSys;
            const startPoint = api.coord([api.value(0), api.value(1)]);
            const endPoint = api.coord([api.value(0) + api.value(2), api.value(1)]);
            const band = api.size([0, 1])[1] as number;
            const height = Math.max(4, band * 0.5);
            const left = Math.max(startPoint[0], coordSys.x);
            const right = Math.min(endPoint[0], coordSys.x + coordSys.width);
            if (right <= left) return null;
            const score = api.value(3) as number;
            const isSelected = (api.value(4) as number) === 1;
            // 全部取整：分数坐标在缩放时会来回跨过 .5，导致边缘色块宽窄跳动
            const x = Math.round(left);
            const width = Math.max(1, Math.round(right - left));
            const top = Math.round(startPoint[1] - height / 2);
            const barHeight = Math.max(2, Math.round(height));
            return {
              type: "rect",
              shape: { x, y: top, width, height: barHeight, r: 1 },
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
        },
      ],
    };
  }, [rows, stations, selected]);

  /* ---------------- 游标像素位置：跟随时间、缩放、窗口尺寸 ---------------- */
  const syncCursor = useCallback(() => {
    const chart = chartRef.current?.getEchartsInstance?.();
    const current = cursorRef.current;
    if (!chart || current === null) {
      setCursorX(null);
      return;
    }
    const value = chart.convertToPixel({ xAxisIndex: 0 }, current);
    const x = typeof value === "number" && Number.isFinite(value) ? value : null;
    const width = chart.getWidth();
    const left = 78;
    const right = width - 16;

    if (x === null || x < left || x > right) {
      // 时间不在当前可视范围内：直接隐藏，别把游标画到图表外面
      setCursorX(null);
      return;
    }
    setCursorX(x);
  }, []);

  useEffect(() => {
    syncCursor();
    // 首帧 / 布局完成后再校正一次（图表刚挂载时 convertToPixel 可能还没就绪）
    const frame = requestAnimationFrame(() => syncCursor());
    return () => cancelAnimationFrame(frame);
  }, [cursorMs, rows, stations, syncCursor]);

  useEffect(() => {
    const chart = chartRef.current?.getEchartsInstance?.();
    if (!chart) return;
    const handler = () => syncCursor();
    chart.on("dataZoom", handler);
    window.addEventListener("resize", handler);
    return () => {
      chart.off("dataZoom", handler);
      window.removeEventListener("resize", handler);
    };
  }, [syncCursor]);

  /* ---------------- 拖动游标（markLine 不可拖，用 zrender 事件 + DOM 覆盖层） ---------------- */
  useEffect(() => {
    const chart = chartRef.current?.getEchartsInstance?.();
    if (!chart) return;
    const zr = chart.getZr();
    const GRAB_PX = 10;

    const timeAtPixel = (x: number): number | null => {
      const value = chart.convertFromPixel({ xAxisIndex: 0 }, [x, 0]);
      const ms = Array.isArray(value) ? value[0] : value;
      return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
    };

    const nearCursor = (x: number) => cursorXNow() !== null && Math.abs(x - cursorXNow()!) <= GRAB_PX;
    const cursorXNow = () => {
      const current = cursorRef.current;
      if (current === null) return null;
      const value = chart.convertToPixel({ xAxisIndex: 0 }, current);
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    };

    let pendingFrame = 0;
    let pendingMs: number | null = null;
    const flush = () => {
      pendingFrame = 0;
      if (pendingMs !== null) onScrub(pendingMs);
    };

    const handleDown = (event: { offsetX: number }) => {
      if (!nearCursor(event.offsetX)) return;
      draggingRef.current = true;
      zr.setCursorStyle("ew-resize");
    };

    const handleMove = (event: { offsetX: number }) => {
      if (!draggingRef.current) {
        if (nearCursor(event.offsetX)) zr.setCursorStyle("ew-resize");
        else zr.setCursorStyle("default");
        return;
      }
      const ms = timeAtPixel(event.offsetX);
      if (ms === null) return;
      // 每帧只写一次 store，避免 mousemove 高频触发整棵组件树重绘
      pendingMs = ms;
      if (!pendingFrame) pendingFrame = requestAnimationFrame(flush);
    };

    const stop = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      zr.setCursorStyle("default");
    };

    zr.on("mousedown", handleDown);
    zr.on("mousemove", handleMove);
    zr.on("mouseup", stop);
    zr.on("globalout", stop);
    return () => {
      zr.off("mousedown", handleDown);
      zr.off("mousemove", handleMove);
      zr.off("mouseup", stop);
      zr.off("globalout", stop);
      if (pendingFrame) cancelAnimationFrame(pendingFrame);
    };
  }, [onScrub]);

  const onEvents = useMemo(
    () => ({
      click: (params: unknown) => {
        const payload = params as { data?: { windowId?: string }; dataIndex?: number };
        // 优先用数据项里带的 windowId；个别 ECharts 版本只给 dataIndex，就按行索引反查
        let windowId = payload.data?.windowId;
        if (!windowId && typeof payload.dataIndex === "number") {
          const row = rowsRef.current[payload.dataIndex];
          if (row) windowId = "W-" + String(row.id).padStart(6, "0");
        }
        if (windowId) onSelect(windowId);
      },
      // 只记录区间，不触发 React 重渲染（拖动时保持顺滑）
      dataZoom: (params: unknown) => {
        const payload = params as {
          batch?: { start?: number; end?: number }[];
          start?: number;
          end?: number;
        };
        const first = payload.batch?.[0] ?? payload;
        if (typeof first?.start === "number" && typeof first.end === "number") {
          zoomRef.current = { start: first.start, end: first.end };
        }
      },
    }),
    [onSelect],
  );

  return (
    <div className="relative h-full w-full overflow-hidden">
      <ReactEChartsCore
        ref={chartRef}
        echarts={echarts as never}
        option={option as never}
        notMerge={false}
        lazyUpdate
        style={{ height: "100%", width: "100%" }}
        onEvents={onEvents}
      />

      {cursorMs !== null && cursorX !== null ? (
        <>
          <div
            className="pointer-events-none absolute bottom-[46px] top-0 w-px"
            style={{ left: cursorX, background: "linear-gradient(to bottom, rgba(232,200,135,0.95), rgba(200,164,92,0.35))" }}
          />
          <div
            className="pointer-events-none absolute h-[7px] w-[7px] -translate-x-1/2 rounded-full border border-[#05080b] bg-[#e8c887]"
            style={{ left: cursorX, top: 1 }}
          />
          <div
            className="pointer-events-none absolute -translate-x-1/2 whitespace-nowrap rounded-[2px] border border-[#c8a45c]/70 bg-[#12100a] px-1 py-[1px] font-mono text-[9px] text-[#e8c887]"
            style={{ left: cursorX, top: 10 }}
          >
            {clockLabel(cursorMs)} UTC
          </div>
        </>
      ) : null}
    </div>
  );
}