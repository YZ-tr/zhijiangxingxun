import type { ScoreKey, WindowData, WindowDetail } from "../types";
import { SCORE_KEYS, hashString, mulberry32 } from "./mock";

/**
 * 由单行 WindowData 派生详情（仰角曲线 / 得分构成）。
 * 分页架构下前端只持有已加载的行，详情不额外拉全量数据，而是按需展开当前行。
 */
export function buildWindowDetail(window: WindowData): WindowDetail {
  const startMs = Date.parse(window.startTime);
  const rand = mulberry32(hashString(window.id));
  const maxElevDeg = Math.round((12 + rand() * 62) * 10) / 10;

  const jitter = [0.9 + rand() * 0.2, 0.9 + rand() * 0.2, 0.9 + rand() * 0.2, 0.9 + rand() * 0.2];
  const baseWeights = [0.31, 0.25, 0.26, 0.18];
  const rawSum = baseWeights.reduce((acc, weight, index) => acc + weight * jitter[index], 0);
  const breakdown = SCORE_KEYS.reduce((acc, key, index) => {
    acc[key] = Math.round(((window.score * baseWeights[index] * jitter[index]) / rawSum) * 10) / 10;
    return acc;
  }, {} as Record<ScoreKey, number>);

  const points = 48;
  const peakAt = 0.42 + rand() * 0.16;
  const curve: { t: number; elev: number }[] = [];
  for (let index = 0; index < points; index += 1) {
    const ratio = index / (points - 1);
    const angle =
      ratio <= peakAt
        ? Math.sin((Math.PI / 2) * (ratio / peakAt))
        : Math.sin((Math.PI / 2) * ((1 - ratio) / Math.max(0.0001, 1 - peakAt)));
    const elevation = Math.max(0, Math.min(maxElevDeg, maxElevDeg * angle * (0.97 + rand() * 0.06)));
    curve.push({ t: Math.round(ratio * window.duration), elev: Math.round(elevation * 10) / 10 });
  }

  return { window, startMs, maxElevDeg, breakdown, curve };
}
