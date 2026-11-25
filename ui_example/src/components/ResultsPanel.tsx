import { useState } from "react";
import { plans, windows } from "../data/planner";

export function ResultsPanel() {
  const [selectedId, setSelectedId] = useState("014");
  const [scoreFilter, setScoreFilter] = useState("得分 > 80");
  const [scheduledOnly, setScheduledOnly] = useState(true);
  const [planIndex, setPlanIndex] = useState(0);

  const selected = windows.find((item) => item.id === selectedId) ?? windows[0];

  return (
    <aside className="results" aria-label="结果面板">
      <div className="res-head">
        <span className="res-title">观测窗口</span>
        <span className="spacer" />
        <button type="button" className="icon-btn" aria-label="导出窗口列表">
          <svg className="i" aria-hidden="true"><use href="#i-download" /></svg>
        </button>
      </div>

      <div className="res-stat">当前显示：<b>342</b> 个 / 总计：<b>1,245,000</b> 个窗口</div>

      <div className="filterbar">
        <div className="filter-input">
          <input
            value={scoreFilter}
            onChange={(event) => setScoreFilter(event.target.value)}
            aria-label="得分下限"
          />
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={scheduledOnly}
            onChange={(event) => setScheduledOnly(event.target.checked)}
          />
          仅看已排程
        </label>
        <button type="button" className="icon-btn filter-btn" aria-label="应用筛选">
          <svg className="i" aria-hidden="true"><use href="#i-filter" /></svg>
        </button>
      </div>

      <div className="table-wrap">
        <table className="wtable">
          <colgroup>
            <col style={{ width: 30 }} /><col style={{ width: 60 }} /><col style={{ width: 44 }} />
            <col style={{ width: 56 }} /><col style={{ width: 52 }} /><col style={{ width: 48 }} />
            <col style={{ width: 88 }} />
          </colgroup>
          <thead>
            <tr><th>#</th><th>卫星</th><th>地面站</th><th>开始</th><th>结束</th><th className="num">时长</th><th className="num">得分</th></tr>
          </thead>
          <tbody>
            {windows.map((item) => (
              <tr
                key={item.id}
                aria-selected={item.id === selectedId}
                onClick={() => setSelectedId(item.id)}
              >
                <td className="w-id">{item.id}</td>
                <td className="w-sat">{item.sat}</td>
                <td>{item.station}</td>
                <td className="w-time">{item.start}</td>
                <td className="w-time">{item.end}</td>
                <td className="w-dur">{item.duration}</td>
                <td className="w-score">
                  <span className="score">
                    <span className="score-track"><i style={{ width: `${item.score}%` }} /></span>
                    <b>{item.score.toFixed(1)}</b>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section className="detail" aria-label="选中窗口详情">
        <div className="detail-head">
          <span className="res-title">选中窗口</span>
          <span className="detail-id">W-{selected.id}</span>
          <span className="badge badge--muted">已排程</span>
          <span className="detail-score">{selected.score.toFixed(1)}</span>
        </div>
        <div className="detail-body">
          <div>
            <div className="detail-sub">约束满足情况</div>
            <div className="constraints" style={{ marginTop: 6 }}>
              <div className="constraint"><svg aria-hidden="true"><use href="#i-check" /></svg>可见性<span className="c-val">满足</span></div>
              <div className="constraint"><svg aria-hidden="true"><use href="#i-check" /></svg>最小仰角<span className="c-val">14.2° <em>≥10°</em></span></div>
              <div className="constraint"><svg aria-hidden="true"><use href="#i-check" /></svg>同时观测<span className="c-val">2 / 3</span></div>
              <div className="constraint"><svg aria-hidden="true"><use href="#i-check" /></svg>冲突检测<span className="c-val">无</span></div>
            </div>
          </div>
          <div>
            <div className="detail-sub">得分构成</div>
            <div className="compose" style={{ marginTop: 6 }}>
              <div className="comp-row"><span>覆盖时长</span><span className="comp-track"><i style={{ width: "92%" }} /></span><span className="comp-val">36.8</span></div>
              <div className="comp-row"><span>观测次数</span><span className="comp-track"><i style={{ width: "56%" }} /></span><span className="comp-val">22.4</span></div>
              <div className="comp-row"><span>目标优先级</span><span className="comp-track"><i style={{ width: "46.5%" }} /></span><span className="comp-val">18.6</span></div>
              <div className="comp-row"><span>仰角质量</span><span className="comp-track"><i style={{ width: "36.5%" }} /></span><span className="comp-val">14.6</span></div>
            </div>
          </div>
        </div>
        <div className="drawer-hint" aria-hidden="true">
          <span className="drawer-grip">‹</span>
          <span className="drawer-text">仰角曲线</span>
        </div>
      </section>

      <section className="plans" aria-label="候选方案对比">
        <div className="plans-head">
          <span className="res-title">候选方案对比</span>
          <span className="hint">按总分排序</span>
        </div>
        {plans.map((plan, index) => (
          <div
            key={plan.name}
            className="plan"
            role="radio"
            aria-checked={index === planIndex}
            tabIndex={0}
            onClick={() => setPlanIndex(index)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setPlanIndex(index);
              }
            }}
          >
            <span className="plan-radio" />
            <span><span className="plan-name">{plan.name}</span><span className="plan-meta">{plan.meta}</span></span>
            <span className="plan-score">{plan.score.toFixed(1)}</span>
          </div>
        ))}
      </section>
    </aside>
  );
}
