#!/usr/bin/env python3
"""单颗卫星星下点轨迹 —— 只在用户点选某条观测窗口时调用，一次只算一颗。

stdout 只输出一行 JSON：
    {"ok": true, "name": "...", "points": [{"t": "...", "lat": .., "lon": .., "alt": ..}, ...]}
    {"ok": false, "error": "..."}

参数：
    --name       卫星名（与 TLE 名称或窗口表 sat_name 一致，找不到时按包含匹配）
    --start/--end  UTC 时间（YYYY-MM-DD HH:mm:ss 或 ISO）
    --step       采样间隔（秒，默认 60）
    --max-points 最多点数（默认 600，防止长弧段过大）
    --data-dir   数据目录（默认 <脚本目录>/算法原始代码/卫星可见窗口搜索程序）
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))


def fail(message: str) -> int:
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    return 1


def parse_utc(text: str) -> dt.datetime:
    text = text.strip().rstrip("Z")
    moment = dt.datetime.fromisoformat(text) if "T" in text else dt.datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    return moment.replace(tzinfo=dt.timezone.utc) if moment.tzinfo is None else moment.astimezone(dt.timezone.utc)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", required=True)
    parser.add_argument("--cat", default="", help="TLE 编目号：优先按它匹配（同名卫星可能有多个）")
    parser.add_argument("--start", required=True)
    parser.add_argument("--end", required=True)
    parser.add_argument("--step", type=float, default=60.0)
    parser.add_argument("--max-points", type=int, default=600)
    parser.add_argument("--data-dir", default=None)
    args = parser.parse_args()

    data_dir = args.data_dir or os.path.join(HERE, "算法原始代码", "卫星可见窗口搜索程序")
    tools_dir = data_dir
    if tools_dir not in sys.path:
        sys.path.insert(0, tools_dir)

    try:
        import numpy as np
        from skyfield.api import EarthSatellite, load, wgs84
        import search_all_stars as sas
    except Exception as error:  # 依赖缺失时返回明确信息
        return fail("%s: %s" % (type(error).__name__, error))

    tle_path = os.path.join(data_dir, "轨道.txt")
    if not os.path.exists(tle_path):
        return fail("找不到 TLE 文件：" + tle_path)

    tles = sas.read_tle_file(tle_path)
    if not tles:
        return fail("TLE 解析为空：" + tle_path)

    def norm_catalog(value: str) -> str:
        """编目号归一化：08146 / 8146 / 'A9999' 都统一成解码后的整数串。
        窗口表里存的是去掉前导零的 '8146'，而 TLE 字段是 '08146'，
        直接字符串比较会匹配不上，退化成同名匹配（同名碎片有很多颗）。"""
        text = str(value).strip().upper().rstrip("U")
        try:
            return str(sas.decode_catalog(text))
        except Exception:
            return text

    wanted_cat = norm_catalog(args.cat) if args.cat else ""
    wanted = args.name.strip().lower()

    chosen = None
    if wanted_cat:
        for entry in tles:
            if norm_catalog(entry[0]) == wanted_cat:
                chosen = entry
                break
    if chosen is None:
        for entry in tles:
            if entry[1].strip().lower() == wanted:
                chosen = entry
                break
    if chosen is None and not wanted_cat:
        for entry in tles:
            name = entry[1].strip().lower()
            if wanted and (wanted in name or name in wanted):
                chosen = entry
                break
    if chosen is None:
        return fail("TLE 里找不到卫星：" + args.name)

    cat, name, line1, line2 = chosen
    try:
        number = sas.decode_catalog(cat)
    except Exception:
        number = 0

    try:
        timescale = load.timescale()
        start = parse_utc(args.start)
        end = parse_utc(args.end)
        span = max(1.0, (end - start).total_seconds())
        step = max(10.0, float(args.step))
        count = max(2, min(int(args.max_points), int(span / step) + 1))
        delta = span / (count - 1)

        # Alpha-5 编目号（如 T0280 = 270280）解码后是 6 位数；
        # search_all_stars.sanitise 会把它塞进 5 字符的编目字段，导致整行错位、传播出 NaN。
        # 所以先用原始 TLE 构造，失败再用「5 位以内」的编目号兜底。
        safe_number = number % 100000 if number >= 100000 else max(0, number)
        try:
            satellite = EarthSatellite(line1, line2, name, timescale)
            satellite.at(timescale.utc(2026, 8, 1))
        except Exception:
            satellite = EarthSatellite(
                sas.sanitise(line1, safe_number), sas.sanitise(line2, safe_number), name, timescale
            )
        t0 = timescale.utc(start.year, start.month, start.day, start.hour, start.minute, start.second)
        t = timescale.tt_jd(t0.tt + np.arange(count) * delta / 86400.0)
        geocentric = satellite.at(t)
        subpoint = wgs84.subpoint(geocentric)
        # GCRS（准惯性系）坐标，单位 km：切到惯性系视图时直接用它定位
        inertial_km = np.asarray(geocentric.position.km)
        lats = np.asarray(subpoint.latitude.degrees)
        lons = np.asarray(subpoint.longitude.degrees)
        alts = np.asarray(subpoint.elevation.km)

        if not (np.isfinite(lats).all() and np.isfinite(lons).all() and np.isfinite(alts).all()):
            return fail("该目标的 TLE 无法传播（可能是占位符或过期根数）：" + args.name)

        points = []
        for index in range(count):
            moment = start + dt.timedelta(seconds=index * delta)
            lon = float(lons[index])
            points.append(
                {
                    "t": moment.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "lat": round(float(lats[index]), 4),
                    "lon": round(lon - 360.0 if lon > 180.0 else lon, 4),
                    "alt": round(float(alts[index]), 1),
                    "x": round(float(inertial_km[0][index]), 3),
                    "y": round(float(inertial_km[1][index]), 3),
                    "z": round(float(inertial_km[2][index]), 3),
                }
            )
        # allow_nan=False：宁可报错，也不要把 NaN 写进 JSON（前端解析会直接失败）
        print(json.dumps({"ok": True, "name": name, "points": points}, ensure_ascii=False, allow_nan=False))
        return 0
    except Exception as error:
        import traceback

        traceback.print_exc()
        return fail("%s: %s" % (type(error).__name__, error))


if __name__ == "__main__":
    sys.exit(main())