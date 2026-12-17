import { create } from "zustand";
import type {
  AdvancedConstraints,
  AlertItem,
  CalcOptions,
  CalcState,
  DataSourceState,
  DbInfo,
  EarthModelStatus,
  EnvironmentInfo,
  GroundStation,
  LogEntry,
  PriorityFileState,
  PriorityLevel,
  SceneFrame,
  SceneLayers,
  StationRow,
  TaskConfig,
  TaskFilePaths,
  TaskPreset,
  TaskStatusCode,
  WeightProfile,
  WindowData,
  WindowFilters,
} from "../types";
import { taskPresets, weightProfiles } from "../data/mock";
import { clampTaskWindow, fmtDateTime } from "../lib/format";

export type DrawerKey = "constraints" | "detail" | "logs" | "alerts";

/** 计算阶段文案（与 Rust / Python 端保持一致） */
export const CALC_PHASES = [
  "初始化求解器",
  "载入窗口表",
  "覆盖阶段（稀缺优先）",
  "48 h 复测",
  "压实与再插入",
  "写入结果库",
];

export function phaseOf(current: number, total: number): string {
  if (total <= 0) return CALC_PHASES[0];
  const ratio = Math.min(0.9999, current / total);
  return CALC_PHASES[Math.min(CALC_PHASES.length - 1, Math.floor(ratio * CALC_PHASES.length))];
}

const STATION_COLORS = ["#4fa3c0", "#5b9b93", "#7a8fa4", "#c8a45c", "#8f7f9e"];
const LEVEL_LABELS: Record<PriorityLevel, string> = { high: "高", mid: "中", low: "低" };
const PRIORITY_SLOT: Record<PriorityLevel, keyof TaskFilePaths> = {
  high: "highPriority",
  mid: "midPriority",
  low: "lowPriority",
};

let logSeq = 0;
const nextLogId = () => "log-live-" + (logSeq += 1);
let alertSeq = 0;
const nextAlertId = () => "alr-live-" + (alertSeq += 1);

function appendLog(logs: LogEntry[], level: LogEntry["level"], message: string, source: string): LogEntry[] {
  return [{ id: nextLogId(), atMs: Date.now(), level, source, message }, ...logs].slice(0, 400);
}

function newTaskId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "task-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

const emptySource: DataSourceState = { fileName: null, count: 0, status: "empty", message: null };

export function emptyTaskFiles(): TaskFilePaths {
  return { tle: null, stations: null, highPriority: null, midPriority: null, lowPriority: null };
}

const idleCalc = (): CalcState => ({ running: false, current: 0, total: 0, phase: "空闲", elapsedMs: 0, source: "idle" });
const closedDrawers = (): Record<DrawerKey, boolean> => ({ constraints: false, detail: false, logs: false, alerts: false });

function bootLog(message: string): LogEntry[] {
  return [{ id: nextLogId(), atMs: Date.now(), level: "info", source: "task", message }];
}

function makeTask(name: string): TaskConfig {
  const now = new Date().toISOString();
  return {
    id: newTaskId(),
    name,
    createdAt: now,
    updatedAt: now,
    status: "draft",
    filePaths: emptyTaskFiles(),
    startUtc: "2026-07-31T00:00:00.000Z",
    horizonHours: 168,
    calcOptions: { stepSeconds: 10, maxSats: 0, illum: true, earthDynamics: false, algorithm: "balanced" },
    dbPath: null,
    totalWindows: 0,
    scheduledWindows: 0,
    lastRunAt: null,
  };
}

/** 在 currentTask 上做一次带 updatedAt 的补丁；没有任务时不动 */
function patchTask(state: PlannerStore, patch: Partial<TaskConfig>): Partial<PlannerStore> {
  if (!state.currentTask) return {};
  return {
    currentTask: {
      ...state.currentTask,
      ...patch,
      updatedAt: new Date().toISOString(),
    },
  };
}

/** 配置类改动：任务从「已完成/草稿」回到「待计算」 */
function statusAfterEdit(status: TaskStatusCode): TaskStatusCode {
  return status === "calculating" ? "calculating" : "configuring";
}

