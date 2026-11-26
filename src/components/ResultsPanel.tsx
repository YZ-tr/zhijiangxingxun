import { useState } from "react";
import { ChevronRight, Filter, RotateCcw } from "lucide-react";
import { ResultTable } from "./ResultTable";
import { useStore } from "../store/useStore";
import { useWindowFeed } from "../hooks/useWindowFeed";
import type { WindowFilters } from "../types";

/**
 * 右侧结果面板：强过滤 + 动态统计 + 虚拟滚动无限列表。
 * 统计栏严格绑定「已加载切片长度 / 后端总数」，不是全量数组长度。
 */
export function ResultsPanel() {
  const filters = useStore((state) => state.windowFilters);
  const setFilters = useStore((state) => state.setFilters);
  const windowsList = useStore((state) => state.windowsList);
  const totalWindowsCount = useStore((state) => state.totalWindowsCount);
  const windowError = useStore((state) => state.windowError);
  const windowMaxScore = useStore((state) => state.windowMaxScore);
  const selectedWindowId = useStore((state) => state.selectedWindowId);
  const selectWindow = useStore((state) => state.selectWindow);

  const feed = useWindowFeed();

  const [scoreDraft, setScoreDraft] = useState<string>(typeof filters.minScore === "number" ? String(filters.minScore) : "");
  const [scheduledDraft, setScheduledDraft] = useState<boolean>(Boolean(filters.onlyScheduled));

  const applyFilter = () => {
    const next: WindowFilters = {};
    const parsed = Number(scoreDraft);
    if (scoreDraft.trim() !== "" && Number.isFinite(parsed)) next.minScore = Math.max(0, Math.min(100, parsed));
    if (scheduledDraft) next.onlyScheduled = true;
    setFilters(next);
  };

  const resetFilter = () => {
    setScoreDraft("");
    setScheduledDraft(false);
    setFilters({});
  };

  return (
    <aside className="flex w-[400px] flex-none flex-col border-l border-line-strong bg-panel" aria-label="观测窗口结果">
      <div className="flex h-[34px] flex-none items-center gap-2 border-b border-line bg-panel-2 px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">观测窗口</span>
        <span className="num text-[11px] text-faint">WINDOWS</span>
        <span className="flex-1" />
        <span className="num whitespace-nowrap text-[11px] text-faint">
          已加载 {feed.loadedCount.toLocaleString("en-US")}
          {windowMaxScore > 0 ? " · 满分 " + windowMaxScore.toFixed(1) : ""}
        </span>
      </div>

      <div className="flex flex-none items-center gap-2 border-b border-line bg-panel px-3 py-[7px]">
        <div className="flex h-[28px] min-w-0 flex-1 items-center gap-1.5 rounded-tool border border-line bg-[#0a0f14] px-2 transition-colors focus-within:border-primary">
          <span className="whitespace-nowrap text-[11px] text-muted">得分 &gt;</span>
          <input
            value={scoreDraft}
            onChange={(event) => setScoreDraft(event.target.value.replace(/[^\d.]/g, ""))}
            onKeyDown={(event) => {
              if (event.key === "Enter") applyFilter();
            }}
            placeholder="不限"
            inputMode="decimal"
            aria-label="得分下限"
            className="num h-[24px] w-full min-w-0 border-0 bg-transparent text-[12px] text-ink outline-none"
          />
        </div>
        <label className="checkbox flex-none">
          <input
            type="checkbox"
            checked={scheduledDraft}
            onChange={(event) => setScheduledDraft(event.target.checked)}
          />
          仅看已排程
        </label>
        <button type="button" className="btn h-[26px] px-2" onClick={applyFilter} aria-label="应用筛选">
          <Filter size={12} />
          筛选
        </button>
        <button type="button" className="icon-btn" onClick={resetFilter} aria-label="重置筛选" title="重置筛选">
          <RotateCcw size={12} />
        </button>
      </div>

      <div className="flex h-[26px] flex-none items-center gap-1.5 border-b border-line px-3 text-[11px] text-muted">
        当前显示: <b className="num font-normal text-ink">{windowsList.length.toLocaleString("en-US")}</b> 条 / 总计:{" "}
        <b className="num font-normal text-ink">{totalWindowsCount.toLocaleString("en-US")}</b> 条
      </div>

      {windowError ? (
        <div className="flex h-[24px] flex-none items-center px-3 text-[11px] text-danger">加载失败：{windowError}</div>
      ) : null}

      <ResultTable
        rows={windowsList}
        isLoading={feed.isLoading}
        hasMore={feed.hasMore}
        maxScore={windowMaxScore}
        dbMissing={feed.dbMissing}
        onLoadMore={feed.loadMore}
        selectedId={selectedWindowId}
        onSelect={selectWindow}
      />

      <div className="flex h-[28px] flex-none items-center gap-2 border-t border-line bg-panel-2 px-3 text-[11px] text-faint">
        <ChevronRight size={11} />
        <span className="truncate">点击任意行查看仰角曲线与得分构成</span>
        <span className="flex-1" />
        <span className="num whitespace-nowrap">每页 100 条 · 虚拟滚动</span>
      </div>
    </aside>
  );
}