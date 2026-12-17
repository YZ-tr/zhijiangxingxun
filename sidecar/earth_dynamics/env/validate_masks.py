# -*- coding: utf-8 -*-
"""validate_masks.py —— 用 skyfield 原生调用独立复核若干条月球/天气切分。

不依赖 envlib 的 ITRS/TEME 快速路径：直接用 wgs84.latlon + altaz 重算。
    python env/validate_masks.py
"""
from __future__ import annotations

import csv
import datetime as dt
import os
import sys

import numpy as np
from skyfield.api import EarthSatellite, load, wgs84

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from envlib import core                                     # noqa: E402

BASE = core.BASE_DIR
FMT = core.FMT


def main(n=8):
    ts = load.timescale()
    eph = load(os.path.join(BASE, "de421.bsp"))
    sites, _a, _b = core.sw.read_stations(os.path.join(BASE, "站址.txt"))
    tles = {}
    for cat, nm, l1, l2 in core.sw.read_tle_file(os.path.join(BASE, "轨道.txt")):
        try:
            tles[core.sw.decode_catalog(cat)] = (l1, l2, nm)
        except ValueError:
            pass
    moon_rows = list(csv.DictReader(open(os.path.join(HERE, "moon_mask.csv"), encoding="utf-8-sig")))
    step = max(1, len(moon_rows) // n)
    print("== 月球切分复核（skyfield 原生 altaz，独立路径）==")
    ok = bad = 0
    for r in moon_rows[::step][:n]:
        sid = int(r["sat_id"]); st = int(r["station"])
        t0 = core.parse_utc(r["cut_start_utc"]); t1 = core.parse_utc(r["cut_end_utc"])
        if sid not in tles:
            continue
        sat = EarthSatellite(tles[sid][0], tles[sid][1], tles[sid][2], ts)
        site = wgs84.latlon(sites[st][1], sites[st][0], sites[st][2])
        # 在切分区间内按 30 s 采样，取夹角最小的一点
        n_s = max(2, int((t1 - t0).total_seconds() // 30) + 1)
        moments = [t0 + dt.timedelta(seconds=30 * i) for i in range(n_s)]
        tt = ts.from_datetimes(moments)
        alt_s, az_s, _ = (sat - site).at(tt).altaz()
        alt_m, az_m, _ = (eph["moon"] - (eph["earth"] + site)).at(tt).altaz()
        a_s = np.radians(alt_s.degrees); a_m = np.radians(alt_m.degrees)
        z_s = np.radians(az_s.degrees); z_m = np.radians(az_m.degrees)
        v_s = np.stack([np.cos(a_s) * np.cos(z_s), np.cos(a_s) * np.sin(z_s), np.sin(a_s)])
        v_m = np.stack([np.cos(a_m) * np.cos(z_m), np.cos(a_m) * np.sin(z_m), np.sin(a_m)])
        ang = np.degrees(np.arccos(np.clip(np.einsum("im,im->m", v_s, v_m), -1, 1)))
        moon = np.asarray((eph["moon"] - eph["earth"]).at(tt).position.km)
        sun = np.asarray((eph["sun"] - eph["earth"]).at(tt).position.km)
        illum = 0.5 * (1 - np.einsum("im,im->m", moon / np.linalg.norm(moon, axis=0),
                                     sun / np.linalg.norm(sun, axis=0)))
        cond = (ang < 25.0) & (alt_m.degrees > 0.0) & (illum > 0.4)
        ok += int(cond.any()); bad += int(not cond.any())
        i = int(np.argmin(ang))
        print("  星%-6s 站%-2s %s–%s  最小夹角 %5.2f°  月高 %6.2f°  照度 %.2f  区间内满足判据 %s" %
              (sid, st, t0.strftime("%m-%d %H:%M"), t1.strftime("%H:%M"), ang[i],
               alt_m.degrees[i], illum[i], "是" if cond.any() else "否"))
    print("  复核 %d 条：区间内确有满足判据的采样 %d，否 %d" % (ok + bad, ok, bad))

    wx_rows = list(csv.DictReader(open(os.path.join(HERE, "weather_window.csv"), encoding="utf-8-sig")))
    # 只看被天气砍过的窗口
    wx_rows = [r for r in wx_rows if r["weather_cut"] == "1"]
    step = max(1, len(wx_rows) // n)
    print("\n== 天气切分复核（重读 weather_hourly.csv 原始小时值）==")
    wx = {}
    for r in csv.DictReader(open(os.path.join(HERE, "weather_hourly.csv"), encoding="utf-8-sig")):
        wx.setdefault(int(r["station_id"]), []).append(r)
    ok = bad = 0
    t_start = core.parse_utc("2026-07-31 00:00:00")
    for r in wx_rows[::step][:n]:
        st = int(r["station"])
        t0 = core.parse_utc(r["window_start_utc"]); t1 = core.parse_utc(r["window_end_utc"])
        i0 = int((t0 - t_start).total_seconds() // 3600)
        i1 = int((t1 - t_start).total_seconds() // 3600)
        bad_hours = 0
        worst = None
        for k in range(max(i0, 0), min(i1, len(wx[st]) - 1) + 1):
            rec = wx[st][k]
            tcc = float(rec["tcc"]); tp = float(rec["tp"]); rh = float(rec["rh"])
            dep = float(rec["t2m"]) - float(rec["d2m"])
            if tcc >= 0.60 or tp > 0 or (rh > 95 and dep < 2):
                bad_hours += 1
                if worst is None:
                    worst = (k, tcc, tp, rh, dep)
        cond = bad_hours > 0
        ok += int(cond); bad += int(not cond)
        if worst:
            print("  站%-2s %s  窗口内坏小时 %d 个（首个 tcc %.2f tp %.2f rh %.0f 露点差 %.1f）" %
                  (st, r["window_start_utc"], bad_hours, worst[1], worst[2], worst[3], worst[4]))
        else:
            print("  站%-2s %s  窗口内无坏小时" % (st, r["window_start_utc"]))
    print("  复核 %d 条：窗口内确有坏小时 %d，否 %d" % (ok + bad, ok, bad))


if __name__ == "__main__":
    main()
