import { ArrowLeft, Download, Play, Save } from "lucide-react";
import { Select } from "./ui";
import { useStore } from "../store/useStore";
import { exportWindows, startMockCalculation } from "../lib/backend";
import { fmtDateTime } from "../lib/format";

/** 顶部工具栏：任务名 / 状态标签 / 预设与权重下拉 / 主副按钮，全部绑定 Store */
export function TopBar() {
  const task = useStore((state) => state.activeTask);
  const setTaskName = useStore((state) => state.setTaskName);
  const taskPresets = useStore((state) => state.taskPresets);
  const activePreset = useStore((state) => state.activePreset);
  const setPreset = useStore((state) => state.setPreset);
  const weightProfiles = useStore((state) => state.weightProfiles);
  const activeWeightProfile = useStore((state) => state.activeWeightProfile);
  const setWeightProfile = useStore((state) => state.setWeightProfile);
  const running = useStore((state) => state.calc.running);
  const pushLog = useStore((state) => state.pushLog);

  const statusTone = task.status === "saved" ? "ok" : "warn";
  const statusText = task.status === "saved" ? "已保存" : task.status === "saving" ? "保存中" : "未保存";

  const handleStart = () => {
    if (running) return;
    // 需求 2·任务 3：点击后走 Rust 指令 start_mock_calculation（无 Tauri 时用本地等价模拟）
    void startMockCalculation();
  };

  const handleExport = () => {
    // 分页架构下只导出已加载的切片，全量导出留给后端任务
    void exportWindows(useStore.getState().windowsList);
  };

  return (
    <header className="flex h-[54px] flex-none items-center gap-3 border-b border-line-strong bg-panel-2 px-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <button
          type="button"
          className="icon-btn"
          aria-label="返回任务列表"
          onClick={() => pushLog("info", "返回任务列表（列表页未在本阶段实现，保持当前任务）", "nav")}
        >
          <ArrowLeft size={15} />
        </button>

        <div className="flex min-w-0 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex-none text-[11px] tracking-[0.08em] text-faint">任务</span>
            <input
              value={task.name}
              onChange={(event) => setTaskName(event.target.value)}
              aria-label="当前任务名"
              spellCheck={false}
              className="num h-[24px] w-[268px] min-w-0 border-b border-dashed border-transparent bg-transparent px-1 text-[12px] text-ink-2 outline-none transition-colors hover:border-line-strong hover:text-ink focus:border-primary focus:bg-raised focus:text-ink"
            />
            <span className="tag-badge" data-tone={statusTone}>
              <Save size={10} />
              {statusText}
            </span>
          </div>
          <div className="num mt-[1px] flex items-center gap-2 pl-1 text-[11px] text-faint">
            <span>{task.id}</span>
            <span className="text-faint">·</span>
            <span>{fmtDateTime(Date.parse(task.startUtc))}</span>
            <span className="text-faint">/</span>
            <span>{task.horizonHours} h</span>
          </div>
        </div>
      </div>

      <div className="flex flex-none items-center gap-2">
        <Select
          label="预设"
          ariaLabel="任务预设"
          className="w-[218px]"
          value={activePreset.id}
          options={taskPresets.map((preset) => ({ id: preset.id, label: preset.name, note: preset.note }))}
          onChange={setPreset}
        />
        <Select
          label="权重"
          ariaLabel="权重方案"
          className="w-[186px]"
          value={activeWeightProfile.id}
          options={weightProfiles.map((profile) => ({
            id: profile.id,
            label: profile.name,
            note:
              "覆盖 " +
              profile.weights.coverage +
              " / 频次 " +
              profile.weights.frequency +
              " / 优先 " +
              profile.weights.priority +
              " / 仰角 " +
              profile.weights.elevation,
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
    </header>
  );
}