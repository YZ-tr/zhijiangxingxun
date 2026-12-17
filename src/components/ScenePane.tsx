import { Cloud, Crosshair, Layers, Maximize2, Target } from "lucide-react";
import { useStore } from "../store/useStore";
import { CesiumViewer } from "./CesiumViewer";

/**
 * 中间上半部分：3D 场景。
 * CesiumJS 完全离线（随包 world.jpg 贴图 + EllipsoidTerrain），默认只有地球与地面站；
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
  // 惯性系把地球冻结在这个时刻的地固系上：优先用选中窗口的开始时刻，
  // 这样观测那一刻星-站几何与真实地固系完全一致，只有轨道两端会随恒星时"扫动"。
  const referenceTime = selectedWindow?.startTime ?? task?.startUtc ?? null;
  const frameLabel = sceneFrame === "eci" ? "惯性系（地球冻结）" : "ECEF 地固系";

  return (
    <section className={"flex min-h-0 flex-col " + (className ?? "")} aria-label="3D 轨道场景">
      <div className="flex h-[36px] flex-none items-center gap-2 border-b border-line bg-panel px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">3D 轨道场景</span>
        <span className="tag-badge" data-tone={environment.tauri ? "ok" : "warn"}>
          CesiumJS 离线
        </span>
        <span className="num text-[11px] text-faint">WGS-84 · {frameLabel} · 离线贴图 · 云层：ERA5站点</span>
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
          <button
            type="button"
            title="环境包 ERA5 站点云量：按当前小时显示 10 站云量圆斑；无数据时退回占位贴图"
            className={
              "inline-flex h-[26px] items-center gap-1.5 rounded-tool border px-2 text-[11px] transition-colors " +
              (layers.clouds
                ? "border-primary bg-primary-dim text-primary-hi"
                : "border-line-strong bg-[#0e151b] text-muted hover:border-muted hover:text-ink")
            }
            aria-pressed={layers.clouds}
            onClick={() => setLayers({ clouds: !layers.clouds })}
          >
            <Cloud size={12} />
            云层
          </button>
          {layers.clouds ? (
            <label className="flex h-[26px] items-center gap-1 rounded-tool border border-line-strong bg-[#0e151b] px-1.5" title="云层透明度">
              <input
                type="range"
                min={0.1}
                max={0.9}
                step={0.05}
                value={layers.cloudOpacity}
                onChange={(event) => setLayers({ cloudOpacity: Number(event.target.value) })}
                className="h-[3px] w-[58px] accent-[var(--color-primary)]"
                aria-label="云层透明度"
              />
              <span className="num text-[10px] text-faint">{Math.round(layers.cloudOpacity * 100)}%</span>
            </label>
          ) : null}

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
          <button
            type="button"
            title="全适应：地球、卫星、地面站一起回到视野（快捷键 F / Home，或双击空白）"
            className="inline-flex h-[26px] items-center gap-1.5 rounded-tool border border-line-strong bg-[#0e151b] px-2 text-[11px] text-muted transition-colors hover:border-muted hover:text-ink"
            onClick={() => window.dispatchEvent(new CustomEvent("scene-fit-all"))}
          >
            <Maximize2 size={12} />
            全适应
          </button>
        </div>

        <div className="absolute right-6 top-3 flex items-center gap-2">
          <span className="num rounded-tool border border-line bg-[#0b1218]/85 px-1.5 py-[3px] text-[11px] text-faint">
            相机 自由视角 · F/Home/双击空白 全适应
          </span>
        </div>

        {/* 底部两枚状态条放在同一行里：窄窗口（最小 1180 且抽屉展开时场景只有 ~460 px）下
            左右各自绝对定位会互相压住文字，这里改成 flex 两端对齐，左侧超长自动省略。 */}
        <div className="absolute inset-x-6 bottom-3 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 rounded-tool border border-line bg-[#0b1218]/85 px-2 py-1">
            <span
              className="h-[5px] w-[5px] flex-none rounded-full"
              style={{ background: orbitLoaded ? "var(--color-accent)" : "var(--color-faint)" }}
            />
            <span className="truncate text-[11px] text-ink-2">
              {selectedWindow
                ? "按需轨道：" + selectedWindow.satellite + " · " + selectedWindow.station + " · 得分 " + selectedWindow.score.toFixed(1)
                : "仅地球 + " + stations.length + " 个地面站（选中窗口后按需加载单目标轨道）"}
              {sceneFrame === "eci" ? " · 惯性系视角：地球冻结在观测时刻" : ""}
            </span>
          </div>
          <span className="num flex-none rounded-tool border border-line bg-[#0b1218]/85 px-1.5 py-[3px] text-[11px] text-faint">
            {selectedWindow
              ? "窗口 " + selectedWindow.id + " · " + selectedWindow.startTime.slice(11, 16) + " UTC"
              : "WGS-84 · " + (sceneFrame === "eci" ? "INERTIAL" : "ECEF") + " · 视场 " + stations.length + " 目标站"}
          </span>
        </div>

        {/* 空场景提示：一旦载入了地面站/轨道，屏幕中央已经有站名标签，再叠这段文字就是文字压文字。 */}
        {!orbitLoaded && stations.length === 0 ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-[46px] top-0 flex flex-col items-center justify-center gap-1 px-6 text-center">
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