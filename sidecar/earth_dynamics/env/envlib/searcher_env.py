# -*- coding: utf-8 -*-
"""searcher_env.py —— 在 search_windows.WindowSearcher 上叠加 EOP/固体潮，重算窗口。

不复制原程序，只在构造时：
  1. 用 EOP 实测（UT1-UTC、极移）构造 skyfield Timescale，替换构造函数里的 load.timescale()；
  2. 构造完成后把固体潮位移（IERS 2010 二、三阶）加到每个站的 ITRS 位置序列上；
  3. 其余（网格、二分求根、85° 切分、黑夜/地影求交、内缩取整）完全沿用原类的方法。

因此 tide/eop 关掉时，本模块的输出与原 search_windows.py 完全一致（见自检）。
"""
from __future__ import annotations

import csv
import datetime as dt
import multiprocessing as mp
import os
import sys
import time

import numpy as np

from . import core

sw = core.sw


class _LoaderProxy:
    """临时替换 search_windows.load 的 timescale()，其余调用原样转发。"""

    def __init__(self, ts):
        self._ts = ts

    def timescale(self, *a, **k):
        return self._ts

    def __call__(self, *a, **k):
        return self._real(*a, **k)

    def __getattr__(self, name):
        return getattr(self._real, name)


def build_searcher(stations, start, end, step, min_alt, max_alt, night_sun_alt, bsp_path,
                   shadow_model="cylinder", ts=None, tide=True):
    """构造带 EOP/潮汐的搜索器。ts=None 时用 skyfield 内置（不接 EOP）。"""
    if ts is not None:
        proxy = _LoaderProxy(ts)
        proxy._real = sw.load
        old_ts = sw.load.timescale
        try:
            sw.load.timescale = proxy.timescale
            searcher = sw.WindowSearcher(stations, start, end, step, min_alt, max_alt,
                                         night_sun_alt, bsp_path, shadow_model=shadow_model)
        finally:
            sw.load.timescale = old_ts
    else:
        searcher = sw.WindowSearcher(stations, start, end, step, min_alt, max_alt,
                                     night_sun_alt, bsp_path, shadow_model=shadow_model)
    if tide:
        from skyfield.framelib import itrs as itrs_frame
        ids, sta_itrs, _up = core.station_itrs_km(stations)
        rot = itrs_frame.rotation_at(searcher.t_ext)
        disp = core.tide_dataset(searcher.eph, rot, searcher.t_ext, sta_itrs)   # km, ITRS
        searcher.sta_ext = searcher.sta_ext + disp
        searcher.sta_main = searcher._to_main(searcher.sta_ext)
        del rot
    return searcher


# --------------------------------------------------------------------------- #
# 分片并行
# --------------------------------------------------------------------------- #
def _shard_worker(payload):
    (data_dir, shard, shards, start_s, end_s, step, tide, use_eop, shadow_model,
     out_path, edge_margin) = payload
    start = core.parse_utc(start_s)
    end = core.parse_utc(end_s)
    stations, min_alt, max_alt = sw.read_stations(os.path.join(data_dir, "站址.txt"))
    tles = sw.read_tle_file(os.path.join(data_dir, "轨道.txt"))
    prio = sw.read_priorities(data_dir)
    meta = []
    for cat, nm, _l1, _l2 in tles:
        try:
            cid = sw.decode_catalog(cat)
        except ValueError:
            cid = -1
        meta.append((cid, nm) + prio.get(cid, ("unknown", 0)))
    items = list(enumerate(tles))[shard::shards]
    ts = None
    if use_eop:
        eop = core.EOP()
        ts = core.build_timescale(eop, start, end)
    searcher = build_searcher(stations, start, end, step, min_alt, max_alt,
                              sw.NIGHT_SUN_ALT, os.path.join(data_dir, "de421.bsp"),
                              shadow_model=shadow_model, ts=ts, tide=tide)
    rows, n_fail = sw.compute(items, meta, searcher, [1.0], edge_margin,
                              searcher.station_ids, tag=f"  [分片 {shard + 1}/{shards}]")
    rows[1.0].sort(key=lambda r: (r[1], r[2], r[0]))
    sw.write_windows(out_path, rows[1.0], meta, start)
    return shard, len(rows[1.0]), n_fail


def compute_windows(data_dir, start, end, out_path, step=10.0, jobs=16, tide=False,
                    use_eop=False, shadow_model="cylinder", edge_margin=5.0, log=print):
    """多进程重算全部窗口，写 out_path（列与 search_windows 相同）。返回行数。"""
    t0 = time.perf_counter()
    shard_dir = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(shard_dir, exist_ok=True)
    payloads = []
    for k in range(jobs):
        payloads.append((data_dir, k, jobs, core.fmt_utc(start), core.fmt_utc(end),
                         float(step), bool(tide), bool(use_eop), shadow_model,
                         os.path.join(shard_dir, f".shard_{k:02d}.csv"), float(edge_margin)))
    ctx = mp.get_context("spawn")
    with ctx.Pool(jobs) as pool:
        results = pool.map(_shard_worker, payloads)
    total = sum(r[1] for r in results)
    fails = sum(r[2] for r in results)

    # 合并（按站号、开始时间、轨道序号 = 文件行序重排；轨道序号由分片文件顺序还原）
    merged = []
    for k, _n, _f in results:
        p = os.path.join(shard_dir, f".shard_{k:02d}.csv")
        with open(p, encoding="utf-8-sig", newline="") as fh:
            rd = csv.reader(fh)
            next(rd, None)
            for r in rd:
                merged.append(r)
        os.remove(p)
    # 与 search_windows 相同：站号 → 开始时间 → 轨道.txt 顺序
    order = {}
    for i, (cat, *_rest) in enumerate(sw.read_tle_file(os.path.join(data_dir, "轨道.txt"))):
        try:
            order[str(sw.decode_catalog(cat))] = i
        except ValueError:
            pass
    merged.sort(key=lambda r: (int(float(r[4])), r[5], order.get(r[0], 0)))
    header = ["sat_id", "sat_name", "level", "points", "station", "start_time", "end_time", "dur_s"]
    with open(out_path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        w.writerows(merged)
    log(f"  重算窗口：{total:,} 条（传播失败 {fails} 颗），用时 {time.perf_counter() - t0:.0f} s → {out_path}")
    return total
