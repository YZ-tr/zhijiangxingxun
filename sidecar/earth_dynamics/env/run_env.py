# -*- coding: utf-8 -*-
"""run_env.py —— 观测排程环境改造的统一入口（只改窗口，不动排程器）。

流程
----
    [--env off]  直接复制现有窗口表 → 交给 plan_schedule.py（与现状逐字节一致）
    [--env on ]  1) EOP/固体潮重算窗口（--eop/--tide）
                 2) 轨道不确定度 → 时间保护带，删除峰切上升段（--margin/--peak-cut-drop）
                 3) 地面天气掩膜（--weather）
                 4) 月球杂光掩膜（--moon）
                 5) 求交 → env/windows_env_min1.csv
                 6) 原样调用 plan_schedule.py → env/schedule_env.csv / env/方案_env.json
                 7) 硬约束自检 + 估分 → env/env_report.json

用法（全开）
    python env/run_env.py --env on --eop on --tide on --margin on --weather on --moon on
"""
from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import time

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from envlib import arco, core, cut as cut_mod, margin as margin_mod, masks as mask_mod
from envlib import searcher_env, stations as st_mod, weather as wx

UTC = core.UTC
BASE = core.BASE_DIR
ENV = HERE
DEFAULT_WINDOWS = os.path.join(BASE, "算法_deepseek改", "windows_safe_min1.csv")
PLANNER = os.path.join(BASE, "plan_schedule.py")
START = dt.datetime(2026, 7, 31, tzinfo=UTC)
END = dt.datetime(2026, 8, 6, 23, 59, 59, tzinfo=UTC)
SPAN = (END - START).total_seconds()


def onoff(v):
    return str(v).strip().lower() in ("on", "1", "true", "yes", "y")


def make_parser():
    ap = argparse.ArgumentParser(description="观测排程环境改造（EOP/固体潮/余量/天气/月球）")
    ap.add_argument("--env", default="off", choices=["on", "off"], help="总开关")
    ap.add_argument("--eop", default="off", choices=["on", "off"], help="接 IERS EOPC04 实测（UT1/极移）")
    ap.add_argument("--tide", default="off", choices=["on", "off"], help="固体潮（IERS 2010 二、三阶）")
    ap.add_argument("--margin", default="off", choices=["on", "off"], help="轨道不确定度 → 时间余量")
    ap.add_argument("--margin-sigma", type=float, default=2.0, help="余量系数 k")
    ap.add_argument("--margin-cap", type=float, default=15.0, help="余量上限（秒）")
    ap.add_argument("--peak-cut-drop", default="on", choices=["on", "off"],
                    help="删除终点仰角 ≥78° 的峰切上升段（默认 on）")
    ap.add_argument("--weather", default="off", choices=["on", "off"], help="天气掩膜")
    ap.add_argument("--weather-source", default="arco", choices=["arco", "openmeteo"],
                    help="天气源：arco=ARCO-ERA5 原生 Zarr（默认，题目首选）；openmeteo=ERA5 归档接口")
    ap.add_argument("--weather-file", default=None, help="已有 weather_hourly.csv（省一次抓取）")
    ap.add_argument("--tcc-max", type=float, default=0.60)
    ap.add_argument("--lcc-max", type=float, default=0.60)
    ap.add_argument("--precip-max", type=float, default=0.0)
    ap.add_argument("--moon", default="off", choices=["on", "off"], help="月球杂光掩膜")
    ap.add_argument("--moon-sep", type=float, default=25.0, help="目标—月球最小夹角（度）")
    ap.add_argument("--moon-illum", type=float, default=0.4, help="月球照亮比例阈值")
    ap.add_argument("--moon-alt", type=float, default=0.0, help="月球地平高度阈值（度）")
    ap.add_argument("--windows", default=DEFAULT_WINDOWS, help="基线窗口表（--env off 时直接用）")
    ap.add_argument("--reuse-windows", default=None, help="复用已重算的窗口表（调试/复现）")
    ap.add_argument("--reuse-margin", default=None, help="复用已算好的 margin_table.csv")
    ap.add_argument("--jobs", type=int, default=16, help="重算窗口的进程数")
    ap.add_argument("--out-dir", default=ENV)
    ap.add_argument("--skip-plan", action="store_true", help="只做窗口，不跑排程")
    return ap


def run_planner(windows_csv, out_csv, out_json, log):
    cmd = [sys.executable, PLANNER, "--windows", windows_csv, "--out", out_csv,
           "--json", out_json, "--inset", "5"]
    log("  排程：" + " ".join(cmd))
    t = time.perf_counter()
    r = subprocess.run(cmd, cwd=BASE)
    if r.returncode != 0:
        raise SystemExit(f"plan_schedule.py 退出码 {r.returncode}")
    log(f"  排程用时 {time.perf_counter() - t:.1f} s")


