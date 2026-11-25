export function StatusBar() {
  return (
    <footer className="statusbar">
      <div className="progress">
        <span className="progress-text">求解中 · 迭代 <b>136</b> / 200</span>
        <div className="progress-track" role="progressbar" aria-valuenow={68} aria-valuemin={0} aria-valuemax={100} aria-label="计算进度">
          <i style={{ width: "68%" }} />
        </div>
        <span className="progress-pct">68%</span>
        <span className="progress-iter">已用 00:02:41</span>
      </div>

      <div className="converge" aria-label="迭代收敛曲线占位">
        迭代收敛曲线占位 <span className="mono">CONVERGENCE / PLACEHOLDER</span>
      </div>

      <span className="alert-chip">⚠ 3 条数据告警</span>

      <div className="status-right">
        <span className="status-item"><span className="dot" />求解器在线</span>
        <button type="button" className="log-btn">
          <svg className="i" aria-hidden="true"><use href="#i-log" /></svg>日志<span className="count">3</span>
        </button>
      </div>
    </footer>
  );
}
