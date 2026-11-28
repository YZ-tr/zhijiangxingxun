import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Download, Pencil, Play } from "lucide-react";
import { Select } from "./ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { useStore } from "../store/useStore";
import { cancelCalculation, exportSubmission, startRealCalculation } from "../lib/backend";
import { clampTaskWindow, fmtDateTime, toEngineTime } from "../lib/format";
import { TASK_STATUS_LABEL, TASK_STATUS_TONE } from "../lib/tasks";
import type { ExportReport } from "../types";

/** 顶部工具栏：返回任务列表 / 任务名（点击重命名）/ 状态 / 预设与权重 / 计算与导出 */
export function TopBar() {
  const task = useStore((state) => state.currentTask);
  const setTaskName = useStore((state) => state.setTaskName);
  const exitWorkspace = useStore((state) => state.exitWorkspace);
  const running = useStore((state) => state.calc.running);
  const taskPresets = useStore((state) => state.taskPresets);
  const activePreset = useStore((state) => state.activePreset);
  const setPreset = useStore((state) => state.setPreset);
  const weightProfiles = useStore((state) => state.weightProfiles);
  const activeWeightProfile = useStore((state) => state.activeWeightProfile);
  const setWeightProfile = useStore((state) => state.setWeightProfile);
  const setDrawer = useStore((state) => state.setDrawer);
  const pushLog = useStore((state) => state.pushLog);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirmExit, setConfirmExit] = useState(false);
  const [report, setReport] = useState<ExportReport | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  if (!task) return null;

  const beginRename = () => {
    setDraft(task.name);
    setEditing(true);
  };

  const commitRename = () => {
    const next = draft.trim();
    if (next && next !== task.name) setTaskName(next);
    setEditing(false);
  };

  const requestExit = () => {
    if (running) {
      setConfirmExit(true);
      return;
    }
    exitWorkspace();
  };

  const handleStart = () => {
    if (running) return;
    const store = useStore.getState();
    const files = task.filePaths;
    const options = task.calcOptions;
    const clamped = clampTaskWindow(task.startUtc, task.horizonHours);
    const startMs = Date.parse(clamped.startUtc);
    const endMs = startMs + clamped.horizonHours * 3600 * 1000;
    const imported = [files.tle?.path, files.stations?.path].filter(Boolean).length;

    store.pushLog(
      "info",
      (imported > 0
        ? "本次使用导入的数据（" + imported + " 个文件）"
        : "未导入自定义 TLE / 站址，使用随引擎分发的 final-codes 数据") +
        "；网格 " + options.stepSeconds + " s，" +
        (options.maxSats > 0 ? "目标上限 " + options.maxSats : "全部目标") +
        (options.illum ? "，含光照约束" : "，不含光照约束"),
      "engine",
    );

    void startRealCalculation({
      taskId: task.id,
      tlePath: files.tle?.path ?? null,
      stationsPath: files.stations?.path ?? null,
      highPriorityPath: files.highPriority?.path ?? null,
      midPriorityPath: files.midPriority?.path ?? null,
      lowPriorityPath: files.lowPriority?.path ?? null,
      start: toEngineTime(new Date(startMs).toISOString()),
      end: toEngineTime(new Date(endMs).toISOString()),
      step: options.stepSeconds,
      maxSats: options.maxSats,
      maxPerStation: useStore.getState().constraints.maxSimultaneous,
      guardS: useStore.getState().constraints.guardS,
      cooldownHours: useStore.getState().constraints.cooldownHours,
      maxObsSeconds: useStore.getState().constraints.maxDwellS,
      algorithm: options.algorithm,
      illum: options.illum,
      jobs: 0,
    });
  };

  const handleExport = () => {
    setExportError(null);
    exportSubmission(task.id)
      .then(setReport)
      .catch((error) => setExportError(String(error)));
  };

  return (
    <header className="flex h-[54px] flex-none items-center gap-3 border-b border-line-strong bg-panel-2 px-3">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <button
          type="button"
          className="btn h-[30px] flex-none px-2"
          onClick={requestExit}
          title="返回任务列表"
          aria-label="返回任务列表"
        >
          <ArrowLeft size={14} />
          <span className="hidden whitespace-nowrap xl:inline">返回任务列表</span>
        </button>

        <div className="flex min-w-0 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            {editing ? (
              <input
                ref={inputRef}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={commitRename}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitRename();
                  if (event.key === "Escape") setEditing(false);
                }}
                className="h-[22px] w-[240px] rounded-[2px] border border-primary bg-[#0a0f14] px-1 text-[12px] text-ink outline-none"
                aria-label="任务名称"
              />
            ) : (
              <button
                type="button"
                className="group flex min-w-0 items-center gap-1 rounded-[2px] px-1 text-left"
                onClick={beginRename}
                title="点击重命名"
              >
                <span className="truncate text-[12px] font-medium text-ink">{task.name}</span>
                <Pencil size={10} className="flex-none text-faint opacity-0 transition-opacity group-hover:opacity-100" />
              </button>
            )}

            <span className="tag-badge flex-none" data-tone={TASK_STATUS_TONE[task.status]}>
              {TASK_STATUS_LABEL[task.status]}
            </span>
          </div>

          <div className="num mt-[1px] flex items-center gap-2 pl-1 text-[11px] text-faint">
            <span>{task.id.slice(0, 8)}</span>
            <span className="text-faint">·</span>
            <button
              type="button"
              className="flex items-center gap-1 rounded-[2px] px-1 text-[11px] text-ink-2 transition-colors hover:bg-raised hover:text-ink"
              title="点击修改观测时域"
              onClick={() => setDrawer("constraints", true)}
            >
              <span>{fmtDateTime(Date.parse(task.startUtc))}</span>
              <span className="text-faint">/</span>
              <span>{task.horizonHours % 24 === 0 ? task.horizonHours / 24 + " 天" : task.horizonHours + " h"}</span>
            </button>
          </div>
        </div>
      </div>

      <div className="flex flex-none items-center gap-2">
        <Select
          label="预设"
          ariaLabel="任务预设"
          className="w-[206px]"
          value={activePreset.id}
          options={taskPresets.map((preset) => ({ id: preset.id, label: preset.name, note: preset.note }))}
          onChange={setPreset}
        />
        <Select
          label="权重"
          ariaLabel="权重方案"
          className="w-[176px]"
          value={activeWeightProfile.id}
          options={weightProfiles.map((profile) => ({
            id: profile.id,
            label: profile.name,
            note:
              "覆盖 " + profile.weights.coverage + " / 频次 " + profile.weights.frequency +
              " / 优先 " + profile.weights.priority + " / 仰角 " + profile.weights.elevation,
          }))}
          onChange={setWeightProfile}
        />
      </div>

      <div className="flex flex-1 items-center justify-end gap-2">
        <button type="button" className="btn" data-variant="primary" onClick={handleStart} disabled={running}>
          <Play size={13} />
          {running ? "规划中…" : "开始规划"}
        </button>
        <button type="button" className="btn" onClick={handleExport}>
          <Download size={13} />
          导出提交文件
        </button>
      </div>

      <ConfirmDialog
        open={confirmExit}
        title="计算仍在进行中"
        message="确定要返回任务列表吗？返回会终止当前计算，已完成的部分不会写入结果库。"
        confirmText="终止并返回"
        cancelText="继续等待"
        danger
        onCancel={() => setConfirmExit(false)}
        onConfirm={() => {
          setConfirmExit(false);
          void cancelCalculation();
          pushLog("warn", "用户中止计算并返回任务列表", "task");
          exitWorkspace();
        }}
      />
      {report || exportError ? (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 px-4">
          <div className="w-full max-w-[560px] rounded-panel border border-line-strong bg-panel shadow-[0_24px_60px_-24px_rgba(0,0,0,0.9)]">
            <div className="flex items-center gap-2 border-b border-line px-3 py-2">
              <span className="text-[13px] font-semibold text-ink">
                {exportError ? "导出失败" : "提交文件已导出"}
              </span>
              {report ? (
                <span className={report.errorCount > 0 ? "tag-badge" : "tag-badge"} data-tone={report.errorCount > 0 ? "danger" : "ok"}>
                  {report.errorCount > 0 ? report.errorCount + " 个硬错误" : "校验通过"}
                </span>
              ) : null}
              <span className="flex-1" />
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭导出结果"
                onClick={() => {
                  setReport(null);
                  setExportError(null);
                }}
              >
                ✕
              </button>
            </div>

            {exportError ? (
              <p className="px-3 py-4 text-[12px] leading-relaxed text-danger">{exportError}</p>
            ) : report ? (
              <div className="max-h-[60vh] overflow-y-auto px-3 py-3">
                <p className="num select-all break-all rounded-tool border border-line bg-[#0a0f14] px-2 py-1.5 text-[11px] text-ink-2">
                  {report.path}
                </p>
                <div className="mt-2 grid grid-cols-4 gap-2 text-center">
                  {[
                    { label: "观测条数", value: report.observations },
                    { label: "覆盖卫星", value: report.satellites },
                    { label: "站点数", value: report.sites },
                    { label: "预计得分", value: report.estimatedScore.toFixed(2) },
                  ].map((item) => (
                    <div key={item.label} className="rounded-tool border border-line bg-[#0a0f14] px-1 py-1.5">
                      <div className="num text-[13px] text-ink">{item.value}</div>
                      <div className="text-[10px] text-faint">{item.label}</div>
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-[11px] text-faint">
                  基础分 {report.baseScore.toFixed(2)} × 错误率 {report.errorRate.toFixed(2)} = 预计 {report.estimatedScore.toFixed(2)}
                </p>
                {report.errors.length > 0 ? (
                  <div className="mt-3">
                    <div className="mb-1 text-[11px] font-semibold text-danger">硬错误（{report.errorCount}）</div>
                    <ul className="space-y-0.5 text-[11px] leading-relaxed text-danger/90">
                      {report.errors.map((item) => (
                        <li key={item}>· {item}</li>
                      ))}
                    </ul>
                    {report.errorCount > report.errors.length ? (
                      <div className="mt-1 text-[10px] text-faint">仅显示前 {report.errors.length} 条</div>
                    ) : null}
                  </div>
                ) : null}
                {report.warnings.length > 0 ? (
                  <div className="mt-3">
                    <div className="mb-1 text-[11px] font-semibold text-warn">提示（{report.warningCount}）</div>
                    <ul className="space-y-0.5 text-[11px] leading-relaxed text-warn/90">
                      {report.warnings.map((item) => (
                        <li key={item}>· {item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

    </header>
  );
}