# -*- coding: utf-8 -*-
"""moon.py —— 第 4 层：月球杂光掩膜（几何全部由 de421.bsp 自算，工作坐标系 ITRS）。

判据（三个条件同时满足才算“被月球杂光污染”）：
    目标方向与月球方向夹角 < moon_sep（默认 25°）
    且 月球地平高度 > moon_alt（默认 0°）
    且 月球被照亮比例 > moon_illum（默认 0.4）

照亮比例 k = (1 − cos(日月角))/2，日月角取地心看到的太阳—月球张角（新月 0，满月 1）。
采样步长 30 s（不大于 30 s），只要有一个采样点判不可用，该时段即不可用。
"""
from __future__ import annotations

import numpy as np
from skyfield.framelib import itrs as itrs_frame

from . import core


class MoonGrid:
    """全局 30 s 采样网格上的月球几何（逐站，ITRS）。"""

    def __init__(self, eph, ts, stations, grid_times, rot_gcrs2itrs=None):
        self.times = grid_times
        self.n = len(grid_times)
        tt = ts.from_datetimes(grid_times)
        rot = itrs_frame.rotation_at(tt) if rot_gcrs2itrs is None else rot_gcrs2itrs
        ids, pos_itrs, up_itrs = core.station_itrs_km(stations)
        self.station_ids = ids
        self.sta_itrs = pos_itrs                                        # (3,S) km
        self.up_itrs = up_itrs

        earth = eph["earth"]
        moon = np.asarray((eph["moon"] - earth).at(tt).position.km)      # (3,N) GCRS
        sun = np.asarray((eph["sun"] - earth).at(tt).position.km)
        moon_u = moon / np.linalg.norm(moon, axis=0)
        sun_u = sun / np.linalg.norm(sun, axis=0)
        self.illum = np.clip(0.5 * (1.0 - np.einsum("in,in->n", moon_u, sun_u)), 0.0, 1.0)

        moon_itrs = np.einsum("ijt,jt->it", rot, moon)
        topo = moon_itrs[:, None, :] - pos_itrs[:, :, None]              # (3,S,N)
        dist = np.linalg.norm(topo, axis=0)
        self.moon_dir = topo / dist
        self.moon_alt = np.degrees(np.arcsin(np.clip(
            np.einsum("isn,isn->sn", self.moon_dir, up_itrs[:, :, None]), -1.0, 1.0)))


def active_mask(mg: MoonGrid, moon_alt: float, moon_illum: float):
    """(S, N) 布尔：月球高度与照亮比例同时达标（此时才可能被判杂光）。"""
    return (mg.moon_alt > moon_alt) & (mg.illum > moon_illum)[None, :]


def target_angles(mg: MoonGrid, sat_itrs, station_idx, sample_idx):
    """目标方向与月球方向夹角（度）。sat_itrs: (3,M)，sample_idx 是网格下标。"""
    sta = mg.sta_itrs[:, station_idx]
    d = sat_itrs - sta
    d /= np.linalg.norm(d, axis=0)
    moon = mg.moon_dir[:, station_idx, sample_idx]
    return np.degrees(np.arccos(np.clip(np.einsum("im,im->m", d, moon), -1.0, 1.0)))
