# -*- coding: utf-8 -*-
"""core.py —— 站坐标精化所需的公共件：EOP、时间尺度、固体潮、测站几何。

数据来源
--------
EOP：IERS EOP 20 C04 序列（Paris Observatory 镜像
     https://hpiers.obspm.fr/eoppc/eop/eopc04/eopc04_IAU2000.62-now），
     逐日给出极移 x/y（角秒）与 UT1-UTC（秒）。本站点证书链在离线环境下无法校验，
     下载时关闭了 TLS 校验；文件自带日期/MJD 列，读入时逐行校验日期递增。
     finals2000A.all / Bulletin A 在 2026-07-31 前后不可达（DNS），改用 C04。

时间尺度：TT-UT1 = (TAI-UTC) + 32.184 - (UT1-UTC)，TAI-UTC=37 s（2017-01-01 起，
     截至 2026 年无新增闰秒；闰秒表取 skyfield 内置表，见下方 leap 数组）。
     极移按 IERS 表中 xp/yp 逐日线性插值。

固体潮：IERS Conventions 2010（7.5 节）二、三阶简化模型，取 h2/l2/h3/l3 标称值。
"""
from __future__ import annotations

import csv
import datetime as dt
import math
import os
import ssl
import sys
import urllib.request

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))          # env/envlib
ENV_DIR = os.path.dirname(HERE)                            # env
BASE_DIR = os.path.dirname(ENV_DIR)                        # 算法-minimaxM4
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

import search_windows as sw                                 # noqa: E402  原窗口程序（只复用其纯函数/类）

UTC = dt.timezone.utc
FMT = "%Y-%m-%d %H:%M:%S"

EOP_URL = "https://hpiers.obspm.fr/eoppc/eop/eopc04/eopc04_IAU2000.62-now"
EOP_CACHE = os.path.join(ENV_DIR, "data", "eopc04.txt")
FINALS_CACHE = os.path.join(ENV_DIR, "data", "finals2000A.all")

LEAP_SECONDS = 37.0          # TAI-UTC，2017-01-01 起；截至 2026 年无新闰秒
TT_MINUS_TAI = 32.184

# 固体潮 Love/Shida 数（IERS 2010 标称值）
H2, L2, H3, L3 = 0.6078, 0.0847, 0.292, 0.015
GM_MOON_EARTH = 0.0123000371
GM_SUN_EARTH = 332946.050895
R_EARTH_M = 6378136.6


# --------------------------------------------------------------------------- #
# 时间
# --------------------------------------------------------------------------- #
def parse_utc(text: str) -> dt.datetime:
    text = str(text).strip().rstrip("Z").replace("T", " ")
    return dt.datetime.strptime(text, FMT).replace(tzinfo=UTC)


def fmt_utc(x: dt.datetime) -> str:
    return x.astimezone(UTC).strftime(FMT)


def jd_from_datetime(x: dt.datetime) -> float:
    """UTC datetime → JD（UTC 标度）。"""
    return x.timestamp() / 86400.0 + 2440587.5


def jd_to_mjd(jd: float) -> float:
    return jd - 2400000.5


# --------------------------------------------------------------------------- #
# EOP
# --------------------------------------------------------------------------- #
def ensure_eop(force: bool = False) -> str:
    """下载（或复用缓存）IERS EOPC04。返回本地路径。"""
    if os.path.exists(EOP_CACHE) and not force:
        return EOP_CACHE
    os.makedirs(os.path.dirname(EOP_CACHE), exist_ok=True)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    req = urllib.request.Request(EOP_URL, headers={"User-Agent": "Mozilla/5.0 (env-pipeline)"})
    with urllib.request.urlopen(req, context=ctx, timeout=120) as fh:
        raw = fh.read()
    with open(EOP_CACHE, "wb") as fh:
        fh.write(raw)
    return EOP_CACHE


