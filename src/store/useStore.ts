import { create } from "zustand";
import type {
  AdvancedConstraints,
  AlertItem,
  CalcState,
  DataSourceState,
  EnvironmentInfo,
  GroundStation,
  LogEntry,
  PlanRequest,
  SceneLayers,
  TaskInfo,
  TaskPreset,
  WeightProfile,
  WindowData,
  WindowFilters,
} from "../types";
import {
  EPOCH_UTC,
  buildStations,
  defaultConstraints,
  initialAlerts,
  initialLogs,
  taskPresets,
  weightProfiles,
} from "../data/mock";

export type DrawerKey = "constraints" | "detail" | "logs" | "alerts";

/** 计算阶段文案（与 Rust 端保持一致） */
export const CALC_PHASES = [
  "初始化求解器",
  "载入窗口表",
  "覆盖阶段（稀缺优先）",
  "48 h 复测",
  "压实与再插入",
  "校验计划",
];

export function phaseOf(current: number, total: number): string {
  if (total <= 0) return CALC_PHASES[0];
  const ratio = Math.min(0.9999, current / total);
  return CALC_PHASES[Math.min(CALC_PHASES.length - 1, Math.floor(ratio * CALC_PHASES.length))];
}

let logSeq = 0;
const nextLogId = () => "log-live-" + (logSeq += 1);
let alertSeq = 0;
const nextAlertId = () => "alr-live-" + (alertSeq += 1);

function appendLog(logs: LogEntry[], level: LogEntry["level"], message: string, source: string): LogEntry[] {
  return [{ id: nextLogId(), atMs: Date.now(), level, source, message }, ...logs].slice(0, 400);
}

export interface PlannerStore {
  /* ---------- 任务 ---------- */
  activeTask: TaskInfo;
  taskPresets: TaskPreset[];
  activePreset: TaskPreset;
  weightProfiles: WeightProfile[];
  activeWeightProfile: WeightProfile;

  /* ---------- 数据源 ---------- */
  satelliteSource: DataSourceState;
  stationSource: DataSourceState;
  stations: GroundStation[];
  constraints: AdvancedConstraints;

  /* ---------- 窗口分页切片（严禁存全量） ---------- */
  /** 已加载到内存的窗口，仅用于追加渲染 */
  windowsList: WindowData[];
  /** 后端返回的总记录数（如 600,000），不是已加载数 */
  totalWindowsCount: number;
  /** 是否正在加载下一页 */
  isLoadingWindows: boolean;
  /** 生效中的过滤条件（服务端执行） */
  windowFilters: WindowFilters;
  /** 加载失败信息 */
  windowError: string | null;
  selectedWindowId: string | null;

  /* ---------- 运行时 ---------- */
  alerts: AlertItem[];
  logs: LogEntry[];
  calc: CalcState;
  calcStartedAt: number;
  layers: SceneLayers;
  drawers: Record<DrawerKey, boolean>;
  environment: EnvironmentInfo;

  /* ---------- 任务 / 数据源动作 ---------- */
  setTaskName: (name: string) => void;
  setHorizonHours: (hours: number) => void;
  setPreset: (id: string) => void;
  setWeightProfile: (id: string) => void;
  importTrajectory: (input: { fileName: string; count: number; message?: string }) => void;
  clearTrajectory: () => void;
  importStations: (input: { fileName: string; stations: GroundStation[]; message?: string }) => void;
  setConstraints: (patch: Partial<AdvancedConstraints>) => void;
  resetConstraints: () => void;

  /* ---------- 分页动作（需求 2·任务 1 指定命名） ---------- */
  appendWindows: (data: WindowData[]) => void;
  setTotalCount: (count: number) => void;
  setFilters: (filters: WindowFilters) => void;
  resetWindows: () => void;
  setLoadingWindows: (loading: boolean) => void;
  setWindowError: (message: string | null) => void;

  /* ---------- 交互 ---------- */
  selectWindow: (id: string | null) => void;
  setDrawer: (key: DrawerKey, open: boolean) => void;
  pushAlert: (level: AlertItem["level"], message: string) => void;
  dismissAlert: (id: string) => void;
  clearAlerts: () => void;
  pushLog: (level: LogEntry["level"], message: string, source?: string) => void;

