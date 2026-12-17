import { useMemo, useState } from "react";
import { Clock, Globe2, RefreshCw, X } from "lucide-react";
import { probeEarthModel } from "../lib/backend";
import { useStore } from "../store/useStore";
import { effectiveEndMs, fmtDateTime, horizonLabel } from "../lib/format";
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
  const setCalcOptions = useStore((state) => state.setCalcOptions);
  const task = useStore((state) => state.currentTask);
  const setTaskWindow = useStore((state) => state.setTaskWindow);
  const earthModel = useStore((state) => state.earthModel);
  const setEarthModel = useStore((state) => state.setEarthModel);
  const [modelPath, setModelPath] = useState(earthModel.path ?? "");

  const calcOptions = task?.calcOptions ?? { stepSeconds: 10, maxSats: 0, illum: true, earthDynamics: false, algorithm: "balanced" as const };
  const startDate = task ? task.startUtc.slice(0, 10) : "";
  const endMs = useMemo(
    () => (task ? effectiveEndMs(task.startUtc, task.horizonHours) : 0),
    [task?.startUtc, task?.horizonHours],
  );

  const patch = (key: keyof AdvancedConstraints) => (value: number) => setConstraints({ [key]: value } as Partial<AdvancedConstraints>);

  if (!open || !task) return null;

  return (
    <section
      aria-label="高级约束"
      className="drawer-left fixed bottom-[32px] left-0 top-[54px] z-40 flex w-[300px] flex-col border-r border-line-strong bg-panel shadow-[20px_0_46px_-24px_rgba(0,0,0,0.9)]"
    >
      <div className="flex h-[34px] flex-none items-center gap-2 border-b border-line bg-panel-2 px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">高级约束</span>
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
            <span className="num ml-auto text-[11px] text-ink-2">{horizonLabel(task.horizonHours)}</span>
          </div>
          <label className="grid gap-1">
            <span className="field-label">
              <span>开始日期</span>
              <span className="field-unit">UTC 00:00</span>
            </span>
            <input
              type="date"
              className="tool-input"
              value={startDate}
              min="2026-07-31"
              max="2026-08-06"
              onChange={(event) => {
                if (!event.target.value) return;
                setTaskWindow({ startUtc: event.target.value + "T00:00:00.000Z" });
              }}
              aria-label="观测开始日期（UTC）"
            />
          </label>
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
            unit="h（1–720，可任意）"
            value={task.horizonHours}
            min={1}
            max={720}
            step={1}
            onChange={(value) => setTaskWindow({ horizonHours: value })}
          />
          <p className="num mt-1 text-[11px] leading-relaxed text-faint">结束：{fmtDateTime(endMs)}（不越过赛题上限 08-06 23:59:59）</p>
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

          <div className="mt-3 rounded-tool border border-line bg-[#0a0f14] px-2.5 py-2.5">
            <div className="flex items-start gap-2">
              <span className="mt-[1px] flex h-[22px] w-[22px] flex-none items-center justify-center rounded-tool border border-line bg-panel-2 text-primary">
                <Globe2 size={12} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold tracking-[0.04em] text-ink">地球环境约束</span>
                  <span className="tag-badge" data-tone={earthModel.available ? "ok" : "warn"}>
                    {earthModel.available ? "环境包就绪" : "未就绪"}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-faint">
                  内置“观测排程环境改造”包：EOP/固体潮、轨道余量/峰切、ERA5 天气、月球杂光。固定覆盖 7/31–8/6。
                </p>
              </div>
              <label className="checkbox mt-[2px] flex-none" title={earthModel.available ? "启用环境约束" : "请先检测环境包"}>
                <input
                  type="checkbox"
                  checked={(calcOptions.earthDynamics ?? false) && earthModel.available}
                  disabled={!earthModel.available}
                  onChange={(event) => setCalcOptions({ earthDynamics: event.target.checked })}
                />
                <span className="sr-only">启用地球环境约束</span>
              </label>
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              {["EOP / UT1", "固体潮", "轨道余量", "ERA5 天气", "月球杂光"].map((item) => (
                <span key={item} className="tag-badge">{item}</span>
              ))}
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              <input
                className="tool-input h-[24px] min-w-0 flex-1 text-[10px]"
                value={modelPath}
                placeholder="留空=内置环境包；也可填外部包目录"
                onChange={(event) => setModelPath(event.target.value)}
                aria-label="环境约束包目录"
              />
              <button
                type="button"
                className="btn h-[24px] flex-none px-2 text-[10px]"
                disabled={earthModel.checking}
                onClick={() => {
                  setEarthModel({ checking: true });
                  void probeEarthModel(modelPath.trim() || null).then((status) => {
                    setEarthModel({ ...status, checking: false });
                    if (!status.available) setCalcOptions({ earthDynamics: false });
                  });
                }}
              >
                <RefreshCw size={10} className={earthModel.checking ? "animate-spin" : ""} />
                检测
              </button>
            </div>
            <p className="mt-1.5 text-[10px] leading-relaxed text-faint">{earthModel.detail}</p>
            <p className="mt-1 text-[10px] leading-relaxed text-warn">
              启用后会按天气/月光/峰切删窗，base 可能下降；这是环境约束的预期结果，不是算法退化。
            </p>
          </div>

          <div className="mt-3 border-t border-line pt-3">
            <div className="mb-1.5 flex items-center gap-1.5">
              <span className="text-[11px] tracking-[0.06em] text-faint">排程策略</span>
              <span className="num ml-auto text-[10px] text-faint">对应算法脚本</span>
            </div>
            <div className="grid grid-cols-2 overflow-hidden rounded-tool border border-line-strong" role="group" aria-label="排程策略">
              {([
                { id: "coverage", label: "覆盖率优先", file: "覆盖优先.py" },
                { id: "priority", label: "优先级优先", file: "优先级优先.py" },
                { id: "balanced", label: "均衡", file: "均衡.py" },
                { id: "aggressive", label: "激进", file: "激进.py" },
              ] as const).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  title={"使用 " + option.file}
                  aria-pressed={calcOptions.algorithm === option.id}
                  onClick={() => setCalcOptions({ algorithm: option.id })}
                  className={
                    "h-[26px] w-full text-[11px] transition-colors " +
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
              四种策略共用同一次窗口搜索：覆盖率优先保覆盖，优先级优先放弃低优换复测，均衡折中并留约 5% 站时余量，
              激进只排高/中优、按分值把站时集中给高分目标（覆盖约 67%，账面得分最高）。
            </p>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-faint">
            目标上限填 0 表示全部；10,000 颗 × 7 天 × 10 s 约 4 分钟（8 进程并行）。网格调粗能快一倍，但窗口边界会差几秒。
          </p>
        </div>

      </div>

      <div className="flex flex-none items-center gap-2 border-t border-line bg-panel-2 px-3 py-2">
        <button type="button" className="btn h-[26px]" onClick={resetConstraints}>
          恢复默认约束
        </button>
        <span className="flex-1" />
        <button type="button" className="btn h-[26px]" data-variant="primary" onClick={() => setDrawer("constraints", false)}>
          完成
        </button>
      </div>
    </section>
  );
}