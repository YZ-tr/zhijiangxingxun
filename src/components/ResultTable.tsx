import { useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { WindowData } from "../types";
import { fmtDuration, fmtShortTimeIso } from "../lib/format";

const ROW_HEIGHT = 30;
/** 距离底部还有多少像素就预取下一页 */
const LOAD_MORE_THRESHOLD_PX = 240;

type ResultTableProps = {
  rows: WindowData[];
  isLoading: boolean;
  hasMore: boolean;
  maxScore: number;
  dbMissing: boolean;
  onLoadMore: () => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
};

/**
 * 观测窗口表格：虚拟滚动 + 触底加载。
 * 只渲染可视区附近的行（overscan 12），行数增长到几万也不会掉帧；
 * 滚动接近底部时回调 onLoadMore，由 useWindowFeed 拉下一页。
 */
export function ResultTable({ rows, isLoading, hasMore, maxScore, dbMissing, onLoadMore, selectedId, onSelect }: ResultTableProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
  });

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const distanceToBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distanceToBottom < LOAD_MORE_THRESHOLD_PX) onLoadMore();
  };

  return (
    <>
      <div className="whead" role="row">
        <span>序号</span>
        <span>卫星名</span>
        <span>地面站</span>
        <span>开始时间</span>
        <span className="text-right">时长</span>
        <span className="text-right">得分</span>
      </div>

      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto" role="rowgroup">
        {rows.length === 0 && isLoading ? <SkeletonRows /> : null}

        {rows.length === 0 && !isLoading ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center">
            <span className="text-[12px] text-ink-2">{dbMissing ? "尚未生成结果库" : "当前过滤条件下没有窗口"}</span>
            <span className="text-[11px] leading-relaxed text-faint">
              {dbMissing
                ? "在左侧导入 TLE / 站址 / 优先级清单后点「开始规划」，Python 会算可见窗口与排程并写入 SQLite"
                : "降低得分下限，或取消「仅看已排程」"}
            </span>
          </div>
        ) : null}

        {rows.length > 0 ? (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const item = rows[virtualRow.index];
              if (!item) return null;
              const selected = item.id === selectedId;
              return (
                <div
                  key={item.id}
                  role="row"
                  aria-selected={selected}
                  tabIndex={0}
                  className="wrow wbody-row absolute left-0 top-0 w-full"
                  data-selected={selected}
                  style={{ height: virtualRow.size, transform: "translateY(" + virtualRow.start + "px)" }}
                  onClick={() => onSelect(item.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(item.id);
                    }
                  }}
                >
                  <span className="num truncate text-[11px] text-faint">{item.id.replace("W-", "")}</span>
                  <span className="num min-w-0 truncate text-[11px] text-ink">{item.satellite}</span>
                  <span className="truncate text-[11px]">{item.station.replace("站", "")}</span>
                  <span className="num truncate text-[11px] text-ink-2">{fmtShortTimeIso(item.startTime)}</span>
                  <span className="num truncate text-right text-[11px] text-muted">{fmtDuration(item.duration)}</span>
                  <span className="flex items-center justify-end gap-1">
                    <span className="hidden h-[3px] w-[12px] flex-none overflow-hidden rounded-[1px] bg-line-strong xl:block">
                      <i
                        className="block h-full bg-primary"
                        style={{ width: Math.min(100, maxScore > 0 ? (item.score / maxScore) * 100 : 0) + "%" }}
                      />
                    </span>
                    <b className={"num text-[11px] " + (selected ? "text-primary-hi" : "text-ink")}>{item.score.toFixed(1)}</b>
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        {rows.length > 0 && hasMore ? (
          <div className="flex h-[30px] items-center justify-center gap-2 text-[11px] text-faint">
            {isLoading ? (
              <>
                <Spinner />
                正在加载第 {Math.floor(rows.length / 100) + 1} 页…
              </>
            ) : (
              "继续向下滚动加载更多"
            )}
          </div>
        ) : null}

        {rows.length > 0 && !hasMore ? (
          <div className="flex h-[30px] items-center justify-center text-[11px] text-faint">已加载全部 {rows.length.toLocaleString("en-US")} 条</div>
        ) : null}
      </div>
    </>
  );
}

function SkeletonRows() {
  return (
    <div className="px-2 py-1">
      {Array.from({ length: 10 }).map((_, index) => (
        <div key={index} className="flex h-[30px] items-center gap-3 border-b border-line/60 px-1">
          <span className="h-[8px] w-[34px] animate-pulse rounded-[1px] bg-raised-2" />
          <span className="h-[8px] flex-1 animate-pulse rounded-[1px] bg-raised-2" />
          <span className="h-[8px] w-[40px] animate-pulse rounded-[1px] bg-raised-2" />
          <span className="h-[8px] w-[56px] animate-pulse rounded-[1px] bg-raised-2" />
          <span className="h-[8px] w-[36px] animate-pulse rounded-[1px] bg-raised-2" />
        </div>
      ))}
      <div className="pt-2 text-center text-[11px] text-faint">正在加载第 1 页…</div>
    </div>
  );
}

function Spinner() {
  return (
    <span className="inline-block h-[10px] w-[10px] animate-spin rounded-full border border-line-strong border-t-primary" />
  );
}