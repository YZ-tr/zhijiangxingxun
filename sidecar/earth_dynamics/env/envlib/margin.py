# -*- coding: utf-8 -*-
"""margin.py —— 第 2 层：轨道不确定度 → 窗口两端的时间保护带。

模型（全部为经验模型，未做实测标定；标定参照公开的 SGP4/TLE 精度量级）
------------------------------------------------------------
沿迹位置不确定度 σ_along(t)（km），t 为观测时刻，age = |t − TLE 历元|（天）：

    LEO（n ≥ 11 rev/day）：σ = σ0 + k(h, B*) · age²
        k = 0.40 · (1 + 400·B*) · (500 / max(h, 200))^1.5      [km/day²]
        σ0 = 0.5 km
        标定参照：低轨 TLE 龄 1 天量级 1 km、3 天量级数 km，随时龄近似二次增长
        （SGP4 沿迹误差主要来自大气阻力，B* 越大、高度越低增长越快）。
    GEO（n < 2）：σ = 0.5 + 0.60 · age²        — 6 天约 22 km（光压 + 日月三体的经度/倾角漂移）
    MEO（2 ≤ n < 11）：σ = 0.5 + 0.25 · age²  — 6 天约 9.5 km
    以上不含随机项；同一颗星同一时刻结果唯一。

时刻不确定度：σ_t = σ_along / |dρ/dt|，dρ/dt 为窗口边界处视线方向相对速度
（由 skyfield 的卫星/测站相对位置与相对速度直接求，km/s）。|dρ/dt| < 1 m/s 时按上限处理。

保护带：band = min(k·σ_t, cap)，k 默认 2、cap 默认 15 s，下限 0。
    · 窗口端点仰角 < 15°（地平线边界）→ band = 0（用下限）；
    · 终点仰角 ≥ 78°（过境峰值被 85° 切出来的上升段）→ 整扇删除（不靠加余量）；
    · 其余端点按上式。

输出 env/margin_table.csv（每颗星每扇窗口一行），并返回保留下来的窗口。
"""
from __future__ import annotations

import csv
import datetime as dt
import json
import math
import os

import numpy as np
from skyfield.framelib import itrs as itrs_frame

from . import core

MU_EARTH = 398600.4418          # km^3/s^2
R_EARTH_KM = 6378.137
SIGMA0_KM = 0.5


def parse_tle_bstar(field: str) -> float:
    """TLE 的 B* 字段：' 28098-4' → 0.28098e-4；' 00000+0' → 0。"""
    s = field.strip().replace(" ", "")
    if not s:
        return 0.0
    sign = 1.0
    if s[0] in "+-":
        sign = -1.0 if s[0] == "-" else 1.0
        s = s[1:]
    idx = max(s.rfind("-"), s.rfind("+"))
    if idx <= 0:
        return sign * float(s)
    mant, exp = s[:idx], s[idx:]
    return sign * float("0." + mant) * (10.0 ** int(exp))


def read_tle_elements(path):
    """编目号（解码后）→ {epoch, bstar, n_rev_day, inc_deg, alt_km, kind}。"""
    out = {}
    tles = core.sw.read_tle_file(path)
    for cat, _nm, l1, l2 in tles:
        try:
            cid = core.sw.decode_catalog(cat)
        except ValueError:
            continue
        try:
            yy = int(l1[18:20])
            year = 2000 + yy if yy < 57 else 1900 + yy
            doy = float(l1[20:32])
            epoch = dt.datetime(year, 1, 1, tzinfo=core.UTC) + dt.timedelta(days=doy - 1.0)
            bstar = parse_tle_bstar(l1[53:61])
        except Exception:
            continue
        try:
            inc = float(l2[8:16])
            n = float(l2[52:63])
        except Exception:
            continue
        a = (MU_EARTH / (n * 2.0 * math.pi / 86400.0) ** 2) ** (1.0 / 3.0)
        alt = a - R_EARTH_KM
        kind = "LEO" if n >= 11.0 else ("GEO" if n < 2.0 else "MEO")
        out[cid] = {"epoch": epoch, "bstar": bstar, "n": n, "inc": inc,
                    "alt_km": alt, "kind": kind}
    return out