export interface PlannerStore {
  /* 任务 / 视图 */
  currentTask: TaskConfig | null;
  isInWorkspace: boolean;
  taskPresets: TaskPreset[];
  activePreset: TaskPreset;
  weightProfiles: WeightProfile[];
  activeWeightProfile: WeightProfile;

  /* 数据源 */
  satelliteSource: DataSourceState;
  stationSource: DataSourceState;
  stations: GroundStation[];
  constraints: AdvancedConstraints;

  /* 结果库 */
  dbInfo: DbInfo | null;
  dbRevision: number;
  dbMissing: boolean;

  /* 窗口分页切片（不存全量） */
  windowsList: WindowData[];
  totalWindowsCount: number;
  isLoadingWindows: boolean;
  windowFilters: WindowFilters;
  windowMaxScore: number;
  windowError: string | null;
  selectedWindowId: string | null;
  /** 当前选中的窗口（联动 Cesium / 甘特图） */
  selectedWindow: WindowData | null;
  /* 运行时 */
  alerts: AlertItem[];
  logs: LogEntry[];
  calc: CalcState;
  calcStartedAt: number;
  layers: SceneLayers;
  /** 3D 场景坐标系（会话级状态，不写进任务） */
  sceneFrame: SceneFrame;
  drawers: Record<DrawerKey, boolean>;
  environment: EnvironmentInfo;
  /** 地球动力学模型包状态（UI 开关的准入条件） */
  earthModel: EarthModelStatus & { checking: boolean };

  /* 任务生命周期 */
  createNewTask: (name?: string) => void;
  loadTask: (task: TaskConfig) => void;
  exitWorkspace: () => void;
  setTaskName: (name: string) => void;
  setTaskStatus: (status: TaskStatusCode) => void;
  setTaskWindow: (patch: { startUtc?: string; horizonHours?: number }) => void;
  setCalcOptions: (patch: Partial<CalcOptions>) => void;

  /* 预设 / 约束 */
  setPreset: (id: string) => void;
  setWeightProfile: (id: string) => void;
  setConstraints: (patch: Partial<AdvancedConstraints>) => void;
  resetConstraints: () => void;

  /* 数据源动作（同时写进 currentTask.filePaths） */
  setStations: (rows: StationRow[]) => void;
  importTrajectory: (input: { fileName: string; count: number; path?: string; message?: string }) => void;
  clearTrajectory: () => void;
  importStations: (input: { fileName: string; stations?: GroundStation[]; path?: string; message?: string; count?: number }) => void;
  setPriorityFile: (level: PriorityLevel, file: PriorityFileState | null) => void;

  /* 结果库 */
  setDbInfo: (info: DbInfo | null) => void;
  bumpDbRevision: () => void;
  setDbMissing: (missing: boolean) => void;

  /* 分页动作 */
  appendWindows: (data: WindowData[]) => void;
  setTotalCount: (count: number) => void;
  setFilters: (filters: WindowFilters) => void;
  resetWindows: () => void;
  setLoadingWindows: (loading: boolean) => void;
  setWindowError: (message: string | null) => void;
  setWindowMaxScore: (score: number) => void;

  /* 时间游标（演示） */
  timeCursorMs: number | null;
  isPlaying: boolean;
  playbackRate: number;
  setTimeCursor: (ms: number | null) => void;
  setPlaying: (on: boolean) => void;
  setPlaybackRate: (rate: number) => void;

  /* 交互 */
  selectWindow: (id: string | null) => void;
  /** 直接用一条窗口数据选中（甘特图里的窗口可能不在已加载分页里） */
  selectWindowData: (window: WindowData | null) => void;
  setDrawer: (key: DrawerKey, open: boolean) => void;
  pushAlert: (level: AlertItem["level"], message: string) => void;
  dismissAlert: (id: string) => void;
  clearAlerts: () => void;
  pushLog: (level: LogEntry["level"], message: string, source?: string) => void;

  /* 计算进度 */
  beginCalc: (total: number) => void;
  setCalcProgress: (current: number, total: number) => void;
  finishCalc: () => void;
  failCalc: (message: string) => void;
  cancelCalc: () => void;

