# -*- coding: utf-8 -*-
"""weather.py —— 第 3 层：地面天气掩膜（ERA5 再分析，逐小时，0.25°）。

数据来源与取舍（已实测，见 weather_source.json 的 attempts 段）
------------------------------------------------------------
(a) ARCO-ERA5 公开 Zarr：可访问，但每个变量每小时一个 (1,721,1440) 全网格分块，
    6 变量 x 168 小时 = 1008 块、约 1.7 GB；实测聚合带宽 1.3 MB/s（约 22 分钟），
    且分块是 blosc/lz4 压缩，本机只有 numpy/skyfield、无 zarr/blosc/lz4/pip，
    自写纯 Python 解码 4.2 GB 不现实。→ 记录为“可达但本机不可行”。
(b) Copernicus CDS：需要 cdsapi + API key，本机无 cdsapi、无密钥 → 不可用。
(c) NASA POWER：可用，但小时参数只有总云量 CLOUD_AMT，没有低云和整层水汽 → 仅作交叉核对。
实际取值：Open-Meteo ERA5 archive API（models=era5），逐小时、0.25° 原生网格最近格点，
    变量与 (a)(b) 完全对应；用 (c) 的 T2M / 降水做独立交叉核对。

变量：total_cloud_cover(tcc)、low_cloud_cover(lcc)、total_column_water_vapour(tcwv)、
      total_precipitation(tp)、2m_temperature(t2m)、2m_dewpoint_temperature(d2m)；
      rh 由 t2m/d2m 用 Magnus 公式算（不额外取值）。
"""
from __future__ import annotations

import datetime as dt
import json
import math
import os
import time
import urllib.parse
import urllib.request

import numpy as np

from . import core

OM_URL = "https://archive-api.open-meteo.com/v1/archive"
POWER_URL = "https://power.larc.nasa.gov/api/temporal/hourly/point"
OM_VARS = ["temperature_2m", "dew_point_2m", "precipitation",
           "cloud_cover", "cloud_cover_low", "total_column_integrated_water_vapour"]

CLEAR, BAD, AMBIG = 0, 1, 2


