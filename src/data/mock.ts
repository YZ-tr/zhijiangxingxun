import type { GroundStation, ScoreKey, TaskPreset, WeightProfile } from "../types";

/** 规划时域起点：2026-11-25T00:00:00Z */
export const EPOCH_UTC = Date.UTC(2026, 7, 1, 0, 0, 0);

export const SCORE_KEYS: ScoreKey[] = ["coverage", "frequency", "priority", "elevation"];

export const SCORE_LABELS: Record<ScoreKey, string> = {
  coverage: "覆盖时长",
  frequency: "观测次数",
  priority: "目标优先级",
  elevation: "仰角质量",
};

export const STATION_SEED: GroundStation[] = [
  { id: "SYA", code: "SYA", name: "三亚站", lat: 18.3, lon: 109.53, altM: 24, minElevDeg: 10, color: "#4fa3c0" },
  { id: "KSH", code: "KSH", name: "喀什站", lat: 39.51, lon: 75.92, altM: 1288, minElevDeg: 10, color: "#5b9b93" },
  { id: "MHE", code: "MHE", name: "漠河站", lat: 53.49, lon: 122.35, altM: 443, minElevDeg: 8, color: "#7a8fa4" },
  { id: "BJG", code: "BJG", name: "北京站", lat: 40.19, lon: 116.62, altM: 58, minElevDeg: 12, color: "#c8a45c" },
  { id: "URM", code: "URM", name: "乌鲁木齐站", lat: 43.89, lon: 87.51, altM: 862, minElevDeg: 10, color: "#8f7f9e" },
  { id: "KMG", code: "KMG", name: "昆明站", lat: 25.03, lon: 102.72, altM: 1892, minElevDeg: 10, color: "#4fa3c0" },
  { id: "CCG", code: "CCG", name: "长春站", lat: 43.79, lon: 125.44, altM: 236, minElevDeg: 10, color: "#5b9b93" },
  { id: "XAG", code: "XAG", name: "西安站", lat: 34.14, lon: 108.94, altM: 478, minElevDeg: 12, color: "#7a8fa4" },
  { id: "QDO", code: "QDO", name: "青岛站", lat: 36.07, lon: 120.32, altM: 77, minElevDeg: 10, color: "#c8a45c" },
  { id: "LXA", code: "LXA", name: "拉萨站", lat: 29.67, lon: 91.14, altM: 3658, minElevDeg: 8, color: "#8f7f9e" },
];

/** 确定性伪随机：同样的种子永远得到同样的序列，便于分页回溯与截图复现 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 字符串 -> 32 位种子 */
export function hashString(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export const taskPresets: TaskPreset[] = [
  {
    id: "optical-std",
    name: "光学常规测控 v2",
    note: "可见光载荷 · 仰角 ≥10° · 120 s 驻留",
    defaults: { minElevDeg: 10, dwellS: 120, guardS: 30, maxDwellS: 240, cooldownHours: 48, maxSimultaneous: 1 },
  },
  {
    id: "optical-fast",
    name: "光学快速响应 v1",
    note: "高仰角优先 · 切换 20 s · 24 h 复测",
    defaults: { minElevDeg: 15, dwellS: 120, guardS: 20, maxDwellS: 180, cooldownHours: 24, maxSimultaneous: 1 },
  },
  {
    id: "sar-allweather",
    name: "SAR 全天候测控",
    note: "全天时 · 仰角 ≥5° · 长驻留 180 s",
    defaults: { minElevDeg: 5, dwellS: 180, guardS: 30, maxDwellS: 240, cooldownHours: 36, maxSimultaneous: 1 },
  },
  {
    id: "leo-survey",
    name: "LEO 普查 · 高覆盖",
    note: "覆盖优先 · 单次 120 s · 同站串行",
    defaults: { minElevDeg: 8, dwellS: 120, guardS: 30, maxDwellS: 120, cooldownHours: 72, maxSimultaneous: 1 },
  },
];

export const weightProfiles: WeightProfile[] = [
  { id: "balanced", name: "均衡覆盖模式", weights: { coverage: 34, frequency: 24, priority: 24, elevation: 18 } },
  { id: "frequent", name: "高频次优先", weights: { coverage: 22, frequency: 40, priority: 24, elevation: 14 } },
  { id: "priority", name: "高优先级目标优先", weights: { coverage: 20, frequency: 14, priority: 48, elevation: 18 } },
  { id: "elevation", name: "高仰角质量", weights: { coverage: 24, frequency: 20, priority: 20, elevation: 36 } },
];