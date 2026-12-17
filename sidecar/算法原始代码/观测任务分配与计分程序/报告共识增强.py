# -*- coding: utf-8 -*-
"""从多份评分报告的 valid 观测构建共识计划。

- 以指定底座报告的有效观测为基础（默认 311-乔义杰，15,186 条，0 约束错误）；
- 将其他报告所有 valid 观测去重为候选池；
- 按“未覆盖目标优先、分值密度优先”增量插入；
- 只插入官方已判 valid 的观测，因此不会新增 no_match。
"""
from __future__ import annotations

import bisect
import collections
import csv
import datetime as dt
import glob
import json
import os
import sys

TEMP = os.environ.get("REPORT_DIR", r"C:\Users\Yjx2008\AppData\Local\Temp")
OUT_DIR = os.path.dirname(os.path.abspath(__file__))


def parse(z: str) -> dt.datetime:
    return dt.datetime.fromisoformat(z.replace("Z", "+00:00"))


def frac(d: float) -> float:
    if d < 120:
        return 0.0
    if d >= 240:
        return 1.0
    return 0.6 + 0.4 * (d - 120) / 120


def load_reports():
    reports = []
    for p in glob.glob(os.path.join(TEMP, "*_报告*.json")):
        try:
            reports.append((p, json.load(open(p, encoding="utf-8"))))
        except Exception:
            pass
    return reports


def main() -> int:
    base_name = sys.argv[1] if len(sys.argv) > 1 else "311-乔义杰_报告.json"
    out_path = sys.argv[2] if len(sys.argv) > 2 else os.path.join(OUT_DIR, "consensus_plus.csv")
    cap3 = "--no-cap" not in sys.argv
    reports = load_reports()
    base = None
    for p, d in reports:
        if os.path.basename(p) == base_name:
            base = [x for x in d.get("observations", []) if x.get("valid")]
    if not base:
        print("找不到底座报告")
        return 2

    pool = {}
    for _p, d in reports:
        for x in d.get("observations", []):
            if not x.get("valid"):
                continue
            k = (int(x["noradId"]), x["siteCode"], x["startTime"])
            cur = pool.get(k)
            if cur is None or x.get("effective_duration", 0) > cur.get("effective_duration", 0):
                pool[k] = x

    st = collections.defaultdict(list)
    sat = collections.defaultdict(list)
    covered = set()
    chosen = []

    def add(x):
        sid = int(x["noradId"])
        site = x["siteCode"]
        a, b = parse(x["startTime"]), parse(x["endTime"])
        st[site].append((a, b))
        st[site].sort()
        sat[sid].append((a, b))
        sat[sid].sort()
        covered.add(sid)
        chosen.append(x)

    for x in base:
        add(x)

    def ok_station(site, a, b):
        arr = st[site]
        i = bisect.bisect_left(arr, (a, dt.datetime.min.replace(tzinfo=dt.timezone.utc)))
        for u, v in arr[max(0, i - 3):i + 3]:
            if not (b + dt.timedelta(seconds=30) <= u or v + dt.timedelta(seconds=30) <= a):
                return False
        return True

    def ok_sat(sid, a, b):
        arr = sat[sid]
        if len(arr) >= 3:
            return False
        for u, v in arr:
            if not (b + dt.timedelta(hours=48) <= u or v + dt.timedelta(hours=48) <= a):
                return False
        return True

    candidates = list(pool.values())
    if "--score-only" in sys.argv:
        candidates.sort(key=lambda x: -float(x["base_score"]) * frac(float(x["effective_duration"])) /
                        max(float(x["effective_duration"]) + 30.0, 1.0))
    else:
        candidates.sort(key=lambda x: (
            int(x["noradId"]) in covered,
            -float(x["base_score"]) * frac(float(x["effective_duration"])) /
            max(float(x["effective_duration"]) + 30.0, 1.0),
        ))
    added = 0
    for x in candidates:
        sid = int(x["noradId"])
        site = x["siteCode"]
        a, b = parse(x["startTime"]), parse(x["endTime"])
        d = float(x["effective_duration"])
        if d < 120:
            continue
        if not ok_station(site, a, b) or not ok_sat(sid, a, b):
            continue
        add(x)
        added += 1

    if cap3:
        keep = []
        by_sat = collections.defaultdict(list)
        for x in chosen:
            by_sat[int(x["noradId"])].append(x)
        for _sid, lst in by_sat.items():
            lst.sort(key=lambda x: (-float(x["base_score"]) * frac(float(x["effective_duration"])),
                                    -float(x["effective_duration"]), x["startTime"]))
            keep.extend(lst[:3])
        chosen = keep

    chosen.sort(key=lambda x: (x["siteCode"], x["startTime"], int(x["noradId"])))
    score = sum(float(x["base_score"]) * frac(float(x["effective_duration"])) for x in chosen)
    with open(out_path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station", "sat_id", "start_utc", "end_utc", "dwell_s", "points", "score"])
        for x in chosen:
            d = float(x["effective_duration"])
            w.writerow([x["siteCode"].split("_")[1], int(x["noradId"]),
                        x["startTime"].replace("T", " ").replace("Z", ""),
                        x["endTime"].replace("T", " ").replace("Z", ""),
                        f"{d:.1f}", int(x["base_score"]),
                        f"{float(x['base_score']) * frac(d):.3f}"])
    print(f"底座 {len(base):,} + 增量 {added:,} = {len(chosen):,}")
    print(f"覆盖 {len(covered):,}，得分 {score:,.4f} -> {out_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
