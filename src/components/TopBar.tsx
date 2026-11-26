import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Download, Pencil, Play } from "lucide-react";
import { Select } from "./ui";
import { ConfirmDialog } from "./ConfirmDialog";
import { useStore } from "../store/useStore";
import { cancelCalculation, exportWindows, startRealCalculation } from "../lib/backend";
import { fmtDateTime, toEngineTime } from "../lib/format";
import { TASK_STATUS_LABEL, TASK_STATUS_TONE } from "../lib/tasks";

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
    const startMs = Date.parse(task.startUtc);
    const endMs = startMs + task.horizonHours * 3600 * 1000;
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
      illum: options.illum,
      jobs: 0,
    });
  };

  const handleExport = () => {
    void exportWindows(useStore.getState().windowsList);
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
          导出结果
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
    </header>
  );
}