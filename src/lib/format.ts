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

/** 甘特图横轴用：MM-DD HH:00 */
export function fmtHour(ms: number): string {
  const date = new Date(ms);
  return pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate()) + " " + pad(date.getUTCHours()) + ":00";
}

export function fmtClock(ms: number): string {
  const date = new Date(ms);
  return pad(date.getUTCHours()) + ":" + pad(date.getUTCMinutes()) + ":" + pad(date.getUTCSeconds());
}

export function fmtDuration(seconds: number): string {
  const total = Math.round(seconds);
  if (total < 60) return total + " s";
  const minutes = Math.floor(total / 60);
  return minutes + "m" + pad(total % 60) + "s";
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
