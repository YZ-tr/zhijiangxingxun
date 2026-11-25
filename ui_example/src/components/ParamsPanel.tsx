import { useEffect, useRef, useState, type ReactNode } from "react";

type GroupProps = { title: string; count: string; children: ReactNode };

function Group({ title, count, children }: GroupProps) {
  const [open, setOpen] = useState(true);
  return (
    <details className="group" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="chev" />
        <span className="group-title">{title}</span>
        <span className="group-count">{count}</span>
      </summary>
      <div className="group-body">{children}</div>
    </details>
  );
}

type SelectRowProps = { label: string; value: string; options: string[]; onSelect: (value: string) => void; ariaLabel: string };

function SelectRow({ label, value, options, onSelect, ariaLabel }: SelectRowProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, [open]);

  return (
    <div className="select-row">
      <span className="select-label">{label}</span>
      <div className="select-wrap" ref={wrapRef}>
        <button
          type="button"
          className="select"
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span>{value}</span>
          <svg className="i" aria-hidden="true"><use href="#i-chev" /></svg>
        </button>
        {open && (
          <ul className="select-menu" role="listbox" aria-label={ariaLabel}>
            {options.map((option) => (
              <li key={option}>
                <button
                  type="button"
                  role="option"
                  aria-selected={option === value}
                  onClick={() => { onSelect(option); setOpen(false); }}
                >
                  {option}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <button type="button" className="icon-btn" aria-label={ariaLabel + "设置"}>
        <svg className="i" aria-hidden="true"><use href="#i-gear" /></svg>
      </button>
    </div>
  );
}

type ParamsPanelProps = {
  preset: string;
  onPresetChange: (value: string) => void;
  weight: string;
  onWeightChange: (value: string) => void;
};

export function ParamsPanel({ preset, onPresetChange, weight, onWeightChange }: ParamsPanelProps) {
  return (
    <aside className="params" aria-label="参数面板">
      <Group title="卫星参数" count="10,000 颗">
        <button type="button" className="dropzone">
          <span className="dz-main">⬆ 拖拽上传 TLE 文件 (.txt)</span>
          <span className="dz-hint">已加载: 10,000 颗 (Starlink-v1.5)</span>
        </button>
      </Group>

      <Group title="地面站" count="10 站">
        <button type="button" className="dropzone">
          <span className="dz-main">⬆ 导入 CSV</span>
          <span className="dz-hint">已加载: 10 个地面站</span>
        </button>
      </Group>

      <Group title="观测约束" count="1 项">
        <SelectRow
          label="任务预设"
          value={preset}
          options={["光学常规测控 v2", "光学快速响应 v1", "SAR 全天候测控"]}
          onSelect={onPresetChange}
          ariaLabel="任务预设"
        />
      </Group>

      <Group title="规划权重" count="1 项">
        <SelectRow
          label="权重方案"
          value={weight}
          options={["均衡覆盖模式", "高频次优先", "高优先级目标优先"]}
          onSelect={onWeightChange}
          ariaLabel="权重方案"
        />
      </Group>
    </aside>
  );
}
