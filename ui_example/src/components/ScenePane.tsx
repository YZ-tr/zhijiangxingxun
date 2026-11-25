import { useState } from "react";

const layers = [
  { id: "orbit", label: "轨道", icon: "i-layers" },
  { id: "subpoint", label: "星下点", icon: "i-target" },
  { id: "cone", label: "可见性锥", icon: "i-cone" },
] as const;

export function ScenePane() {
  const [active, setActive] = useState<Record<string, boolean>>({ orbit: true, subpoint: false, cone: false });

  const toggle = (id: string) => setActive((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <section className="pane" aria-label="3D 轨道场景">
      <div className="pane-head">
        <span className="pane-title">3D 轨道场景</span>
        <span className="badge">占位</span>
        <span className="pane-meta">CesiumJS · WGS-84 · ECEF</span>
        <span className="spacer" />
        <span className="pane-meta">相机 自由视角 · 高度 12,742 km</span>
      </div>
      <div className="scene-body">
        <div className="scene-grid" aria-hidden="true" />
        <span className="corner corner--tl" aria-hidden="true" />
        <span className="corner corner--tr" aria-hidden="true" />
        <span className="corner corner--bl" aria-hidden="true" />
        <span className="corner corner--br" aria-hidden="true" />

        {layers.map((layer, index) => (
          <div
            key={layer.id}
            className={"scene-ctl " + ["scene-ctl--tl", "scene-ctl--tr", "scene-ctl--bl"][index]}
          >
            <button
              type="button"
              className="layer-btn"
              aria-pressed={active[layer.id]}
              onClick={() => toggle(layer.id)}
            >
              <svg className="i" aria-hidden="true"><use href={"#" + layer.icon} /></svg>
              {layer.label}
            </button>
          </div>
        ))}

        <div className="scene-ctl scene-ctl--br">
          <span className="readout">LAT 18.30°N · LON 109.53°E · ALT 12,742 km</span>
        </div>

        <div className="scene-center">
          <svg className="scene-icon" aria-hidden="true"><use href="#i-target" /></svg>
          <div className="scene-title">CesiumJS 场景占位</div>
          <div className="scene-sub">接入后将在此渲染 3D 地球、卫星轨道、星下点轨迹与地面站可见性锥。</div>
          <div className="scene-code">SCENE / PLACEHOLDER · 0 OBJECTS LOADED</div>
        </div>
      </div>
    </section>
  );
}
