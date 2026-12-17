# -*- coding: utf-8 -*-
"""亚秒级窗口精化：粗窗口边界 → 二分到 --tol 秒。

输入：固定约束下生成的 windows.csv（秒级即可）
输出：同一批窗口，start/end 精确到小数秒（默认 0.05 s，输出 3 位小数）

不改窗口数量、不拆分、不放宽任何约束；只把每条窗口的起点/终点
用完整可见性判据（仰角 10–85° + 站址太阳高度 < −6° + 卫星受照）
二分到亚秒。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import os
import sys
import collections

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import search_all_stars as S  # noqa: E402

from skyfield.api import load, wgs84, EarthSatellite  # noqa: E402

FMT = "%Y-%m-%d %H:%M:%S"
FMT_OUT = "%Y-%m-%d %H:%M:%S.%f"


def parse_sec(text: str) -> float:
    return dt.datetime.strptime(text.strip()[:19], FMT).replace(tzinfo=dt.timezone.utc).timestamp()


def fmt_out(u: float) -> str:
    return dt.datetime.fromtimestamp(u, dt.timezone.utc).strftime(FMT_OUT)[:-3]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--windows", required=True)
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--tol", type=float, default=0.05)
    ap.add_argument("--min-alt", type=float, default=None)
    ap.add_argument("--max-alt", type=float, default=None)
    ap.add_argument("--no-illum", action="store_true")
    ap.add_argument("--start", default=None, help="观测时段起点，精化不越出该时刻")
    ap.add_argument("--end", default=None, help="观测时段终点，精化不越出该时刻")
    ap.add_argument("--shard", default=None, help="i/n，仅处理取模分组")
    args = ap.parse_args()
    h0 = parse_sec(args.start) if args.start else None
    h1 = parse_sec(args.end) if args.end else None
    shard_i = shard_n = None
    if args.shard:
        shard_i, shard_n = (int(x) for x in args.shard.split("/"))
        if shard_n <= 0 or not (0 <= shard_i < shard_n):
            raise SystemExit("--shard 需要 i/n，且 0 <= i < n")

    tle_path = os.path.join(args.data_dir, "轨道.txt")
    sta_path = os.path.join(args.data_dir, "站址.txt")
    tles = S.read_tle_file(tle_path)
    stations, file_min, file_max = S.read_stations(sta_path)
    min_alt = args.min_alt if args.min_alt is not None else file_min
    max_alt = args.max_alt if args.max_alt is not None else file_max
    ts = load.timescale()
    eph = load(os.path.join(args.data_dir, "de421.bsp"))
    earth, sun = eph["earth"], eph["sun"]
    site = {sid: wgs84.latlon(lat, lon, elevation_m=alt)
            for sid, (lon, lat, alt) in stations.items()}

    # TLE 映射
    sat_map = {}
    for cat, name, l1, l2 in tles:
        try:
            sat_map[S.decode_catalog(cat)] = EarthSatellite(l1, l2, name, ts)
        except Exception:
            continue

    # 读窗口并按 sat/station 分组
    groups = collections.defaultdict(list)
    rows = []
    fieldnames = None
    with io.open(args.windows, encoding="utf-8-sig", newline="") as fh:
        rd = csv.DictReader(fh)
        fieldnames = rd.fieldnames
        for r in rd:
            try:
                sid = int(r["sat_id"])
                st = int(r["station"])
                a = parse_sec(r["start_time"])
                b = parse_sec(r["end_time"])
            except Exception:
                continue
            if b <= a:
                continue
            idx = len(rows)
            rows.append({"r": r, "sid": sid, "st": st, "a": a, "b": b})
            groups[(sid, st)].append(idx)

    def vis(sat, st_vec, times):
        t = ts.from_datetimes([dt.datetime.fromtimestamp(u, dt.timezone.utc) for u in times])
        alt, _az, _d = (sat - st_vec).at(t).altaz()
        sun_alt, _saz, _sd = (earth + st_vec).at(t).observe(sun).apparent().altaz()
        ok = (np.asarray(alt.degrees) >= min_alt) & (np.asarray(alt.degrees) <= max_alt) & \
             (np.asarray(sun_alt.degrees) < S.NIGHT_SUN_ALT)
        if not args.no_illum:
            pos = np.asarray(sat.at(t).position.km, dtype=np.float64).T
            sunv = np.asarray((sun - earth).at(t).position.km, dtype=np.float64).T
            ok &= S.shadow_margin(pos, sunv) > 0.0
        return np.asarray(ok, dtype=bool)

    refined = 0
    failed = 0
    done = set()
    for (sid, st_id), idxs in groups.items():
        if shard_n is not None and (sid * 100 + st_id) % shard_n != shard_i:
            continue
        done.update(idxs)
        sat = sat_map.get(sid)
        st_vec = site.get(st_id)
        if sat is None or st_vec is None:
            for i in idxs:
                rows[i]["a2"], rows[i]["b2"] = rows[i]["a"], rows[i]["b"]
            failed += len(idxs)
            continue
        starts = np.array([rows[i]["a"] for i in idxs], dtype=np.float64)
        ends = np.array([rows[i]["b"] for i in idxs], dtype=np.float64)
        # 起点：外侧低、内侧高；终点：内侧低、外侧高
        lo_s = starts - 10.0
        hi_s = starts + 1e-3
        lo_e = ends - 1e-3
        hi_e = ends + 10.0
        # 括号必须跨真实边界：外侧不可见、内侧可见；否则保留粗边界，
        # 避免二分跨到相邻的另一条可见期。
        outer_s = vis(sat, st_vec, lo_s)
        outer_e = vis(sat, st_vec, hi_e)
        # 外侧仍可见时，向外扩展找真正的不可见侧（最多 300 s）；
        # 若一直可见，说明该端是观测时段截断，保留精确截断时刻。
        for _ in range(30):
            bad_s = outer_s.copy()
            bad_e = outer_e.copy()
            if h0 is not None:
                bad_s &= lo_s > h0 + 1e-6
            if h1 is not None:
                bad_e &= hi_e < h1 - 1e-6
            if not (bad_s.any() or bad_e.any()):
                break
            lo_s = np.where(bad_s, lo_s - 10.0, lo_s)
            hi_e = np.where(bad_e, hi_e + 10.0, hi_e)
            outer_s = np.where(bad_s, vis(sat, st_vec, lo_s), outer_s)
            outer_e = np.where(bad_e, vis(sat, st_vec, hi_e), outer_e)
        ok_s = vis(sat, st_vec, hi_s) & (~outer_s)
        ok_e = vis(sat, st_vec, lo_e) & (~outer_e)
        lo_s = np.where(ok_s, lo_s, starts)
        hi_s = np.where(ok_s, hi_s, starts)
        lo_e = np.where(ok_e, lo_e, ends)
        hi_e = np.where(ok_e, hi_e, ends)
        for _ in range(40):
            if args.tol <= 0:
                break
            if np.all((hi_s - lo_s) <= args.tol) and np.all((hi_e - lo_e) <= args.tol):
                break
            mid_s = (lo_s + hi_s) / 2
            mid_e = (lo_e + hi_e) / 2
            v_s = vis(sat, st_vec, mid_s)
            v_e = vis(sat, st_vec, mid_e)
            # 起点：mid 可见 → 边界在左；终点：mid 可见 → 边界在右
            hi_s = np.where(v_s, mid_s, hi_s)
            lo_s = np.where(v_s, lo_s, mid_s)
            lo_e = np.where(v_e, mid_e, lo_e)
            hi_e = np.where(v_e, hi_e, mid_e)
        for k, i in enumerate(idxs):
            rows[i]["a2"] = float(hi_s[k]) if ok_s[k] else rows[i]["a"]
            rows[i]["b2"] = float(lo_e[k]) if ok_e[k] else rows[i]["b"]
            if h0 is not None:
                rows[i]["a2"] = max(rows[i]["a2"], h0)
            if h1 is not None:
                rows[i]["b2"] = min(rows[i]["b2"], h1)
            refined += 1

    out_rows = []
    for idx, item in enumerate(rows):
        if idx not in done:
            continue
        r = dict(item["r"])
        r["start_time"] = fmt_out(item["a2"])
        r["end_time"] = fmt_out(item["b2"])
        r["dur_s"] = f"{(item['b2'] - item['a2']):.3f}"
        out_rows.append(r)
    out_rows.sort(key=lambda r: (int(r["station"]), r["start_time"], int(r["sat_id"])))
    with io.open(args.out, "w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fieldnames)
        w.writeheader()
        w.writerows(out_rows)
    print(f"亚秒精化：{len(done):,} 条，tol={args.tol:g}s，精化 {refined:,}，"
          f"无法精化 {failed:,} -> {args.out}")


if __name__ == "__main__":
    main()
