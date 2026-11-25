import { invoke } from "@tauri-apps/api/core";
import type { EnvironmentInfo, PlanRequest, WindowData } from "../types";
import { useStore } from "../store/useStore";

/** 是否运行在 Tauri 容器内；浏览器直开 vite dev 时为 false（用本地模拟进度兜底） */
export const isTauriRuntime =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>);

/** 与 Rust 端 start_mock_calculation 保持一致：100 步 × 100 ms */
export const MOCK_TOTAL_STEPS = 100;
export const MOCK_STEP_MS = 100;

/* ------------------------------------------------------------------ */
/* 计算进度：Rust 指令 + calc-progress 事件（浏览器内跑等价模拟）       */
/* ------------------------------------------------------------------ */

let mockTimer: number | null = null;

function stopLocalMock(): void {
  if (mockTimer !== null) {
    window.clearInterval(mockTimer);
    mockTimer = null;
  }
}

function runLocalMockCalculation(): void {
  stopLocalMock();
  let current = 0;
  mockTimer = window.setInterval(() => {
    current += 1;
    const store = useStore.getState();
    store.setCalcProgress(current, MOCK_TOTAL_STEPS);
    if (current >= MOCK_TOTAL_STEPS) {
      stopLocalMock();
      store.finishCalc();
    }
  }, MOCK_STEP_MS);
}

/** 开始规划：调用 Rust 指令 start_mock_calculation，无 Tauri 时用同节奏的本地模拟 */
export async function startMockCalculation(): Promise<void> {
  const store = useStore.getState();
  store.beginCalc(MOCK_TOTAL_STEPS);

  if (isTauriRuntime) {
    try {
      await invoke("start_mock_calculation");
      store.pushLog("info", "已下发 Rust 指令 start_mock_calculation（100 步 / 100 ms）", "solver");
      return;
    } catch (error) {
      store.pushLog("warn", "start_mock_calculation 调用失败，退回本地模拟：" + String(error), "solver");
      store.pushAlert("warn", "Rust 后端不可用，已切换为本地模拟进度");
    }
  } else {
    store.pushLog("info", "浏览器预览：Tauri IPC 不可用，使用本地模拟进度（100 步 × 100 ms）", "solver");
  }
  runLocalMockCalculation();
}

/** 取消：通知 Rust 置取消位，同时停掉本地定时器 */
export async function cancelCalculation(): Promise<void> {
  stopLocalMock();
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

/* ------------------------------------------------------------------ */
/* 导出：当前已加载的窗口（分页架构下不导出全量）                       */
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

/* ------------------------------------------------------------------ */
/* 第三阶段预留：Python Sidecar 真实算法                               */
/* ------------------------------------------------------------------ */

export async function startPlanningSidecar(request: PlanRequest): Promise<void> {
  const store = useStore.getState();
  if (!isTauriRuntime) {
    store.pushLog("warn", "浏览器预览不支持 Sidecar，请用 pnpm tauri dev 启动桌面端", "solver");
    return;
  }
  try {
    await invoke("start_planning", { request });
    store.pushLog("info", "已下发规划任务到 Rust 后端（Sidecar 管道）", "solver");
  } catch (error) {
    store.pushLog("error", "Sidecar 启动失败：" + String(error), "solver");
    store.failCalc(String(error));
  }
}
