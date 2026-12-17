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
  /** TLE 编目号（同名卫星可能有多颗，3D 轨迹按它取） */
  satId: string;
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

/** 一页窗口响应（total 是过滤后的总数，maxScore 用于得分条归一化） */
export interface WindowPage {
  data: WindowData[];
  total: number;
  maxScore: number;
}

/** 地面站（来自结果库 stations 表） */
export interface StationRow {
  id: string;
  name: string;
  lon: number;
  lat: number;
  altM: number;
}

/** 结果库元信息 */
export interface DbInfo {
  dbPath: string;
  total: number;
  scheduled: number;
  maxScore: number;
  stations: number;
  mode: string;
  /** 生成这份结果用的排程策略：balanced / coverage / priority（旧库可能为空） */
  algorithm?: string;
  generatedAt: string;
}

/** 目标优先级等级：高 5 分 / 中 3 分 / 低 2 分 */
export type PriorityLevel = "high" | "mid" | "low";

/** 已上传的优先级目标清单（path 为 null 表示浏览器里只解析了内容） */
export interface PriorityFileState {
  fileName: string;
  path: string | null;
  count: number;
}

/** 拉起 Python 引擎的参数：TLE / 站址 / 优先级清单 + 观测时域 + 计算规模 */
export interface RealCalcOptions {
  /** 结果库归属任务（Rust 会写到 app_data/results/<taskId>.db） */
  taskId?: string | null;
  outDb?: string | null;
  inputDir?: string | null;
  tlePath?: string | null;
  stationsPath?: string | null;
  highPriorityPath?: string | null;
  midPriorityPath?: string | null;
  lowPriorityPath?: string | null;
  start?: string | null;
  end?: string | null;
  step?: number | null;
  maxSats?: number | null;
  /** 同一地面站同一时刻最多观测几颗（竞赛口径：1） */
  maxPerStation?: number | null;
  /** 同站相邻观测最小间隔（秒） */
  guardS?: number | null;
  /** 同星冷却（小时） */
  cooldownHours?: number | null;
  /** 单次观测最长保留秒数 */
  maxObsSeconds?: number | null;
  /** 排程策略 */
  algorithm?: PlanAlgorithm;
  jobs?: number | null;
  illum?: boolean | null;
  /** 地球动力学模型开关（EOP/固体潮/阻力/光压/三体）；后端模型包接口预留 */
  earthDynamics?: boolean | null;
}

/** 计算规模（高级约束抽屉里可调） */
/** 四种排程策略（coverage 覆盖率优先 / priority 优先级优先 / balanced 均衡 / aggressive 激进） */
export type PlanAlgorithm = "coverage" | "priority" | "balanced" | "aggressive";

export interface CalcOptions {
  stepSeconds: number;
  maxSats: number;
  illum: boolean;
  /** 地球动力学模型开关（EOP/固体潮/阻力/光压/三体） */
  earthDynamics?: boolean;
  /** 排程策略（coverage 覆盖率优先 / priority 优先级优先 / balanced 均衡） */
  algorithm: PlanAlgorithm;
}

/** calc-done 事件载荷 */
export interface CalcDonePayload {
  dbPath: string;
  total: number;
  scheduled: number;
  maxScore: number;
  elapsedMs: number;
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

/** 甘特图一行：一条已排程观测窗口 */
export interface GanttRow {
  id: number;
  station: string;
  satellite: string;
  satId: string;
  startTime: string;
  duration: number;
  score: number;
}

/** 单星轨迹点（经纬度 / 海拔 km） */
export interface TrackPoint {
  t: string;
  lat: number;
  lon: number;
  alt: number;
  /** GCRS（准惯性系）坐标，单位 km —— 惯性系视图直接使用 */
  x?: number;
  y?: number;
  z?: number;
}

export interface SatelliteTrack {
  name: string;
  points: TrackPoint[];
}

/** 提交文件导出结果（含赛题口径校验） */
export interface ExportReport {
  path: string;
  observations: number;
  satellites: number;
  sites: number;
  baseScore: number;
  errorRate: number;
  estimatedScore: number;
  errorCount: number;
  warningCount: number;
  errors: string[];
  warnings: string[];
}

/* ------------------------------------------------------------------ */
/* 任务（Launchpad + 持久化）                                           */
/* ------------------------------------------------------------------ */

/** 任务生命周期状态 */
export type TaskStatusCode = "draft" | "configuring" | "calculating" | "done" | "failed";

/** 一份导入文件的引用（路径为空表示只在浏览器里解析过内容） */
export interface TaskFileRef {
  path: string | null;
  fileName: string;
  count: number;
}

/** 任务用到的五份输入文件 */
export interface TaskFilePaths {
  tle: TaskFileRef | null;
  stations: TaskFileRef | null;
  highPriority: TaskFileRef | null;
  midPriority: TaskFileRef | null;
  lowPriority: TaskFileRef | null;
}

/** 一个可持久化的观测任务（保存为 app_data/tasks/<id>.json） */
export interface TaskConfig {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  status: TaskStatusCode;
  filePaths: TaskFilePaths;
  /** 观测时域 */
  startUtc: string;
  horizonHours: number;
  /** 计算规模 */
  calcOptions: CalcOptions;
  /** 上次计算的结果库信息 */
  dbPath: string | null;
  totalWindows: number;
  scheduledWindows: number;
  lastRunAt: string | null;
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

/** 3D 场景坐标系：地固系（ECEF）/ 惯性系（GCRS，地心为原点） */
export type SceneFrame = "ecef" | "eci";

export interface SceneLayers {
  orbit: boolean;
  subpoint: boolean;
  /** 云层贴图占位：public/earth/clouds.png，替换该文件即可接入真实云图 */
  clouds: boolean;
  /** 云层透明度 0–1 */
  cloudOpacity: number;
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

/** 地球动力学模型包探测结果（EOP/EGM2008/大气/星历/DEM） */
export interface EarthModelStatus {
  available: boolean;
  detail: string;
  path: string | null;
}

/** 派生的窗口详情（仰角曲线 / 得分构成），由已加载的单行按需计算，不额外拉全量 */
export interface WindowDetail {
  window: WindowData;
  startMs: number;
  maxElevDeg: number;
  breakdown: Record<ScoreKey, number>;
  curve: { t: number; elev: number }[];
}