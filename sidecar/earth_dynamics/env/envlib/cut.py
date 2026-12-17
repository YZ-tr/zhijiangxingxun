# -*- coding: utf-8 -*-
"""cut.py —— 统一入口：把掩膜后的可用子区间写成窗口表。

列与原窗口表一致（sat_id, sat_name, level, points, station, start_time, end_time, dur_s），
另加 orig_start_time / orig_end_time / orig_dur_s，便于把排程里的
window_start_utc 还原成"原窗口起点"（plan_schedule.py 一行不改）。
"""
from __future__ import annotations

import csv
import datetime as dt

from . import core


def write_windows_env(subs, start, out_path, inset=5, min_dur=120, log=print):
    rows = []
    for row, a, b in subs:
        if b - a < inset + min_dur:
            continue
        rows.append({
            "sat_id": row[0], "sat_name": row[1], "level": row[2], "points": row[3],
            "station": row[4],
            "start_time": core.fmt_utc(start + dt.timedelta(seconds=int(a))),
            "end_time": core.fmt_utc(start + dt.timedelta(seconds=int(b))),
            "dur_s": f"{b - a:.1f}",
            "orig_start_time": row[5], "orig_end_time": row[6], "orig_dur_s": row[7],
        })
    rows.sort(key=lambda r: (int(float(r["station"])), r["start_time"], int(float(r["sat_id"]))))
    header = ["sat_id", "sat_name", "level", "points", "station",
              "start_time", "end_time", "dur_s",
              "orig_start_time", "orig_end_time", "orig_dur_s"]
    with open(out_path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=header)
        w.writeheader()
        w.writerows(rows)
    log(f"  窗口表：{len(rows):,} 条 → {out_path}")
    return len(rows)


def rewrite_window_start(schedule_csv, windows_env_csv, out_csv, log=print):
    """把排程 CSV 的 window_start_utc 换回原窗口起点（便于追溯），其余列不动。"""
    orig = {}
    with open(windows_env_csv, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            orig[(r["sat_id"], r["station"], r["start_time"])] = r["orig_start_time"]
    with open(schedule_csv, encoding="utf-8-sig", newline="") as fh:
        rd = csv.DictReader(fh)
        fields = rd.fieldnames
        rows = list(rd)
    miss = 0
    for r in rows:
        key = (r["sat_id"], r["station"], r["window_start_utc"])
        v = orig.get(key)
        if v is None:
            miss += 1
        else:
            r["window_start_utc"] = v
    with open(out_csv, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields)
        w.writeheader()
        w.writerows(rows)
    log(f"  排程 window_start_utc 还原原窗口起点：{len(rows) - miss:,}/{len(rows):,} 条命中")
    return miss
