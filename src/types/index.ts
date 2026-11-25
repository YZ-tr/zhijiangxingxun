/**
 * 全局类型定义。
 *
 * 第二阶段核心变化：观测窗口不再一次性进内存，前端只持有「当前已加载的分页切片」，
 * 因此窗口的对外结构收敛为 WindowData（与列表列一一对应），额外指标按需派生。
 */

/* ------------------------------------------------------------------ */
/* 观测窗口（分页数据契约）                                            */
/* ------------------------------------------------------------------ */

/** 一行观测窗口：只包含列表展示所需的最小字段（需求 2·任务 1） */
export interface WindowData {
  id: string;
  satellite: string;
  station: string;
  /** ISO 8601 UTC 字符串，如 2026-11-25T00:12:00.000Z */
  startTime: string;
  /** 单位：秒 */
  duration: number;
  score: number;
}

/** 过滤条件：由后端（当前为 Mock）执行，前端不据此遍历全量数据 */
export interface WindowFilters {
  minScore?: number;
  onlyScheduled?: boolean;
}

/** 一页窗口响应 */
export interface WindowPage {
  data: WindowData[];
  total: number;
}

/** 资源占用聚合单元：由后端按「站 × 1 小时」聚合，600,000 条窗口不会下发明细 */
export interface OccupancyCell {
  station: string;
  /** 该小时起点的 ISO 8601 UTC 字符串 */
  hourStart: string;
  count: number;
  conflicts: number;
}

/* ------------------------------------------------------------------ */
/* 任务 / 预设 / 数据源                                                 */
/* ------------------------------------------------------------------ */

export type TaskStatus = "saved" | "dirty" | "saving";

export interface TaskInfo {
  id: string;
  name: string;
  status: TaskStatus;
  startUtc: string;
  horizonHours: number;
}

export interface AdvancedConstraints {
  minElevDeg: number;
  dwellS: number;
  guardS: number;
  maxDwellS: number;
  cooldownHours: number;
  maxSimultaneous: number;
}

export interface TaskPreset {
  id: string;
  name: string;
  note: string;
  defaults: AdvancedConstraints;
}

export type ScoreKey = "coverage" | "frequency" | "priority" | "elevation";

export interface WeightProfile {
  id: string;
  name: string;
  weights: Record<ScoreKey, number>;
}

export type SourceStatus = "empty" | "loading" | "ready" | "error";

export interface DataSourceState {
  fileName: string | null;
  count: number;
  status: SourceStatus;
  message: string | null;
}

export interface GroundStation {
  id: string;
  name: string;
  code: string;
  lat: number;
  lon: number;
  altM: number;
  minElevDeg: number;
  color: string;
}

/* ------------------------------------------------------------------ */
/* 运行时：告警 / 日志 / 进度 / 场景 / 抽屉                             */
/* ------------------------------------------------------------------ */

export interface AlertItem {
  id: string;
  level: "error" | "warn" | "info";
  message: string;
  atMs: number;
}

export interface LogEntry {
  id: string;
  atMs: number;
  level: "info" | "warn" | "error";
  source: string;
  message: string;
}

export interface SceneLayers {
  orbit: boolean;
  subpoint: boolean;
}

export type CalcSource = "idle" | "mock" | "sidecar" | "demo";

export interface CalcState {
  running: boolean;
  current: number;
  total: number;
  phase: string;
  elapsedMs: number;
  source: CalcSource;
}

/** Rust -> 前端 calc-progress 事件的载荷（需求 2·任务 3） */
export interface ProgressPayload {
  current: number;
  total: number;
}

export interface CalcErrorPayload {
  message: string;
}

export interface LogEventPayload {
  level: "info" | "warn" | "error";
  message: string;
  source?: string;
}

export interface EnvironmentInfo {
  pythonPath: string | null;
  sidecarPath: string | null;
  platform: string;
  tauri: boolean;
}

/** 派生的窗口详情（仰角曲线 / 得分构成），由已加载的单行按需计算，不额外拉全量 */
export interface WindowDetail {
  window: WindowData;
  startMs: number;
  maxElevDeg: number;
  breakdown: Record<ScoreKey, number>;
  curve: { t: number; elev: number }[];
}

/** 下发给 Python Sidecar 的规划参数（第三阶段接真实算法时使用） */
export interface PlanRequest {
  taskId: string;
  taskName: string;
  presetId: string;
  windowCount: number;
  totalSteps: number;
  horizonHours: number;
  constraints: AdvancedConstraints;
  weights: Record<ScoreKey, number>;
  stationCount: number;
  satCount: number;
}
