import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";

export type SelectOption = { id: string; label: string; note?: string };

type SelectProps = {
  label?: string;
  value: string;
  options: SelectOption[];
  onChange: (id: string) => void;
  className?: string;
  ariaLabel: string;
  placeholder?: string;
};

/** 深色工具风下拉：自绘列表，避免原生 select 的浅色弹层破坏主题 */
export function Select({ label, value, options, onChange, className, ariaLabel, placeholder }: SelectProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const current = options.find((option) => option.id === value) ?? null;

  return (
    <div ref={wrapRef} className={"relative " + (className ?? "")}>
      <button
        type="button"
        className="flex h-[28px] w-full items-center gap-2 rounded-tool border border-line bg-[#0a0f14] px-2 text-left text-[12px] text-ink transition-colors hover:border-line-strong hover:bg-raised"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((prev) => !prev)}
      >
        {label ? <span className="flex-none text-[11px] tracking-[0.04em] text-faint">{label}</span> : null}
        <span className="min-w-0 flex-1 truncate">{current?.label ?? placeholder ?? "—"}</span>
        <ChevronDown size={12} className="flex-none text-muted" />
      </button>

      {open ? (
        <ul
          role="listbox"
          aria-label={ariaLabel}
          className="absolute left-0 right-0 top-[calc(100%+4px)] z-40 max-h-[280px] overflow-y-auto rounded-tool border border-line-strong bg-raised p-1 shadow-[0_14px_34px_-10px_rgba(0,0,0,0.8)]"
        >
          {options.map((option) => {
            const selected = option.id === value;
            return (
              <li key={option.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={
                    "flex w-full items-start gap-2 rounded-[2px] px-2 py-1.5 text-left text-[12px] transition-colors " +
                    (selected ? "bg-primary-dim text-primary-hi" : "text-ink-2 hover:bg-raised-2 hover:text-ink")
                  }
                  onClick={() => {
                    onChange(option.id);
                    setOpen(false);
                  }}
                >
                  <span className="mt-[3px] w-[10px] flex-none">
                    {selected ? <Check size={11} className="text-primary-hi" /> : null}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate">{option.label}</span>
                    {option.note ? <span className="mt-[1px] block truncate text-[11px] text-faint">{option.note}</span> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

type MeterProps = {
  value: number;
  max?: number;
  color?: string;
  width?: number;
  height?: number;
};

export function Meter({ value, max = 100, color = "var(--color-primary)", width = 24, height = 3 }: MeterProps) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <span className="inline-block flex-none overflow-hidden rounded-[1px] bg-line-strong" style={{ width, height }}>
      <i className="block h-full" style={{ width: pct + "%", background: color }} />
    </span>
  );
}

export function SectionHead({ title, meta, children }: { title: string; meta?: string; children?: ReactNode }) {
  return (
    <div className="flex h-[34px] flex-none items-center gap-2 border-b border-line bg-panel-2 px-3">
      <span className="text-[12px] font-semibold tracking-[0.03em] text-ink">{title}</span>
      {meta ? <span className="num text-[11px] text-faint">{meta}</span> : null}
      <span className="flex-1" />
      {children}
    </div>
  );
}