# -*- coding: utf-8 -*-
"""评分器.py —— 按决赛规则给方案打分（本地复现官方判定）。

规则（决赛/赛题四.md）：
    · 有效时长 = 观测区间与可见窗口的交集，<120 s 判硬错误
    · 与窗口偏差 ≤1 s 正常；1–5 s 软错误（该条 ×50%）；>5 s 且无交集 硬错误
    · 同站相邻观测间隔 <30 s 判硬错误
    · 同目标相邻两次间隔 <48 h，第二次起不计分
    · 错误率 = max(0, 1 − (硬错误 + 软错误) / 覆盖卫星数)
    · 最终得分 = 有效得分累加 × 错误率

用法：
    python 评分器.py --plan 方案.json --windows windows_final_xxx.csv
    python 评分器.py --plan 方案.json --windows ... --shrink 3   # 模拟官方窗口比我们小 3 s
"""
from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import io
import json

EP = dt.timezone.utc
FMT = "%Y-%m-%d %H:%M:%S"


def ts(s: str) -> float:
    s = s.replace("T", " ").replace("Z", "").strip()
    return dt.datetime.strptime(s, FMT).replace(tzinfo=EP).timestamp()


def frac(d: float) -> float:
    if d <= 120:
        return 0.6
    if d >= 240:
        return 1.0
    return 0.6 + 0.4 * (d - 120) / 120


def main():
    ap = argparse.ArgumentParser(description="决赛方案评分器")
    ap.add_argument("--plan", required=True)
    ap.add_argument("--windows", required=True)
    ap.add_argument("--shrink", type=float, default=0.0,
                    help="每个窗口两端各收缩 N 秒后再评判（模拟官方窗口比我们更严）")
    ap.add_argument("--cooldown-hours", type=float, default=48.0)
    ap.add_argument("--guard", type=float, default=30.0)
    args = ap.parse_args()

    # ---- 窗口 ----
    win = collections.defaultdict(list)
    pts = {}
    with io.open(args.windows, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            k = (int(r["sat_id"]), int(r["station"]))
            win[k].append((ts(r["start_time"]) + args.shrink,
                           ts(r["end_time"]) - args.shrink))
            pts.setdefault(k[0], int(r["points"]))
    for k in win:
        iv = sorted(win[k])
        m = [list(iv[0])]
        for x, y in iv[1:]:
            if x <= m[-1][1]:
                m[-1][1] = max(m[-1][1], y)
            else:
                m.append([x, y])
        win[k] = [tuple(z) for z in m if z[1] > z[0]]

    # ---- 方案 ----
    with io.open(args.plan, encoding="utf-8") as fh:
        plan = json.load(fh)
    obs = []
    for o in plan:
        st = int(str(o["siteCode"]).split("_")[1])
        obs.append({"sat": int(o["noradId"]), "st": st,
                    "a": ts(o["startTime"]), "b": ts(o["endTime"])})
    obs.sort(key=lambda x: (x["st"], x["a"]))

    # ---- 1) 交集 / 偏差 ----
    hard = soft = ok = 0
    reason = collections.Counter()
    for o in obs:
        iv = win.get((o["sat"], o["st"]), [])
        best = 0.0
        dev = 0.0
        for ws, we in iv:
            if we <= o["a"] or ws >= o["b"]:
                continue
            ov = min(we, o["b"]) - max(ws, o["a"])
            if ov > best:
                best = ov
                dev = max(max(0.0, ws - o["a"]), max(0.0, o["b"] - we))
        o["eff"] = best
        if best < 120 - 1e-6:
            o["state"] = "hard"
            hard += 1
            reason["交集<120s" if best > 0 else "与窗口无交集"] += 1
        elif dev <= 1.0 + 1e-6:
            o["state"] = "ok"
            ok += 1
        else:
            o["state"] = "soft"
            soft += 1
            reason[f"偏差 {dev:.1f}s"] += 1

    # ---- 2) 站内 30 s ----
    prev_end = {}
    for o in obs:
        pe = prev_end.get(o["st"])
        if pe is not None and o["a"] - pe < args.guard - 1e-6:
            if o["state"] != "hard":
                hard += 1
                o["state"] = "hard"
            reason["站内切换<30s"] += 1
        prev_end[o["st"]] = max(pe or -1e18, o["b"])

    # ---- 3) 48 小时 ----
    by_sat = collections.defaultdict(list)
    for o in obs:
        by_sat[o["sat"]].append(o)
    for sat, lst in by_sat.items():
        lst.sort(key=lambda x: x["a"])
        last_ok_end = None
        for o in lst:
            if last_ok_end is not None and \
                    o["a"] - last_ok_end < args.cooldown_hours * 3600 - 1e-6:
                if o["state"] != "hard":
                    hard += 1
                    o["state"] = "hard"
                reason["48h 内重复"] += 1
                continue
            if o["state"] != "hard":
                last_ok_end = o["b"]

    # ---- 4) 计分 ----
    score = 0.0
    covered = set()
    for o in obs:
        if o["state"] == "hard":
            continue
        f = frac(min(o["eff"], 240.0)) * (0.5 if o["state"] == "soft" else 1.0)
        score += pts.get(o["sat"], 0) * f
        covered.add(o["sat"])

    n_err = hard + soft
    rate = max(0.0, 1.0 - n_err / len(covered)) if covered else 0.0
    final = score * rate

    print("=" * 62)
    print(f"方案      : {args.plan}")
    print(f"窗口表    : {args.windows}" + (f"（两端各收缩 {args.shrink:g} s 后评判）"
                                          if args.shrink else ""))
    print("-" * 62)
    print(f"观测条数  : {len(obs):,}")
    print(f"正常/软/硬: {ok:,} / {soft:,} / {hard:,}")
    print(f"覆盖目标  : {len(covered):,}")
    print(f"有效得分  : {score:,.1f}")
    print(f"错误率    : {rate:.4f}   (1 - {n_err}/{len(covered)})")
    print(f"最终得分  : {final:,.1f}")
    if reason:
        print("-" * 62)
        print("错误构成  :")
        for k, v in reason.most_common(8):
            print(f"   {k:<16}{v:>8,}")


if __name__ == "__main__":
    main()
