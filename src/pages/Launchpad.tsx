import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Plus, RefreshCw, Satellite, Trash2 } from "lucide-react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { TASK_STATUS_LABEL, TASK_STATUS_TONE, deleteSavedTask, getSavedTasks } from "../lib/tasks";
import { fmtDateTime, fmtNumber, fmtShortTime, horizonLabel } from "../lib/format";
import { useStore } from "../store/useStore";
import type { TaskConfig } from "../types";

const STRATEGY_LABEL: Record<string, string> = {
  balanced: "均衡",
  coverage: "覆盖优先",
  priority: "优先级优先",
  aggressive: "激进",
};

const TONE_COLOR: Record<string, string> = {
  ok: "var(--color-ok)",
  warn: "var(--color-warn)",
  primary: "var(--color-primary)",
  danger: "var(--color-danger)",
};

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

  const stats = useMemo(() => {
    const list = tasks ?? [];
    const windows = list.reduce((sum, task) => sum + (task.totalWindows || 0), 0);
    const scheduled = list.reduce((sum, task) => sum + (task.scheduledWindows || 0), 0);
    const lastRun = list.reduce<number>((latest, task) => {
      const ms = task.lastRunAt ? Date.parse(task.lastRunAt) : Number.NaN;
      return Number.isFinite(ms) && ms > latest ? ms : latest;
    }, 0);
    return { count: list.length, windows, scheduled, lastRun };
  }, [tasks]);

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
        <div className="mx-auto flex min-h-full w-full max-w-[1240px] flex-col px-6 pb-8 pt-9">
          {/* ---------- 顶部：说明 + 工作流 ---------- */}
          <section className="grid items-start gap-x-10 gap-y-8 border-b border-line pb-8 lg:grid-cols-[minmax(0,1fr)_372px]">
            <div className="min-w-0">
              <span className="eyebrow">MISSION CONTROL</span>
              <h1 className="mt-2.5 text-[25px] font-semibold leading-[1.15] tracking-[0.01em] text-ink">
                观测任务
              </h1>
              <p className="mt-2.5 max-w-[520px] text-[12px] leading-[1.85] text-muted">
                每个任务保存自己的 TLE、站址、优先级清单与观测时域。进入工作区后先搜索全部可见窗口，
                再按策略排程，结果写进 SQLite，并可一键导出为赛题提交用的 JSON。
              </p>
              <div className="mt-5 flex flex-wrap items-center gap-2.5">
                <button type="button" className="btn h-[34px] px-4" data-variant="primary" onClick={openCreateDialog}>
                  <Plus size={14} />
                  新建观测任务
                </button>
                <button type="button" className="btn h-[34px]" onClick={() => void refresh()}>
                  <RefreshCw size={12} />
                  刷新列表
                </button>
              </div>
              <dl className="mt-6 flex flex-wrap items-baseline gap-x-7 gap-y-2.5">
                <Fact value="10,000" label="目标（赛题口径）" />
                <Fact value="10" label="地面站" />
                <Fact value="7 天" label="观测时域" />
                <Fact value={fmtNumber(stats.count)} label="本机任务" />
              </dl>
            </div>

            <WorkflowCard />
          </section>

          {/* ---------- 运行概览 ---------- */}
          <section className="grid grid-cols-2 border-b border-line md:grid-cols-4" aria-label="运行概览">
            <StatCell label="历史任务" value={tasks === null ? "…" : fmtNumber(stats.count)} hint="本机保存的任务配置" />
            <StatCell label="累计可见窗口" value={tasks === null ? "…" : fmtNumber(stats.windows)} hint="所有任务最近一次运行" divider />
            <StatCell label="已排程观测" value={tasks === null ? "…" : fmtNumber(stats.scheduled)} hint="通过硬约束校验的观测" divider />
            <StatCell
              label="最近一次运行"
              value={stats.lastRun ? fmtShortTime(stats.lastRun) : "—"}
              hint={stats.lastRun ? "UTC" : "还没有运行过规划"}
              divider
            />
          </section>

          {/* ---------- 任务列表 ---------- */}
          <section className="pt-8" aria-label="历史任务">
            <div className="mb-3 flex items-center gap-2">
              <h2 className="text-[12px] font-semibold tracking-[0.02em] text-ink">历史任务</h2>
              <span className="tag-badge num">{tasks === null ? "…" : tasks.length}</span>
              <span className="flex-1" />
              <span className="num text-[11px] text-faint">按创建时间倒序</span>
            </div>

            {error ? (
              <div className="mb-3 rounded-tool border border-danger/40 bg-[rgba(198,111,104,0.08)] px-3 py-2 text-[11px] text-danger">
                {error}
              </div>
            ) : null}

            {tasks === null ? <SkeletonGrid /> : null}
            {tasks !== null && tasks.length === 0 ? <EmptyState onCreate={openCreateDialog} /> : null}
            {tasks !== null && tasks.length > 0 ? (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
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
          </section>

          {/* 页脚：赛题口径速查，顺便把底部留白收住 */}
          <footer className="mt-auto border-t border-line pt-4">
            <div className="grid gap-x-6 gap-y-2 sm:grid-cols-3">
              <FootFact label="观测时域">2026-07-31 00:00 → 08-06 23:59 UTC</FootFact>
              <FootFact label="站点与目标">10 座地面站 · 10,000 颗目标</FootFact>
              <FootFact label="提交口径">site_1…site_10 · 单次 120–240 s</FootFact>
            </div>
          </footer>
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
              <p className="mt-2 text-[11px] leading-relaxed text-faint">
                默认从 2026-07-31 起 7 天、10 s 网格、均衡排程——这些都可以在进入工作区后再改。
              </p>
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

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <dd className="num text-[15px] leading-none text-ink">{value}</dd>
      <dt className="text-[11px] text-faint">{label}</dt>
    </div>
  );
}

