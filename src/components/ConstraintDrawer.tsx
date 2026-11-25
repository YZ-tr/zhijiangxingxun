import { X } from "lucide-react";
import { useStore } from "../store/useStore";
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

  const patch = (key: keyof AdvancedConstraints) => (value: number) => setConstraints({ [key]: value } as Partial<AdvancedConstraints>);

  if (!open) return null;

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

        <div className="grid grid-cols-2 gap-x-3 gap-y-3">
          <NumberField label="最小仰角" unit="deg" value={constraints.minElevDeg} min={0} max={80} onChange={patch("minElevDeg")} />
          <NumberField label="目标切换" unit="s" value={constraints.guardS} min={0} max={300} onChange={patch("guardS")} />
          <NumberField label="单次驻留" unit="s" value={constraints.dwellS} min={30} max={240} step={10} onChange={patch("dwellS")} />
          <NumberField label="最大驻留" unit="s" value={constraints.maxDwellS} min={60} max={600} step={10} onChange={patch("maxDwellS")} />
          <NumberField label="复测冷却" unit="h" value={constraints.cooldownHours} min={0} max={168} onChange={patch("cooldownHours")} />
          <NumberField label="同站上限" unit="目标" value={constraints.maxSimultaneous} min={1} max={8} onChange={patch("maxSimultaneous")} />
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