def load_window_index(windows_csv):
    """(sat_id, station) → [(起, 止, 行)]，按起点排序，用于把每条观测定位到窗口。"""
    idx = {}
    with open(windows_csv, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            s = core.parse_utc(r["start_time"]).timestamp()
            e = core.parse_utc(r["end_time"]).timestamp()
            idx.setdefault((r["sat_id"], r["station"]), []).append((s, e, r))
    for v in idx.values():
        v.sort()
    return idx


def find_window(idx, sid, site, s, e):
    lst = idx.get((sid, site))
    if not lst:
        return None
    starts = [x[0] for x in lst]
    i = bisect.bisect_right(starts, s + 1e-6) - 1
    for j in (i, i - 1, i + 1):
        if 0 <= j < len(lst):
            a, b, r = lst[j]
            if a - 1e-6 <= s and e <= b + 1e-6:
                return r
    return None


def check_hard_constraints(plan_json, windows_env_csv):
    """独立自检：落在窗口内、时长 120–240 s、同站 ≥30 s、同星 ≥48 h、在观测期内。"""
    idx = load_window_index(windows_env_csv)
    with open(plan_json, encoding="utf-8") as fh:
        plan = json.load(fh)
    bad = []
    by_st, by_sat = {}, {}
    lo, hi = START.timestamp(), END.timestamp() + 1
    for rec in plan:
        sid = str(rec["noradId"]); site = rec["siteCode"].replace("site_", "")
        s = core.parse_utc(rec["startTime"]).timestamp()
        e = core.parse_utc(rec["endTime"]).timestamp()
        d = e - s
        if not (120 <= d <= 240):
            bad.append(f"时长 {d:.0f}s {sid}")
        if not (lo <= s and e <= hi):
            bad.append(f"越出观测期 {sid}")
        if find_window(idx, sid, site, s, e) is None:
            bad.append(f"越出窗口 {sid} {site} {rec['startTime']}")
        by_st.setdefault(site, []).append((s, e))
        by_sat.setdefault(sid, []).append((s, e))
    for site, lst in by_st.items():
        lst.sort()
        for x, y in zip(lst, lst[1:]):
            if y[0] - x[1] < 30:
                bad.append(f"同站间隔 {y[0] - x[1]:.0f}s 站{site}")
    for sid, lst in by_sat.items():
        lst.sort()
        for x, y in zip(lst, lst[1:]):
            if y[0] - x[1] < 48 * 3600:
                bad.append(f"同星间隔 {(y[0] - x[1]) / 3600:.2f}h 星{sid}")
    return plan, bad


def dur_factor(d):
    if d <= 120:
        return 0.6
    if d >= 240:
        return 1.0
    return 0.6 + (d - 120) / 300.0


def estimate_score(plan, windows_env_csv, end_elev_by_orig):
    """按 03_评估.py 的分档失误率估分（与官方口径同源）。"""
    idx = load_window_index(windows_env_csv)
    base = expN = expD = 0.0
    sats = set()
    tiers = {}
    for rec in plan:
        sid = str(rec["noradId"]); site = rec["siteCode"].replace("site_", "")
        s = core.parse_utc(rec["startTime"]).timestamp()
        e = core.parse_utc(rec["endTime"]).timestamp()
        sc = int(float(win["points"])) * dur_factor(e - s) if (win := find_window(idx, sid, site, s, e)) else 0.0
        sats.add(sid)
        ev = end_elev_by_orig.get((sid, site, win["orig_start_time"])) if win else None
        base += sc
        if ev is None:
            name, p = "未知", 0.0055
        elif ev >= 78.0:
            name, p = "峰切", 0.95
        elif ev >= 60.0:
            name, p = "窗口尾 60-78°", 0.0194
        else:
            name, p = "普通窗口(<60°)", 0.0045
        expN += p; expD += p * sc
        t = tiers.setdefault(name, [0, 0.0, 0.0])
        t[0] += 1; t[1] += p; t[2] += p * sc
    cov = len(sats)
    rate = expN / max(cov, 1)
    w = 1.0 if rate <= 0.02 else 0.9 if rate <= 0.10 else 0.7 if rate <= 0.25 else 0.3
    return {"observations": len(plan), "coverage": cov, "base": base, "expected_errors": expN,
            "error_rate": rate, "weight": w, "expected_final": (base - expD) * w,
            "expected_loss": expD,
            "tiers": {k: {"n": v[0], "exp_err": v[1], "exp_loss": v[2]} for k, v in tiers.items()}}


def summarize(a):
    a = np.asarray(a, dtype=np.float64)
    if a.size == 0:
        return {}
    return {"n": int(a.size), "min": float(a.min()), "p50": float(np.median(a)),
            "p90": float(np.quantile(a, 0.9)), "p99": float(np.quantile(a, 0.99)),
            "max": float(a.max()), "mean": float(a.mean())}


def load_margin_kept(windows_csv, margin_csv):
    """从 margin_table.csv 还原 (row, a2, b2)，避免重算几何。"""
    rows = {}
    with open(windows_csv, encoding="utf-8-sig", newline="") as fh:
        rd = csv.reader(fh)
        header = next(rd)
        for r in rd:
            rows[(r[0], r[4], r[5], r[6])] = r
    kept = []
    with open(margin_csv, encoding="utf-8-sig", newline="") as fh:
        for m in csv.DictReader(fh):
            if m["action"] != "keep":
                continue
            r = rows.get((m["sat_id"], m["station"], m["start_time"], m["end_time"]))
            if r is None:
                continue
            a = int(core.parse_utc(m["start_time"]).timestamp() - START.timestamp())
            b = int(core.parse_utc(m["end_time"]).timestamp() - START.timestamp())
            a2 = int(np.ceil(a + float(m["band_start_s"] or 0)))
            b2 = int(np.floor(b - float(m["band_end_s"] or 0)))
            if b2 - a2 >= 125:
                kept.append((r, a2, b2))
    return kept


def main():
    args = make_parser().parse_args()
    t_begin = time.perf_counter()
    log = print
    env_on = onoff(args.env)
    os.makedirs(args.out_dir, exist_ok=True)
    win_env = os.path.join(args.out_dir, "windows_env_min1.csv")
    sched = os.path.join(args.out_dir, "schedule_env.csv")
    plan_json = os.path.join(args.out_dir, "方案_env.json")

    log("=" * 78)
    log("观测排程 · 环境改造（EOP/固体潮 → 余量 → 天气 → 月球）")
    log("=" * 78)
    log(f"总开关 --env {args.env}；eop {args.eop}；tide {args.tide}；margin {args.margin}；"
        f"weather {args.weather}；moon {args.moon}；peak-cut-drop {args.peak_cut_drop}")

    if not env_on:
        log("总开关关闭：直接使用现有窗口表，行为与现状一致。")
        shutil.copyfile(args.windows, win_env)
        run_planner(win_env, sched, plan_json, log)
        log(f"总耗时 {time.perf_counter() - t_begin:.1f} s")
        return 0

    # ---------------- 第 1 层：窗口（EOP + 固体潮） ----------------
    t1 = time.perf_counter()
    if args.reuse_windows:
        windows_raw = args.reuse_windows
        log(f"复用重算窗口表：{windows_raw}")
    else:
        windows_raw = os.path.join(args.out_dir, "windows_tide_min1.csv")
        n = searcher_env.compute_windows(BASE, START, END, windows_raw, step=10.0, jobs=args.jobs,
                                         tide=onoff(args.tide), use_eop=onoff(args.eop),
                                         shadow_model="cylinder", edge_margin=5.0, log=log)
        log(f"第 1 层：重算窗口 {n:,} 条，用时 {time.perf_counter() - t1:.0f} s")

    # ---------------- 第 2 层：余量 / 峰切 ----------------
    t2 = time.perf_counter()
    eop = core.EOP()
    ts = core.build_timescale(eop, START, END)
    sites, _amin, _amax = core.sw.read_stations(os.path.join(BASE, "站址.txt"))
    from skyfield.api import load as sf_load
    eph = sf_load(os.path.join(BASE, "de421.bsp"))
    info = st_mod.build_station_refined(sites, START, END, eop, eph,
                                        os.path.join(args.out_dir, "station_refined.csv"))
    log(f"  站坐标：{info['rows']} 行，EOP 源 {eop.source}，"
        f"固体潮垂向最大 {info['up_abs_max_m'] * 100:.1f} cm / 水平最大 {info['hor_max_m'] * 100:.1f} cm")
    margin_csv = os.path.join(args.out_dir, "margin_table.csv")
    if args.reuse_margin:
        margin_csv = args.reuse_margin
        kept = load_margin_kept(windows_raw, args.reuse_margin)
        mstats = {"reused_from": args.reuse_margin, "kept": len(kept)}
        log(f"复用 margin_table：{args.reuse_margin}，保留 {len(kept):,} 扇窗口")
    else:
        station_grid = margin_mod.build_station_grid(sites, START, SPAN, ts=ts)
        kept, mstats = margin_mod.build_margin(
            windows_raw, BASE, margin_csv, ts, sites, station_grid,
            sigma_k=args.margin_sigma if onoff(args.margin) else 0.0,
            cap=args.margin_cap, peak_drop=onoff(args.peak_cut_drop), log=log)
    log(f"第 2 层：余量/峰切用时 {time.perf_counter() - t2:.0f} s")

    # ---------------- 第 3 层：天气 ----------------
    t3 = time.perf_counter()
    series = None
    weather_csv = os.path.join(args.out_dir, "weather_hourly.csv")
    weather_json = os.path.join(args.out_dir, "weather_source.json")
    if onoff(args.weather):
        if args.weather_file:
            weather_csv = args.weather_file
            series = wx.load_weather_csv(weather_csv)
            log(f"  天气：复用 {weather_csv}")
        elif args.weather_source == "arco":
            arco.build(sites, START, END, weather_csv, weather_json, log=log)
            series = wx.load_weather_csv(weather_csv)
        else:
            series, _src = wx.build_weather(sites, START, END, weather_csv, weather_json, log=log)
    log(f"第 3 层：天气用时 {time.perf_counter() - t3:.0f} s")

    # ---------------- 第 4/5 层：月球掩膜 + 求交 ----------------
    t4 = time.perf_counter()
    subs, mst = mask_mod.apply_masks(
        kept, sites, ts, eph, series, START, SPAN,
        use_weather=onoff(args.weather), use_moon=onoff(args.moon),
        weather_opts={"tcc_max": args.tcc_max, "lcc_max": args.lcc_max, "precip_max": args.precip_max},
        moon_opts={"sep": args.moon_sep, "illum": args.moon_illum, "alt": args.moon_alt},
        out_moon_csv=os.path.join(args.out_dir, "moon_mask.csv"),
        out_weather_csv=os.path.join(args.out_dir, "weather_window.csv"),
        log=log)
    log(f"第 4/5 层：掩膜/求交用时 {time.perf_counter() - t4:.0f} s")
    n_final = cut_mod.write_windows_env(subs, START, win_env, inset=5, min_dur=120, log=log)

    if args.skip_plan:
        log(f"总耗时 {time.perf_counter() - t_begin:.1f} s（--skip-plan）")
        return 0

    # ---------------- 排程 ----------------
    run_planner(win_env, sched, plan_json, log)
    cut_mod.rewrite_window_start(sched, win_env, sched, log=log)

    # ---------------- 自检 + 估分 ----------------
    plan, bad = check_hard_constraints(plan_json, win_env)
    end_elev = {}
    with open(margin_csv, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            if r["end_elev_deg"]:
                end_elev[(r["sat_id"], r["station"], r["start_time"])] = float(r["end_elev_deg"])
    score = estimate_score(plan, win_env, end_elev)
    log(f"硬约束自检：{'全部通过' if not bad else f'{len(bad)} 处问题'}")
    log(f"新方案：{score['observations']:,} 条，覆盖 {score['coverage']:,}，base={score['base']:.2f}，"
        f"错误率 {100 * score['error_rate']:.2f}%，权重 {score['weight']:.1f}，"
        f"预计最终分 {score['expected_final']:.1f}")

    report = {
        "generated_at_utc": core.fmt_utc(dt.datetime.now(UTC)),
        "switches": {k: getattr(args, k) for k in ("env", "eop", "tide", "margin", "weather", "moon",
                                                   "peak_cut_drop", "margin_sigma", "margin_cap",
                                                   "tcc_max", "lcc_max", "precip_max", "moon_sep",
                                                   "moon_illum", "moon_alt")},
        "layer1": {"windows_raw": sum(1 for _ in open(windows_raw, encoding="utf-8-sig")) - 1},
        "layer2": {k: (v.tolist() if isinstance(v, np.ndarray) else v) for k, v in mstats.items()
                   if k in ("windows", "peak_drop", "lost_to_margin", "too_short_already",
                            "elev_lt15_ends", "elev_ge15_ends", "capped_ends", "by_kind")},
        "layer2_dist": {"sigma_along_km": summarize(mstats.get("sigma_along", [])),
                        "sigma_t_s": summarize(mstats.get("sigma_t", [])),
                        "band_s": summarize(mstats.get("band", [])),
                        "boundary_elev_deg": summarize(mstats.get("boundary_elev", []))},
        "layer34": {k: (float(v) if isinstance(v, (np.floating,)) else
                         int(v) if isinstance(v, (np.integer,)) else v)
                    for k, v in mst.items()},
        "final_windows": n_final,
        "plan": score,
        "hard_check": {"problems": len(bad), "examples": bad[:10]},
        "elapsed_s": round(time.perf_counter() - t_begin, 1),
    }
    with open(os.path.join(args.out_dir, "env_report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=1)
    log(f"总耗时 {time.perf_counter() - t_begin:.1f} s")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
