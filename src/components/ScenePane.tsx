import { Crosshair, Layers, Target } from "lucide-react";
import { useStore } from "../store/useStore";
import { CesiumViewer } from "./CesiumViewer";

/**
 * 中间上半部分：3D 场景。
 * CesiumJS 完全离线（baseLayer: false + EllipsoidTerrain），默认只有地球与地面站；
 * 选中窗口后才向后端拉这一颗星的轨迹。
 */
export function ScenePane({ className }: { className?: string }) {
  const stations = useStore((state) => state.stations);
  const layers = useStore((state) => state.layers);
  const setLayers = useStore((state) => state.setLayers);
  const selectedWindow = useStore((state) => state.selectedWindow);
  const environment = useStore((state) => state.environment);
  const sceneFrame = useStore((state) => state.sceneFrame);
  const timeCursorMs = useStore((state) => state.timeCursorMs);
  const setSceneFrame = useStore((state) => state.setSceneFrame);
  const task = useStore((state) => state.currentTask);

  const orbitLoaded = Boolean(selectedWindow);
  // 惯性系以任务起始时刻的恒星时为基准（没有任务就退回当前时间）
  const referenceTime = task?.startUtc ?? selectedWindow?.startTime ?? null;
  const frameLabel = sceneFrame === "eci" ? "TEME 惯性系" : "ECEF 地固系";

  return (
    <section className={"flex min-h-0 flex-col " + (className ?? "")} aria-label="3D 轨道场景">
      <div className="flex h-[36px] flex-none items-center gap-2 border-b border-line bg-panel px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">3D 轨道场景</span>
        <span className="tag-badge" data-tone={environment.tauri ? "ok" : "warn"}>
          CesiumJS 离线
        </span>
        <span className="num text-[11px] text-faint">WGS-84 · {frameLabel} · 无在线底图</span>
        <span className="flex-1" />
        <span className="num text-[11px] text-faint">
          {stations.length} 个地面站 · {orbitLoaded ? "1 条轨道（按需）" : "0 条轨道已加载"}
        </span>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-[#05080b]">
        <CesiumViewer
          stations={stations}
          selectedWindow={selectedWindow}
          layers={layers}
          frame={sceneFrame}
          referenceTime={referenceTime}
          cursorMs={timeCursorMs}
        />

        <span className="pointer-events-none absolute left-3 top-3 h-[16px] w-[16px] border-l border-t border-line-strong" />
        <span className="pointer-events-none absolute right-3 top-3 h-[16px] w-[16px] border-r border-t border-line-strong" />
        <span className="pointer-events-none absolute bottom-3 left-3 h-[16px] w-[16px] border-b border-l border-line-strong" />
        <span className="pointer-events-none absolute bottom-3 right-3 h-[16px] w-[16px] border-b border-r border-line-strong" />

        <div className="absolute left-6 top-3 flex items-center gap-1.5">
          <button
            type="button"
            className={
              "inline-flex h-[26px] items-center gap-1.5 rounded-tool border px-2 text-[11px] transition-colors " +
              (layers.orbit
                ? "border-primary bg-primary-dim text-primary-hi"
                : "border-line-strong bg-[#0e151b] text-muted hover:border-muted hover:text-ink")
            }
            aria-pressed={layers.orbit}
            onClick={() => setLayers({ orbit: !layers.orbit })}
          >
            <Layers size={12} />
            轨道
          </button>
          <button
            type="button"
            className={
              "inline-flex h-[26px] items-center gap-1.5 rounded-tool border px-2 text-[11px] transition-colors " +
              (layers.subpoint
                ? "border-primary bg-primary-dim text-primary-hi"
                : "border-line-strong bg-[#0e151b] text-muted hover:border-muted hover:text-ink")
            }
            aria-pressed={layers.subpoint}
            onClick={() => setLayers({ subpoint: !layers.subpoint })}
          >
            <Target size={12} />
            星下点
          </button>

          <span className="mx-1 h-[16px] w-px bg-line-strong" />

          <div className="flex items-center overflow-hidden rounded-tool border border-line-strong" role="group" aria-label="坐标系">
            {([
              { id: "ecef", label: "地固系", title: "随着地球自转：地面站静止，卫星轨迹随地球转动" },
              { id: "eci", label: "惯性系", title: "以地心为原点、任务起始时刻的恒星时为参考：地球自转，轨道保持不动" },
            ] as const).map((option) => (
              <button
                key={option.id}
                type="button"
                title={option.title}
                aria-pressed={sceneFrame === option.id}
                onClick={() => setSceneFrame(option.id)}
                className={
                  "h-[26px] px-2 text-[11px] transition-colors " +
                  (sceneFrame === option.id
                    ? "bg-primary-dim text-primary-hi"
                    : "bg-[#0e151b] text-muted hover:text-ink")
                }
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="absolute right-6 top-3 flex items-center gap-2">
          <span className="num rounded-tool border border-line bg-[#0b1218]/85 px-1.5 py-[3px] text-[11px] text-faint">
            相机 自由视角 · 离线底图
          </span>
        </div>

        <div className="absolute bottom-3 left-6 flex max-w-[60%] items-center gap-2 rounded-tool border border-line bg-[#0b1218]/85 px-2 py-1">
          <span
            className="h-[5px] w-[5px] flex-none rounded-full"
            style={{ background: orbitLoaded ? "var(--color-accent)" : "var(--color-faint)" }}
          />
          <span className="truncate text-[11px] text-ink-2">
            {selectedWindow
              ? "按需轨道：" + selectedWindow.satellite + " · " + selectedWindow.station + " · 得分 " + selectedWindow.score.toFixed(1)
              : "仅地球 + " + stations.length + " 个地面站（选中窗口后按需加载单目标轨道）"}
            {sceneFrame === "eci" ? " · 惯性系视角：地球按恒星时自转" : ""}
          </span>
        </div>

        <div className="absolute bottom-3 right-6 flex items-center gap-2">
          <span className="num rounded-tool border border-line bg-[#0b1218]/85 px-1.5 py-[3px] text-[11px] text-faint">
            {selectedWindow
              ? "窗口 " + selectedWindow.id + " · " + selectedWindow.startTime.slice(11, 16) + " UTC"
              : "WGS-84 · " + (sceneFrame === "eci" ? "TEME" : "ECEF") + " · 视场 " + stations.length + " 目标站"}
          </span>
        </div>

        {!orbitLoaded ? (
          <div className="pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 translate-y-[92px] flex-col items-center gap-1 text-center">
            <span className="flex items-center gap-1.5 text-[11px] text-ink-2">
              <Crosshair size={12} className="text-muted" />
              离线地球 + 地面站
            </span>
            <span className="max-w-[320px] text-[11px] leading-relaxed text-faint">
              在右侧列表点选一条观测窗口，场景会飞到该卫星并画轨道、星下点与地面站波束。
            </span>
          </div>
        ) : null}
      </div>
    </section>
  );
}