def read_finals2000a(path: str):
    """finals2000A.all → (mjd, xp, yp, dut1, xp_err, yp_err, dut1_err)。

    行格式（空格分隔）：YY MM DD MJD flag x x_err y y_err flag UT1-UTC UT1_err LOD LOD_err flag ...
    只取有数值的行（1973 起逐日一条，MJD 为 .00），并校验 MJD 严格递增。
    """
    mjd, xp, yp, dut1, xe, ye, ue = [], [], [], [], [], [], []
    with open(path, "r", encoding="ascii", errors="replace") as fh:
        for line in fh:
            tok = line.split()
            if len(tok) < 12:
                continue
            try:
                m = float(tok[3]); x = float(tok[5]); y = float(tok[7]); u = float(tok[10])
                ex = float(tok[6]); ey = float(tok[8]); eu = float(tok[11])
            except (ValueError, IndexError):
                continue
            if mjd and m <= mjd[-1]:
                raise ValueError(f"finals 的 MJD 不递增：{m} <= {mjd[-1]}")
            mjd.append(m); xp.append(x); yp.append(y); dut1.append(u)
            xe.append(ex); ye.append(ey); ue.append(eu)
    if len(mjd) < 2:
        raise ValueError("finals2000A 没有解析出有效记录")
    return (np.array(mjd), np.array(xp), np.array(yp), np.array(dut1),
            np.array(xe), np.array(ye), np.array(ue))


def read_eop(path: str):
    """EOPC04 → (mjd[], xp_arcsec[], yp_arcsec[], ut1_utc_s[], x_err[], y_err[], ut1_err[])。

    行格式（空格分隔）：年 月 日 MJD x y UT1-UTC LOD dX dY xErr yErr UT1Err ...
    只收第一列是 4 位年份的行，并校验 MJD 严格递增。
    """
    mjd, xp, yp, dut1, xe, ye, ue = [], [], [], [], [], [], []
    with open(path, "r", encoding="ascii", errors="replace") as fh:
        for line in fh:
            tok = line.split()
            if len(tok) < 13 or len(tok[0]) != 4 or not tok[0].isdigit():
                continue
            try:
                m = float(tok[3]); x = float(tok[4]); y = float(tok[5]); u = float(tok[6])
                ex = float(tok[10]); ey = float(tok[11]); eu = float(tok[12])
            except (ValueError, IndexError):
                continue
            if mjd and m <= mjd[-1]:
                raise ValueError(f"EOP 文件的 MJD 不递增：{m} <= {mjd[-1]}")
            mjd.append(m); xp.append(x); yp.append(y); dut1.append(u)
            xe.append(ex); ye.append(ey); ue.append(eu)
    if len(mjd) < 2:
        raise ValueError("EOP 文件没有解析出有效记录")
    return (np.array(mjd), np.array(xp), np.array(yp), np.array(dut1),
            np.array(xe), np.array(ye), np.array(ue))


class EOP:
    """IERS EOP 序列插值 + skyfield Timescale 构造。

    path 为 None 时自动选择：env/data/finals2000A.all 存在则优先用它（题目首选），
    否则退回 IERS EOP 20 C04。self.source 记录实际来源。
    """

    def __init__(self, path: str | None = None):
        if path is None:
            if os.path.exists(FINALS_CACHE):
                path, self.source = FINALS_CACHE, "finals2000A.all"
            else:
                path, self.source = ensure_eop(), "EOPC04"
        else:
            self.source = os.path.basename(path)
            if path == FINALS_CACHE:
                self.source = "finals2000A.all"
        if self.source == "finals2000A.all":
            (self.mjd, self.xp, self.yp, self.dut1,
             self.xp_err, self.yp_err, self.dut1_err) = read_finals2000a(path)
        else:
            (self.mjd, self.xp, self.yp, self.dut1,
             self.xp_err, self.yp_err, self.dut1_err) = read_eop(path)
        if self.mjd.size < 2:
            raise ValueError("EOP 记录不足")

    def at(self, moments):
        """UTC datetime 数组 → (xp 角秒, yp 角秒, UT1-UTC 秒)，逐日线性插值。"""
        m = np.array([jd_to_mjd(jd_from_datetime(x)) for x in np.atleast_1d(moments)], dtype=np.float64)
        lo = np.clip(np.searchsorted(self.mjd, m) - 1, 0, self.mjd.size - 2)
        t = (m - self.mjd[lo]) / (self.mjd[lo + 1] - self.mjd[lo])
        return (self.xp[lo] + t * (self.xp[lo + 1] - self.xp[lo]),
                self.yp[lo] + t * (self.yp[lo + 1] - self.yp[lo]),
                self.dut1[lo] + t * (self.dut1[lo + 1] - self.dut1[lo]))

    def coverage(self):
        return self.mjd[0], self.mjd[-1]


