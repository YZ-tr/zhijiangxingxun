import { useEffect } from "react";
import { fetchDbInfo, fetchStations, setActiveDb } from "../lib/backend";
import { useStore } from "../store/useStore";

/**
 * 把「当前任务」和「活动结果库」绑在一起：
 *   · 新建任务 -> setActiveDb(null)，右侧列表/甘特图/站址全部清空；
 *   · 载入任务 -> 切到该任务自己的 results/<id>.db（没有就是空白）；
 *   · 计算完成（lastRunAt 变化）-> 重新切库并刷新分页。
 */
export function useActiveDb(): void {
  const taskId = useStore((state) => state.currentTask?.id ?? null);
  const lastRunAt = useStore((state) => state.currentTask?.lastRunAt ?? null);
  const isInWorkspace = useStore((state) => state.isInWorkspace);

  useEffect(() => {
    if (!isInWorkspace || !taskId) return;
    let cancelled = false;

    void (async () => {
      const store = useStore.getState();
      const hasDb = await setActiveDb(taskId);
      if (cancelled) return;

      if (!hasDb) {
        store.setDbInfo(null);
        store.setStations([]);
        store.setDbMissing(true);
        store.bumpDbRevision();
        return;
      }

      const [info, stations] = await Promise.all([
        fetchDbInfo().catch(() => null),
        fetchStations().catch(() => []),
      ]);
      if (cancelled) return;

      store.setDbMissing(false);
      if (info) store.setDbInfo(info);
      if (stations.length > 0) store.setStations(stations);
      store.bumpDbRevision();
    })();

    return () => {
      cancelled = true;
    };
  }, [taskId, lastRunAt, isInWorkspace]);
}
