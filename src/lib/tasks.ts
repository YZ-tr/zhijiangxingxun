/**
 * 任务配置的持久化通道：
 *   桌面端 -> Rust 的 save_task_config / get_all_tasks / delete_task
 *   浏览器 -> localStorage（仅用于预览版看界面）
 */
import { invoke } from "@tauri-apps/api/core";
import type { TaskConfig, TaskStatusCode } from "../types";
import { isTauriRuntime } from "./backend";
import { emptyTaskFiles } from "../store/useStore";

const PREVIEW_KEY = "satobs.tasks.preview";

export const TASK_STATUS_LABEL: Record<TaskStatusCode, string> = {
  draft: "草稿",
  configuring: "待计算",
  calculating: "计算中",
  done: "已完成",
  failed: "失败",
};

export const TASK_STATUS_TONE: Record<TaskStatusCode, "warn" | "primary" | "ok" | "danger"> = {
  draft: "warn",
  configuring: "primary",
  calculating: "primary",
  done: "ok",
  failed: "danger",
};

/** 兼容老版本/缺字段的 JSON */
export function normalizeTask(raw: Partial<TaskConfig>): TaskConfig {
  const now = new Date().toISOString();
  return {
    id: String(raw.id ?? ""),
    name: String(raw.name ?? "未命名观测任务"),
    createdAt: String(raw.createdAt ?? now),
    updatedAt: String(raw.updatedAt ?? raw.createdAt ?? now),
    status: (raw.status as TaskStatusCode) ?? "draft",
    filePaths: { ...emptyTaskFiles(), ...(raw.filePaths ?? {}) },
    startUtc: String(raw.startUtc ?? now),
    horizonHours: Number(raw.horizonHours ?? 144),
    calcOptions: { stepSeconds: 60, maxSats: 0, illum: true, algorithm: "balanced", ...(raw.calcOptions ?? {}) },
    dbPath: raw.dbPath ?? null,
    totalWindows: Number(raw.totalWindows ?? 0),
    scheduledWindows: Number(raw.scheduledWindows ?? 0),
    lastRunAt: raw.lastRunAt ?? null,
  };
}

function readPreview(): TaskConfig[] {
  try {
    const raw = window.localStorage.getItem(PREVIEW_KEY);
    const parsed = raw ? (JSON.parse(raw) as TaskConfig[]) : [];
    return Array.isArray(parsed) ? parsed.map(normalizeTask) : [];
  } catch {
    return [];
  }
}

function writePreview(tasks: TaskConfig[]): void {
  window.localStorage.setItem(PREVIEW_KEY, JSON.stringify(tasks));
}

export async function saveTaskConfig(task: TaskConfig): Promise<void> {
  if (!isTauriRuntime) {
    const tasks = readPreview().filter((item) => item.id !== task.id);
    tasks.push(task);
    writePreview(tasks);
    return;
  }
  await invoke("save_task_config", { taskJson: JSON.stringify(task) });
}

export async function getSavedTasks(): Promise<TaskConfig[]> {
  if (!isTauriRuntime) {
    return readPreview().sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  }
  const raw = await invoke<string[]>("get_all_tasks");
  const tasks: TaskConfig[] = [];
  for (const item of raw) {
    try {
      const parsed = JSON.parse(item) as TaskConfig;
      if (parsed && parsed.id) tasks.push(normalizeTask(parsed));
    } catch {
      // 单个坏文件不影响列表
    }
  }
  return tasks.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
}

export async function deleteSavedTask(taskId: string): Promise<void> {
  if (!isTauriRuntime) {
    writePreview(readPreview().filter((item) => item.id !== taskId));
    return;
  }
  await invoke("delete_task", { taskId });
}