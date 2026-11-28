import { useEffect, useState } from "react";
import { Clock, X } from "lucide-react";
import { useStore } from "../store/useStore";
import { fmtDateTime, parseEngineTime, toEngineTime } from "../lib/format";
import { SCORE_KEYS, SCORE_LABELS } from "../data/mock";
import type { AdvancedConstraints } from "../types";

type NumberFieldProps = {
  label: string;
  unit: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
};

function NumberField({ label, unit, value, min, max, step, onChange }: NumberFieldProps) {
  return (
    <label className="grid gap-1">
      <span className="field-label">
        <span>{label}</span>
        <span className="field-unit">{unit}</span>
      </span>
      <input
        className="tool-input"
        type="number"
        value={value}
        min={min}
        max={max}
        step={step ?? 1}
        onChange={(event) => {
          const parsed = Number(event.target.value);
          if (!Number.isFinite(parsed)) return;
          onChange(Math.min(max, Math.max(min, parsed)));
        }}
      />
    </label>
  );
}

/** 高级约束抽屉：从左侧滑出，即时写回 Store（不落本地副本） */
export function ConstraintDrawer() {
  const open = useStore((state) => state.drawers.constraints);
  const constraints = useStore((state) => state.constraints);
  const setConstraints = useStore((state) => state.setConstraints);
  const resetConstraints = useStore((state) => state.resetConstraints);
  const setDrawer = useStore((state) => state.setDrawer);
  const preset = useStore((state) => state.activePreset);
  const weights = useStore((state) => state.activeWeightProfile);
  const setCalcOptions = useStore((state) => state.setCalcOptions);
  const task = useStore((state) => state.currentTask);
  const setTaskWindow = useStore((state) => state.setTaskWindow);

  const calcOptions = task?.calcOptions ?? { stepSeconds: 60, maxSats: 0, illum: true, algorithm: "balanced" as const };
  const [startDraft, setStartDraft] = useState(() => (task ? toEngineTime(task.startUtc).slice(0, 16) : ""));
  const [startError, setStartError] = useState<string | null>(null);

  useEffect(() => {
    if (task) setStartDraft(toEngineTime(task.startUtc).slice(0, 16));
  }, [task?.startUtc]);

  const commitStart = () => {
    const parsed = parseEngineTime(startDraft);
    if (parsed === null) {
      setStartError("格式应为 YYYY-MM-DD HH:mm（UTC）");
      return;
    }
    setStartError(null);
    setTaskWindow({ startUtc: new Date(parsed).toISOString() });
  };

  const endMs = task ? Date.parse(task.startUtc) + task.horizonHours * 3600 * 1000 : 0;

  const patch = (key: keyof AdvancedConstraints) => (value: number) => setConstraints({ [key]: value } as Partial<AdvancedConstraints>);

  if (!open || !task) return null;

  return (
    <section
      aria-label="高级约束"
      className="drawer-left fixed bottom-[32px] left-0 top-[54px] z-40 flex w-[340px] flex-col border-r border-line-strong bg-panel shadow-[20px_0_46px_-24px_rgba(0,0,0,0.9)]"
    >
      <div className="flex h-[34px] flex-none items-center gap-2 border-b border-line bg-panel-2 px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">高级约束</span>
        <span className="num truncate text-[11px] text-faint">{preset.name}</span>
        <span className="flex-1" />
        <button type="button" className="icon-btn" aria-label="关闭高级约束" onClick={() => setDrawer("constraints", false)}>
          <X size={13} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <p className="mb-3 text-[11px] leading-relaxed text-faint">
          约束即时写入全局 Store，改动会把任务标记为「未保存」，下一次规划生效。
        </p>

        <div className="mb-4 rounded-tool border border-line bg-[#0a0f14] px-2 py-2">
          <div className="mb-2 flex items-center gap-1.5">
            <Clock size={11} className="text-primary" />
            <span className="text-[11px] tracking-[0.06em] text-faint">观测时域（UTC）</span>
            <span className="num ml-auto text-[11px] text-ink-2">{task.horizonHours} h</span>
          </div>
          <label className="grid gap-1">
            <span className="field-label">
              <span>开始时间</span>
              <span className="field-unit">YYYY-MM-DD HH:mm</span>
            </span>
            <input
              className="tool-input"
              value={startDraft}
              spellCheck={false}
              onChange={(event) => {
                setStartDraft(event.target.value);
                setStartError(null);
              }}
              onBlur={commitStart}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitStart();
                }
              }}
              aria-label="观测开始时间（UTC）"
            />
          </label>
          {startError ? <p className="mt-1 text-[11px] text-danger">{startError}</p> : null}
          <div className="mt-2 flex items-center gap-1">
            {[48, 72, 144, 168].map((hours) => (
              <button
                key={hours}
                type="button"
                className="h-[22px] flex-1 rounded-[2px] border border-line text-[11px] text-muted transition-colors hover:border-line-strong hover:text-ink"
                style={
                  task.horizonHours === hours
                    ? { borderColor: "var(--color-primary)", background: "var(--color-primary-dim)", color: "var(--color-primary-hi)" }
                    : undefined
                }
                onClick={() => setTaskWindow({ horizonHours: hours })}
              >
                {hours % 24 === 0 ? hours / 24 + " 天" : hours + " h"}
              </button>
            ))}
          </div>
          <NumberField
            label="观测时长"
            unit="h"
            value={task.horizonHours}
            min={1}
            max={720}
            step={1}
            onChange={(value) => setTaskWindow({ horizonHours: value })}
          />
          <p className="num mt-1 text-[11px] leading-relaxed text-faint">结束：{fmtDateTime(endMs)}</p>
        </div>

        <div className="grid grid-cols-2 gap-x-3 gap-y-3">
          <NumberField label="最小仰角" unit="deg" value={constraints.minElevDeg} min={0} max={80} onChange={patch("minElevDeg")} />
          <NumberField label="目标切换" unit="s" value={constraints.guardS} min={0} max={300} onChange={patch("guardS")} />
          <NumberField label="单次驻留" unit="s" value={constraints.dwellS} min={30} max={240} step={10} onChange={patch("dwellS")} />
          <NumberField label="最大驻留" unit="s" value={constraints.maxDwellS} min={60} max={600} step={10} onChange={patch("maxDwellS")} />
          <NumberField label="复测冷却" unit="h" value={constraints.cooldownHours} min={0} max={168} onChange={patch("cooldownHours")} />
          <NumberField label="同站上限" unit="目标" value={constraints.maxSimultaneous} min={1} max={8} onChange={patch("maxSimultaneous")} />
        </div>

        <div className="mt-4 border-t border-line pt-3">
          <div className="mb-2 text-[11px] tracking-[0.06em] text-faint">计算规模</div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-3">
            <NumberField
              label="时间网格"
              unit="s"
              value={calcOptions.stepSeconds}
              min={10}
              max={300}
              step={10}
              onChange={(value) => setCalcOptions({ stepSeconds: value })}
            />
            <NumberField
              label="目标上限"
              unit="颗"
              value={calcOptions.maxSats}
              min={0}
              max={20000}
              step={100}
              onChange={(value) => setCalcOptions({ maxSats: value })}
            />
          </div>
          <label className="checkbox mt-2">
            <input
              type="checkbox"
              checked={calcOptions.illum}
              onChange={(event) => setCalcOptions({ illum: event.target.checked })}
            />
            启用光照约束（测站黑夜 + 目标受照）
          </label>

          <div className="mt-3 border-t border-line pt-3">
            <div className="mb-1.5 flex items-center gap-1.5">
              <span className="text-[11px] tracking-[0.06em] text-faint">排程策略</span>
              <span className="num ml-auto text-[10px] text-faint">对应算法脚本</span>
            </div>
            <div className="flex overflow-hidden rounded-tool border border-line-strong" role="group" aria-label="排程策略">
              {([
                { id: "coverage", label: "覆盖率优先", file: "覆盖优先.py" },
                { id: "priority", label: "优先级优先", file: "优先级优先.py" },
                { id: "balanced", label: "均衡", file: "均衡.py" },
              ] as const).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  title={"使用 " + option.file}
                  aria-pressed={calcOptions.algorithm === option.id}
                  onClick={() => setCalcOptions({ algorithm: option.id })}
                  className={
                    "h-[26px] flex-1 text-[11px] transition-colors " +
                    (calcOptions.algorithm === option.id
                      ? "bg-primary-dim text-primary-hi"
                      : "bg-[#0e151b] text-muted hover:text-ink")
                  }
                >
                  {option.label}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-faint">
              三种策略共用同一次窗口搜索；引擎按所选策略调用对应的排程脚本。
            </p>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-faint">
            目标上限填 0 表示全部；10,000 颗 × 6 天 × 60 s 约 2 分钟，官方 20 s 网格约 3 分钟（8 进程并行）。
          </p>
        </div>

        <div className="mt-4 border-t border-line pt-3">
          <div className="mb-2 flex items-center gap-2">
            <span className="text-[11px] tracking-[0.06em] text-faint">当前权重方案</span>
            <span className="num text-[11px] text-ink-2">{weights.name}</span>
          </div>
          <div className="grid gap-[6px]">
            {SCORE_KEYS.map((key, index) => {
              const colors = ["var(--color-bar-1)", "var(--color-bar-2)", "var(--color-bar-3)", "var(--color-bar-4)"];
              return (
                <div key={key} className="grid grid-cols-[64px_minmax(0,1fr)_34px] items-center gap-2">
                  <span className="text-[11px] text-ink-2">{SCORE_LABELS[key]}</span>
                  <span className="relative h-[3px] bg-line">
                    <i className="absolute left-0 top-0 h-full" style={{ width: weights.weights[key] + "%", background: colors[index] }} />
                  </span>
                  <span className="num text-right text-[11px] text-muted">{weights.weights[key]}%</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex flex-none items-center gap-2 border-t border-line bg-panel-2 px-3 py-2">
        <button type="button" className="btn h-[26px]" onClick={resetConstraints}>
          复位为预设默认
        </button>
        <span className="flex-1" />
        <button type="button" className="btn h-[26px]" data-variant="primary" onClick={() => setDrawer("constraints", false)}>
          完成
        </button>
      </div>
    </section>
  );
}