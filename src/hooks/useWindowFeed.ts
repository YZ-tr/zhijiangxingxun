import { useCallback, useEffect, useRef } from "react";
import { useStore } from "../store/useStore";
import { PAGE_SIZE, mockFetchWindows } from "../mocks/windowApi";

export interface WindowFeed {
  /** 触底加载下一页 */
  loadMore: () => void;
  /** 按当前过滤条件重载第一页 */
  reload: () => void;
  hasMore: boolean;
  isLoading: boolean;
  loadedCount: number;
  totalCount: number;
}

/**
 * 分页数据驱动器：
 *   · 过滤条件变化 -> 作废旧请求 + 清空切片 + 拉第一页；
 *   · 触底 -> 拉下一页（pageSize = 100）；
 *   · 用自增 token 丢弃过期响应，避免快速切筛选时把旧页拼进新列表。
 */
export function useWindowFeed(): WindowFeed {
  const filters = useStore((state) => state.windowFilters);
  const isLoading = useStore((state) => state.isLoadingWindows);
  const loadedCount = useStore((state) => state.windowsList.length);
  const totalCount = useStore((state) => state.totalWindowsCount);

  const pageRef = useRef(0);
  const tokenRef = useRef(0);

  const loadPage = useCallback(async (page: number) => {
    const token = (tokenRef.current += 1);
    const store = useStore.getState();
    store.setLoadingWindows(true);
    try {
      const pageResult = await mockFetchWindows(page, PAGE_SIZE, store.windowFilters);
      if (token !== tokenRef.current) return;
      store.appendWindows(pageResult.data);
      store.setTotalCount(pageResult.total);
      store.setWindowError(null);
      pageRef.current = page + 1;
      store.pushLog(
        "info",
        "窗口分页：第 " + (page + 1) + " 页 " + pageResult.data.length + " 条，累计 " +
          useStore.getState().windowsList.length + " / " + pageResult.total,
        "api",
      );
    } catch (error) {
      if (token === tokenRef.current) {
        store.setWindowError(String(error));
        store.pushLog("error", "窗口分页加载失败：" + String(error), "api");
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
  }, [filters, reload]);

  return {
    loadMore,
    reload,
    hasMore: loadedCount < totalCount,
    isLoading,
    loadedCount,
    totalCount,
  };
}
