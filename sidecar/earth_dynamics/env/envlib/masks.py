# -*- coding: utf-8 -*-
"""masks.py —— 第 3、4 层掩膜求交：天气 + 月球杂光，输出可用子区间。

采样：全局 30 s 网格（0, 30, … , 604800 s，UTC 2026-07-31 00:00 起），每扇窗口取
      [floor(a/30), ceil(b/30)] 内的全部网格点（窗口两端各外扩不超过 30 s，只会更保守）。
切分：连续不可用采样段 → 切掉 [首个坏点 − 15 s, 末个坏点 + 15 s]（半步长），与窗口求交；
      剩余子区间 < (inset + 120) s 丢弃。

几何口径：SGP4 给的是 TEME 位置；TEME→GCRS→ITRS 的旋转矩阵只在全局网格上算一次
（章动/岁差是全流程最贵的一项，按卫星逐个算会慢两个数量级），再按采样点索引取用。
测站用 ITRS 固定坐标（潮汐 0.3 m 对 25°/20° 判据无影响，此处不叠加）。

天气判据（工程假设，未实测标定）：
    · tp > precip_max（相邻小时取大值）→ 不可用；
    · rh > 95 % 且 t2m−d2m < 2 K → 结露，不可用；
    · 观测仰角 < 20° 用 lcc，否则用 tcc；<0.25 可用；0.25≤c<max 可用但降权；≥max 不可用。
月球判据：夹角 < moon_sep 且 月球高度 > moon_alt 且 照亮比例 > moon_illum → 不可用。
"""
from __future__ import annotations

import csv
import datetime as dt

import numpy as np
from skyfield.framelib import itrs as itrs_frame
from skyfield.sgp4lib import TEME

from . import core, moon as moonmod, weather as wxmod

GRID_STEP = 30.0
HALF = GRID_STEP / 2.0


def _runs(bad):
    if not bad.any():
        return []
    d = np.diff(bad.astype(np.int8))
    s = list(np.nonzero(d == 1)[0] + 1)
    e = list(np.nonzero(d == -1)[0])
    if bad[0]:
        s = [0] + s
    if bad[-1]:
        e = e + [len(bad) - 1]
    return list(zip(s, e))


def build_grid(span):
    return np.arange(int(np.floor(span / GRID_STEP)) + 1) * GRID_STEP