function StatCell({ label, value, hint, divider }: { label: string; value: string; hint: string; divider?: boolean }) {
  return (
    <div className={"px-4 py-3.5 " + (divider ? "border-l border-line" : "")}>
      <div className="text-[11px] tracking-[0.06em] text-faint">{label}</div>
      <div className="mt-1.5 flex items-baseline gap-1.5">
        <span className="num text-[17px] leading-none text-ink">{value}</span>
        <span className="text-[11px] text-faint">{hint}</span>
      </div>
    </div>
  );
}

function WorkflowCard() {
  const steps = [
    { no: "01", title: "搜索可见窗口", note: "10,000 颗 × 10 站 × 7 天，10 s 网格约 4 分钟" },
    { no: "02", title: "选择排程策略", note: "覆盖优先 / 优先级优先 / 均衡，同一份窗口表" },
    { no: "03", title: "导出提交文件", note: "site_N 映射，校验 30 s 间隔 / 48 h 冷却 / 120–240 s" },
  ];
  return (
    <aside className="rounded-panel border border-line bg-panel" aria-label="规划流程">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
        <span className="eyebrow">WORKFLOW</span>
        <span className="flex-1" />
        <span className="num text-[11px] text-faint">离线 · 全程本地</span>
      </div>
      <ol className="px-4 py-1">
        {steps.map((step, index) => (
          <li key={step.no} className="flex gap-3 border-b border-line/70 py-2.5 last:border-b-0">
            <span className="num mt-[1px] text-[11px] text-primary">{step.no}</span>
            <div className="min-w-0">
              <div className="text-[12px] text-ink-2">{step.title}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-faint">{step.note}</div>
            </div>
            {index === steps.length - 1 ? <ArrowRight size={12} className="ml-auto mt-1 flex-none text-line-strong" /> : null}
          </li>
        ))}
      </ol>
    </aside>
  );
}

