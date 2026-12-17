# -*- coding: utf-8 -*-
"""arco.py —— 第 3 层（首选源）：ARCO-ERA5 公开 Zarr，逐块下载 + numcodecs 解 blosc。

数据源：gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3
        同一份 GCS 公共桶的 HTTPS 端点（免账号）。
分块：[1, 721, 1440] 每小时一个全网格块，blosc(lz4, shuffle) 压缩，约 1.1~2.1 MB。
做法：16 线程并发取 6 变量 × 168 小时 = 1008 个块，解压后只取 10 个站最近格点的值，
      不落盘整块，抽完即弃；结果缓存到 env/data/arco_values.json 以免重复下载。

单位换算（ERA5 原生）：
    tcc / lcc            0~1
    tcwv                 kg/m²
    tp                   米（该小时累计）→ ×1000 = mm
    t2m / d2m            K → −273.15 = °C
    rh                   由 t2m/d2m 的 Magnus 公式算

用法：
    cd env && python -m envlib.arco       # 模块方式运行（有 __main__ 保护）
"""
from __future__ import annotations

import csv
import datetime as dt
import json
import os
import time
import urllib.request

import numpy as np

from . import core

ROOT = "https://storage.googleapis.com/gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3"
VARS = {
    "total_cloud_cover": "tcc",
    "low_cloud_cover": "lcc",
    "total_column_water_vapour": "tcwv",
    "total_precipitation": "tp",
    "2m_temperature": "t2m",
    "2m_dewpoint_temperature": "d2m",
}
CACHE = os.path.join(core.ENV_DIR, "data", "arco_values.json")
HOURS = 168
THREADS = 16


def _fetch(url, tries=5):
    last = None
    for k in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "env-pipeline/1.0"})
            with urllib.request.urlopen(req, timeout=180) as fh:
                return fh.read()
        except Exception as exc:
            last = exc
            time.sleep(2 + 3 * k)
    raise RuntimeError(f"下载失败 {url}: {type(last).__name__}: {last}")


def _decode(raw):
    import numcodecs
    return np.frombuffer(numcodecs.Blosc().decode(raw), dtype="<f4")


def grid_indices(lat, lon, stations):
    """站 → 最近格点下标。lon 先归一到 [0,360)。"""
    out = {}
    for sid in sorted(stations):
        slon, slat, _alt = stations[sid]
        lon360 = slon % 360.0
        i = int(np.argmin(np.abs(lat - slat)))
        j = int(np.argmin(np.abs(((lon - lon360 + 180.0) % 360.0) - 180.0)))
        out[sid] = (i, j, float(lat[i]), float(lon[j]))
    return out


