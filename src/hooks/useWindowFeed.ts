import { useCallback, useEffect, useRef } from "react";
import { useStore } from "../store/useStore";
import { fetchWindowsPage } from "../lib/backend";

export const PAGE_SIZE = 100;

export interface WindowFeed {
  loadMore: () => void;
  reload: () => void;
  hasMore: boolean;
  isLoading: boolean;
  loadedCount: number;
  totalCount: number;
  dbMissing: boolean;
  error: string | null;
}

/**
 * 分页驱动器：数据来自 Rust 的 get_windows_paginated（SQLite LIMIT/OFFSET）。
 *   · 过滤条件变化 / 结果库重建（dbRevision 变化）-> 清空切片并拉第 0 页；
 *   · 列表触底 -> 拉下一页（pageSize = 100）；
 *   · 自增 token 丢弃过期响应。
 */
export function useWindowFeed(): WindowFeed {
  const filters = useStore((state) => state.windowFilters);
  const dbRevision = useStore((state) => state.dbRevision);
  const isLoading = useStore((state) => state.isLoadingWindows);
  const loadedCount = useStore((state) => state.windowsList.length);
  const totalCount = useStore((state) => state.totalWindowsCount);
  const dbMissing = useStore((state) => state.dbMissing);
  const error = useStore((state) => state.windowError);

  const pageRef = useRef(0);
  const tokenRef = useRef(0);

  const loadPage = useCallback(async (page: number) => {
    const token = (tokenRef.current += 1);
    const store = useStore.getState();
    store.setLoadingWindows(true);
    try {
      const pageResult = await fetchWindowsPage(page, PAGE_SIZE, store.windowFilters);
      if (token !== tokenRef.current) return;
      store.appendWindows(pageResult.data);
      store.setTotalCount(pageResult.total);
      store.setWindowMaxScore(pageResult.maxScore);
      store.setWindowError(null);
      // dbMissing 由 useActiveDb 统一维护（这里不因为「0 行」就当作有库）
      pageRef.current = page + 1;
    } catch (rawError) {
      if (token !== tokenRef.current) return;
      const message = String(rawError);
      if (message.includes("未生成结果库")) {
        store.setDbMissing(true);
        store.setWindowError(null);
        store.setTotalCount(0);
      } else {
        store.setWindowError(message);
        store.pushLog("error", "分页查询失败：" + message, "api");
      }
    } finally {
      if (token === tokenRef.current) store.setLoadingWindows(false);
    }
  }, []);

  const reload = useCallback(() => {
    tokenRef.current += 1;
    pageRef.current = 0;
    useStore.getState().resetWindows();
    void loadPage(0);
  }, [loadPage]);

  const loadMore = useCallback(() => {
    const store = useStore.getState();
    if (store.isLoadingWindows) return;
    if (store.windowsList.length >= store.totalWindowsCount) return;
    void loadPage(pageRef.current);
  }, [loadPage]);

  useEffect(() => {
    reload();
  }, [filters, dbRevision, reload]);

  return {
    loadMore,
    reload,
    hasMore: loadedCount < totalCount,
    isLoading,
    loadedCount,
    totalCount,
    dbMissing,
    error,
  };
}