def build_timescale(eop: EOP, start: dt.datetime, end: dt.datetime, pad_days: float = 10.0):
    """按 EOP 实测（UT1-UTC、极移）构造 skyfield Timescale。

    覆盖 [start-pad, end+pad] 的逐日 TT/ΔT 表；表外用 C04 端点线性外推（本流程不会用到）。
    """
    from skyfield.timelib import Timescale

    d0 = (start - dt.timedelta(days=pad_days)).date()
    d1 = (end + dt.timedelta(days=pad_days)).date()
    days = []
    d = d0
    while d <= d1:
        days.append(dt.datetime(d.year, d.month, d.day, tzinfo=UTC))
        d += dt.timedelta(days=1)
    m = np.array([jd_to_mjd(jd_from_datetime(x)) for x in days])
    xp, yp, dut1 = eop.at(days)
    tt_jd = np.array([jd_from_datetime(x) for x in days]) + (LEAP_SECONDS + TT_MINUS_TAI) / 86400.0
    delta_t = (LEAP_SECONDS + TT_MINUS_TAI) - dut1

    base = sw.load.timescale()                      # 只为拿闰秒表
    ts = Timescale((tt_jd, delta_t), base.leap_dates, base.leap_offsets)
    ts.polar_motion_table = (tt_jd, xp, yp)
    return ts


# --------------------------------------------------------------------------- #
# 测站几何
# --------------------------------------------------------------------------- #
def station_itrs_km(stations):
    """{站号: (经度°, 纬度°, 海拔 m)} → (站号有序列表, (3,S) ITRS km, (3,S) 天顶单位矢量)。"""
    ids = sorted(stations)
    pos = np.array([sw.geodetic_to_itrs_km(stations[s][1], stations[s][0], stations[s][2])
                    for s in ids]).T
    up = np.array([sw.up_vector(stations[s][1], stations[s][0]) for s in ids]).T
    return ids, pos, up


def solid_tide_itrs_m(r_hat: np.ndarray, b_hat: np.ndarray, b_dist_m: np.ndarray,
                      gm_ratio: float) -> np.ndarray:
    """IERS 2010 二、三阶固体潮位移（米）。

    r_hat: (3,) 测站地心单位矢量（ITRS）
    b_hat: (3, N) 天体方向单位矢量（ITRS）
    b_dist_m: (N,) 天体地心距（米）
    返回 (3, N)。
    """
    c = np.einsum("i,in->n", r_hat, b_hat)
    re = R_EARTH_M
    d2 = gm_ratio * re ** 4 / b_dist_m ** 3
    d3 = gm_ratio * re ** 5 / b_dist_m ** 4
    vert2 = (1.5 * c ** 2 - 0.5)
    vert3 = (2.5 * c ** 3 - 1.5 * c)
    tang2 = 3.0 * L2 * c
    tang3 = 1.5 * L3 * (5.0 * c ** 2 - 1.0)
    r = r_hat[:, None]
    perp = b_hat - c[None, :] * r
    out = d2 * (H2 * vert2[None, :] * r + tang2[None, :] * perp)
    out += d3 * (H3 * vert3[None, :] * r + tang3[None, :] * perp)
    return out


def body_itrs(eph, body, rot, t):
    """天体（moon/sun）在 ITRS 中的地心位置（米）与方向单位矢量。

    rot: itrs_frame.rotation_at(t) 的 (3,3,N)；ITRS = rot · GCRS。
    """
    earth = eph["earth"]
    vec = np.asarray((body - earth).at(t).position.km, dtype=np.float64) * 1000.0   # (3,N) GCRS m
    itrs = np.einsum("ijt,jt->it", rot, vec)
    dist = np.sqrt(np.einsum("it,it->t", itrs, itrs))
    return itrs, itrs / dist, dist


def tide_dataset(eph, rot, t, station_pos_km, with_sun=True):
    """10 个站在 t 各时刻的固体潮位移（km，ITRS），形状 (3, S, N)。"""
    ids_n = station_pos_km.shape[1]
    re = R_EARTH_M
    up_hat = station_pos_km / np.sqrt(np.einsum("is,is->s", station_pos_km, station_pos_km))[None, :]
    disp = np.zeros((3, ids_n, t.shape[0]))
    bodies = [("moon", GM_MOON_EARTH)] + ([("sun", GM_SUN_EARTH)] if with_sun else [])
    for name, gm in bodies:
        _pos, b_hat, b_dist = body_itrs(eph, eph[name], rot, t)
        for k in range(ids_n):
            disp[:, k, :] += solid_tide_itrs_m(up_hat[:, k], b_hat, b_dist, gm) / 1000.0
    return disp
