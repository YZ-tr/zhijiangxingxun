/** 拖拽/选择文件后的归类与入库（Tauri 下拿到绝对路径，浏览器下只有文本）。 */
import { readTextFile } from "./backend";
import { useStore } from "../store/useStore";
import { countPriorityEntries, countTleLines, parseStationText } from "./importers";
import type { PriorityLevel } from "../types";

/** 按文件名判断优先级等级（高/中/低，或 high/mid/low） */
export function priorityLevelOf(fileName: string): PriorityLevel | null {
  const lower = fileName.toLowerCase();
  if (/高优先|high/.test(lower)) return "high";
  if (/中优先|mid|medium/.test(lower)) return "mid";
  if (/低优先|low/.test(lower)) return "low";
  return null;
}

function baseName(path: string): string {
  const segments = path.split(/[\\/]/);
  return segments[segments.length - 1] || path;
}

/** 按绝对路径导入（Tauri 原生拖拽会给出真实路径） */
export async function importByPath(path: string): Promise<void> {
  const store = useStore.getState();
  if (!store.currentTask) return;
  const fileName = baseName(path);
  const lower = fileName.toLowerCase();

  if (lower.endsWith(".csv")) {
    store.pushLog(
      "warn",
      "窗口表 / 计划表由算法重新计算，不再读取现成 CSV：" + fileName,
      "import",
    );
    return;
  }
  const level = lower.endsWith(".txt") ? priorityLevelOf(fileName) : null;
  if (level) {
    try {
      const text = await readTextFile(path, 1024 * 1024);
      store.setPriorityFile(level, { fileName, path, count: countPriorityEntries(text) });
    } catch (error) {
      store.pushLog("warn", "读取优先级文件失败：" + String(error), "import");
    }
    return;
  }
  if (lower.endsWith(".txt") || lower.endsWith(".tle")) {
    let text: string;
    try {
      text = await readTextFile(path, 4 * 1024 * 1024);
    } catch (error) {
      store.pushLog("warn", "读取失败：" + String(error), "import");
      return;
    }
    await importByContent(fileName, text, path);
    return;
  }
  store.pushLog("warn", "不支持的文件类型：" + fileName, "import");
}

/** 用文件文本判断类型（浏览器选择文件时走这里） */
export async function importByContent(fileName: string, text: string, path?: string): Promise<void> {
  const store = useStore.getState();
  if (!store.currentTask) return;

  const level = priorityLevelOf(fileName);
  if (level) {
    store.setPriorityFile(level, { fileName, path: path ?? null, count: countPriorityEntries(text) });
    return;
  }

  const tleCount = countTleLines(text);
  if (tleCount > 0) {
    store.importTrajectory({
      fileName,
      count: tleCount,
      path,
      message: "TLE 两行根数 " + tleCount + " 组",
    });
    return;
  }

  const stations = parseStationText(text);
  if (stations.length > 0) {
    store.importStations({
      fileName,
      stations,
      path,
      count: stations.length,
      message: "解析 " + stations.length + " 个地面站",
    });
    return;
  }

  store.pushLog("warn", "无法识别文件内容：" + fileName, "import");
}