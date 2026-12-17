/** 时间 / 数值格式化：全站统一口径，表格里一律等宽字体显示。 */

const pad = (value: number) => String(value).padStart(2, "0");

export function fmtDateTime(ms: number): string {
  const date = new Date(ms);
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
    pad(date.getUTCSeconds()) +
    " UTC"
  );
}

/** 表格列用：MM-DD HH:mm */
export function fmtShortTime(ms: number): string {
  const date = new Date(ms);
  return pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) + " " + pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes());
}

/** ISO 字符串版本：MM-DD HH:mm（分页数据的 startTime 是 ISO） */
export function fmtShortTimeIso(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "--" : fmtShortTime(ms);
}

/** ISO 字符串版本：YYYY-MM-DD HH:mm:ss UTC */
export function fmtDateTimeIso(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : fmtDateTime(ms);
}

/** 传给 Python 引擎的时间格式：YYYY-MM-DD HH:mm:ss（UTC） */
export function toEngineTime(iso: string): string {
  const date = new Date(iso);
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

/** 解析 "YYYY-MM-DD HH:mm[:ss]"（按 UTC）或带 Z 的 ISO；失败返回 null */
export function parseEngineTime(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(" ", "T");
  const withZone = /Z$|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + "Z";
  const parsed = Date.parse(withZone);
  if (Number.isNaN(parsed)) return null;
  return parsed;
}

/** 甘特图横轴用：MM-DD HH:00 */
export function fmtHour(ms: number): string {
  const date = new Date(ms);
  return pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) + " " + pad(date.getUTCHours()) + ":00";
}

/** 日志时间戳：全应用按 UTC 显示（与任务时域/表格一致），抬头标了 "UTC" */
export function fmtClock(ms: number): string {
  const date = new Date(ms);
  return pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" + pad(date.getUTCSeconds());
}

/** 同一时刻的本地时间，用来做悬停提示，避免"日志时间和墙上钟对不上" */
export function fmtLocalDateTime(ms: number): string {
  const date = new Date(ms);
  return (
    date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " +
    pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds()) +
    "（本地时间）"
  );
}

export function fmtDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return total + " s";
  if (total >= 3600) {
    // 地球静止轨道目标的可视窗口可达数小时
    return Math.floor(total / 3600) + "h" + pad(Math.floor((total % 3600) / 60)) + "m";
  }
  return Math.floor(total / 60) + "m" + pad(total % 60) + "s";
}

export function fmtNumber(value: number): string {
  return value.toLocaleString("en-US");
}

export function fmtScore(value: number): string {
  return value.toFixed(1);
}

export function fmtElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return pad(Math.floor(total / 60)) + ":" + pad(total % 60);
}
/* ------------------------------------------------------------------ */
/* 赛题时域：2026-07-31T00:00:00Z ~ 2026-08-06T23:59:59Z                */
/* ------------------------------------------------------------------ */

export const TASK_MIN_START_MS = Date.parse("2026-07-31T00:00:00Z");
export const TASK_MAX_END_MS = Date.parse("2026-08-06T23:59:59Z");

/** 把开始时间钳进赛题允许的时域；时长允许 1–720 h（结束时间由 effectiveEndMs 再夹一次） */
export function clampTaskWindow(startUtc: string, horizonHours: number): { startUtc: string; horizonHours: number } {
  const parsed = Date.parse(startUtc);
  const start = Math.min(
    Math.max(Number.isFinite(parsed) ? parsed : TASK_MIN_START_MS, TASK_MIN_START_MS),
    TASK_MAX_END_MS - 3600 * 1000,
  );
  const hours = Math.min(Math.max(1, Math.round(horizonHours)), 720);
  return { startUtc: new Date(start).toISOString(), horizonHours: hours };
}

/** 实际计算用的结束时刻：起点 + 时长，但不越过赛题时域上限 */
export function effectiveEndMs(startUtc: string, horizonHours: number): number {
  const start = Date.parse(startUtc);
  const base = Number.isFinite(start) ? start : TASK_MIN_START_MS;
  return Math.min(base + horizonHours * 3600 * 1000, TASK_MAX_END_MS);
}

/** 时长的人类可读写法：168 h -> 7 天 */
export function horizonLabel(hours: number): string {
  if (hours % 24 === 0) return hours / 24 + " 天";
  if (hours > 24) return Math.floor(hours / 24) + " 天 " + (hours % 24) + " h";
  return hours + " h";
}