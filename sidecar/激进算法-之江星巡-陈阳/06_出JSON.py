# -*- coding: utf-8 -*-
r"""出JSON.py —— 把排班 CSV 转成决赛要求的 JSON。

输出格式（见 决赛/赛题四.md）：
    [{"noradId": 28446, "siteCode": "site_1",
      "startTime": "2026-08-01T10:01:00Z", "endTime": "2026-08-01T10:04:30Z"}, ...]
按站点分组、组内按开始时间升序。

用法：
    python 出JSON.py --schedule ..\schedule_决赛_均衡.csv --out 方案.json
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import os
import sys

EP = dt.timezone.utc
FMT = "%Y-%m-%d %H:%M:%S"

# 决赛允许的时间范围
H0 = "2026-07-31T00:00:00Z"
H1 = "2026-08-06T23:59:59Z"


def iso(ts: str) -> str:
    return ts.replace(" ", "T") + "Z"


def main():
    ap = argparse.ArgumentParser(description="排班 CSV -> 决赛 JSON")
    ap.add_argument("--schedule", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--min-dur", type=float, default=120.0)
    ap.add_argument("--max-dur", type=float, default=240.0)
    ap.add_argument("--guard", type=float, default=30.0)
    ap.add_argument("--cooldown-hours", type=float, default=48.0)
    ap.add_argument("--windows", default=None,
                    help="可选：用于提交前窗口自检的 windows CSV（建议传 windows_safe.csv）")
    args = ap.parse_args()

    rows = []
    with io.open(args.schedule, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            st = int(r["station"])
            sat = int(r["sat_id"])
            a, b = r["start_utc"].strip(), r["end_utc"].strip()
            d = float(r["dwell_s"])
            rows.append({"station": st, "sat": sat, "a": a, "b": b, "d": d})

    # 排序：按站点、再按开始时间
    rows.sort(key=lambda x: (x["station"], x["a"]))

    # ---- 自检 ----
    bad = 0
    for x in rows:
        if not (H0 <= iso(x["a"]) and iso(x["b"]) <= H1):
            print(f"  [越界] 站{x['station']} 星{x['sat']} {x['a']} ~ {x['b']}")
            bad += 1
        if x["d"] < args.min_dur - 1e-6:
            print(f"  [过短] 站{x['station']} 星{x['sat']} {x['a']} 时长 {x['d']}")
            bad += 1
    # 站点切换
    prev = {}
    for x in rows:
        p = prev.get(x["station"])
        if p is not None:
            t0 = dt.datetime.strptime(p, FMT).replace(tzinfo=EP).timestamp()
            t1 = dt.datetime.strptime(x["a"], FMT).replace(tzinfo=EP).timestamp()
            if t1 - t0 < args.guard - 1e-6:
                bad += 1
        prev[x["station"]] = x["b"]
    # 48 小时
    by_sat = {}
    for x in rows:
        by_sat.setdefault(x["sat"], []).append(x)
    for sat, lst in by_sat.items():
        lst.sort(key=lambda y: y["a"])
        for p, q in zip(lst, lst[1:]):
            t0 = dt.datetime.strptime(p["b"], FMT).replace(tzinfo=EP).timestamp()
            t1 = dt.datetime.strptime(q["a"], FMT).replace(tzinfo=EP).timestamp()
            if t1 - t0 < args.cooldown_hours * 3600 - 1e-6:
                bad += 1

    # 可选：提交前窗口自检，防止无匹配/超窗任务被导出
    if args.windows:
        win = {}
        with io.open(args.windows, encoding="utf-8-sig", newline="") as fh:
            for r in csv.DictReader(fh):
                key = (int(r["sat_id"]), int(r["station"]))
                win.setdefault(key, []).append(
                    (dt.datetime.strptime(r["start_time"], FMT),
                     dt.datetime.strptime(r["end_time"], FMT)))
        for x in rows:
            a = dt.datetime.strptime(x["a"], FMT)
            b = dt.datetime.strptime(x["b"], FMT)
            ok = any(wa <= a and b <= wb for wa, wb in win.get((x["sat"], x["station"]), ()))
            if not ok:
                print(f"  [无匹配] 站{x['station']} 星{x['sat']} {x['a']} ~ {x['b']}")
                bad += 1

    out = []
    for x in rows:
        out.append({
            "noradId": x["sat"],
            "siteCode": f"site_{x['station']}",
            "startTime": iso(x["a"]),
            "endTime": iso(x["b"]),
        })

    with io.open(args.out, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=None, separators=(",", ":"))
        fh.write("\n")

    sites = sorted({x["station"] for x in rows})
    print(f"观测条数 : {len(out):,}")
    print(f"覆盖目标 : {len(by_sat):,}")
    print(f"站点     : {len(sites)} 个 -> site_{sites[0]} ... site_{sites[-1]}")
    print(f"自检问题 : {bad}")
    print(f"输出     : {args.out}  ({os.path.getsize(args.out)/1024/1024:.1f} MB)")
    if bad:
        sys.exit(1)


if __name__ == "__main__":
    main()
