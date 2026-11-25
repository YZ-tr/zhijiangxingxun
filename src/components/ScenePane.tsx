import { useMemo } from "react";
import { Crosshair, Layers, Radar, Target } from "lucide-react";
import { useStore } from "../store/useStore";
import { buildWindowDetail } from "../data/detail";
import type { GroundStation } from "../types";

const VIEW_W = 620;
const VIEW_H = 380;
const CX = 310;
const CY = 190;
const R = 120;
const CENTER_LON = 100;

type Projected = GroundStation & { x: number; y: number; depth: number };

/** 正交投影：以 100°E 为视线中心，只保留朝向观察者的站点 */
function project(stations: GroundStation[]): Projected[] {
  return stations.map((station) => {
    const lat = (station.lat * Math.PI) / 180;
    const lon = ((station.lon - CENTER_LON) * Math.PI) / 180;
    return {
      ...station,
      x: CX + R * Math.cos(lat) * Math.sin(lon),
      y: CY - R * Math.sin(lat),
      depth: Math.cos(lat) * Math.cos(lon),
    };
  });
}

/** 标签沿地心 → 站点的径向偏出 11px，避免东亚密集站点的代号互相压字 */
function labelOffset(station: Projected): { dx: number; dy: number } {
  const dx = station.x - CX;
  const dy = station.y - CY;
  const length = Math.sqrt(dx * dx + dy * dy) || 1;
  return { dx: (dx / length) * 11, dy: (dy / length) * 11 };
}

function starField(): { x: number; y: number; r: number; o: number }[] {
  let seed = 90210;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const stars: { x: number; y: number; r: number; o: number }[] = [];
  for (let i = 0; i < 130; i += 1) {
    stars.push({
      x: Math.round(rand() * VIEW_W),
      y: Math.round(rand() * VIEW_H),
      r: rand() > 0.9 ? 1.1 : 0.6,
      o: 0.12 + rand() * 0.5,
    });
  }
  return stars;
}

/**
 * 3D 轨道场景占位。
 * 设计要点：组件只接收「单个目标」的轨道数据（这里用选中的观测窗口推导），
 * 不一次性加载全量卫星；未选中目标时只渲染地球与地面站。
 */