def sigma_along_km(elem, when):
    age = abs((when - elem["epoch"]).total_seconds()) / 86400.0
    if elem["kind"] == "LEO":
        h = max(elem["alt_km"], 200.0)
        k = 0.40 * (1.0 + 400.0 * max(elem["bstar"], 0.0)) * (500.0 / h) ** 1.5
        return SIGMA0_KM + k * age ** 2
    if elem["kind"] == "GEO":
        return SIGMA0_KM + 0.60 * age ** 2
    return SIGMA0_KM + 0.25 * age ** 2


def build_station_grid(stations, start, span, step=60.0, ts=None):
    """测站在 GCRS 的粗网格位置（3, S, N）与天顶方向，用于插值到任意边界时刻。"""
    if ts is None:
        ts = core.build_timescale(core.EOP(), start,
                                  start + dt.timedelta(seconds=span))
    n = int(math.ceil(span / step)) + 2
    sec = np.arange(n) * step
    tt = ts.tt_jd(ts.from_datetime(start).tt + sec / 86400.0)
    rot = itrs_frame.rotation_at(tt)
    ids, pos, up = core.station_itrs_km(stations)
    pos_g = np.einsum("ijt,ik->jkt", rot, pos)
    up_g = np.einsum("ijt,ik->jkt", rot, up)
    return ids, pos_g, up_g, step