  /* ---------- 计算进度 ---------- */
  beginCalc: (total: number) => void;
  setCalcProgress: (current: number, total: number) => void;
  finishCalc: () => void;
  failCalc: (message: string) => void;
  cancelCalc: () => void;

  /* ---------- 环境 / 场景 ---------- */
  setEnvironment: (env: EnvironmentInfo) => void;
  setLayers: (patch: Partial<SceneLayers>) => void;
  buildPlanRequest: (totalSteps: number) => PlanRequest;
}

const buildInitialStations = buildStations();

export const useStore = create<PlannerStore>()((set, get) => ({
  activeTask: {
    id: "CNSA-LEO-2407",
    name: "高价值目标普查 · 光学窗口规划",
    status: "saved",
    startUtc: new Date(EPOCH_UTC).toISOString(),
    horizonHours: 48,
  },
  taskPresets,
  activePreset: taskPresets[0],
  weightProfiles,
  activeWeightProfile: weightProfiles[0],

  satelliteSource: { fileName: "轨道.txt", count: 10000, status: "ready", message: "TLE · 4 条校验失败已跳过" },
  stationSource: { fileName: "站址.txt", count: buildInitialStations.length, status: "ready", message: "CSV · 仰角 5°–85°" },
  stations: buildInitialStations,
  constraints: defaultConstraints(),

  windowsList: [],
  totalWindowsCount: 0,
  isLoadingWindows: false,
  windowFilters: {},
  windowError: null,
  selectedWindowId: null,

  alerts: initialAlerts,
  logs: initialLogs,
  calc: { running: false, current: 0, total: 0, phase: "空闲", elapsedMs: 0, source: "idle" },
  calcStartedAt: 0,
  layers: { orbit: true, subpoint: false },
  drawers: { constraints: false, detail: false, logs: false, alerts: false },
  environment: { pythonPath: null, sidecarPath: null, platform: "unknown", tauri: false },

  setTaskName: (name) => set((state) => ({ activeTask: { ...state.activeTask, name, status: "dirty" } })),

  setHorizonHours: (hours) =>
    set((state) => ({
      activeTask: { ...state.activeTask, horizonHours: hours, status: "dirty" },
      logs: appendLog(state.logs, "info", "规划时域已切换为 " + hours + " h", "task"),
    })),

  setPreset: (id) =>
    set((state) => {
      const preset = state.taskPresets.find((item) => item.id === id);
      if (!preset) return {};
      return {
        activePreset: preset,
        constraints: { ...preset.defaults },
        activeTask: { ...state.activeTask, status: "dirty" },
        logs: appendLog(state.logs, "info", "任务预设切换：" + preset.name + "（" + preset.note + "）", "preset"),
      };
    }),

  setWeightProfile: (id) =>
    set((state) => {
      const profile = state.weightProfiles.find((item) => item.id === id);
      if (!profile) return {};
      return {
        activeWeightProfile: profile,
        activeTask: { ...state.activeTask, status: "dirty" },
        logs: appendLog(state.logs, "info", "权重方案切换：" + profile.name, "weight"),
      };
    }),

  importTrajectory: (input) =>
    set((state) => ({
      satelliteSource: {
        fileName: input.fileName,
        count: input.count,
        status: input.count > 0 ? "ready" : "error",
        message: input.message ?? null,
      },
      activeTask: { ...state.activeTask, status: "dirty" },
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
    })),

  clearTrajectory: () =>
    set((state) => ({
      satelliteSource: { fileName: null, count: 0, status: "empty", message: null },
      logs: appendLog(state.logs, "warn", "已清空卫星数据源，规划前需重新导入 TLE", "tle"),
    })),

  importStations: (input) =>
    set((state) => {
      const stations = input.stations.length > 0 ? input.stations : state.stations;
      return {
        stationSource: {
          fileName: input.fileName,
          count: stations.length,
          status: stations.length > 0 ? "ready" : "error",
          message: input.message ?? null,
        },
        stations,
        activeTask: { ...state.activeTask, status: "dirty" },
        logs: appendLog(
          state.logs,
          "info",
          "导入站址：" + input.fileName + "，共 " + stations.length + " 个地面站（占用聚合将按新站址重取）",
          "csv",
        ),
      };
    }),

  setConstraints: (patch) =>
    set((state) => ({
      constraints: { ...state.constraints, ...patch },
      activeTask: { ...state.activeTask, status: "dirty" },
    })),

  resetConstraints: () =>
    set((state) => ({
      constraints: { ...state.activePreset.defaults },
      activeTask: { ...state.activeTask, status: "dirty" },
      logs: appendLog(state.logs, "info", "高级约束已复位为预设 " + state.activePreset.name + " 的默认值", "constraint"),
    })),

  /* ---------------- 分页 ---------------- */

  appendWindows: (data) =>
    set((state) => ({
      windowsList: data.length === 0 ? state.windowsList : [...state.windowsList, ...data],
    })),

  setTotalCount: (count) => set({ totalWindowsCount: count }),

  setFilters: (filters) => set({ windowFilters: filters }),

  resetWindows: () =>
    set({
      windowsList: [],
      totalWindowsCount: 0,
      isLoadingWindows: false,
      windowError: null,
      selectedWindowId: null,
    }),

  setLoadingWindows: (loading) => set({ isLoadingWindows: loading }),

  setWindowError: (message) => set({ windowError: message }),

  /* ---------------- 交互 ---------------- */

  selectWindow: (id) => set((state) => ({ selectedWindowId: id, drawers: { ...state.drawers, detail: id !== null } })),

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
      calc: {
        running: true,
        current: 0,
        total,
        phase: CALC_PHASES[0],
        elapsedMs: 0,
        source: "mock",
      },
      calcStartedAt: Date.now(),
      drawers: { ...state.drawers, logs: true },
      logs: appendLog(state.logs, "info", "开始规划：Mock 计算 " + total + " 步（Rust 每 100 ms 推送一次进度）", "solver"),
    })),

  setCalcProgress: (current, total) =>
    set((state) => ({
      calc: {
        running: current < total,
        current,
        total,
        phase: phaseOf(current, total),
        elapsedMs: state.calcStartedAt > 0 ? Date.now() - state.calcStartedAt : 0,
        source: "mock",
      },
    })),

  finishCalc: () =>
    set((state) => {
      if (state.calc.phase === "完成") return {};
      return {
        calc: {
          ...state.calc,
          running: false,
          current: state.calc.total,
          phase: "完成",
          elapsedMs: state.calcStartedAt > 0 ? Date.now() - state.calcStartedAt : state.calc.elapsedMs,
        },
        activeTask: { ...state.activeTask, status: "saved" },
        logs: appendLog(
          state.logs,
          "info",
          "规划完成：进度 " + state.calc.total + " / " + state.calc.total + "，用时 " +
            ((Date.now() - state.calcStartedAt) / 1000).toFixed(1) + " s",
          "solver",
        ),
        alerts: [
          {
            id: nextAlertId(),
            level: "info" as const,
            message: "规划完成：Mock 计算 " + state.calc.total + " 步全部返回",
            atMs: Date.now(),
          },
          ...state.alerts,
        ],
      };
    }),

  failCalc: (message) =>
    set((state) => ({
      calc: { ...state.calc, running: false, phase: "失败" },
      logs: appendLog(state.logs, "error", "计算失败：" + message, "solver"),
      alerts: [{ id: nextAlertId(), level: "error" as const, message: "计算失败：" + message, atMs: Date.now() }, ...state.alerts],
    })),

  cancelCalc: () =>
    set((state) => ({
      calc: { ...state.calc, running: false, phase: "已取消" },
      logs: appendLog(state.logs, "warn", "用户取消计算，已保留当前进度 " + state.calc.current + " / " + state.calc.total, "solver"),
    })),

  setEnvironment: (environment) => set({ environment }),

  setLayers: (patch) => set((state) => ({ layers: { ...state.layers, ...patch } })),

  buildPlanRequest: (totalSteps) => {
    const state = get();
    return {
      taskId: state.activeTask.id,
      taskName: state.activeTask.name,
      presetId: state.activePreset.id,
      windowCount: state.totalWindowsCount,
      totalSteps,
      horizonHours: state.activeTask.horizonHours,
      constraints: state.constraints,
      weights: state.activeWeightProfile.weights,
      stationCount: state.stations.length,
      satCount: state.satelliteSource.count,
    };
  },
}));
