import { useCallback, useEffect, useRef, useState } from "react";
import { Database, FileText, Plus, RefreshCw, Satellite, Trash2 } from "lucide-react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { TASK_STATUS_LABEL, TASK_STATUS_TONE, deleteSavedTask, getSavedTasks } from "../lib/tasks";
import { fmtDateTime, fmtNumber } from "../lib/format";
import { useStore } from "../store/useStore";
import type { TaskConfig } from "../types";

/** 任务中心：新建任务 / 历史任务列表 / 删除（二次确认） */
export function Launchpad() {
  const createNewTask = useStore((state) => state.createNewTask);
  const loadTask = useStore((state) => state.loadTask);
  const environment = useStore((state) => state.environment);

  const [tasks, setTasks] = useState<TaskConfig[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TaskConfig | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const openCreateDialog = () => {
    const next = "观测任务 " + ((tasks?.length ?? 0) + 1);
    setNameDraft(next);
    window.setTimeout(() => nameInputRef.current?.select(), 0);
  };

  const confirmCreate = () => {
    if (nameDraft === null) return;
    createNewTask(nameDraft.trim());
    setNameDraft(null);
  };

  const refresh = useCallback(async () => {
    try {
      const list = await getSavedTasks();
      setTasks(list);
      setError(null);
    } catch (rawError) {
      setTasks([]);
      setError(String(rawError));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);


  const confirmDelete = async () => {
    if (!pendingDelete) return;
    try {
      await deleteSavedTask(pendingDelete.id);
    } catch (rawError) {
      setError(String(rawError));
    }
    setPendingDelete(null);
    await refresh();
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg">
      <header className="flex h-[54px] flex-none items-center gap-3 border-b border-line-strong bg-panel-2 px-4">
        <Satellite size={18} className="text-primary" />
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="whitespace-nowrap text-[13px] font-semibold text-ink">卫星观测窗口规划工具</span>
          <span className="whitespace-nowrap text-[11px] tracking-[0.08em] text-faint">任务中心</span>
        </div>
        <span className="flex-1" />
        <span className="num hidden text-[11px] text-faint sm:inline">
          {environment.tauri ? "桌面端 · SQLite 结果库" : "浏览器预览 · 数据仅存本地"}
        </span>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1120px] px-6 py-6">
          <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-[18px] font-semibold tracking-[0.01em] text-ink">观测任务</h1>
              <p className="mt-1 max-w-[560px] text-[11px] leading-relaxed text-faint">
                每个任务保存自己的 TLE / 站址 / 优先级清单与观测时域；进入工作区后运行真实窗口搜索与均衡排程，结果写进 SQLite。
              </p>
            </div>
            <div className="flex flex-none items-center gap-2">
              <button type="button" className="btn h-[30px]" onClick={() => void refresh()}>
                <RefreshCw size={12} />
                刷新
              </button>
              <button type="button" className="btn h-[34px] px-4" data-variant="primary" onClick={openCreateDialog}>
                <Plus size={14} />
                新建观测任务
              </button>
            </div>
          </div>

          {error ? (
            <div className="mb-3 rounded-tool border border-danger/40 bg-[rgba(198,111,104,0.08)] px-3 py-2 text-[11px] text-danger">
              {error}
            </div>
          ) : null}

          <div className="mb-2 flex items-center gap-2">
            <span className="text-[12px] font-semibold text-ink">历史任务</span>
            <span className="num text-[11px] text-faint">{tasks === null ? "…" : tasks.length}</span>
            <span className="flex-1" />
            <span className="num text-[11px] text-faint">按创建时间倒序</span>
          </div>

          {tasks === null ? <SkeletonGrid /> : null}
          {tasks !== null && tasks.length === 0 ? <EmptyState onCreate={openCreateDialog} /> : null}
          {tasks !== null && tasks.length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {tasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  onOpen={() => loadTask(task)}
                  onDelete={() => setPendingDelete(task)}
                />
              ))}
            </div>
          ) : null}
        </div>
      </div>

      {nameDraft !== null ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 px-4" role="dialog" aria-modal="true" aria-label="新建观测任务">
          <div className="w-full max-w-[420px] rounded-panel border border-line-strong bg-panel shadow-[0_24px_60px_-24px_rgba(0,0,0,0.9)]">
            <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
              <Plus size={14} className="text-primary" />
              <span className="text-[13px] font-semibold text-ink">新建观测任务</span>
            </div>
            <div className="px-3 py-3">
              <label className="grid gap-1">
                <span className="field-label">
                  <span>任务名称</span>
                  <span className="field-unit">进入工作区后可再改名</span>
                </span>
                <input
                  ref={nameInputRef}
                  className="tool-input"
                  value={nameDraft}
                  autoFocus
                  spellCheck={false}
                  onChange={(event) => setNameDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      confirmCreate();
                    }
                    if (event.key === "Escape") setNameDraft(null);
                  }}
                  aria-label="任务名称"
                />
              </label>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-line px-3 py-2">
              <button type="button" className="btn h-[28px]" onClick={() => setNameDraft(null)}>
                取消
              </button>
              <button type="button" className="btn h-[28px]" data-variant="primary" onClick={confirmCreate} disabled={!nameDraft.trim()}>
                创建任务
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={pendingDelete !== null}
        danger
        title="删除任务"
        message={
          pendingDelete
            ? "确定删除「" + pendingDelete.name + "」吗？任务配置会被移除（结果库不受影响），此操作不可撤销。"
            : ""
        }
        confirmText="删除"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}

