/** 导入解析：TLE 计数、站址文件（支持 final-codes 的 "编号:经度,纬度,海拔" 与 CSV 两种格式）。 */
import type { GroundStation } from "../types";

const STATION_COLORS = ["#4fa3c0", "#5b9b93", "#7a8fa4", "#c8a45c", "#8f7f9e"];

/** 优先级清单：逗号/空格分隔的编目号，返回条目数 */
export function countPriorityEntries(text: string): number {
  return text.split(/[,\s]+/).filter((token) => token.trim().length > 0).length;
}

export function countTleLines(text: string): number {
  return text.split(/\r?\n/).filter((line) => line.trim().startsWith("1 ")).length;
}

/**
 * 站址解析：
 *   · final-codes 原始格式：1：-3.609548, 25.473033,273（GBK/UTF-8 均可，经度可 >180）
 *   · 通用 CSV：name,code,lat,lon,alt,min_elev
 */
export function parseStationText(text: string): GroundStation[] {
  const rows = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (rows.length === 0) return [];

  const stations: GroundStation[] = [];
  for (const row of rows) {
    const normalized = row.replace("：", ":");
    const colon = normalized.indexOf(":");
    const head = colon > 0 ? normalized.slice(0, colon).trim() : "";
    if (colon > 0 && /^\d+$/.test(head)) {
      const parts = normalized
        .slice(colon + 1)
        .replace("，", ",")
        .split(",")
        .map((cell) => cell.trim());
      if (parts.length < 2) continue;
      const lon = Number(parts[0]);
      const lat = Number(parts[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const altM = parts[2] ? Number(parts[2]) : 0;
      const id = head;
      stations.push({
        id,
        name: "STA-" + id.padStart(2, "0"),
        code: "S" + id.padStart(2, "0"),
        lon: lon > 180 ? lon - 360 : lon,
        lat,
        altM: Number.isFinite(altM) ? altM : 0,
        minElevDeg: 10,
        color: STATION_COLORS[(stations.length + 1) % STATION_COLORS.length],
      });
      continue;
    }

    const cols = row.split(/[,\t;]/).map((cell) => cell.trim());
    if (cols.length < 4) continue;
    if (/name|station|站/i.test(cols[0]) && Number.isNaN(Number(cols[2]))) continue;
    const lat = Number(cols[2]);
    const lon = Number(cols[3]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const name = cols[0] || "ST" + (stations.length + 1);
    const altM = Number(cols[4]);
    const minElev = Number(cols[5]);
    stations.push({
      id: "ST" + String(stations.length + 1).padStart(2, "0"),
      name,
      code: (cols[1] || name.slice(0, 3)).toUpperCase().slice(0, 4),
      lon,
      lat,
      altM: Number.isFinite(altM) ? altM : 0,
      minElevDeg: Number.isFinite(minElev) ? minElev : 10,
      color: STATION_COLORS[stations.length % STATION_COLORS.length],
    });
  }
  return stations;
}