def build_margin(windows_csv, data_dir, out_csv, ts, sites, station_grid, sigma_k=2.0,
                 cap=15.0, peak_drop=True, log=print):
    """读窗口表 → 边界几何 → σ_t/保护带 → 写 margin_table.csv，返回保留下来的窗口行。"""
    from skyfield.api import EarthSatellite, wgs84

    ids, pos_g, up_g, step_g = station_grid
    grid_index = {sid: i for i, sid in enumerate(ids)}
    elems = read_tle_elements(os.path.join(data_dir, "轨道.txt"))

    by_sat = {}
    with open(windows_csv, encoding="utf-8-sig", newline="") as fh:
        rd = csv.reader(fh)
        header = next(rd)
        col = {n.strip(): i for i, n in enumerate(header)}
        for r in rd:
            if not r:
                continue
            by_sat.setdefault(int(r[col["sat_id"]]), []).append(r)

    t0 = dt.datetime(2026, 7, 31, tzinfo=core.UTC)
    sat_objs = {}
    for cat, nm, l1, l2 in core.sw.read_tle_file(os.path.join(data_dir, "轨道.txt")):
        try:
            cid = core.sw.decode_catalog(cat)
        except ValueError:
            continue
        try:
            sat_objs[cid] = EarthSatellite(l1, l2, nm, ts)
        except Exception:
            pass

    kept, table = [], []
    stats = {"windows": 0, "peak_drop": 0, "lost_to_margin": 0, "too_short_already": 0,
             "elev_lt15_ends": 0, "elev_ge15_ends": 0, "capped_ends": 0,
             "sigma_along": [], "sigma_t": [], "band": [], "by_kind": {},
             "boundary_elev": []}
    t_start = core.parse_utc("2026-07-31 00:00:00")
    for sid, rows in by_sat.items():
        sat = sat_objs.get(sid)
        elem = elems.get(sid)
        if sat is None or elem is None:
            for r in rows:                    # 无 TLE：保留原窗口，不参与余量/峰切
                a = core.parse_utc(r[col["start_time"]]); b = core.parse_utc(r[col["end_time"]])
                kept.append((r, int(a.timestamp() - t_start.timestamp()),
                             int(b.timestamp() - t_start.timestamp())))
                table.append([r[col["sat_id"]], r[col["station"]], r[col["start_time"]],
                              r[col["end_time"]], "", "", "", "", "", "", "", "", "keep_no_tle"])
            stats["windows"] += len(rows)
            continue
        n = len(rows)
        secs = np.zeros(2 * n)
        st_idx = np.zeros(2 * n, dtype=np.int64)
        for i, r in enumerate(rows):
            secs[i] = core.parse_utc(r[col["start_time"]]).timestamp() - t_start.timestamp()
            secs[n + i] = core.parse_utc(r[col["end_time"]]).timestamp() - t_start.timestamp()
            st_idx[i] = st_idx[n + i] = grid_index[int(r[col["station"]])]
        tt = ts.tt_jd(ts.from_datetime(t_start).tt + secs / 86400.0)
        g = sat.at(tt)
        rel = np.asarray(g.position.km) - core.sw.lagrange8(pos_g, step_g, secs, st_idx)
        vel = np.asarray(g.velocity.km_per_s)
        v_sta = (core.sw.lagrange8(pos_g, step_g, secs + 0.5, st_idx)
                 - core.sw.lagrange8(pos_g, step_g, secs - 0.5, st_idx))
        rng = np.sqrt(np.einsum("im,im->m", rel, rel))
        up = core.sw.lagrange8(up_g, step_g, secs, st_idx)
        elev = np.degrees(np.arcsin(np.clip(np.einsum("im,im->m", rel, up) / rng, -1.0, 1.0)))
        rr = np.einsum("im,im->m", rel, vel - v_sta) / rng
        moments = [t_start + dt.timedelta(seconds=float(s)) for s in secs]
        sa = np.array([sigma_along_km(elem, m) for m in moments])
        st = sa / np.maximum(np.abs(rr), 1e-3)

        for i, r in enumerate(rows):
            stats["windows"] += 1
            e0, e1 = float(elev[i]), float(elev[n + i])
            a = int(math.ceil(secs[i])); b = int(math.floor(secs[n + i]))
            stats["boundary_elev"].extend([e0, e1])
            action = "keep"
            if peak_drop and e1 >= 78.0:
                action = "peak_drop"
                stats["peak_drop"] += 1
                table.append([r[col["sat_id"]], r[col["station"]], r[col["start_time"]],
                              r[col["end_time"]], f"{e0:.2f}", f"{e1:.2f}",
                              f"{sa[i]:.3f}", f"{sa[n + i]:.3f}",
                              f"{st[i]:.3f}", f"{st[n + i]:.3f}", "", "", action])
                continue
            bs = 0.0 if e0 < 15.0 else min(sigma_k * st[i], cap)
            be = 0.0 if e1 < 15.0 else min(sigma_k * st[n + i], cap)
            stats["elev_lt15_ends"] += int(e0 < 15.0) + int(e1 < 15.0)
            stats["elev_ge15_ends"] += int(e0 >= 15.0) + int(e1 >= 15.0)
            stats["capped_ends"] += int((e0 >= 15.0 and sigma_k * st[i] > cap)
                                        + (e1 >= 15.0 and sigma_k * st[n + i] > cap))
            stats["sigma_along"].extend([sa[i], sa[n + i]])
            stats["sigma_t"].extend([st[i], st[n + i]])
            stats["band"].extend([bs, be])
            d = stats["by_kind"].setdefault(elem["kind"], [0, 0.0, 0.0, 0.0])
            d[0] += 1; d[1] += sa[i] + sa[n + i]; d[2] += st[i] + st[n + i]; d[3] += bs + be
            a2 = int(math.ceil(a + bs)); b2 = int(math.floor(b - be))
            table.append([r[col["sat_id"]], r[col["station"]], r[col["start_time"]],
                          r[col["end_time"]], f"{e0:.2f}", f"{e1:.2f}",
                          f"{sa[i]:.3f}", f"{sa[n + i]:.3f}",
                          f"{st[i]:.3f}", f"{st[n + i]:.3f}", f"{bs:.3f}", f"{be:.3f}",
                          "keep" if b2 - a2 >= 125 else "too_short"])
            if b2 - a2 >= 125:
                kept.append((r, a2, b2))
            elif b - a >= 125:
                stats["lost_to_margin"] += 1
            else:
                stats["too_short_already"] += 1

    with open(out_csv, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["sat_id", "station", "start_time", "end_time", "start_elev_deg", "end_elev_deg",
                    "sigma_along_start_km", "sigma_along_end_km", "sigma_t_start_s", "sigma_t_end_s",
                    "band_start_s", "band_end_s", "action"])
        w.writerows(table)
    for k, v in stats["by_kind"].items():
        v[1] = float(v[1] / (2 * v[0])); v[2] = float(v[2] / (2 * v[0])); v[3] = float(v[3] / (2 * v[0]))
        v[0] = int(v[0])
    for key in ("sigma_along", "sigma_t", "band", "boundary_elev"):
        stats[key] = np.array(stats[key], dtype=np.float64)
    log(f"  余量：{stats['windows']:,} 扇窗口，峰切删除 {stats['peak_drop']:,}，"
        f"余量后过短再删 {stats['lost_to_margin']:,}，保留 {len(kept):,}")
    return kept, stats