def fetch_all(stations, start, end, log=print, threads=THREADS):
    """下载并解码 1008 个块 → {var: (168, S) 数组}，外加格点坐标。"""
    if os.path.exists(CACHE):
        with open(CACHE, encoding="utf-8") as fh:
            c = json.load(fh)
        if c.get("start") == core.fmt_utc(start) and c.get("stations") == sorted(stations):
            data = {k: np.array(v, dtype=np.float64) for k, v in c["values"].items()}
            log(f"  ARCO：复用缓存 {CACHE}")
            return data, c["grid"], c["downloaded_at"]

    import concurrent.futures as cf

    lat = _decode(_fetch(ROOT + "/latitude/0")).astype(np.float64)
    lon = _decode(_fetch(ROOT + "/longitude/0")).astype(np.float64)
    gi = grid_indices(lat, lon, stations)
    sids = sorted(stations)
    idx0 = int((start - dt.datetime(1900, 1, 1, tzinfo=core.UTC)).total_seconds() // 3600)
    part_path = os.path.join(core.ENV_DIR, "data", "arco_partial.json")
    done = {}
    if os.path.exists(part_path):
        try:
            with open(part_path, encoding="utf-8") as fh:
                pc = json.load(fh)
            if pc.get("start") == core.fmt_utc(start):
                done = {tuple(json.loads(k)): v for k, v in pc["done"].items()}
                log(f"  ARCO：断点续传，已有 {len(done)} 块")
        except Exception:
            done = {}
    tasks = [(v, h, idx0 + h) for v in VARS for h in range(HOURS) if (v, h) not in done]

    def one_safe(task):
        var, h, idx = task
        try:
            raw = _fetch(f"{ROOT}/{var}/{idx}.0.0", tries=5)
            arr = _decode(raw).reshape(lat.size, lon.size)
            return task, [float(arr[gi[s][0], gi[s][1]]) for s in sids]
        except Exception:
            return task, None

    t0 = time.time()
    for attempt in range(4):
        if not tasks:
            break
        failed = []
        with cf.ThreadPoolExecutor(threads) as ex:
            for task, vals in ex.map(one_safe, tasks):
                if vals is None:
                    failed.append(task)
                else:
                    done[(task[0], task[1])] = vals
                    if len(done) % 50 == 0:
                        with open(part_path, "w", encoding="utf-8") as fh:
                            json.dump({"start": core.fmt_utc(start),
                                       "done": {json.dumps([k[0], k[1]]): v for k, v in done.items()}}, fh)
        el = time.time() - t0
        log(f"  ARCO：第 {attempt + 1} 轮完成，累计 {len(done)}/{len(VARS) * HOURS} 块，"
            f"失败 {len(failed)}，用时 {el:.0f} s")
        if not failed:
            break
        tasks = failed
        time.sleep(8 * (attempt + 1))
    if len(done) < len(VARS) * HOURS:
        raise RuntimeError(f"ARCO 仍有 {len(VARS) * HOURS - len(done)} 个块未取到")
    with open(part_path, "w", encoding="utf-8") as fh:
        json.dump({"start": core.fmt_utc(start),
                   "done": {json.dumps([k[0], k[1]]): v for k, v in done.items()}}, fh)
    values = {v: np.full((HOURS, len(sids)), np.nan) for v in VARS}
    for (var, h), vals in done.items():
        values[var][h] = vals
    grid = {str(s): {"lat": gi[s][2], "lon": gi[s][3], "i": gi[s][0], "j": gi[s][1]} for s in sids}
    downloaded_at = core.fmt_utc(dt.datetime.now(core.UTC))
    os.makedirs(os.path.dirname(CACHE), exist_ok=True)
    with open(CACHE, "w", encoding="utf-8") as fh:
        json.dump({"start": core.fmt_utc(start), "stations": sids, "grid": grid,
                   "downloaded_at": downloaded_at,
                   "values": {k: v.tolist() for k, v in values.items()}}, fh)
    return values, grid, downloaded_at


def build(stations, start, end, out_csv, out_json, log=print):
    vals, grid, downloaded_at = fetch_all(stations, start, end, log=log)
    sids = sorted(stations)
    t2m = vals["2m_temperature"] - 273.15
    d2m = vals["2m_dewpoint_temperature"] - 273.15
    tp = vals["total_precipitation"] * 1000.0
    rh = np.clip(100.0 * (6.112 * np.exp(17.67 * d2m / (d2m + 243.5))) /
                 (6.112 * np.exp(17.67 * t2m / (t2m + 243.5))), 0.0, 105.0)
    times = [start + dt.timedelta(hours=h) for h in range(HOURS)]
    with open(out_csv, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station_id", "utc_time", "tcc", "lcc", "tcwv", "tp", "t2m", "d2m", "rh"])
        for j, sid in enumerate(sids):
            for h, t in enumerate(times):
                w.writerow([sid, core.fmt_utc(t),
                            f"{vals['total_cloud_cover'][h, j]:.4f}", f"{vals['low_cloud_cover'][h, j]:.4f}",
                            f"{vals['total_column_water_vapour'][h, j]:.2f}", f"{tp[h, j]:.2f}",
                            f"{t2m[h, j]:.2f}", f"{d2m[h, j]:.2f}", f"{rh[h, j]:.2f}"])
    src = {
        "primary": {
            "provider": "ARCO-ERA5 (Google Cloud public bucket), Zarr v2 over HTTPS",
            "endpoint": ROOT,
            "bucket": "gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3",
            "access": "免账号；HTTPS 逐块 GET（zarr chunk key {var}/{time_index}.0.0），numcodecs.Blosc 解码",
            "variables": {
                "total_cloud_cover": "0~1（ERA5 原生）",
                "low_cloud_cover": "0~1",
                "total_column_water_vapour": "kg/m²",
                "total_precipitation": "m（该小时累计）×1000 → mm",
                "2m_temperature": "K − 273.15 → °C",
                "2m_dewpoint_temperature": "K − 273.15 → °C",
                "relative_humidity": "由 t2m/d2m 用 Magnus 公式计算",
            },
            "grid": "0.25° 原生网格（lat 90→−90 递减，lon 0→359.75）；每站取最近格点",
            "grid_points": grid,
            "period_utc": [core.fmt_utc(start), core.fmt_utc(end)],
            "chunks": 1008,
            "downloaded_at_utc": downloaded_at,
        },
        "attempts": [
            {"source": "ARCO-ERA5 (a)", "status": "used", "detail": "1008 个分块全部下载并解码成功"},
            {"source": "Copernicus CDS (b)", "status": "unused", "detail": "本机无 cdsapi/API key"},
            {"source": "NASA POWER (c)", "status": "crosscheck_only", "detail": "无低云与整层水汽"},
        ],
    }
    cross = os.path.join(core.ENV_DIR, "data", "arco_crosscheck.json")
    if os.path.exists(cross):
        with open(cross, encoding="utf-8") as fh:
            src["crosscheck_openmeteo"] = json.load(fh)
    with open(out_json, "w", encoding="utf-8") as fh:
        json.dump(src, fh, ensure_ascii=False, indent=1)
    log(f"  天气（ARCO）：{len(sids) * HOURS:,} 行 → {out_csv}")
    return vals


if __name__ == "__main__":
    sites, _a, _b = core.sw.read_stations(os.path.join(core.BASE_DIR, "站址.txt"))
    start = dt.datetime(2026, 7, 31, tzinfo=core.UTC)
    end = dt.datetime(2026, 8, 6, 23, 59, 59, tzinfo=core.UTC)
    build(sites, start, end, os.path.join(core.ENV_DIR, "weather_hourly.csv"),
          os.path.join(core.ENV_DIR, "weather_source.json"))
