import { invoke } from "@tauri-apps/api/core";
import type {
  DbInfo,
  ExportReport,
  GanttRow,
  PriorityLevel,
  SatelliteTrack,
  EnvironmentInfo,
  EarthModelStatus,
  OccupancyCell,
  RealCalcOptions,
  StationRow,
  WindowData,
  WindowFilters,
  WindowPage,
} from "../types";
import { useStore } from "../store/useStore";
import { previewGanttRows, previewOccupancy, previewStations, previewTrack, previewWindowPage } from "./preview";

/** 是否运行在 Tauri 容器内；纯浏览器打开时用 preview.ts 兜底（不属于产品数据路径） */
export const isTauriRuntime =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>);

/* ------------------------------------------------------------------ */
/* 分页查询：invoke -> Rust -> SQLite                                   */
/* ------------------------------------------------------------------ */

/**
 * 切换当前任务的结果库（Rust 端只认这个活动库）。
 * 返回是否存在结果库；新建任务传 null 即清空，避免读到上一个任务的数据。
 */
export async function setActiveDb(taskId: string | null): Promise<boolean> {
  if (!isTauriRuntime) {
    // 浏览器预览：任务跑过（有 lastRunAt）才认为有数据
    return Boolean(useStore.getState().currentTask?.lastRunAt);
  }
  try {
    return await invoke<boolean>("set_active_db", { taskId });
  } catch {
    return false;
  }
}

/** 甘特图数据：Rust 按任务查已排程窗口（按时间排序，最多 3 万条） */
export async function fetchGanttData(taskId: string): Promise<GanttRow[]> {
  if (isTauriRuntime) {
    return invoke<GanttRow[]>("get_gantt_data", { taskId, from: null, to: null, limit: 30000 });
  }
  if (!previewHasRun()) return [];
  return previewGanttRows();
}

/** 单星轨迹：点选某条窗口时才调用，一次只算一颗 */
export async function fetchSatelliteTrajectory(
  satelliteName: string,
  satCatalogId: string,
  startIso: string,
  endIso: string,
): Promise<SatelliteTrack> {
  if (isTauriRuntime) {
    return invoke<SatelliteTrack>("get_satellite_trajectory", {
      satelliteName,
      satCatalogId,
      startTime: tauriTime(startIso),
      endTime: tauriTime(endIso),
    });
  }
  return previewTrack(satelliteName, startIso, endIso);
}

function tauriTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    date.getUTCFullYear() + "-" + pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) +
    " " + pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" + pad(date.getUTCSeconds())
  );
}

/** 浏览器预览是否已有可展示的数据：没跑过就返回空，保证新任务是空白的 */
function previewHasRun(): boolean {
  return Boolean(useStore.getState().currentTask?.lastRunAt);
}

export async function fetchWindowsPage(page: number, pageSize: number, filters: WindowFilters): Promise<WindowPage> {
  if (isTauriRuntime) {
    return invoke<WindowPage>("get_windows_paginated", { page, pageSize, filters });
  }
  if (!previewHasRun()) return { data: [], total: 0, maxScore: 0 };
  return previewWindowPage(page, pageSize, filters);
}

export async function fetchOccupancy(): Promise<OccupancyCell[]> {
  if (isTauriRuntime) {
    return invoke<OccupancyCell[]>("get_occupancy");
  }
  if (!previewHasRun()) return [];
  return previewOccupancy();
}

export async function fetchStations(): Promise<StationRow[]> {
  if (isTauriRuntime) {
    return invoke<StationRow[]>("get_stations");
  }
  if (!previewHasRun()) return [];
  return previewStations();
}

