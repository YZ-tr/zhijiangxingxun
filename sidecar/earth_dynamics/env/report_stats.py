# -*- coding: utf-8 -*-
"""report_stats.py —— 从 env/ 产物汇总改造报告需要的全部数字。

不参与计算，只读文件；可随时重跑：
    python env/report_stats.py
"""
from __future__ import annotations

import bisect
import csv
import datetime as dt
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from envlib import core                                     # noqa: E402

BASE = core.BASE_DIR
ENV = HERE
RAW = os.path.join(BASE, "windows_20260731_20260806_10s_cylinder_min1.csv")


def rows_of(path):
    with open(path, encoding="utf-8-sig", newline="") as fh:
        return list(csv.DictReader(fh))


def pct(a, b):
    return 100.0 * a / b if b else 0.0


def main():
    out = {}
    # ---- 第 1 层：站坐标精化 ----
    sr = rows_of(os.path.join(ENV, "station_refined.csv"))
    up = np.array([float(r["tide_up_m"]) for r in sr])
    hor = np.array([float(r["tide_hor_m"]) for r in sr])
    dut1 = np.array([float(r["dut1_s"]) for r in sr])
    xp = np.array([float(r["xp_arcsec"]) for r in sr])
    yp = np.array([float(r["yp_arcsec"]) for r in sr])
    out["station_refined"] = {
        "rows": len(sr),
        "tide_up_max_m": float(np.abs(up).max()), "tide_up_median_abs_m": float(np.median(np.abs(up))),
        "tide_hor_max_m": float(hor.max()),
        "dut1_range_s": [float(dut1.min()), float(dut1.max())],
        "xp_range_arcsec": [float(xp.min()), float(xp.max())],
        "yp_range_arcsec": [float(yp.min()), float(yp.max())],
    }

    # ---- 第 1 层：边界变化 ----
    raw = {}
    with open(RAW, encoding="utf-8-sig", newline="") as fh:
        rd = csv.reader(fh); next(rd)
        for r in rd:
            raw.setdefault((r[0], r[4]), []).append((r[5], r[6]))
    tide = {}
    with open(os.path.join(ENV, "windows_tide_min1.csv"), encoding="utf-8-sig", newline="") as fh:
        rd = csv.reader(fh); next(rd)
        for r in rd:
            tide.setdefault((r[0], r[4]), []).append((r[5], r[6]))
    elev = {}
    with open(os.path.join(ENV, "margin_table.csv"), encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            if r["start_elev_deg"]:
                elev[(r["sat_id"], r["station"], r["start_time"], r["end_time"])] = (
                    float(r["start_elev_deg"]), float(r["end_elev_deg"]))
    ds, de, matched, only_raw, only_tide = [], [], 0, 0, 0
    cls = {"start": {}, "end": {}}
    for key, lst in tide.items():
        ref = raw.get(key)
        if ref is None:
            only_tide += len(lst); continue
        ref_ts = [(core.parse_utc(a).timestamp(), a, b) for a, b in ref]
        ref_ts.sort()
        starts = [x[0] for x in ref_ts]
        used = set()
        for (a2, b2) in lst:
            t2 = core.parse_utc(a2).timestamp()
            i = bisect.bisect_left(starts, t2)
            best = None
            for j in (i - 1, i):
                if 0 <= j < len(ref_ts) and abs(ref_ts[j][0] - t2) <= 300:
                    d = abs(ref_ts[j][0] - t2)
                    if best is None or d < best[0]:
                        best = (d, j)
            if best is None:
                only_tide += 1
                continue
            used.add(best[1])
            a1, b1 = ref_ts[best[1]][1], ref_ts[best[1]][2]
            t1 = core.parse_utc(a1).timestamp()
            s1 = core.parse_utc(b1).timestamp()
            s2 = core.parse_utc(b2).timestamp()
            ds.append(abs(t2 - t1)); de.append(abs(s2 - s1)); matched += 1
            ev = elev.get((key[0], key[1], a2, b2))
            if ev:
                for which, val, name in (("start", abs(t2 - t1), ev[0]), ("end", abs(s2 - s1), ev[1])):
                    tag = "地平线(<15°)" if name < 15 else ("峰切/高位(>70°)" if name > 70 else "其他")
                    cls[which].setdefault(tag, []).append(val)
        only_raw += max(0, len(ref) - len(used))
    cls_out = {w: {k: {"n": len(v), "max": float(np.max(v)), "p50": float(np.median(v))}
                   for k, v in d.items()} for w, d in cls.items()}
    ds = np.array(ds); de = np.array(de)
    allb = np.concatenate([ds, de])
    out["layer1_boundary"] = {
        "matched_windows": int(matched), "only_raw": int(only_raw), "only_tide": int(only_tide),
        "start_abs_s": {"max": float(ds.max()), "p50": float(np.median(ds)),
                        "p99": float(np.quantile(ds, 0.99)), "mean": float(ds.mean())},
        "end_abs_s": {"max": float(de.max()), "p50": float(np.median(de)),
                      "p99": float(np.quantile(de, 0.99)), "mean": float(de.mean())},
        "all_abs_s": {"max": float(allb.max()), "p50": float(np.median(allb)),
                      "p99": float(np.quantile(allb, 0.99)), "mean": float(allb.mean())},
        "changed_over_1s": int((allb > 1.0).sum()), "n_boundaries": int(allb.size),
        "by_class": cls_out,
    }

    # ---- 第 2 层 ----
    mt = rows_of(os.path.join(ENV, "margin_table.csv"))
    n_win = len(mt)
    peak = [r for r in mt if r["action"] == "peak_drop"]
    keep = [r for r in mt if r["action"] == "keep"]
    too_short = [r for r in mt if r["action"] == "too_short"]
    # 分星型：借 TLE 平均运动
    sys.path.insert(0, ENV)
    from envlib import margin as mg
    elems = mg.read_tle_elements(os.path.join(BASE, "轨道.txt"))
    band_by_kind = {}
    for r in keep:
        sid = int(r["sat_id"])
        el = elems.get(sid)
        kind = el["kind"] if el else "UNKNOWN"
        d = band_by_kind.setdefault(kind, {"n": 0, "band_sum": 0.0, "band0": 0, "band15": 0})
        bs = float(r["band_start_s"] or 0.0); be = float(r["band_end_s"] or 0.0)
        d["n"] += 2; d["band_sum"] += bs + be
        d["band0"] += int(bs == 0) + int(be == 0)
        d["band15"] += int(bs >= 15) + int(be >= 15)
    for k, d in band_by_kind.items():
        d["mean_band_s"] = d["band_sum"] / max(d["n"], 1)
        d["frac_zero"] = d["band0"] / max(d["n"], 1)
        d["frac_cap"] = d["band15"] / max(d["n"], 1)
    out["layer2"] = {
        "windows": n_win, "peak_drop": len(peak),
        "peak_drop_pct": pct(len(peak), n_win),
        "kept_after_margin": len(keep),
        "too_short_before_margin": len(too_short),
        "band_by_kind": band_by_kind,
    }

    # ---- 第 3/4 层 ----
    moon = rows_of(os.path.join(ENV, "moon_mask.csv"))
    wxw = rows_of(os.path.join(ENV, "weather_window.csv"))
    moon_sec = sum(float(r["cut_s"]) for r in moon)
    wx_sec = sum(float(r["cut_s"]) for r in wxw)
    out["layer34"] = {
        "weather_windows_touched": sum(1 for r in wxw if r["weather_cut"] == "1"),
        "weather_cut_hours": wx_sec / 3600.0,
        "moon_cut_segments": len(moon),
        "moon_windows": len({(r["sat_id"], r["station"], r["window_start_utc"]) for r in moon}),
        "moon_cut_hours": moon_sec / 3600.0,
    }

    # ---- 被两层掩膜整扇砍掉多少（按 cut 时长与窗口时长比较，近似归因） ----
    dur = {}
    for r in mt:
        if r["action"] == "keep":
            a = core.parse_utc(r["start_time"]).timestamp()
            b = core.parse_utc(r["end_time"]).timestamp()
            dur[(r["sat_id"], r["station"], r["start_time"], r["end_time"])] = b - a
    wcut = {}
    for r in wxw:
        wcut[(r["sat_id"], r["station"], r["window_start_utc"], r["window_end_utc"])] = float(r["cut_s"])
    mcut = {}
    for r in moon:
        k = (r["sat_id"], r["station"], r["window_start_utc"], r["window_end_utc"])
        mcut[k] = mcut.get(k, 0.0) + float(r["cut_s"])
    wn = rows_of(os.path.join(ENV, "windows_env_min1.csv"))
    survivors = {(r["sat_id"], r["station"], r["orig_start_time"], r["orig_end_time"]) for r in wn}
    killed_w = killed_m = killed_both = 0
    for k, dd in dur.items():
        if k in survivors:
            continue
        w = wcut.get(k, 0.0); m = mcut.get(k, 0.0)
        if w >= dd - 124 and m >= dd - 124:
            killed_both += 1
        elif w >= dd - 124:
            killed_w += 1
        elif m >= dd - 124:
            killed_m += 1
        else:
            killed_both += 1
    out["killed"] = {"by_weather": killed_w, "by_moon": killed_m, "by_both": killed_both,
                     "total": killed_w + killed_m + killed_both}

    # ---- 最终窗口 & 方案 ----
    out["windows_env"] = len(wn)
    durs = np.array([float(r["dur_s"]) for r in wn]) if wn else np.array([0.0])
    out["windows_env_stats"] = {"min": float(durs.min()), "p50": float(np.median(durs)),
                                "mean": float(durs.mean()), "max": float(durs.max())}
    plan = json.load(open(os.path.join(ENV, "方案_env.json"), encoding="utf-8"))
    out["plan"] = {"observations": len(plan),
                   "coverage": len({r["noradId"] for r in plan})}
    rep = json.load(open(os.path.join(ENV, "env_report.json"), encoding="utf-8"))
    out["plan"].update({k: rep["plan"][k] for k in
                        ("base", "expected_errors", "error_rate", "weight", "expected_final")})
    out["plan"]["tiers"] = rep["plan"]["tiers"]

    # ---- 与标准方案差值 ----
    base_plan = os.path.join(BASE, "算法_deepseek改", "方案_ds.json")
    bp = json.load(open(base_plan, encoding="utf-8"))
    out["baseline"] = {"observations": len(bp), "coverage": len({r["noradId"] for r in bp}),
                       "base": 39783.77, "expected_final": 39583.0}
    out["diff"] = {
        "observations": len(plan) - len(bp),
        "coverage": out["plan"]["coverage"] - out["baseline"]["coverage"],
        "base": out["plan"]["base"] - 39783.77,
        "expected_final": out["plan"]["expected_final"] - 39583.0,
    }
    print(json.dumps(out, ensure_ascii=False, indent=1))
    with open(os.path.join(ENV, "env_summary.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
