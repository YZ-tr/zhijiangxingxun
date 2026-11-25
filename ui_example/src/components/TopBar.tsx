type TopBarProps = {
  mission: string;
  onMissionChange: (value: string) => void;
  start: string;
  end: string;
  onStartChange: (value: string) => void;
  onEndChange: (value: string) => void;
  range: "48h" | "72h";
  onRangeChange: (value: "48h" | "72h") => void;
};

export function TopBar({ mission, onMissionChange, start, end, onStartChange, onEndChange, range, onRangeChange }: TopBarProps) {
  return (
    <header className="topbar">
      <div className="brand">
        <svg className="brand-mark" aria-hidden="true"><use href="#i-logo" /></svg>
        <div className="brand-copy">
          <div className="brand-title">卫星观测窗口规划工具</div>
          <div className="mission">
            <span className="mission-label">任务</span>
            <span
              className="mission-name"
              contentEditable
              suppressContentEditableWarning
              spellCheck={false}
              role="textbox"
              aria-label="当前任务名"
              onBlur={(event) => onMissionChange(event.currentTarget.textContent ?? "")}
            >
              {mission}
            </span>
          </div>
        </div>
      </div>

      <div className="timerange" role="group" aria-label="时间范围，UTC">
        <span className="tag">UTC</span>
        <input value={start} onChange={(event) => onStartChange(event.target.value)} aria-label="开始时间" />
        <span className="arrow">→</span>
        <input value={end} onChange={(event) => onEndChange(event.target.value)} aria-label="结束时间" />
        <div className="quick">
          <button type="button" aria-pressed={range === "48h"} onClick={() => onRangeChange("48h")}>48 h</button>
          <button type="button" aria-pressed={range === "72h"} onClick={() => onRangeChange("72h")}>72 h</button>
        </div>
      </div>

      <div className="actions">
        <button type="button" className="btn"><svg className="i" aria-hidden="true"><use href="#i-play" /></svg>开始计算</button>
        <button type="button" className="btn btn--primary"><svg className="i" aria-hidden="true"><use href="#i-route" /></svg>生成规划</button>
        <button type="button" className="btn"><svg className="i" aria-hidden="true"><use href="#i-download" /></svg>导出结果</button>
      </div>
    </header>
  );
}