export async function fetchDbInfo(): Promise<DbInfo | null> {
  if (!isTauriRuntime) return null;
  try {
    return await invoke<DbInfo>("get_db_info");
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 真实计算：拉起 Python 引擎（Windows 下隐藏控制台）                    */
/* ------------------------------------------------------------------ */

let previewCancelled = false;

/** 浏览器预览的假进度：只为让界面可看，桌面端永远不会走到这里 */
async function previewCalculation(): Promise<void> {
  const store = useStore.getState();
  previewCancelled = false;
  for (let step = 1; step <= 20; step += 1) {
    await new Promise((resolve) => setTimeout(resolve, 90));
    if (previewCancelled) return;
    store.setCalcProgress(step * 500, 10000);
  }
  store.setCalcProgress(10000, 10000);
  store.setDbInfo({
    dbPath: "preview://memory",
    total: 600000,
    scheduled: 11582,
    maxScore: 5,
    stations: 10,
    mode: "preview",
    generatedAt: new Date().toISOString(),
  });
  store.finishCalc();
  store.bumpDbRevision();
}

export async function startRealCalculation(options: RealCalcOptions): Promise<void> {
  const store = useStore.getState();
  if (store.calc.running) return;
  store.beginCalc(0);
  store.setDbMissing(false);

  if (!isTauriRuntime) {
    store.pushLog("warn", "浏览器预览：没有 Tauri / Python，本次用预览数据填充界面", "engine");
    await previewCalculation();
    return;
  }

  try {
    await invoke("start_real_calculation", { options });
  } catch (error) {
    store.failCalc(String(error));
  }
}

export async function cancelCalculation(): Promise<void> {
  previewCancelled = true;
  if (isTauriRuntime) {
    try {
      await invoke("cancel_planning");
    } catch {
      /* 后端已结束或未运行时忽略 */
    }
  }
  useStore.getState().cancelCalc();
}

/* ------------------------------------------------------------------ */
/* 导入：读取本地文本文件（TLE / 站址 / 窗口表）                          */
/* ------------------------------------------------------------------ */

export async function readTextFile(path: string, maxBytes?: number): Promise<string> {
  if (!isTauriRuntime) {
    throw new Error("浏览器无法直接读取本地路径，请用「点击选择文件」");
  }
  return invoke<string>("read_text_file", { path, maxBytes });
}

/** 优先级清单落盘（桌面端）：把内容写到应用数据目录并返回真实路径 */
export async function savePriorityFile(level: PriorityLevel, content: string): Promise<string | null> {
  if (!isTauriRuntime) return null;
  return invoke<string>("save_priority_file", { level, content });
}

/* ------------------------------------------------------------------ */
/* 环境探测                                                            */
/* ------------------------------------------------------------------ */

export async function probeEnvironment(): Promise<EnvironmentInfo> {
  const base: EnvironmentInfo = {
    pythonPath: null,
    sidecarPath: null,
    platform: typeof navigator === "undefined" ? "unknown" : navigator.platform,
    tauri: isTauriRuntime,
  };
  if (!isTauriRuntime) return base;
  try {
    const environment = await invoke<EnvironmentInfo>("probe_environment");
    return { ...environment, tauri: true };
  } catch {
    return base;
  }
}

/** 探测地球动力学模型包（EOP/EGM2008/NRLMSISE/DE440/DEM） */
export async function probeEarthModel(path: string | null): Promise<EarthModelStatus> {
  if (!isTauriRuntime) {
    return { available: false, detail: "浏览器预览不支持本地模型包探测", path };
  }
  try {
    return await invoke<EarthModelStatus>("probe_earth_model", { path });
  } catch (error) {
    return { available: false, detail: String(error), path };
  }
}

/* ------------------------------------------------------------------ */
/* 导出已加载的窗口                                                     */
/* ------------------------------------------------------------------ */

export interface ExportRow {
  station: string;
  sat_id: string;
  start_utc: string;
  end_utc: string;
  dwell_s: number;
  points: number;
  score: number;
}

const CSV_HEADER = "station,sat_id,start_utc,end_utc,dwell_s,points,score";

function toUtcSeconds(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    date.getUTCFullYear() +
    "-" +
    pad(date.getUTCMonth() + 1) +
    "-" +
    pad(date.getUTCDate()) +
    " " +
    pad(date.getUTCHours()) +
    ":" +
    pad(date.getUTCMinutes()) +
    ":" +
    pad(date.getUTCSeconds())
  );
}

export function toExportRows(windows: WindowData[]): ExportRow[] {
  return windows.map((window) => {
    const startMs = Date.parse(window.startTime);
    return {
      station: window.station,
      sat_id: window.satellite,
      start_utc: toUtcSeconds(startMs),
      end_utc: toUtcSeconds(startMs + window.duration * 1000),
      dwell_s: window.duration,
      points: Math.round(window.score),
      score: Number(window.score.toFixed(3)),
    };
  });
}

/** 导出赛题格式的提交 JSON（按任务全量），并返回校验报告 */
export async function exportSubmission(taskId: string): Promise<ExportReport> {
  if (!isTauriRuntime) {
    throw new Error("浏览器预览不能导出提交文件，请在桌面端操作");
  }
  return invoke<ExportReport>("export_submission", { taskId });
}

export async function exportWindows(windows: WindowData[]): Promise<string | null> {
  const store = useStore.getState();
  if (windows.length === 0) {
    store.pushAlert("warn", "当前还没有已加载的窗口，先滚动列表加载一页再导出");
    return null;
  }
  const rows = toExportRows(windows);

  if (isTauriRuntime) {
    try {
      const path = await invoke<string>("export_result", { rows });
      store.pushLog("info", "导出完成：已加载的 " + rows.length + " 条，文件 " + path, "export");
      store.pushAlert("info", "已导出已加载的 " + rows.length + " 条窗口到 " + path);
      return path;
    } catch (error) {
      store.pushLog("error", "导出失败：" + String(error), "export");
      store.pushAlert("error", "导出失败：" + String(error));
      return null;
    }
  }

  const body = rows
    .map((row) => [row.station, row.sat_id, row.start_utc, row.end_utc, row.dwell_s, row.points, row.score].join(","))
    .join("\n");
  const blob = new Blob(["\ufeff" + CSV_HEADER + "\n" + body], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "schedule_plan.csv";
  link.click();
  URL.revokeObjectURL(url);
  store.pushLog("info", "浏览器模式导出：schedule_plan.csv（" + rows.length + " 行，仅已加载部分）", "export");
  return "schedule_plan.csv";
}