function TaskCard({ task, onOpen, onDelete }: { task: TaskConfig; onOpen: () => void; onDelete: () => void }) {
  const files = task.filePaths;
  const priorityCount = [files.highPriority, files.midPriority, files.lowPriority].filter(Boolean).length;
  const tone = TASK_STATUS_TONE[task.status];
  const strategy = STRATEGY_LABEL[task.calcOptions.algorithm] ?? task.calcOptions.algorithm;
  const startDate = task.startUtc.slice(5, 10);

  return (
    <article
      className="group relative flex cursor-pointer flex-col gap-2.5 overflow-hidden rounded-panel border border-line bg-panel p-3.5 transition-colors hover:border-line-strong hover:bg-raised"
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
      <span className="absolute inset-y-0 left-0 w-[2px]" style={{ background: TONE_COLOR[tone] }} aria-hidden="true" />

      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={task.name}>
          {task.name}
        </h3>
        <span className="tag-badge flex-none" data-tone={tone}>
          {TASK_STATUS_LABEL[task.status]}
        </span>
        <button
          type="button"
          className="icon-btn h-[20px] w-[20px] flex-none opacity-0 transition-opacity group-hover:opacity-100"
          aria-label={"删除任务 " + task.name}
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
        >
          <Trash2 size={11} />
        </button>
      </div>

      <div className="num text-[11px] text-faint">创建 {fmtDateTime(Date.parse(task.createdAt))}</div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Chip text={startDate + " 起 " + horizonLabel(task.horizonHours)} />
        <Chip text={strategy} />
        <Chip text={"网格 " + task.calcOptions.stepSeconds + " s"} />
      </div>

      <div className="text-[11px] text-faint">
        TLE {files.tle ? fmtNumber(files.tle.count) + " 颗" : "未导入"} · 站址{" "}
        {files.stations ? files.stations.count + " 个" : "未导入"} · 优先级 {priorityCount}/3
      </div>

      <div className="mt-auto flex items-end gap-4 border-t border-line pt-2.5">
        <div className="flex items-baseline gap-1.5">
          <span className="num text-[13px] text-ink">{task.lastRunAt ? fmtNumber(task.totalWindows) : "—"}</span>
          <span className="text-[11px] text-faint">窗口</span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="num text-[13px] text-ink-2">{task.lastRunAt ? fmtNumber(task.scheduledWindows) : "—"}</span>
          <span className="text-[11px] text-faint">已排程</span>
        </div>
        <span className="flex-1" />
        <span className="inline-flex items-center gap-1 text-[11px] text-primary opacity-0 transition-opacity group-hover:opacity-100">
          进入任务
          <ArrowRight size={12} />
        </span>
      </div>
    </article>
  );
}

function FootFact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="w-[68px] flex-none whitespace-nowrap text-[11px] text-faint">{label}</span>
      <span className="num text-[11px] text-muted">{children}</span>
    </div>
  );
}

function Chip({ text }: { text: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-[2px] border border-line px-1.5 py-[2px] text-[11px] text-muted">
      {text}
    </span>
  );
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="overflow-hidden rounded-panel border border-line bg-panel">
      <div className="flex flex-col items-start gap-4 px-5 py-8 sm:flex-row sm:items-center">
        <span className="flex h-11 w-11 flex-none items-center justify-center rounded-[3px] border border-line-strong bg-[#0a0f14]">
          <Satellite size={18} className="text-primary" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] text-ink">还没有任务</div>
          <p className="mt-1 max-w-[560px] text-[11px] leading-relaxed text-faint">
            新建一个任务，把 TLE / 站址 / 优先级清单拖进来（也可以直接用随包分发的清单），设好时域就能开始规划。
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint">
            <span className="num">01 导入数据</span>
            <span className="text-faint">/</span>
            <span className="num">02 设定时域与约束</span>
            <span className="text-faint">/</span>
            <span className="num">03 开始规划</span>
          </div>
        </div>
        <button type="button" className="btn h-[32px]" data-variant="primary" onClick={onCreate}>
          <Plus size={13} />
          新建观测任务
        </button>
      </div>
      <div className="grid gap-px border-t border-line bg-line sm:grid-cols-3">
        <EmptyCell label="预计耗时" hint="10,000 颗 × 7 天 × 10 s">≈ 4 分钟</EmptyCell>
        <EmptyCell label="产物" hint="写入 SQLite，可导出提交">窗口表 · 排程 · JSON</EmptyCell>
        <EmptyCell label="运行环境" hint="不访问任何在线服务">Python Sidecar</EmptyCell>
      </div>
    </div>
  );
}

function EmptyCell({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="bg-panel px-4 py-4">
      <div className="text-[11px] text-faint">{label}</div>
      <div className="num mt-1 text-[12px] text-ink-2">{children}</div>
      <div className="mt-0.5 text-[11px] text-faint">{hint}</div>
    </div>
  );
}

function SkeletonGrid() {
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="flex h-[152px] flex-col gap-2.5 rounded-panel border border-line bg-panel p-3.5">
          <span className="h-[11px] w-[46%] animate-pulse rounded-[2px] bg-raised-2" />
          <span className="h-[9px] w-[62%] animate-pulse rounded-[2px] bg-raised-2" />
          <span className="h-[9px] w-[52%] animate-pulse rounded-[2px] bg-raised-2" />
          <span className="mt-auto h-[9px] w-[70%] animate-pulse rounded-[2px] bg-raised-2" />
        </div>
      ))}
    </div>
  );
}