def _get_json(url: str, timeout: int = 90):
    req = urllib.request.Request(url, headers={"User-Agent": "env-pipeline/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as fh:
        return json.loads(fh.read().decode("utf-8"))


def rh_from_dewpoint(t2m_c, d2m_c):
    """Magnus（水面）相对湿度，%：e = 6.112 exp(17.67 T / (T+243.5))。"""
    t = np.asarray(t2m_c, dtype=np.float64)
    d = np.asarray(d2m_c, dtype=np.float64)
    e = 6.112 * np.exp(17.67 * t / (t + 243.5))
    es = 6.112 * np.exp(17.67 * d / (d + 243.5))
    return np.clip(100.0 * es / np.maximum(e, 1e-6), 0.0, 105.0)


def fetch_open_meteo(station, lon, lat, start: dt.datetime, end: dt.datetime):
    lon = ((lon + 180.0) % 360.0) - 180.0          # 站址.txt 里有 290.458 / 358.446 这类经度
    q = {
        "latitude": f"{lat:.6f}", "longitude": f"{lon:.6f}",
        "start_date": start.strftime("%Y-%m-%d"), "end_date": end.strftime("%Y-%m-%d"),
        "hourly": ",".join(OM_VARS), "models": "era5", "timezone": "UTC",
    }
    url = OM_URL + "?" + urllib.parse.urlencode(q)
    j = _get_json(url)
    h = j["hourly"]
    times = [dt.datetime.strptime(s, "%Y-%m-%dT%H:%M").replace(tzinfo=core.UTC) for s in h["time"]]
    out = {
        "times": times,
        "t2m": np.array(h["temperature_2m"], dtype=np.float64),
        "d2m": np.array(h["dew_point_2m"], dtype=np.float64),
        "tp": np.array(h["precipitation"], dtype=np.float64),
        "tcc": np.array(h["cloud_cover"], dtype=np.float64) / 100.0,
        "lcc": np.array(h["cloud_cover_low"], dtype=np.float64) / 100.0,
        "tcwv": np.array(h["total_column_integrated_water_vapour"], dtype=np.float64),
        "url": url,
        "returned_lat": j.get("latitude"), "returned_lon": j.get("longitude"),
        "elevation_m": j.get("elevation"),
    }
    out["rh"] = rh_from_dewpoint(out["t2m"], out["d2m"])
    return out


def fetch_power(station, lon, lat, start: dt.datetime, end: dt.datetime):
    """NASA POWER 逐小时（MERRA-2 再分析）——只用于交叉核对。"""
    lon = ((lon + 180.0) % 360.0) - 180.0
    q = {
        "parameters": "T2M,PRECTOTCORR", "community": "RE",
        "longitude": f"{lon:.6f}", "latitude": f"{lat:.6f}",
        "start": start.strftime("%Y%m%d"), "end": end.strftime("%Y%m%d"), "format": "JSON",
    }
    url = POWER_URL + "?" + urllib.parse.urlencode(q)
    j = _get_json(url, timeout=120)
    p = j["properties"]["parameter"]
    keys = sorted(p["T2M"].keys())
    return {
        "times": [dt.datetime.strptime(k, "%Y%m%d%H").replace(tzinfo=core.UTC) for k in keys],
        "t2m": np.array([p["T2M"][k] for k in keys], dtype=np.float64),
        "tp": np.array([p["PRECTOTCORR"][k] for k in keys], dtype=np.float64),
        "url": url, "fill_value": j.get("header", {}).get("fill_value", -999.0),
    }


def build_weather(stations, start, end, out_csv, out_json, log=print):
    """抓 10 个站 168 小时天气，写 weather_hourly.csv 与 weather_source.json。"""
    t0 = time.perf_counter()
    series, requests = {}, []
    for sid in sorted(stations):
        lon, lat, alt = stations[sid]
        try:
            d = fetch_open_meteo(sid, lon, lat, start, end)
        except Exception as exc:
            raise RuntimeError(f"Open-Meteo 取数失败（站 {sid}）：{type(exc).__name__}: {exc}") from exc
        if d["times"][0].date() != start.date() or len(d["times"]) < 168:
            raise RuntimeError(f"站 {sid} 返回的时间轴不完整：{d['times'][0]} .. {d['times'][-1]}")
        series[sid] = d
        requests.append({"station_id": sid, "url": d["url"],
                         "returned_latitude": d["returned_lat"], "returned_longitude": d["returned_lon"],
                         "grid_elevation_m": d["elevation_m"]})
        log(f"  天气 站 {sid:2d}: {len(d['times'])} 小时，格点 ({d['returned_lat']:.3f}, {d['returned_lon']:.3f})")

    # ---- 交叉核对：T2M / 降水 ----
    checks = []
    for sid in sorted(stations):
        lon, lat, _alt = stations[sid]
        try:
            p = fetch_power(sid, lon, lat, start, end)
        except Exception as exc:
            checks.append({"station_id": sid, "status": "unavailable",
                           "detail": f"{type(exc).__name__}: {exc}"})
            continue
        d = series[sid]
        pt = {t: i for i, t in enumerate(p["times"])}
        pairs_t, pairs_p = [], []
        for i, t in enumerate(d["times"]):
            j = pt.get(t)
            if j is None:
                continue
            if p["t2m"][j] > -900:
                pairs_t.append((d["t2m"][i], p["t2m"][j]))
            if p["tp"][j] >= 0:
                pairs_p.append((d["tp"][i], p["tp"][j]))
        ct = np.array(pairs_t); cp = np.array(pairs_p)
        if ct.ndim != 2 or ct.shape[0] == 0:
            checks.append({"station_id": sid, "status": "no_overlap", "url": p["url"]})
            continue
        checks.append({
            "station_id": sid, "status": "ok", "url": p["url"], "hours": int(ct.shape[0]),
            "t2m_bias_c": float(np.mean(ct[:, 0] - ct[:, 1])),
            "t2m_rmse_c": float(np.sqrt(np.mean((ct[:, 0] - ct[:, 1]) ** 2))),
            "t2m_corr": float(np.corrcoef(ct[:, 0], ct[:, 1])[0, 1]),
            "precip_same_wet_hours": int(np.sum((cp[:, 0] > 0) == (cp[:, 1] > 0))),
            "precip_hours": int(cp.shape[0]),
        })
        log(f"  核对 站 {sid:2d}: T2M RMSE {checks[-1]['t2m_rmse_c']:.2f} °C，"
            f"降水湿小时一致 {checks[-1]['precip_same_wet_hours']}/{checks[-1]['precip_hours']}")

    # ---- 写 weather_hourly.csv ----
    os.makedirs(os.path.dirname(os.path.abspath(out_csv)), exist_ok=True)
    with open(out_csv, "w", encoding="utf-8-sig", newline="") as fh:
        import csv
        w = csv.writer(fh)
        w.writerow(["station_id", "utc_time", "tcc", "lcc", "tcwv", "tp", "t2m", "d2m", "rh"])
        for sid in sorted(series):
            d = series[sid]
            for i, t in enumerate(d["times"]):
                w.writerow([sid, core.fmt_utc(t), f"{d['tcc'][i]:.4f}", f"{d['lcc'][i]:.4f}",
                            f"{d['tcwv'][i]:.2f}", f"{d['tp'][i]:.2f}",
                            f"{d['t2m'][i]:.2f}", f"{d['d2m'][i]:.2f}", f"{d['rh'][i]:.2f}"])

    src = {
        "primary": {
            "provider": "Open-Meteo ERA5 archive API",
            "model": "era5",
            "endpoint": OM_URL,
            "variables": {
                "total_cloud_cover": "cloud_cover (%), /100 → [0,1]",
                "low_cloud_cover": "cloud_cover_low (%), /100 → [0,1]",
                "total_column_water_vapour": "total_column_integrated_water_vapour (kg/m2)",
                "total_precipitation": "precipitation (mm, 该小时累计)",
                "2m_temperature": "temperature_2m (°C)",
                "2m_dewpoint_temperature": "dew_point_2m (°C)",
                "relative_humidity": "由 t2m/d2m 用 Magnus 公式计算，非接口返回值",
            },
            "grid": "ERA5 0.25° 原生网格，接口返回最近格点；逐小时，UTC",
            "period_utc": [core.fmt_utc(start), core.fmt_utc(end)],
            "downloaded_at_utc": dt.datetime.now(core.UTC).strftime(core.FMT),
            "requests": requests,
        },
        "attempts": [
            {"source": "ARCO-ERA5 gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3",
             "status": "reachable_not_used",
             "detail": "元数据可读（valid_time_stop 2026-08-31）；所需 6 变量 x 168 小时 = 1008 个 "
                       "(1,721,1440) blosc/lz4 分块，实测单块 1.72 MB、聚合带宽 1.31 MB/s，约 1.7 GB / 22 分钟；"
                       "本机无 zarr/blosc/lz4/pip 且 pypi 不可达，纯 Python 解码 4.2 GB 不可行。"},
            {"source": "Copernicus CDS reanalysis-era5-single-levels (cdsapi)",
             "status": "unavailable", "detail": "本机无 cdsapi 模块、无 CDS API key；cds.climate.copernicus.eu 域名不可达。"},
            {"source": "NASA POWER hourly point API",
             "status": "reachable_used_for_crosscheck",
             "detail": "可用于 T2M/降水交叉核对；小时参数无低云与整层水汽，不能替代 ERA5 六变量。"},
        ],
        "crosscheck_power": checks,
    }
    with open(out_json, "w", encoding="utf-8") as fh:
        json.dump(src, fh, ensure_ascii=False, indent=1)
    log(f"  天气：{sum(len(series[s]['times']) for s in series):,} 行，用时 {time.perf_counter() - t0:.1f} s")
    return series, src


def load_weather_csv(path: str):
    """weather_hourly.csv → {station: {tcc,lcc,tp,t2m,d2m,rh 数组, times, hours_utc}}。"""
    import csv
    out = {}
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            sid = int(r["station_id"])
            d = out.setdefault(sid, {"times": [], "tcc": [], "lcc": [], "tcwv": [], "tp": [],
                                     "t2m": [], "d2m": [], "rh": []})
            d["times"].append(core.parse_utc(r["utc_time"]))
            for k in ("tcc", "lcc", "tcwv", "tp", "t2m", "d2m", "rh"):
                d[k].append(float(r[k]))
    for sid, d in out.items():
        for k in ("tcc", "lcc", "tcwv", "tp", "t2m", "d2m", "rh"):
            d[k] = np.array(d[k], dtype=np.float64)
    return out


def grid_codes(wx, station_ids, grid_times, tcc_max, lcc_max, precip_max):
    """把逐小时天气铺到全局 30 s 网格上，返回 (S, N) 的 0=晴好/1=必坏/2=看仰角。

    · tcc/lcc 在小时之间线性插值；tp/rh/露点差取所在小时的值（累积量不插值）。
    · tp > precip_max、或 rh>95 且 (t2m-d2m)<2 K → 必坏（与仰角无关）。
    · tcc<0.25 且 lcc<0.25 → 晴好（任何仰角都可用）。
    · 其余 → 看仰角（<20° 用 lcc，否则用 tcc）。
    """
    S = len(station_ids)
    n = len(grid_times)
    codes = np.zeros((S, n), dtype=np.int8)
    hours = np.array([(t - grid_times[0]).total_seconds() / 3600.0 for t in grid_times])
    for j, sid in enumerate(station_ids):
        d = wx[sid]
        h0 = np.array([(t - grid_times[0]).total_seconds() / 3600.0 for t in d["times"]])
        tcc = np.interp(hours, h0, d["tcc"])
        lcc = np.interp(hours, h0, d["lcc"])
        pos = np.clip(np.searchsorted(h0, hours) - 1, 0, len(h0) - 2)   # 所在小时的左端
        t = (hours - h0[pos]) / np.maximum(h0[pos + 1] - h0[pos], 1e-9)
        tp = np.maximum(d["tp"][pos], d["tp"][pos + 1])      # 相邻小时任一有降水即视为有降水
        rh = d["rh"][pos] * (1 - t) + d["rh"][pos + 1] * t
        dep = d["t2m"][pos] - d["d2m"][pos]
        dep = dep * (1 - t) + (d["t2m"][pos + 1] - d["d2m"][pos + 1]) * t
        bad = (tp > precip_max) | ((rh > 95.0) & (dep < 2.0))
        clear = (tcc < 0.25) & (lcc < 0.25)
        codes[j] = np.where(bad, BAD, np.where(clear, CLEAR, AMBIG)).astype(np.int8)
    return codes
