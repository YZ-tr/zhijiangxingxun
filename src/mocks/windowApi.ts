/**
 * 观测窗口 Mock 数据源 —— 模拟「后端分页接口」。
 *
 * 关键约束（需求 2）：
 *   · 总量 600,000 条，前端永远只拿一页（pageSize = 100），不缓存全量；
 *   · 每次调用固定 500 ms 延时，用来验证加载态、触底加载与竞态处理；
 *   · 生成算法是确定性的：同一页 + 同一过滤条件永远返回同一批行，
 *     这样翻页、筛完再来一次都不会出现「行内容乱跳」。
 *
 * 第三阶段把这两个函数换成 invoke('fetch_windows', ...) 即可，签名保持一致。
 */
import type { OccupancyCell, WindowData, WindowFilters, WindowPage } from "../types";
import { EPOCH_UTC, STATION_SEED, hashString, mulberry32 } from "../data/mock";

/** 后端总记录数（未过滤） */
export const MOCK_TOTAL_WINDOWS = 600000;
/** 分页大小 */
export const PAGE_SIZE = 100;
/** 模拟网络延时 */
const MOCK_DELAY_MS = 500;
/** 规划时域：48 h */
const HORIZON_HOURS = 48;

const SATELLITE_PREFIXES = ["SAT", "STRLK", "JILIN", "YAOGAN", "GAOFEN", "SENTINEL", "ZY-3", "HXMT"];

const SATELLITE_POOL: string[] = (() => {
  const pool: string[] = [];
  for (let index = 0; index < 240; index += 1) {
    const prefix = SATELLITE_PREFIXES[index % SATELLITE_PREFIXES.length];
    pool.push(prefix + "-" + (1000 + ((index * 37) % 900)));
  }
  return pool;
})();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 过滤后的总记录数。
 * Mock 里用「命中的比例」估算，真实后端应直接返回 SQL 的 COUNT(*)。
 */
export function estimateTotal(filters: WindowFilters): number {
  let total = MOCK_TOTAL_WINDOWS;
  if (typeof filters.minScore === "number" && Number.isFinite(filters.minScore)) {
    const minimum = Math.max(0, Math.min(100, filters.minScore));
    // 分数下限越高，剩余记录越少；60 分档位以下视为全量
    const ratio = Math.min(1, (100 - minimum) / 60);
    total = Math.round(total * Math.max(0.02, ratio));
  }
  if (filters.onlyScheduled) {
    total = Math.round(total * 0.62);
  }
  return total;
}

function buildRow(index: number, total: number, filters: WindowFilters): WindowData {
  const rand = mulberry32(hashString("window-" + index));
  const minimum = typeof filters.minScore === "number" ? Math.max(0, Math.min(100, filters.minScore)) : 38;
  const spanMs = HORIZON_HOURS * 3600 * 1000;
  const duration = 120 + Math.floor(rand() * 121);
  // 列表按得分降序分页（真实后端 ORDER BY score DESC），所以页码越大分数越低；
  // 开始时间在 48 h 内均匀散开，避免第一页时间列全是同一个时刻。
  const progress = total <= 1 ? 0 : index / total;
  const decay = Math.pow(1 - progress, 1.4);
  const score = Math.round((minimum + (100 - minimum) * (0.35 + 0.65 * decay) * (0.94 + rand() * 0.06)) * 10) / 10;
  const startMs = EPOCH_UTC + Math.floor(rand() * Math.max(0, spanMs - duration * 1000));
  const satellite = SATELLITE_POOL[(index * 37 + Math.floor(rand() * 3)) % SATELLITE_POOL.length];
  const station = STATION_SEED[(index * 7 + Math.floor(rand() * 2)) % STATION_SEED.length];

  return {
    id: "W-" + String(index + 1).padStart(6, "0"),
    satellite,
    station: station.name,
    startTime: new Date(startMs).toISOString(),
    duration,
    score,
  };
}

/** 拉取一页窗口（分页 + 过滤都在「后端」完成） */
export async function mockFetchWindows(page: number, pageSize: number, filters: WindowFilters): Promise<WindowPage> {
  await delay(MOCK_DELAY_MS);
  const total = estimateTotal(filters);
  const start = Math.max(0, page) * pageSize;
  const data: WindowData[] = [];
  for (let offset = 0; offset < pageSize; offset += 1) {
    const index = start + offset;
    if (index >= total) break;
    data.push(buildRow(index, total, filters));
  }
  return { data, total };
}

/**
 * 地面站 × 1 小时的占用聚合。
 * 600,000 条窗口不可能全部下发，甘特图只吃这份「服务端聚合」的结果。
 */
export async function mockFetchOccupancy(stations: string[], horizonHours: number): Promise<OccupancyCell[]> {
  await delay(MOCK_DELAY_MS);
  const cells: OccupancyCell[] = [];
  for (const station of stations) {
    const baseSeed = hashString(station);
    for (let hour = 0; hour < horizonHours; hour += 1) {
      const rand = mulberry32(baseSeed + hour * 2654435761);
      const beijingHour = (hour + 8) % 24;
      const diurnal = 0.62 + 0.38 * Math.cos(((beijingHour - 14) / 24) * Math.PI * 2);
      const count = Math.round(320 + rand() * 880 + diurnal * 880);
      const conflicts = rand() > 0.9 ? 1 + Math.floor(rand() * 3) : 0;
      cells.push({
        station,
        hourStart: new Date(EPOCH_UTC + hour * 3600 * 1000).toISOString(),
        count,
        conflicts,
      });
    }
  }
  return cells;
}