function TaskCard({ task, onOpen, onDelete }: { task: TaskConfig; onOpen: () => void; onDelete: () => void }) {
  const files = task.filePaths;
  const priorityCount = [files.highPriority, files.midPriority, files.lowPriority].filter(Boolean).length;

  return (
    <article
      className="group flex cursor-pointer flex-col gap-2 rounded-panel border border-line bg-panel p-3 transition-colors hover:border-line-strong hover:bg-raised"
      onClick={onOpen}
      role="button"
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="flex items-start gap-2">
        <span className="tag-badge flex-none" data-tone={TASK_STATUS_TONE[task.status]}>
          {TASK_STATUS_LABEL[task.status]}
        </span>
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={task.name}>
          {task.name}
        </h3>
        <button
          type="button"
          className="icon-btn h-[22px] w-[22px] opacity-0 transition-opacity group-hover:opacity-100"
          aria-label={"删除任务 " + task.name}
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
        >
          <Trash2 size={12} />
        </button>
      </div>

      <div className="num text-[11px] text-faint">创建 {fmtDateTime(Date.parse(task.createdAt))}</div>

      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
        <Chip icon={<FileText size={10} />} text={files.tle ? "TLE " + fmtNumber(files.tle.count) + " 颗" : "TLE 未导入"} active={Boolean(files.tle)} />
        <Chip icon={<Database size={10} />} text={files.stations ? "站址 " + files.stations.count + " 个" : "站址未导入"} active={Boolean(files.stations)} />
        <Chip icon={null} text={"优先级 " + priorityCount + "/3"} active={priorityCount > 0} />
      </div>

      <div className="mt-1 flex items-center gap-2 border-t border-line pt-2 text-[11px]">
        <span className="num truncate text-muted">
          {task.lastRunAt
            ? "上次 " + fmtNumber(task.totalWindows) + " 窗口 / " + fmtNumber(task.scheduledWindows) + " 已排程"
            : "尚未计算 · " + task.horizonHours + " h"}
        </span>
        <span className="flex-1" />
        <span className="btn h-[24px] px-2 text-[11px]">进入任务</span>
      </div>
    </article>
  );
}

function Chip({ icon, text, active }: { icon: React.ReactNode; text: string; active: boolean }) {
  return (
    <span
      className={
        "inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-[2px] " +
        (active ? "border-line-strong text-ink-2" : "border-line text-faint")
      }
    >
      {icon}
      {text}
    </span>
  );
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-panel border border-dashed border-line-strong bg-panel px-6 py-12 text-center">
      <Satellite size={26} className="text-line-strong" />
      <div>
        <div className="text-[13px] text-ink-2">还没有任务</div>
        <p className="mt-1 text-[11px] leading-relaxed text-faint">新建一个观测任务，导入 TLE / 站址 / 优先级清单后开始规划。</p>
      </div>
      <button type="button" className="btn h-[30px]" data-variant="primary" onClick={onCreate}>
        <Plus size={13} />
        新建观测任务
      </button>
    </div>
  );
}

function SkeletonGrid() {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="flex h-[112px] flex-col gap-2 rounded-panel border border-line bg-panel p-3">
          <span className="h-[10px] w-[46px] animate-pulse rounded-[2px] bg-raised-2" />
          <span className="h-[10px] w-[70%] animate-pulse rounded-[2px] bg-raised-2" />
          <span className="h-[10px] w-[52%] animate-pulse rounded-[2px] bg-raised-2" />
        </div>
      ))}
    </div>
  );
}