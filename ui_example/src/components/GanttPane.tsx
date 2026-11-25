import { stationRows, ticks } from "../data/planner";

export function GanttPane() {
  return (
    <section className="pane" aria-label="地面站资源占用甘特图">
      <div className="pane-head">
        <span className="pane-title">地面站资源占用甘特图</span>
        <span className="badge">占位</span>
        <span className="pane-meta">2026-11-25 · 第 1 / 2 天</span>
        <span className="spacer" />
        <span className="pane-meta">10 个地面站 · 342 项占用</span>
        <div className="legend" aria-label="图例" style={{ marginLeft: 8 }}>
          <span><i style={{ background: "var(--bar-1)" }} />占用</span>
          <span><i style={{ background: "var(--bar-4)" }} />高密度</span>
        </div>
      </div>
      <div className="gantt-body">
        <div className="gantt-inner gantt-inner--dense">
          <div className="gantt-ruler">
            <div className="ruler-label">地面站 / 时段</div>
            <div className="ruler">
              {ticks.map((hour, index) => (
                <span className="tick" key={hour} style={{ left: `${(index / 12) * 100}%` }}>
                  <span>{String(hour).padStart(2, "0")}</span>
                </span>
              ))}
            </div>
          </div>

          <div className="grow">
            <div className="grow-label grow-label--group">地面站</div>
            <div className="track track--group" />
          </div>

          {stationRows.map((row, rowIndex) => (
            <div className="grow" key={row.name}>
              <div className="grow-label">
                <span className="dot" style={{ background: row.dot }} />
                {row.name}
              </div>
              <div className="track">
                {row.bars.map((bar, index) => (
                  <span
                    className={"bar " + bar.cls}
                    key={index}
                    style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                  />
                ))}
                {rowIndex === 0 && (
                  <span className="playhead" style={{ left: "27.92%" }}><span>06:42</span></span>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
