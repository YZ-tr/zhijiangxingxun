import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";

type Bar = { kind: "s" | "c" | "p"; l: number; w: number; d: string };
type Row = { idx: string; name: string; bars: Bar[] };

/** 启动页下方的时间表条：只做示意，行/条都是静态装饰 */
const ROWS: Row[] = [
  { idx: "01", name: "STA-01", bars: [{ kind: "s", l: 6, w: 11, d: "0.7s" }, { kind: "c", l: 21, w: 8, d: "1.05s" }, { kind: "s", l: 47, w: 10, d: "1.35s" }] },
  { idx: "02", name: "STA-02", bars: [{ kind: "s", l: 11, w: 12, d: "0.8s" }, { kind: "c", l: 36, w: 7, d: "1.15s" }, { kind: "s", l: 57, w: 14, d: "1.45s" }] },
  { idx: "03", name: "STA-03", bars: [{ kind: "c", l: 17, w: 8, d: "1.1s" }, { kind: "p", l: 32, w: 15, d: "0.9s" }, { kind: "s", l: 64, w: 13, d: "1.55s" }] },
  { idx: "04", name: "STA-04", bars: [{ kind: "s", l: 3, w: 10, d: "0.75s" }, { kind: "c", l: 29, w: 6, d: "1.2s" }, { kind: "s", l: 51, w: 12, d: "1.4s" }] },
  { idx: "05", name: "STA-05", bars: [{ kind: "s", l: 19, w: 14, d: "0.95s" }, { kind: "c", l: 43, w: 6, d: "1.25s" }, { kind: "p", l: 69, w: 13, d: "1.6s" }] },
  { idx: "06", name: "STA-06", bars: [{ kind: "c", l: 9, w: 10, d: "1.3s" }, { kind: "s", l: 25, w: 14, d: "1s" }, { kind: "s", l: 59, w: 15, d: "1.5s" }] },
];

const DAYS = ["07-31", "08-01", "08-02", "08-03", "08-04", "08-05", "08-06"];

/**
 * 启动页：打开软件先看到的一屏（时间表版）。
 * 点「进入使用」或按 Enter / 空格 / Esc 进入任务中心；淡出后卸载，不阻塞下面的数据加载。
 */
export function SplashScreen({ onEnter }: { onEnter: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const doneRef = useRef(false);

  const enter = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    setLeaving(true);
    window.setTimeout(onEnter, 300);
  }, [onEnter]);

  useEffect(() => {
    buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " " || event.key === "Escape") {
        event.preventDefault();
        enter();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enter]);

  return (
    <section className="sp" data-leaving={leaving} aria-label="启动页">
      <div className="sp-grid" aria-hidden="true" />
      <div className="sp-stars" aria-hidden="true" />
      <div className="sp-frame" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </div>
      <div className="sp-edge" aria-hidden="true">
        T+00:03 · SOLVER READY
      </div>

      <header className="sp-top">
        <div className="sp-brand">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3.2" />
            <ellipse cx="12" cy="12" rx="9.5" ry="4.2" transform="rotate(-28 12 12)" />
            <circle cx="19.6" cy="7.4" r="1.5" fill="var(--color-accent)" stroke="none" />
          </svg>
          <span className="sp-brand-cn">卫星观测窗口规划工具</span>
          <span className="sp-brand-en">SATELLITE OBSERVATION PLANNER</span>
        </div>
        <div className="sp-top-right">
          <span className="sp-sys">BOOT SEQUENCE 04 / 06</span>
        </div>
      </header>

      <main className="sp-stage">
        <section className="sp-hero">
          <div className="sp-copy">
            <p className="sp-eyebrow">2026-07-31 → 08-06 · 观测时域 7 天</p>
            <h1 className="sp-h1">卫星观测窗口规划</h1>
            <p className="sp-lede">把七天的星历，排成一张可执行的观测时间表。</p>
            <p className="sp-meta">
              TLE 10,000<span className="sp-sep">/</span>地面站 10<span className="sp-sep">/</span>高优先目标 2,024
            </p>
            <button
              ref={buttonRef}
              type="button"
              className="sp-enter btn"
              data-variant="primary"
              onClick={enter}
            >
              进入使用
              <ArrowRight size={14} />
            </button>
          </div>

          <div className="sp-readout">
            <div className="sp-num">10,000</div>
            <div className="sp-unit">颗目标在册</div>
            <div className="sp-alt">10 座地面站 · 3 种排程策略</div>
          </div>
        </section>

        <section className="sp-tl" aria-hidden="true">
          <div className="sp-tl-head">
            <span className="sp-label">
              地面站<span className="sp-label-en"> / STN</span>
            </span>
            <div className="sp-tl-times">
              {DAYS.map((day) => (
                <span key={day}>{day}</span>
              ))}
            </div>
          </div>

          <div className="sp-tl-body">
            <div className="sp-tl-grid">
              {DAYS.map((day) => (
                <i key={day} />
              ))}
              <i key="end" />
            </div>

            {ROWS.map((row) => (
              <div className="sp-tl-row" key={row.idx}>
                <span className="sp-idx">{row.idx}</span>
                <span className="sp-st">{row.name}</span>
                <div className="sp-track">
                  {row.bars.map((bar, index) => (
                    <i
                      key={index}
                      className={"sp-bar sp-bar-" + bar.kind}
                      style={{ "--l": bar.l, "--w": bar.w, "--d": bar.d } as React.CSSProperties}
                    />
                  ))}
                </div>
              </div>
            ))}

            <div className="sp-playhead" />
          </div>

          <div className="sp-tl-foot">
            <div className="sp-legend">
              <span>
                <i className="sp-lg-s" />
                已排程
              </span>
              <span>
                <i className="sp-lg-c" />
                候选窗口
              </span>
              <span>
                <i className="sp-lg-p" />
                高优先
              </span>
            </div>
            <span className="sp-tl-note">示意 · 进入任务后生成真实时间表</span>
          </div>
        </section>
      </main>

      <footer className="sp-foot">
        <span>百度伐谋杯 · 开运联合赛题</span>
        <span className="sp-mid">TLE → 可见窗口 → 均衡排程</span>
        <span>离线运行 · 正在进入任务中心</span>
      </footer>
    </section>
  );
}