  /* 环境 / 场景 */
  setEnvironment: (env: EnvironmentInfo) => void;
  setEarthModel: (patch: Partial<EarthModelStatus & { checking: boolean }>) => void;
  setLayers: (patch: Partial<SceneLayers>) => void;
  setSceneFrame: (frame: SceneFrame) => void;
}

export const useStore = create<PlannerStore>()((set) => ({
  currentTask: null,
  isInWorkspace: false,
  taskPresets,
  activePreset: taskPresets[0],
  weightProfiles,
  activeWeightProfile: weightProfiles[0],

  satelliteSource: { ...emptySource },
  stationSource: { ...emptySource },
  stations: [],
  constraints: { ...taskPresets[0].defaults },

  dbInfo: null,
  dbRevision: 0,
  dbMissing: false,

  windowsList: [],
  totalWindowsCount: 0,
  isLoadingWindows: false,
  windowFilters: {},
  windowMaxScore: 0,
  windowError: null,
  selectedWindowId: null,
  selectedWindow: null,
  timeCursorMs: null,
  isPlaying: false,
  playbackRate: 60,

  alerts: [],
  logs: [],
  calc: idleCalc(),
  calcStartedAt: 0,
  layers: { orbit: true, subpoint: false, clouds: false, cloudOpacity: 0.52 },
  sceneFrame: "ecef",
  drawers: closedDrawers(),
  environment: { pythonPath: null, sidecarPath: null, platform: "unknown", tauri: false },
  earthModel: { available: false, detail: "尚未检测模型包", path: null, checking: false },

  /* ---------------- 任务生命周期 ---------------- */

  createNewTask: (name) =>
    set((state) => {
      const task = makeTask(name?.trim() || "未命名观测任务");
      return {
        currentTask: task,
        isInWorkspace: true,
        windowsList: [],
        totalWindowsCount: 0,
        windowMaxScore: 0,
        windowError: null,
        windowFilters: {},
        selectedWindowId: null,
        selectedWindow: null,
        timeCursorMs: null,
        isPlaying: false,
        satelliteSource: { ...emptySource },
        stationSource: { ...emptySource },
        stations: [],
        alerts: [],
        dbInfo: null,
        dbMissing: true,
        logs: bootLog("已新建任务 " + task.id.slice(0, 8) + "，请导入 TLE / 站址 / 优先级清单"),
        calc: idleCalc(),
        calcStartedAt: 0,
        drawers: closedDrawers(),
        dbRevision: state.dbRevision,
      };
    }),

  loadTask: (task) =>
    set((state) => ({
      currentTask: {
        ...task,
        status: task.status === "calculating" ? "configuring" : task.status,
        filePaths: { ...emptyTaskFiles(), ...task.filePaths },
        calcOptions: { ...task.calcOptions },
      },
      isInWorkspace: true,
      satelliteSource: task.filePaths.tle
        ? {
            fileName: task.filePaths.tle.fileName,
            count: task.filePaths.tle.count,
            status: task.filePaths.tle.count > 0 ? "ready" : "empty",
            message: "来自任务配置",
          }
        : { ...emptySource },
      stationSource: task.filePaths.stations
        ? {
            fileName: task.filePaths.stations.fileName,
            count: task.filePaths.stations.count,
            status: task.filePaths.stations.count > 0 ? "ready" : "empty",
            message: "来自任务配置",
          }
        : { ...emptySource },
      windowsList: [],
      totalWindowsCount: 0,
      windowMaxScore: 0,
      windowError: null,
      windowFilters: {},
      selectedWindowId: null,
      selectedWindow: null,
      timeCursorMs: null,
      isPlaying: false,
      alerts: [],
      dbInfo: null,
      dbMissing: task.lastRunAt === null,
      logs: bootLog("已加载任务「" + task.name + "」，创建于 " + fmtDateTime(Date.parse(task.createdAt))),
      calc: idleCalc(),
      calcStartedAt: 0,
      drawers: closedDrawers(),
      dbRevision: state.dbRevision + 1,
    })),

  exitWorkspace: () =>
    set({
      isInWorkspace: false,
      windowsList: [],
      totalWindowsCount: 0,
      windowMaxScore: 0,
      windowError: null,
      selectedWindowId: null,
      selectedWindow: null,
      timeCursorMs: null,
      isPlaying: false,
      alerts: [],
      calc: idleCalc(),
      calcStartedAt: 0,
      drawers: closedDrawers(),
    }),

  setTaskName: (name) => set((state) => patchTask(state, { name, status: statusAfterEdit(state.currentTask?.status ?? "draft") })),

  setTaskStatus: (status) => set((state) => patchTask(state, { status })),

  setTaskWindow: (patch) =>
    set((state) => {
      if (!state.currentTask) return {};
      const clamped = clampTaskWindow(
        patch.startUtc ?? state.currentTask.startUtc,
        patch.horizonHours ?? state.currentTask.horizonHours,
      );
      const startUtc = clamped.startUtc;
      const horizonHours = clamped.horizonHours;
      return {
        ...patchTask(state, { startUtc, horizonHours, status: statusAfterEdit(state.currentTask.status) }),
        logs: appendLog(
          state.logs,
          "info",
          "观测时域：起 " + startUtc.slice(0, 16).replace("T", " ") + " UTC，共 " + horizonHours + " h",
          "task",
        ),
      };
    }),

  setCalcOptions: (patch) =>
    set((state) => {
      if (!state.currentTask) return {};
      return patchTask(state, {
        calcOptions: { ...state.currentTask.calcOptions, ...patch },
        status: statusAfterEdit(state.currentTask.status),
      });
    }),

  /* ---------------- 预设 / 约束 ---------------- */

  setPreset: (id) =>
    set((state) => {
      const preset = state.taskPresets.find((item) => item.id === id);
      if (!preset) return {};
      return {
        activePreset: preset,
        constraints: { ...preset.defaults },
        logs: appendLog(state.logs, "info", "任务预设切换：" + preset.name + "（" + preset.note + "）", "preset"),
      };
    }),

  setWeightProfile: (id) =>
    set((state) => {
      const profile = state.weightProfiles.find((item) => item.id === id);
      if (!profile) return {};
      return {
        activeWeightProfile: profile,
        logs: appendLog(state.logs, "info", "权重方案切换：" + profile.name, "weight"),
      };
    }),

  setConstraints: (patch) => set((state) => ({ constraints: { ...state.constraints, ...patch } })),

  resetConstraints: () =>
    set((state) => ({
      constraints: { ...state.activePreset.defaults },
      logs: appendLog(state.logs, "info", "高级约束已复位为预设 " + state.activePreset.name + " 的默认值", "constraint"),
    })),

  /* ---------------- 数据源 ---------------- */

  setStations: (rows) =>
    set({
      stations: rows.map((row, index) => ({
        id: row.id,
        name: row.name,
        code: row.id.length <= 3 && /[A-Za-z]/.test(row.id) ? row.id.toUpperCase() : "S" + row.id.padStart(2, "0"),
        lat: row.lat,
        lon: row.lon,
        altM: row.altM,
        minElevDeg: 10,
        color: STATION_COLORS[index % STATION_COLORS.length],
      })),
    }),

  importTrajectory: (input) =>
    set((state) => {
      if (!state.currentTask) return {};
      const ref = { path: input.path ?? null, fileName: input.fileName, count: input.count };
      return {
        satelliteSource: {
          fileName: input.fileName,
          count: input.count,
          status: input.count > 0 ? "ready" : "error",
          message: input.message ?? null,
        },
        currentTask: {
          ...state.currentTask,
          updatedAt: new Date().toISOString(),
          status: statusAfterEdit(state.currentTask.status),
          filePaths: { ...state.currentTask.filePaths, tle: ref },
        },
        logs: appendLog(
          state.logs,
          input.count > 0 ? "info" : "error",
          "导入 TLE：" + input.fileName + "，解析出 " + input.count.toLocaleString("en-US") + " 颗目标",
          "tle",
        ),
        alerts:
          input.count > 0
            ? state.alerts
            : [
                {
                  id: nextAlertId(),
                  level: "error" as const,
                  message: "TLE 文件未解析出有效两行根数：" + input.fileName,
                  atMs: Date.now(),
                },
                ...state.alerts,
              ],
      };
    }),

  clearTrajectory: () =>
    set((state) => {
      if (!state.currentTask) return {};
      return {
        satelliteSource: { ...emptySource },
        currentTask: {
          ...state.currentTask,
          updatedAt: new Date().toISOString(),
          filePaths: { ...state.currentTask.filePaths, tle: null },
        },
        logs: appendLog(state.logs, "warn", "已清空卫星数据源", "tle"),
      };
    }),

  importStations: (input) =>
    set((state) => {
      const count = input.count ?? input.stations?.length ?? 0;
      const ref = { path: input.path ?? null, fileName: input.fileName, count };
      return {
        stationSource: {
          fileName: input.fileName,
          count,
          status: count > 0 ? "ready" : "error",
          message: input.message ?? null,
        },
        stations: input.stations && input.stations.length > 0 ? input.stations : state.stations,
        currentTask: state.currentTask
          ? {
              ...state.currentTask,
              updatedAt: new Date().toISOString(),
              status: statusAfterEdit(state.currentTask.status),
              filePaths: { ...state.currentTask.filePaths, stations: ref },
            }
          : null,
        logs: appendLog(
          state.logs,
          "info",
          "导入站址：" + input.fileName + "，共 " + count + " 个地面站（结果库生成后以库内站址为准）",
          "csv",
        ),
      };
    }),

  setPriorityFile: (level, file) =>
    set((state) => {
      if (!state.currentTask) return {};
      const slot = PRIORITY_SLOT[level];
      return {
        currentTask: {
          ...state.currentTask,
          updatedAt: new Date().toISOString(),
          status: statusAfterEdit(state.currentTask.status),
          filePaths: { ...state.currentTask.filePaths, [slot]: file },
        },
        logs: file
          ? appendLog(
              state.logs,
              "info",
              "优先级清单已载入（" + LEVEL_LABELS[level] + "，5/3/2 分制）：" + file.fileName + "，" + file.count + " 条",
              "import",
            )
          : appendLog(state.logs, "warn", "已移除" + LEVEL_LABELS[level] + "优先级清单", "import"),
      };
    }),

  /* ---------------- 结果库 ---------------- */

  setDbInfo: (info) => set({ dbInfo: info }),
  bumpDbRevision: () => set((state) => ({ dbRevision: state.dbRevision + 1 })),
  setDbMissing: (missing) => set({ dbMissing: missing }),

  /* ---------------- 分页 ---------------- */

  appendWindows: (data) =>
    set((state) => ({
      windowsList: data.length === 0 ? state.windowsList : [...state.windowsList, ...data],
    })),

  setTotalCount: (count) => set({ totalWindowsCount: count }),
  setFilters: (filters) => set({ windowFilters: filters }),

  /* ---------------- 时间游标 / 演示 ---------------- */

  selectWindowData: (window) =>
    set({
      selectedWindowId: window?.id ?? null,
      selectedWindow: window,
      timeCursorMs: window ? Date.parse(window.startTime) : null,
      isPlaying: false,
      drawers: { ...useStore.getState().drawers, detail: window !== null },
    }),

  setTimeCursor: (ms) => set({ timeCursorMs: ms }),
  setPlaying: (on) => set({ isPlaying: on }),
  setPlaybackRate: (rate) => set({ playbackRate: rate }),

  resetWindows: () =>
    set({
      windowsList: [],
      totalWindowsCount: 0,
      isLoadingWindows: false,
      windowError: null,
      selectedWindowId: null,
      selectedWindow: null,
      timeCursorMs: null,
      isPlaying: false,
    }),

  setLoadingWindows: (loading) => set({ isLoadingWindows: loading }),
  setWindowError: (message) => set({ windowError: message }),
  setWindowMaxScore: (score) => set({ windowMaxScore: score }),

  /* ---------------- 交互 ---------------- */

  selectWindow: (id) =>
    set((state) => {
      const window = id ? state.windowsList.find((item) => item.id === id) ?? null : null;
      return {
        selectedWindowId: id,
        selectedWindow: window,
        // 选窗口即把游标放到窗口起点，方便直接播放
        timeCursorMs: window ? Date.parse(window.startTime) : null,
        isPlaying: false,
        drawers: { ...state.drawers, detail: id !== null },
      };
    }),
  setDrawer: (key, open) => set((state) => ({ drawers: { ...state.drawers, [key]: open } })),

  pushAlert: (level, message) =>
    set((state) => ({
      alerts: [{ id: nextAlertId(), level, message, atMs: Date.now() }, ...state.alerts].slice(0, 60),
    })),

  dismissAlert: (id) => set((state) => ({ alerts: state.alerts.filter((item) => item.id !== id) })),
  clearAlerts: () => set({ alerts: [] }),
  pushLog: (level, message, source) =>
    set((state) => ({ logs: appendLog(state.logs, level, message, source ?? "ui") })),

  /* ---------------- 计算进度 ---------------- */

  beginCalc: (total) =>
    set((state) => ({
      calc: { running: true, current: 0, total, phase: CALC_PHASES[0], elapsedMs: 0, source: "sidecar" },
      calcStartedAt: Date.now(),
      drawers: { ...state.drawers, logs: true },
      currentTask: state.currentTask
        ? { ...state.currentTask, status: "calculating", updatedAt: new Date().toISOString() }
        : null,
      logs: appendLog(state.logs, "info", "开始规划：拉起 Python 引擎（结果写入 SQLite，前端只读分页）", "engine"),
    })),

  setCalcProgress: (current, total) =>
    set((state) => ({
      calc: {
        running: current < total,
        current,
        total,
        phase: phaseOf(current, total),
        elapsedMs: state.calcStartedAt > 0 ? Date.now() - state.calcStartedAt : 0,
        source: "sidecar",
      },
    })),

  finishCalc: () =>
    set((state) => {
      if (state.calc.phase === "完成") return {};
      const elapsed = state.calcStartedAt > 0 ? Date.now() - state.calcStartedAt : state.calc.elapsedMs;
      const now = new Date().toISOString();
      return {
        calc: { ...state.calc, running: false, current: state.calc.total, phase: "完成", elapsedMs: elapsed },
        currentTask: state.currentTask
          ? {
              ...state.currentTask,
              status: "done",
              updatedAt: now,
              lastRunAt: now,
              dbPath: state.dbInfo?.dbPath ?? state.currentTask.dbPath,
              totalWindows: state.dbInfo?.total ?? state.currentTask.totalWindows,
              scheduledWindows: state.dbInfo?.scheduled ?? state.currentTask.scheduledWindows,
            }
          : null,
        logs: appendLog(
          state.logs,
          "info",
          "规划完成：" +
            (state.dbInfo ? "结果库 " + state.dbInfo.total.toLocaleString("en-US") + " 条窗口" : "进度 " + state.calc.total) +
            "，用时 " + (elapsed / 1000).toFixed(1) + " s",
          "engine",
        ),
      };
    }),

  failCalc: (message) =>
    set((state) => ({
      calc: { ...state.calc, running: false, phase: "失败" },
      currentTask: state.currentTask
        ? { ...state.currentTask, status: "failed", updatedAt: new Date().toISOString() }
        : null,
      logs: appendLog(state.logs, "error", "计算失败：" + message, "engine"),
      alerts: [{ id: nextAlertId(), level: "error" as const, message: "计算失败：" + message, atMs: Date.now() }, ...state.alerts],
    })),

  cancelCalc: () =>
    set((state) => ({
      calc: { ...state.calc, running: false, phase: "已取消" },
      currentTask: state.currentTask
        ? { ...state.currentTask, status: "configuring", updatedAt: new Date().toISOString() }
        : null,
      logs: appendLog(state.logs, "warn", "用户取消计算，进度停留在 " + state.calc.current + " / " + state.calc.total, "engine"),
    })),

  setEnvironment: (environment) => set({ environment }),
  setEarthModel: (patch) => set((state) => ({ earthModel: { ...state.earthModel, ...patch } })),
  setLayers: (patch) => set((state) => ({ layers: { ...state.layers, ...patch } })),
  setSceneFrame: (frame) => set({ sceneFrame: frame }),
}));

/** 取当前已加载窗口里的某一行 */
export function findWindow(store: PlannerStore, id: string | null): WindowData | null {
  if (!id) return null;
  return store.windowsList.find((item) => item.id === id) ?? null;
}

/** 任务是否能直接开算（至少要有时域） */
export function canRunTask(task: TaskConfig | null): boolean {
  return Boolean(task && task.horizonHours > 0);
}