export function ScenePane({ className }: { className?: string }) {
  const stations = useStore((state) => state.stations);
  const layers = useStore((state) => state.layers);
  const setLayers = useStore((state) => state.setLayers);
  const selectedWindowId = useStore((state) => state.selectedWindowId);
  const windowsList = useStore((state) => state.windowsList);

  const selected = useMemo(
    () => (selectedWindowId ? windowsList.find((item) => item.id === selectedWindowId) ?? null : null),
    [selectedWindowId, windowsList],
  );
  const selectedDetail = useMemo(() => (selected ? buildWindowDetail(selected) : null), [selected]);

  const projected = useMemo(() => project(stations), [stations]);
  const stars = useMemo(() => starField(), []);
  const visibleStations = projected.filter((station) => station.depth > 0.06);
  // 地面站集中在东亚，代号容易叠字：按 x 排序后跳过与已画标签过近的站
  const labelled = new Set<string>();
  const placedAt: number[] = [];
  visibleStations
    .slice()
    .sort((a, b) => a.x - b.x)
    .forEach((station) => {
      const offset = labelOffset(station);
      const lx = station.x + offset.dx;
      if (placedAt.every((x) => Math.abs(x - lx) > 16)) {
        placedAt.push(lx);
        labelled.add(station.code);
      }
    });
  const highlighted = selected ? projected.find((station) => station.name === selected.station) ?? null : null;

  const orbitLoaded = Boolean(selected) && layers.orbit;

  return (
    <section className={"flex min-h-0 flex-col " + (className ?? "")} aria-label="3D 轨道场景">
      <div className="flex h-[36px] flex-none items-center gap-2 border-b border-line bg-panel px-3">
        <span className="text-[12px] font-semibold tracking-[0.03em]">3D 轨道场景</span>
        <span className="tag-badge" data-tone="warn">
          占位
        </span>
        <span className="num text-[11px] text-faint">CesiumJS · WGS-84 · ECEF</span>
        <span className="flex-1" />
        <span className="num text-[11px] text-faint">
          {stations.length} 个地面站 · {orbitLoaded ? "1 条轨道（按需）" : "0 条轨道已加载"}
        </span>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-[radial-gradient(ellipse_at_50%_42%,#0d1a23_0%,#080d12_56%,#05080b_100%)]">
        <svg
          className="h-full w-full"
          viewBox={"0 0 " + VIEW_W + " " + VIEW_H}
          preserveAspectRatio="xMidYMid meet"
          aria-hidden="true"
        >
          <defs>
            <radialGradient id="globe-fill" cx="34%" cy="28%" r="78%">
              <stop offset="0%" stopColor="#264a5c" />
              <stop offset="34%" stopColor="#17313e" />
              <stop offset="68%" stopColor="#0b1821" />
              <stop offset="100%" stopColor="#060b10" />
            </radialGradient>
            <radialGradient id="globe-night" cx="76%" cy="74%" r="66%">
              <stop offset="0%" stopColor="#000000" stopOpacity="0.62" />
              <stop offset="52%" stopColor="#000000" stopOpacity="0.26" />
              <stop offset="100%" stopColor="#000000" stopOpacity="0" />
            </radialGradient>
            <radialGradient id="globe-glow" cx="50%" cy="50%" r="50%">
              <stop offset="72%" stopColor="#4fa3c0" stopOpacity="0" />
              <stop offset="88%" stopColor="#4fa3c0" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#4fa3c0" stopOpacity="0" />
            </radialGradient>
            <clipPath id="globe-clip">
              <circle cx={CX} cy={CY} r={R - 1} />
            </clipPath>
            <filter id="soft-glow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="6" />
            </filter>
          </defs>

          {stars.map((star, index) => (
            <circle key={index} cx={star.x} cy={star.y} r={star.r} fill="#cfe3ee" opacity={star.o} />
          ))}

          <circle cx={CX} cy={CY} r={R + 26} fill="url(#globe-glow)" filter="url(#soft-glow)" />

          <g clipPath="url(#globe-clip)">
            <circle cx={CX} cy={CY} r={R} fill="url(#globe-fill)" />

            {[-75, -60, -45, -30, -15, 0, 15, 30, 45, 60, 75].map((latDeg) => {
              const lat = (latDeg * Math.PI) / 180;
              const half = R * Math.cos(lat);
              const y = CY - R * Math.sin(lat);
              return (
                <line
                  key={"lat" + latDeg}
                  x1={CX - half}
                  y1={y}
                  x2={CX + half}
                  y2={y}
                  stroke="#7ea6bd"
                  strokeOpacity={latDeg === 0 ? 0.2 : 0.11}
                  strokeWidth={0.7}
                />
              );
            })}

            {[-75, -50, -25, 0, 25, 50, 75].map((lonDeg) => {
              const rx = Math.abs(R * Math.sin((lonDeg * Math.PI) / 180));
              return (
                <ellipse
                  key={"lon" + lonDeg}
                  cx={CX}
                  cy={CY}
                  rx={Math.max(0.6, rx)}
                  ry={R}
                  fill="none"
                  stroke="#7ea6bd"
                  strokeOpacity={lonDeg === 0 ? 0.2 : 0.1}
                  strokeWidth={0.7}
                />
              );
            })}

            {layers.subpoint ? (
              <g>
                <path
                  d={
                    "M " +
                    (CX - R * 0.92) +
                    " " +
                    (CY + 34) +
                    " C " +
                    (CX - 40) +
                    " " +
                    (CY + 4) +
                    ", " +
                    (CX + 20) +
                    " " +
                    (CY + 62) +
                    ", " +
                    (CX + R * 0.9) +
                    " " +
                    (CY + 6)
                  }
                  fill="none"
                  stroke="#67b9d5"
                  strokeOpacity="0.55"
                  strokeWidth="1"
                  strokeDasharray="3 4"
                />
                {[0.18, 0.38, 0.58, 0.78].map((ratio) => (
                  <circle
                    key={"sp" + ratio}
                    cx={CX - R * 0.92 + ratio * R * 1.82}
                    cy={CY + 42 - Math.sin(ratio * Math.PI) * 52}
                    r="1.6"
                    fill="#67b9d5"
                    opacity="0.8"
                  />
                ))}
              </g>
            ) : null}

            <circle cx={CX} cy={CY} r={R} fill="url(#globe-night)" />
            <circle cx={CX} cy={CY} r={R - 1.5} fill="none" stroke="#04080b" strokeOpacity="0.85" strokeWidth="3" />
          </g>

          <circle cx={CX} cy={CY} r={R} fill="none" stroke="#67b9d5" strokeOpacity="0.32" strokeWidth="1" />
          <path
            d={"M " + (CX - 86) + " " + (CY - 78) + " A " + R + " " + R + " 0 0 1 " + (CX + 34) + " " + (CY - 114)}
            fill="none"
            stroke="#bfe3f1"
            strokeOpacity="0.35"
            strokeWidth="1.2"
            strokeLinecap="round"
          />

          {layers.orbit ? (
            <g transform={"rotate(-19 " + CX + " " + CY + ")"}>
              <ellipse
                cx={CX}
                cy={CY}
                rx={188}
                ry={62}
                fill="none"
                stroke={orbitLoaded ? "#c8a45c" : "#5c6b76"}
                strokeOpacity={orbitLoaded ? 0.75 : 0.32}
                strokeWidth="1"
                strokeDasharray="4 5"
              />
              <circle cx={CX + 188 * Math.cos(-0.35)} cy={CY + 62 * Math.sin(-0.35)} r="7" fill="#c8a45c" opacity="0.16" />
              <circle
                cx={CX + 188 * Math.cos(-0.35)}
                cy={CY + 62 * Math.sin(-0.35)}
                r="2.8"
                fill={orbitLoaded ? "#e8c887" : "#7e8b98"}
                stroke="#041419"
                strokeWidth="0.6"
              />
            </g>
          ) : null}

          {visibleStations.map((station) => {
            const isHot = highlighted ? highlighted.code === station.code : false;
            return (
              <g key={station.id}>
                {isHot ? (
                  <>
                    <circle cx={station.x} cy={station.y} r="9" fill="none" stroke={station.color} strokeOpacity="0.7" strokeWidth="1" />
                    <circle cx={station.x} cy={station.y} r="14" fill="none" stroke={station.color} strokeOpacity="0.25" strokeWidth="1" />
                  </>
                ) : null}
                <circle cx={station.x} cy={station.y} r="5" fill={station.color} opacity="0.16" />
                <circle cx={station.x} cy={station.y} r={isHot ? 2.6 : 2.2} fill={station.color} stroke="#041419" strokeWidth="0.6" />
                {labelled.has(station.code) ? (
                <text
                  x={station.x + labelOffset(station).dx}
                  y={station.y + labelOffset(station).dy + 3}
                  textAnchor={labelOffset(station).dx >= 0 ? "start" : "end"}
                  fontSize="7.5"
                  fontFamily="var(--font-mono)"
                  fill={isHot ? "#dce4eb" : "#8b98a4"}
                  letterSpacing="0.04em"
                >
                  {station.code}
                </text>
                ) : null}
              </g>
            );
          })}

          {orbitLoaded && selected ? (
            <g>
              <text
                x={CX + 148}
                y={CY - 58}
                fontSize="8.5"
                fontFamily="var(--font-mono)"
                fill="#c8a45c"
                opacity="0.9"
              >
                {selected.satellite}
              </text>
              <text x={CX + 148} y={CY - 48} fontSize="7.5" fontFamily="var(--font-mono)" fill="#7e8b98">
                {"MAX EL " + (selectedDetail ? selectedDetail.maxElevDeg.toFixed(1) : "--") + "°"}
              </text>
            </g>
          ) : null}

        </svg>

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
        </div>

        <div className="absolute right-6 top-3 flex items-center gap-2">
          <span className="num rounded-tool border border-line bg-[#0b1218]/85 px-1.5 py-[3px] text-[11px] text-faint">
            相机 自由视角 · 高度 12,742 km
          </span>
        </div>

        <div className="absolute bottom-3 left-6 flex items-center gap-2 rounded-tool border border-line bg-[#0b1218]/85 px-2 py-1">
          <span className="h-[5px] w-[5px] flex-none rounded-full" style={{ background: orbitLoaded ? "var(--color-accent)" : "var(--color-faint)" }} />
          <span className="text-[11px] text-ink-2">
            {orbitLoaded && selected
              ? "按需轨道：" + selected.satellite + " · " + selected.station + " · 仰角峰值 " + (selectedDetail ? selectedDetail.maxElevDeg.toFixed(1) : "--") + "°"
              : "仅地球 + " + stations.length + " 个地面站（选中窗口后按需加载单目标轨道）"}
          </span>
        </div>

        <div className="absolute bottom-3 right-6 hidden items-center gap-2 min-[1280px]:flex">
          <span className="num rounded-tool border border-line bg-[#0b1218]/85 px-1.5 py-[3px] text-[11px] text-faint">
            {highlighted
              ? "LAT " + highlighted.lat.toFixed(2) + "°N · LON " + highlighted.lon.toFixed(2) + "°E · ALT " + highlighted.altM + " m"
              : "WGS-84 · ECEF · 视场 " + stations.length + " 目标站"}
          </span>
        </div>

        {!orbitLoaded ? (
          <div className="pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 translate-y-[86px] flex-col items-center gap-1 text-center">
            <span className="flex items-center gap-1.5 text-[11px] text-ink-2">
              <Radar size={12} className="text-muted" />
              CesiumJS 场景占位
            </span>
            <span className="max-w-[300px] text-[11px] leading-relaxed text-faint">
              接入后在此渲染 3D 地球、地面站可见性锥；轨道只在选中目标时按需传入。
            </span>
            <span className="num mt-1 flex items-center gap-1 text-[11px] text-faint">
              <Crosshair size={10} />
              SCENE / 0 OBJECTS LOADED
            </span>
          </div>
        ) : null}
      </div>
    </section>
  );
}