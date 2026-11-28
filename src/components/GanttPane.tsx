import { useEffect, useMemo, useState } from "react";
import { Pause, Play } from "lucide-react";
import { GanttChart } from "./GanttChart";
import { fetchGanttData } from "../lib/backend";
import { useStore } from "../store/useStore";
import type { GanttRow } from "../types";
import { fmtDateTime, fmtNumber } from "../lib/format";

/**
 * 中间下半部分：地面站资源甘特图。
 * 数据来自 Rust 的 get_gantt_data(task_id)（SQLite 只读，按开始时间排序），
 * 只有选中任务的结果库存在时才有内容。
 */
export function GanttPane({ className }: { className?: string }) {
  const task = useStore((state) => state.currentTask);
  const dbRevision = useStore((state) => state.dbRevision);
  const stations = useStore((state) => state.stations);
  const selectedWindow = useStore((state) => state.selectedWindow);
  const selectWindow = useStore((state) => state.selectWindow);
  const timeCursorMs = useStore((state) => state.timeCursorMs);
  const setTimeCursor = useStore((state) => state.setTimeCursor);
  const selectWindowData = useStore((state) => state.selectWindowData);
  const isPlaying = useStore((state) => state.isPlaying);
  const setPlaying = useStore((state) => state.setPlaying);
  const playbackRate = useStore((state) => state.playbackRate);
  const setPlaybackRate = useStore((state) => state.setPlaybackRate);

  const [rows, setRows] = useState<GanttRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const taskId = task?.id ?? null;

  useEffect(() => {
    if (!taskId) {
      setRows([]);
      return;
    }
    let cancelled = false;
    setRows(null);
    setError(null);
    void fetchGanttData(taskId)
      .then((data) => {
        if (!cancelled) setRows(data);
      })
      .catch((rawError) => {
        if (cancelled) return;
        const message = String(rawError);
        setRows([]);
        setError(message.includes("未生成结果库") ? null : message);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, dbRevision]);

  /** Y 轴：优先用结果库里的站址，没有就从甘特数据里取 */
  const stationNames = useMemo(() => {
    if (stations.length > 0) return stations.map((station) => station.name);
    const names = new Set<string>();
    (rows ?? []).forEach((row) => names.add(row.station));
    return Array.from(names).sort();
  }, [stations, rows]);

  const stats = useMemo(() => {
    const list = rows ?? [];
    if (list.length === 0) return null;
    const first = Date.parse(list[0].startTime);
    const last = Date.parse(list[list.length - 1].startTime) + list[list.length - 1].duration * 1000;
    return { first, last, count: list.length };
  }, [rows]);

  /**
   * 甘特图里是全部已排程窗口，而右侧列表只加载了前几百条；
   * 点击色块时先在已加载列表里找，找不到就用甘特行自己拼一条窗口数据。
   */
  const handleSelect = (windowId: string) => {
    const loaded = useStore.getState().windowsList.find((item) => item.id === windowId);
    if (loaded) {
      selectWindow(windowId);
      return;
    }
    const row = (rows ?? []).find((item) => "W-" + String(item.id).padStart(6, "0") === windowId);
    if (!row) return;
    selectWindowData({
      id: windowId,
      satId: row.satId,
      satellite: row.satellite,
      station: row.station,
      startTime: row.startTime,
      duration: row.duration,
      score: row.score,
    });
  };

  const loading = rows === null;
  const empty = !loading && (rows?.length ?? 0) === 0;

  return (
    <section className={"flex min-h-0 min-w-0 flex-col border-t border-line-strong " + (className ?? "")} aria-label="地面站资源甘特图">
      <div className="flex h-[36px] flex-none items-center gap-2 overflow-hidden border-b border-line bg-panel px-3">
        <span className="whitespace-nowrap text-[12px] font-semibold tracking-[0.03em]">地面站资源甘特图</span>
        <span className="num whitespace-nowrap text-[11px] text-faint">UTC · 已排程窗口</span>
        <span className="min-w-[8px] flex-1" />

        <div className="flex flex-none items-center gap-1">
          <button
            type="button"
            className="icon-btn h-[22px] w-[22px]"
            disabled={!selectedWindow}
            title={isPlaying ? "暂停演示" : "播放演示（卫星沿轨道飞行）"}
            aria-label={isPlaying ? "暂停演示" : "播放演示"}
            onClick={() => setPlaying(!isPlaying)}
          >
            {isPlaying ? <Pause size={12} /> : <Play size={12} />}
          </button>
          <button
            type="button"
            className="num h-[22px] rounded-[2px] border border-line px-1.5 text-[10px] text-muted transition-colors hover:border-line-strong hover:text-ink disabled:opacity-40"
            disabled={!selectedWindow}
            title="演示倍速：1 秒真实时间对应多少秒任务时间"
            onClick={() => {
              const rates = [1, 30, 60, 300];
              const index = rates.indexOf(playbackRate);
              setPlaybackRate(rates[(index + 1) % rates.length]);
            }}
          >
            {playbackRate}×
          </button>
        </div>
        <div className="hidden flex-none items-center gap-3 pr-1 min-[1280px]:flex">
          <span className="flex items-center gap-1.5 whitespace-nowrap text-[11px] text-muted">
            <i className="inline-block h-[7px] w-[10px] rounded-[1px]" style={{ background: "rgb(126,200,224)" }} />
            已排程
          </span>
          <span className="flex items-center gap-1.5 whitespace-nowrap text-[11px] text-muted">
            <i className="inline-block h-[7px] w-[10px] rounded-[1px]" style={{ background: "var(--color-accent)" }} />
            选中
          </span>
        </div>
        <span className="hidden whitespace-nowrap text-[10px] text-faint min-[1360px]:inline">拖动游标或播放演示</span>
        <span className="h-[14px] w-px flex-none bg-line-strong" />
        <span className="num whitespace-nowrap text-[11px] text-faint">
          {stationNames.length} 站 · {stats ? fmtNumber(stats.count) + " 项窗口" : "0 项窗口"}
          {stats ? " · " + fmtDateTime(stats.first).slice(5, 16) + " 起" : ""}
        </span>
      </div>

      <div className="relative min-h-0 flex-1 bg-panel">
        {rows !== null && rows.length > 0 ? (
          <GanttChart
            rows={rows}
            stations={stationNames}
            selected={selectedWindow}
            cursorMs={timeCursorMs}
            onSelect={handleSelect}
            onScrub={setTimeCursor}
            isPlaying={isPlaying}
          />
        ) : null}

        {loading ? (
          <div className="absolute inset-0 grid place-items-center bg-panel/80">
            <div className="flex items-center gap-2 text-[11px] text-faint">
              <span className="inline-block h-[10px] w-[10px] animate-spin rounded-full border border-line-strong border-t-primary" />
              正在读取已排程窗口…
            </div>
          </div>
        ) : null}

        {empty ? (
          <div className="absolute inset-0 grid place-items-center bg-panel/80 px-6 text-center">
            <div className="flex flex-col items-center gap-1">
              <span className="text-[12px] text-ink-2">{error ? "甘特数据不可用" : "尚无排程数据"}</span>
              <span className="max-w-[340px] text-[11px] leading-relaxed text-faint">
                {error ?? "运行一次规划后，已排程窗口会写进这个任务的结果库，这里只读已排程记录"}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}