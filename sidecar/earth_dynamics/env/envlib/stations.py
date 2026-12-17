# -*- coding: utf-8 -*-
"""stations.py —— 第 1 层：EOP + 固体潮精化后的测站坐标（逐小时）。

产物 env/station_refined.csv：
    station_id, utc_time, lon_deg, lat_deg, alt_m,
    x_itrs_km, y_itrs_km, z_itrs_km,          # 标称 ITRS（WGS-84 测地坐标直转）
    tide_dx_m, tide_dy_m, tide_dz_m,          # 固体潮位移（ITRS 三分量，m）
    tide_up_m, tide_hor_m,                    # 位移的垂向/水平分量（m，便于核对量级）
    x_ref_km, y_ref_km, z_ref_km,             # 精化后 ITRS（标称 + 潮汐）
    dut1_s, xp_arcsec, yp_arcsec              # 该时刻采用的 EOP
"""
from __future__ import annotations

import csv
import datetime as dt
import os

import numpy as np
from skyfield.framelib import itrs as itrs_frame

from . import core


def hourly_times(start: dt.datetime, end: dt.datetime):
    out = []
    t = start.replace(minute=0, second=0, microsecond=0)
    while t <= end:
        out.append(t)
        t += dt.timedelta(hours=1)
    return out


def build_station_refined(stations, start, end, eop, eph, out_path):
    times = hourly_times(start, end)
    ts = core.build_timescale(eop, start, end)
    tt = ts.from_datetimes(times)
    rot = itrs_frame.rotation_at(tt)
    ids, pos_km, up = core.station_itrs_km(stations)
    disp_km = core.tide_dataset(eph, rot, tt, pos_km)          # (3,S,N) km
    xp, yp, dut1 = eop.at(times)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    rows = []
    up_abs_max = hor_max = 0.0
    up_all = []
    for j in range(len(ids)):
        d = disp_km[:, j, :]
        up_m = np.einsum("st,s->t", d * 1000.0, up[:, j])
        hor_m = np.sqrt(np.maximum((np.einsum("sn,sn->n", d, d) * 1e6) - up_m ** 2, 0.0))
        up_abs_max = max(up_abs_max, float(np.max(np.abs(up_m))))
        hor_max = max(hor_max, float(np.max(hor_m)))
        up_all.append(np.abs(up_m))
        for i, t in enumerate(times):
            rows.append([
                ids[j], core.fmt_utc(t),
                stations[ids[j]][0], stations[ids[j]][1], stations[ids[j]][2],
                pos_km[0, j], pos_km[1, j], pos_km[2, j],
                d[0, i] * 1000.0, d[1, i] * 1000.0, d[2, i] * 1000.0,
                up_m[i], hor_m[i],
                pos_km[0, j] + d[0, i], pos_km[1, j] + d[1, i], pos_km[2, j] + d[2, i],
                dut1[i], xp[i], yp[i],
            ])
    header = ["station_id", "utc_time", "lon_deg", "lat_deg", "alt_m",
              "x_itrs_km", "y_itrs_km", "z_itrs_km",
              "tide_dx_m", "tide_dy_m", "tide_dz_m", "tide_up_m", "tide_hor_m",
              "x_ref_km", "y_ref_km", "z_ref_km", "dut1_s", "xp_arcsec", "yp_arcsec"]
    with open(out_path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        w.writerows(rows)
    return {
        "rows": len(rows),
        "stations": len(ids),
        "hours": len(times),
        "up_abs_max_m": up_abs_max,
        "up_abs_med_m": float(np.median(np.concatenate(up_all))),
        "hor_max_m": hor_max,
        "dut1_range": (float(dut1.min()), float(dut1.max())),
        "xp_range": (float(xp.min()), float(xp.max())),
        "yp_range": (float(yp.min()), float(yp.max())),
    }