def apply_masks(kept, stations, ts, eph, site_series, start, span,
                use_weather, use_moon, weather_opts, moon_opts,
                out_moon_csv, out_weather_csv, log=print):
    """kept: [(row, a2, b2)] → (subs, stats)。subs: [(row, a, b)]。"""
    from skyfield.api import EarthSatellite

    station_ids = sorted(stations)
    gidx = {sid: i for i, sid in enumerate(station_ids)}
    sec = build_grid(span)
    times = [start + dt.timedelta(seconds=float(s)) for s in sec]

    tt = ts.from_datetimes(times)
    rot_i = itrs_frame.rotation_at(tt)                 # GCRS -> ITRS
    rot_t = TEME.rotation_at(tt)                       # TEME -> GCRS
    R = np.einsum("ijt,jkt->ikt", rot_i, rot_t)        # TEME -> ITRS
    del rot_i, rot_t

    _ids, pos_itrs, up_itrs = core.station_itrs_km(stations)

    if use_moon:
        mg = moonmod.MoonGrid(eph, ts, stations, times, rot_gcrs2itrs=None)
        moon_active = moonmod.active_mask(mg, moon_opts["alt"], moon_opts["illum"])
    else:
        mg = None
        moon_active = np.zeros((len(station_ids), sec.size), dtype=bool)

    codes = tcc_g = lcc_g = None
    if use_weather:
        codes = wxmod.grid_codes(site_series, station_ids, times, weather_opts["tcc_max"],
                                 weather_opts["lcc_max"], weather_opts["precip_max"])
        tcc_g = np.zeros((len(station_ids), sec.size), dtype=np.float32)
        lcc_g = np.zeros((len(station_ids), sec.size), dtype=np.float32)
        hours = sec / 3600.0
        for j, sid in enumerate(station_ids):
            d = site_series[sid]
            hh = np.array([(t - start).total_seconds() / 3600.0 for t in d["times"]])
            tcc_g[j] = np.interp(hours, hh, d["tcc"])
            lcc_g[j] = np.interp(hours, hh, d["lcc"])

    tle_by = {}
    for cat, nm, l1, l2 in core.sw.read_tle_file(core.os.path.join(core.BASE_DIR, "轨道.txt")):
        try:
            tle_by[core.sw.decode_catalog(cat)] = (l1, l2, nm)
        except ValueError:
            pass

    by_sat = {}
    for row, a, b in kept:
        by_sat.setdefault(int(float(row[0])), []).append((row, a, b))

    subs = []
    st = {"windows": 0, "weather_cut_windows": 0, "moon_cut_windows": 0,
          "subintervals": 0, "dropped_short": 0, "moon_cut_s": 0.0,
          "weather_cut_s": 0.0, "both_cut_windows": 0, "no_tle": 0,
          "bad_samples": 0, "moon_bad_samples": 0, "weather_bad_samples": 0}
    moon_rows, weather_rows = [], []
    t_begin = ts.from_datetime(start).tt

    for sid, wins in by_sat.items():
        tle = tle_by.get(sid)
        if tle is None:
            for row, a, b in wins:
                subs.append((row, a, b))
                st["windows"] += 1
                st["no_tle"] += 1
            continue
        sat = EarthSatellite(tle[0], tle[1], tle[2], ts)

        plan, need_t, need_idx = [], [], []
        for row, a, b in wins:
            k = gidx[int(float(row[4]))]
            i0 = max(int(np.floor(a / GRID_STEP)), 0)
            i1 = min(int(np.ceil(b / GRID_STEP)), sec.size - 1)
            idx = np.arange(i0, i1 + 1)
            code = codes[k, idx] if use_weather else np.zeros(idx.size, dtype=np.int8)
            mact = moon_active[k, idx]
            need = mact | (code == wxmod.AMBIG)
            plan.append((row, a, b, k, idx, code, mact, need))
            if need.any():
                need_idx.append(idx[need])
        if need_idx:
            all_idx = np.concatenate(need_idx)
            all_t = sec[all_idx]
            r_teme, _v, _e = sat._position_and_velocity_TEME_km(
                ts.tt_jd(t_begin + all_t / 86400.0))
            pos = np.einsum("ijm,jm->im", R[:, :, all_idx], r_teme)
        else:
            all_idx = np.zeros(0, dtype=np.int64)
            pos = np.zeros((3, 0))

        off = 0
        for row, a, b, k, idx, code, mact, need in plan:
            st["windows"] += 1
            n = int(need.sum())
            p = pos[:, off:off + n] if n else np.zeros((3, 0))
            sub = np.cumsum(need) - 1 if n else None
            off += n

            wbad = np.zeros(idx.size, dtype=bool)
            if use_weather:
                wbad = code == wxmod.BAD
                ai = np.nonzero(code == wxmod.AMBIG)[0]
                if ai.size:
                    pos_a = p[:, sub[ai]]
                    d = pos_a - pos_itrs[:, k][:, None]
                    rng = np.linalg.norm(d, axis=0)
                    el = np.degrees(np.arcsin(np.clip(
                        np.einsum("im,i->m", d, up_itrs[:, k]) / rng, -1.0, 1.0)))
                    low = el < 20.0
                    thr = np.where(low, weather_opts["lcc_max"], weather_opts["tcc_max"])
                    cloud = np.where(low, lcc_g[k, idx[ai]], tcc_g[k, idx[ai]])
                    wbad[ai] = cloud >= thr
            mbad = np.zeros(idx.size, dtype=bool)
            if use_moon and mg is not None:
                mi = np.nonzero(mact)[0]
                if mi.size:
                    ang = moonmod.target_angles(mg, p[:, sub[mi]], np.full(mi.size, k), idx[mi])
                    mbad[mi] = ang < moon_opts["sep"]

            bad = wbad | mbad
            st["bad_samples"] += int(bad.sum())
            st["moon_bad_samples"] += int(mbad.sum())
            st["weather_bad_samples"] += int(wbad.sum())

            cuts = []
            for s0, e0 in _runs(bad):
                c0 = max(a, sec[idx[s0]] - HALF)
                c1 = min(b, sec[idx[e0]] + HALF)
                if c1 > c0:
                    cuts.append((c0, c1, bool(mbad[s0:e0 + 1].any()), bool(wbad[s0:e0 + 1].any())))
            if use_weather and idx.size:
                weather_rows.append([row[0], row[4], row[5], row[6],
                                     f"{float(np.median(tcc_g[k, idx])):.3f}",
                                     f"{float(np.median(lcc_g[k, idx])):.3f}",
                                     int(wbad.any()),
                                     f"{sum(c[1] - c[0] for c in cuts if c[3]):.0f}"])
            if wbad.any():
                st["weather_cut_windows"] += 1
            if mbad.any():
                st["moon_cut_windows"] += 1
            if wbad.any() and mbad.any():
                st["both_cut_windows"] += 1

            avail = [(a, b)]
            for c0, c1, is_moon, is_wx in cuts:
                if is_moon:
                    st["moon_cut_s"] += c1 - c0
                    moon_rows.append([row[0], row[4], row[5], row[6],
                                      core.fmt_utc(start + dt.timedelta(seconds=c0)),
                                      core.fmt_utc(start + dt.timedelta(seconds=c1)),
                                      f"{c1 - c0:.0f}"])
                if is_wx:
                    st["weather_cut_s"] += c1 - c0
                nxt = []
                for x0, x1 in avail:
                    if c1 <= x0 or c0 >= x1:
                        nxt.append((x0, x1))
                        continue
                    if c0 > x0:
                        nxt.append((x0, c0))
                    if c1 < x1:
                        nxt.append((c1, x1))
                avail = nxt
            for x0, x1 in avail:
                a2, b2 = int(np.ceil(x0)), int(np.floor(x1))
                if b2 - a2 < 125:
                    st["dropped_short"] += 1
                    continue
                subs.append((row, a2, b2))
            st["subintervals"] += len(avail)

    with open(out_moon_csv, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["sat_id", "station", "window_start_utc", "window_end_utc",
                    "cut_start_utc", "cut_end_utc", "cut_s"])
        w.writerows(moon_rows)
    with open(out_weather_csv, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["sat_id", "station", "window_start_utc", "window_end_utc",
                    "tcc_median", "lcc_median", "weather_cut", "cut_s"])
        w.writerows(weather_rows)
    log(f"  掩膜：{st['windows']:,} 扇窗口 → 可用子区间 {len(subs):,}（过短丢弃 {st['dropped_short']:,}）；"
        f"天气涉及 {st['weather_cut_windows']:,} 扇，月球涉及 {st['moon_cut_windows']:,} 扇")
    return subs, st
