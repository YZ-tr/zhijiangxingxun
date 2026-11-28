/**
 * 浏览器预览兜底 —— 只在没有 Tauri（直接 pnpm dev 打开页面）时使用。
 *
 * 桌面端的数据路径永远是：Python 写 SQLite -> Rust 只读分页 -> invoke 到前端，
 * 这里只是为了在没有 WebView2 / IPC 的环境里仍能看界面与交互。
 */
import type { GanttRow, OccupancyCell, SatelliteTrack, StationRow, WindowData, WindowFilters, WindowPage } from "../types";
import { EPOCH_UTC, STATION_SEED, hashString, mulberry32 } from "../data/mock";

const PREVIEW_TOTAL = 600000;
const PREVIEW_DELAY_MS = 400;
const HORIZON_HOURS = 48;

const SATELLITE_POOL: string[] = (() => {
  const prefixes = ["SAT", "STRLK", "JILIN", "YAOGAN", "GAOFEN", "SENTINEL", "ZY-3", "HXMT"];
  const pool: string[] = [];
  for (let index = 0; index < 240; index += 1) {
    pool.push(prefixes[index % prefixes.length] + "-" + (1000 + ((index * 37) % 900)));
  }
  return pool;
})();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 真实数据的得分区间是 0.6–5.0（points 1–5 × 计分系数），预览也按这个口径 */
const MAX_SCORE = 5;

function estimateTotal(filters: WindowFilters): number {
  let total = PREVIEW_TOTAL;
  if (typeof filters.minScore === "number" && Number.isFinite(filters.minScore)) {
    const minimum = Math.max(0, Math.min(MAX_SCORE, filters.minScore));
    const ratio = Math.min(1, (MAX_SCORE - minimum) / 4.2);
    total = Math.round(total * Math.max(0.02, ratio));
  }
  if (filters.onlyScheduled) total = Math.round(total * 0.62);
  return total;
}

export async function previewWindowPage(page: number, pageSize: number, filters: WindowFilters): Promise<WindowPage> {
  await delay(PREVIEW_DELAY_MS);
  const total = estimateTotal(filters);
  const minScore = typeof filters.minScore === "number" ? filters.minScore : 0.6;
  const data: WindowData[] = [];
  for (let offset = 0; offset < pageSize; offset += 1) {
    const index = page * pageSize + offset;
    if (index >= total) break;
    const rand = mulberry32(hashString("preview-" + index));
    const duration = 120 + Math.floor(rand() * 121);
    const startMs = EPOCH_UTC + Math.floor(rand() * (HORIZON_HOURS * 3600 * 1000 - duration * 1000));
    const progress = total <= 1 ? 0 : index / total;
    const decay = Math.pow(1 - progress, 1.4);
    const points = 1 + Math.floor(rand() * 5);
    const fraction = 0.6 + 0.4 * Math.min(1, Math.max(0, (duration - 120) / 120));
    const raw = Math.round(points * fraction * (0.86 + 0.14 * decay) * 10) / 10;
    const score = Math.max(minScore, Math.min(MAX_SCORE, raw));
    data.push({
      id: "W-" + String(index + 1).padStart(6, "0"),
      satId: String(10000 + index),
      satellite: SATELLITE_POOL[(index * 37) % SATELLITE_POOL.length],
      station: STATION_SEED[(index * 7) % STATION_SEED.length].name,
      startTime: new Date(startMs).toISOString(),
      duration,
      score,
    });
  }
  return { data, total, maxScore: MAX_SCORE };
}

export async function previewOccupancy(): Promise<OccupancyCell[]> {
  await delay(PREVIEW_DELAY_MS);
  const cells: OccupancyCell[] = [];
  for (const station of STATION_SEED) {
    for (let hour = 0; hour < HORIZON_HOURS; hour += 1) {
      const rand = mulberry32(hashString(station.name) + hour * 2654435761);
      cells.push({
        station: station.name,
        hourStart: new Date(EPOCH_UTC + hour * 3600 * 1000).toISOString(),
        count: Math.round(400 + rand() * 1200),
        conflicts: rand() > 0.9 ? 1 : 0,
      });
    }
  }
  return cells;
}

/** 甘特图演示数据：10 个站 × 1500 条已排程窗口（按开始时间排序） */
export async function previewGanttRows(): Promise<GanttRow[]> {
  await delay(PREVIEW_DELAY_MS);
  const rand = mulberry32(20260801);
  const rows: GanttRow[] = [];
  for (let index = 0; index < 1500; index += 1) {
    const station = STATION_SEED[index % STATION_SEED.length].name;
    const startMs = EPOCH_UTC + Math.floor(rand() * HORIZON_HOURS * 3600 * 1000);
    rows.push({
      id: index + 1,
      station,
      satellite: SATELLITE_POOL[(index * 13) % SATELLITE_POOL.length],
      satId: String(10000 + index),
      startTime: new Date(startMs).toISOString(),
      duration: 120 + Math.floor(rand() * 121),
      score: Math.round((0.6 + rand() * 4.4) * 10) / 10,
    });
  }
  rows.sort((left, right) => left.startTime.localeCompare(right.startTime));
  return rows;
}

function gmstRadians(epochMs: number): number {
  const julianDay = epochMs / 86400000 + 2440587.5;
  const centuries = (julianDay - 2451545.0) / 36525.0;
  const degrees =
    280.46061837 +
    360.98564736629 * (julianDay - 2451545.0) +
    0.000387933 * centuries * centuries -
    (centuries * centuries * centuries) / 38710000.0;
  return (((((degrees % 360) + 360) % 360) * Math.PI) / 180);
}

/** 单星轨迹演示数据：一条合理的低轨弧段 */
export function previewTrack(name: string, startIso: string, endIso: string): Promise<SatelliteTrack> {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  const span = Math.max(60_000, end - start);
  const phase = (hashString(name) % 628) / 100;
  const baseLon = ((hashString(name + "lon") % 3600) / 10) - 180;
  const count = 90;
  const points = [];
  for (let index = 0; index < count; index += 1) {
    const ratio = index / (count - 1);
    const lat = 51.6 * Math.sin(ratio * Math.PI * 3 + phase);
    const rawLon = baseLon + ratio * 540 + phase * 10;
    const lon = ((((rawLon + 180) % 360) + 360) % 360) - 180;
    const altKm = 540 + 20 * Math.sin(ratio * 6);
    const radiusKm = 6371 + altKm;
    const latRad = (lat * Math.PI) / 180;
    // 演示数据也给一份「准惯性」坐标：把地固坐标绕极轴转一个恒星时角
    const gmst = gmstRadians(start + span * ratio);
    const lonRad = (lon * Math.PI) / 180 + gmst;
    points.push({
      t: new Date(start + span * ratio).toISOString(),
      lat: Math.round(lat * 1000) / 1000,
      lon: Math.round(lon * 1000) / 1000,
      alt: Math.round(altKm * 10) / 10,
      x: Math.round(radiusKm * Math.cos(latRad) * Math.cos(lonRad) * 1000) / 1000,
      y: Math.round(radiusKm * Math.cos(latRad) * Math.sin(lonRad) * 1000) / 1000,
      z: Math.round(radiusKm * Math.sin(latRad) * 1000) / 1000,
    });
  }
  return Promise.resolve({ name, points });
}

export function previewStations(): StationRow[] {
  return STATION_SEED.map((station) => ({
    id: station.id,
    name: station.name,
    lon: station.lon,
    lat: station.lat,
    altM: station.altM,
  }));
}