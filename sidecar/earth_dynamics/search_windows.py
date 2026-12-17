#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""search_windows.py —— 可见窗口搜索（Skyfield，圆锥本影口径）

观测期：UTC 2026-07-31 00:00:00 → 2026-08-06 23:59:59（7 天，首尾都含）

约束（三条同时满足）：
    1. 仰角      10° ≤ h ≤ 85°（从 站址.txt 读取）。
                 真实峰值超过 85° 时，在 85° 处切成上升、下降两段。
    2. 测站黑夜  站心太阳高度角 < -6°。太阳取视位置（光行时 + 光行差），
                 不含大气折射。
    3. 目标受照  卫星不在地影里。--shadow-model 选口径：
                 cone     本影锥（考虑太阳视半径，半影算受照），默认；
                 cylinder 圆柱影，与 skyfield 的 is_sunlit 完全等价。

做法：
    · 时间网格 --step 秒（10 = 精度版，60 = 快速版），最后一个网格点固定落在区间终点。
    · 网格只负责找到窗口、把边界夹住；每条边界再在精确函数上用二分法求根
      （区间半宽 ≤ 5e-4 s），所以 10 s 和 60 s 两版边界精度相同，
      差别只在 60 s 网格可能漏掉比 60 s 更短的窗口。
    · 卫星位置、测站位置、太阳位置在网格上用 skyfield 算一次；求根时对网格值做
      8 点拉格朗日插值（10 s 网格误差约毫米级，60 s 网格约米级），
      这样几千条边界只需几十次向量运算，不必逐点再调 skyfield。
    · 仰角、太阳、本影都在同一套网格上判定，所以 60 s 版会漏掉短于 60 s 的掠地窗口和
      短地影；10 s 版是基准，60 s 版是快速近似。
    · 窗口两端各向内收 --edge-margin 秒；写文件时起点向上取整、终点向下取整到整秒，
      dur_s 是整数秒，写成一位小数（与原有 CSV 一致）。

输出列：sat_id, sat_name, level, points, station, start_time, end_time, dur_s
    sat_id   解码后的整数编目号（Alpha-5 的 A0045 → 100045），与优先级清单一致
    排序     站号 → 开始时间 → 轨道.txt 里的顺序

用法：
    python search_windows.py                              # 10 s 网格，min1 + min120 两份
    python search_windows.py --step 60                    # 60 s 网格
    python search_windows.py --min-dur 1 --out a.csv      # 单份，路径自定
    python search_windows.py --max-sats 50 --jobs 1       # 小样本验证

参数名与 search_all_stars.py 保持一致（--data-dir/--start/--end/--step/--min-dur/
--edge-margin/--jobs/--out/--max-sats/--only-ids/--min-alt/--max-alt），另有
--illum、--fast 两个兼容开关（本程序光照约束恒开，恒为矢量快速模式）。
"""
from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import math
import os
import re
import subprocess
import sys
import time

# 必须在 import numpy 之前压掉 BLAS 线程缓冲：多进程 + 每进程单线程
for _thread_var in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_thread_var, "1")

import numpy as np

try:
    from skyfield.api import EarthSatellite, load, wgs84
    from skyfield.framelib import itrs as itrs_frame
except ImportError:
    sys.exit("缺少 skyfield 模块，请先执行： pip install skyfield")

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))

DEFAULT_START = "2026-07-31 00:00:00"
DEFAULT_END = "2026-08-06 23:59:59"
DEFAULT_STEP = 10.0
DEFAULT_MIN_DUR = "1,120"
DEFAULT_EDGE_MARGIN = 5.0

NIGHT_SUN_ALT = -6.0        # 太阳高度角低于它才算黑夜
NIGHT_GRID = 60.0           # 找黑夜边界用的粗网格（秒）；边界照样二分求根
REFINE_TOL = 5e-4           # 二分求根的区间半宽上限（秒）
EARTH_RADIUS_KM = 6378.1366  # 与 skyfield 的 ERAD 一致
SUN_RADIUS_KM = 695700.0     # IAU 标称太阳半径
ALPHA5 = "ABCDEFGHJKLMNPQRSTUVWXYZ"   # Alpha-5 编码表，跳过 I 和 O
COLUMNS = ["sat_id", "sat_name", "level", "points", "station",
           "start_time", "end_time", "dur_s"]
LEVEL_NAME = {"high": "高", "mid": "中", "low": "低"}


# --------------------------------------------------------------------------- #
# 1. 输入
# --------------------------------------------------------------------------- #
def decode_catalog(tok: str) -> int:
    """编目号 → 整数。兼容 '50574U'、'A0045U'（Alpha-5）、'100045'。"""
    tok = str(tok).strip().upper().rstrip("U")
    if tok.isdigit():
        return int(tok)
    if len(tok) == 5 and tok[0].isalpha() and tok[1:].isdigit():
        return (ALPHA5.index(tok[0]) + 10) * 10000 + int(tok[1:])
    raise ValueError(f"无法解析编目号: {tok!r}")


def sanitise(line: str, satnum: int) -> str:
    """把 Alpha-5 编目号换成 5 位数字并重算校验位。

    编目号不参与轨道计算，只影响卫星标识，所以替换是安全的。只在 skyfield
    拒绝原始行时兜底使用。
    """
    field = line[2:7]
    if len(field) == 5 and field.rstrip("U").strip().isdigit():
        return line
    out = (line[:2] + f"{satnum % 100000:05d}" + line[7:])[:68].ljust(68)
    total = 0
    for ch in out:
        if ch.isdigit():
            total += int(ch)
        elif ch == "-":
            total += 1
    return out + str(total % 10)


def read_tle_file(path: str):
    """3 行式 TLE → [(编目号字段, 名称, 行1, 行2)]。名称行的序号前缀（'0 '）去掉。"""
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        lines = [ln.rstrip("\r\n") for ln in fh if ln.strip()]
    out, name, i = [], "", 0
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("1 ") and i + 1 < len(lines) and lines[i + 1].startswith("2 "):
            nm = re.sub(r"^\d+\s+", "", name).strip()
            out.append((ln[2:7].strip(), nm, ln, lines[i + 1]))
            name = ""
            i += 2
        else:
            name = ln.strip()
            i += 1
    return out


def read_priorities(data_dir: str):
    """三份清单 → {编目号: (等级, 分值)}。high=5, mid=3, low=2。"""
    table = {}
    for fname, level, pts in (("高优先级目标.txt", "high", 5),
                              ("中优先级目标.txt", "mid", 3),
                              ("低优先级目标.txt", "low", 2)):
        path = os.path.join(data_dir, fname)
        if not os.path.exists(path):
            print(f"  [警告] 未找到 {fname}，该类目标将标记为 unknown")
            continue
        with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
            raw = fh.read()
        for tok in re.split(r"[,\s]+", raw):
            if not tok:
                continue
            try:
                cid = decode_catalog(tok)
            except ValueError:
                continue
            table[cid] = (level, pts)
    return table


def read_stations(path: str):
    """站址.txt → ({站号: (经度, 纬度, 海拔 m)}, 最低仰角, 最高仰角)。"""
    stations, min_alt, max_alt = {}, 10.0, 85.0
    row_re = re.compile(r"^\s*(\d+)\s*[:：]\s*([-\d.]+)\s*[,，]\s*([-\d.]+)\s*[,，]\s*([-\d.]+)\s*$")
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            if "仰角" in line:
                nums = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", line)]
                if len(nums) >= 2:
                    min_alt, max_alt = nums[0], nums[1]
                continue
            m = row_re.match(line)
            if m:
                stations[int(m.group(1))] = (float(m.group(2)), float(m.group(3)), float(m.group(4)))
    return stations, min_alt, max_alt


def parse_utc(text: str) -> dt.datetime:
    text = text.strip().rstrip("Z")
    moment = dt.datetime.fromisoformat(text) if "T" in text else dt.datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    return moment.replace(tzinfo=dt.timezone.utc) if moment.tzinfo is None else moment.astimezone(dt.timezone.utc)


def format_time(start: dt.datetime, sec: int) -> str:
    return (start + dt.timedelta(seconds=int(sec))).strftime("%Y-%m-%d %H:%M:%S")


# --------------------------------------------------------------------------- #
# 2. 几何与插值
# --------------------------------------------------------------------------- #
def geodetic_to_itrs_km(lat_deg: float, lon_deg: float, alt_m: float) -> np.ndarray:
    """WGS-84 测地坐标 → ITRS 笛卡尔坐标（km）。"""
    a = 6378.137
    f = 1.0 / 298.257223563
    e2 = f * (2.0 - f)
    lat, lon, h = math.radians(lat_deg), math.radians(lon_deg), alt_m / 1000.0
    n = a / math.sqrt(1.0 - e2 * math.sin(lat) ** 2)
    return np.array([(n + h) * math.cos(lat) * math.cos(lon),
                     (n + h) * math.cos(lat) * math.sin(lon),
                     (n * (1.0 - e2) + h) * math.sin(lat)])


def up_vector(lat_deg: float, lon_deg: float) -> np.ndarray:
    """测站天顶方向的 ITRS 单位矢量（测地法线）。"""
    lat, lon = math.radians(lat_deg), math.radians(lon_deg)
    return np.array([math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat)])


def umbra_margin(r_km: np.ndarray, sun_km: np.ndarray) -> np.ndarray:
    """本影裕度（km）：> 0 受照，< 0 在本影里，= 0 正好在本影边界上。

    本影锥：顶点在地球背日一侧，轴线过地心、沿太阳方向，半径随背日深度 x 线性收窄
        R_u(x) = R_earth − x · (R_sun − R_earth) / d        （d 为日地距离）
    卫星到轴线的垂距 ρ < R_u(x) 即在本影内。半影不算地影。
    x ≤ 0（卫星在向日一侧）时恒受照，裕度取 ρ − R_earth − x，在 x = 0 处连续。

    r_km, sun_km: (3, T)，卫星与太阳的地心位置（GCRS）。
    """
    d = np.sqrt(np.einsum("it,it->t", sun_km, sun_km))
    taper = (SUN_RADIUS_KM - EARTH_RADIUS_KM) / d
    s_hat = sun_km / d
    x = -np.einsum("it,it->t", r_km, s_hat)          # 背日深度
    perp = r_km + x * s_hat                          # 垂直于轴线的分量
    rho = np.sqrt(np.einsum("it,it->t", perp, perp))
    return np.where(x > 0.0, rho - (EARTH_RADIUS_KM - x * taper), rho - EARTH_RADIUS_KM - x)


def cylinder_margin(r_km: np.ndarray, sun_km: np.ndarray) -> np.ndarray:
    """圆柱影裕度（km）：> 0 受照，< 0 在地影里，= 0 正好在地影边界上。

    与 skyfield 的 is_sunlit 完全等价：从卫星朝太阳作射线，与地球圆盘（半径 ERAD）求交，
    远端交点距离 far ≤ 0 判为遮挡。sun_km 用太阳的地心几何位置（is_sunlit 用的就是它）。

    r_km, sun_km: (3, T)，卫星与太阳的地心位置（GCRS）。
    """
    earth = -np.asarray(r_km, dtype=np.float64)          # 卫星 → 地心
    v = np.asarray(sun_km, dtype=np.float64) - r_km      # 卫星 → 太阳
    u = v / np.linalg.norm(v, axis=0)
    minus_b = 2.0 * np.einsum("it,it->t", u, earth)
    cc = np.einsum("it,it->t", earth, earth) - EARTH_RADIUS_KM * EARTH_RADIUS_KM
    disc = minus_b * minus_b - 4.0 * cc
    far = (minus_b + np.sqrt(np.maximum(disc, 0.0))) / 2.0
    out = -far
    out[disc < 0.0] = 1.0e6                             # 射线不与地球相交 → 一定受照
    return out


def lagrange8(values: np.ndarray, h: float, x: np.ndarray, row: np.ndarray | None = None) -> np.ndarray:
    """等距网格（0, h, 2h, …）上取值的 8 点拉格朗日插值。

    values: (…, n)；x: (M,)；返回 (…, M)。
    row 不为空时 values 形如 (D, S, n)，按 row[i] 取第 i 个测站那一列，返回 (D, M)。
    """
    n = values.shape[-1]
    pos = x / h
    i = np.clip(np.floor(pos).astype(np.int64), 3, n - 5)      # 模板 i-3 … i+4
    u = pos - i
    out = None
    for a in range(-3, 5):
        num = np.ones(x.size)
        den = 1.0
        for b in range(-3, 5):
            if a != b:
                num *= (u - b)
                den *= (a - b)
        idx = i + a
        term = values[..., idx] if row is None else values[:, row, idx]
        out = term * (num / den) if out is None else out + term * (num / den)
    return out


def make_grid(span: float, step: float) -> np.ndarray:
    """0, step, 2step, …（不超过 span），末点固定落在 span 上。"""
    sec = np.arange(0.0, span + 1e-9, step)
    if sec[-1] < span - 1e-9:
        sec = np.append(sec, span)
    return sec


def true_runs(mask: np.ndarray):
    """布尔掩码（1 维或 (行, N)）→ (行号, 起下标, 行号, 止下标)，起止一一对应，按 (行, 起点) 排序。"""
    m = np.asarray(mask, dtype=bool)
    if m.ndim == 1:
        m = m[None, :]
    n = m.shape[1]
    d = np.diff(m.astype(np.int8), axis=1)
    r_s, i_s = np.nonzero(d == 1)
    r_e, i_e = np.nonzero(d == -1)
    i_s = i_s + 1
    head = np.nonzero(m[:, 0])[0]
    tail = np.nonzero(m[:, -1])[0]
    if head.size:
        r_s = np.concatenate([head, r_s])
        i_s = np.concatenate([np.zeros(head.size, dtype=np.int64), i_s])
    if tail.size:
        r_e = np.concatenate([r_e, tail])
        i_e = np.concatenate([i_e, np.full(tail.size, n - 1, dtype=np.int64)])
    o_s = np.lexsort((i_s, r_s))
    o_e = np.lexsort((i_e, r_e))
    return r_s[o_s], i_s[o_s], r_e[o_e], i_e[o_e]


# --------------------------------------------------------------------------- #
# 3. 搜索器：一次建好网格、太阳、测站位置和黑夜，之后每颗卫星只做一次传播和若干次求根
# --------------------------------------------------------------------------- #
class WindowSearcher:
    def __init__(self, stations, start, end, step, min_alt, max_alt, night_sun_alt, bsp_path,
                 shadow_model="cone"):
        self.start, self.end = start, end
        self.span = (end - start).total_seconds()
        if self.span <= 0:
            raise ValueError("观测期终点必须晚于起点")
        self.step = float(step)
        sec = make_grid(self.span, self.step)
        self.sec = sec
        self.uniform_end = abs((sec[-1] - sec[-2]) - self.step) < 1e-9
        # 等距扩展网格：比主网格多 8 个点，插值模板在 [0, 区间终点] 内处处等距
        self.sec_ext = np.arange(sec.size + 8) * self.step
        self.min_alt, self.max_alt = float(min_alt), float(max_alt)
        self.night_sun_alt = float(night_sun_alt)

        self.ts = load.timescale()
        self.t0 = self.ts.from_datetime(start)
        self.t_ext = self._time(self.sec_ext)
        self.eph = load(bsp_path)
        self.earth, self.sun = self.eph["earth"], self.eph["sun"]

        # 太阳视位置（光行时 + 光行差），地心，GCRS。黑夜判定和本影锥轴线都用它，口径一致。
        self.sun_ext = self._sun_apparent(self.sec_ext)         # (3, n_ext)
        self.sun_km = self._to_main(self.sun_ext)
        # 圆柱影用太阳的地心几何位置，与 skyfield 的 is_sunlit 一致
        self.shadow_model = shadow_model
        self.sun_shadow_ext = self.sun_ext if shadow_model == "cone" else self._sun_geometric(self.sec_ext)
        self.sun_shadow_km = self.sun_km if shadow_model == "cone" else self._to_main(self.sun_shadow_ext)
        self._margin = umbra_margin if shadow_model == "cone" else cylinder_margin

        # 测站位置与天顶方向（GCRS）。rotation_at 给出 GCRS → ITRS，这里取转置。
        rot = itrs_frame.rotation_at(self.t_ext)                # (3, 3, n_ext)
        self.station_ids = sorted(stations)
        self.n_sta = len(self.station_ids)
        sta_itrs = np.array([geodetic_to_itrs_km(stations[s][1], stations[s][0], stations[s][2])
                             for s in self.station_ids]).T                    # (3, S)
        up_itrs = np.array([up_vector(stations[s][1], stations[s][0])
                            for s in self.station_ids]).T                     # (3, S)
        self.sta_ext = np.einsum("ijt,ik->jkt", rot, sta_itrs)                # (3, S, n_ext)
        self.up_ext = np.einsum("ijt,ik->jkt", rot, up_itrs)
        self.sta_main = self._to_main(self.sta_ext)
        self.up_main = self._to_main(self.up_ext)
        del rot

        # 黑夜区间：用固定粗网格找边界（两版结果因此完全一致），边界用 skyfield 原生函数二分求根
        self.sites = [wgs84.latlon(stations[s][1], stations[s][0], elevation_m=stations[s][2])
                      for s in self.station_ids]
        hc = min(NIGHT_GRID, max(1.0, self.span / 100.0))
        self.sec_night = np.append(np.arange(0.0, self.span, hc), self.span)
        self.night = [self._night_intervals(k) for k in range(self.n_sta)]       # 每站 (起[], 止[])
        self.night_ends = [list(nb) for _na, nb in self.night]

    # ---- 网格与插值 ----
    def _time(self, tsec):
        return self.ts.tt_jd(self.t0.tt + np.asarray(tsec, dtype=np.float64) / 86400.0)

    def _to_main(self, ext):
        """扩展网格上的量 → 主网格（末点若不在等距网格上，用插值补上）。"""
        n = self.sec.size
        if self.uniform_end:
            return ext[..., :n]
        return np.concatenate([ext[..., :n - 1], lagrange8(ext, self.step, np.array([self.span]))], axis=-1)

    # ---- 精确函数 ----
    def _sun_apparent(self, tsec):
        tt = self._time(tsec)
        return np.asarray(self.earth.at(tt).observe(self.sun).apparent().position.km, dtype=np.float64)

    def _sun_geometric(self, tsec):
        tt = self._time(tsec)
        return np.asarray((self.sun - self.earth).at(tt).position.km, dtype=np.float64)

    def sun_altitude(self, tsec, k):
        """站 k 的站心太阳高度角（度）。skyfield 原生 altaz，关掉大气折射。"""
        tt = self._time(tsec)
        alt, _az, _d = (self.earth + self.sites[k]).at(tt).observe(self.sun).apparent().altaz(
            temperature_C=None, pressure_mbar=None)
        return np.asarray(alt.degrees, dtype=np.float64)

    def elevation(self, r_ext, tsec, k):
        """卫星对测站 k（标量或下标数组）的几何仰角（度）。

        与 (sat - station).at(t).altaz(temperature_C=None, pressure_mbar=None) 等价，
        只是卫星、测站位置取网格值的 8 点插值。
        """
        d = lagrange8(r_ext, self.step, tsec) - lagrange8(self.sta_ext, self.step, tsec, k)
        up = lagrange8(self.up_ext, self.step, tsec, k)
        rng = np.sqrt(np.einsum("im,im->m", d, d))
        sin_alt = np.einsum("im,im->m", d, up) / rng
        return np.degrees(np.arcsin(np.clip(sin_alt, -1.0, 1.0)))

    def umbra(self, r_ext, tsec):
        return self._margin(lagrange8(r_ext, self.step, tsec), lagrange8(self.sun_shadow_ext, self.step, tsec))

    # ---- 求根 ----
    def _bisect(self, func, a, b):
        """向量二分：a、b 两端异号，返回根的时刻（区间半宽 ≤ REFINE_TOL）。"""
        a = np.array(a, dtype=np.float64)
        b = np.array(b, dtype=np.float64)
        fa = func(a)
        for _ in range(40):
            m = 0.5 * (a + b)
            fm = func(m)
            go_right = (fa * fm) > 0.0          # 根在 [m, b]
            a = np.where(go_right, m, a)
            fa = np.where(go_right, fm, fa)
            b = np.where(go_right, b, m)
            if float(np.max(b - a)) <= REFINE_TOL:
                break
        return 0.5 * (a + b)

    def _golden_max(self, func, a, b, iters=24):
        """向量黄金分割：单峰区间 [a, b] 上的极大点（时刻, 函数值）。"""
        g = 0.6180339887498949
        c = b - g * (b - a)
        d = a + g * (b - a)
        fc, fd = func(c), func(d)
        for _ in range(iters):
            go_left = fc >= fd                    # 峰在 [a, d]
            b2 = np.where(go_left, d, b)
            a2 = np.where(go_left, a, c)
            c2 = b2 - g * (b2 - a2)
            d2 = a2 + g * (b2 - a2)
            # 峰在左：新内点 c2 要算，新 d2 就是旧 c（值 fc）；峰在右正好反过来
            f_new = func(np.where(go_left, c2, d2))
            fc2 = np.where(go_left, f_new, fd)
            fd2 = np.where(go_left, fc, f_new)
            a, b, c, d, fc, fd = a2, b2, c2, d2, fc2, fd2
        tm = 0.5 * (a + b)
        return tm, func(tm)

    # ---- 区间 ----
    def _night_intervals(self, k):
        """测站 k 的黑夜区间（太阳高度角 < night_sun_alt），边界二分求根。"""
        sec = self.sec_night
        alt = self.sun_altitude(sec, k)
        _, i0, _, i1 = true_runs(alt < self.night_sun_alt)
        if i0.size == 0:
            return np.empty(0), np.empty(0)
        a, b = sec[i0].copy(), sec[i1].copy()
        j = np.nonzero(i0 > 0)[0]
        if j.size:
            a[j] = self._bisect(lambda x: self.sun_altitude(x, k) - self.night_sun_alt,
                                sec[i0[j] - 1], sec[i0[j]])
        j = np.nonzero(i1 < sec.size - 1)[0]
        if j.size:
            b[j] = self._bisect(lambda x: self.sun_altitude(x, k) - self.night_sun_alt,
                                sec[i1[j]], sec[i1[j] + 1])
        return a, b

    def _lit_intervals(self, r_ext, margin):
        """卫星受照区间（本影之外），边界二分求根。"""
        sec = self.sec
        _, i0, _, i1 = true_runs(margin > 0.0)
        if i0.size == 0:
            return np.empty(0), np.empty(0)
        a, b = sec[i0].copy(), sec[i1].copy()
        j = np.nonzero(i0 > 0)[0]
        if j.size:
            a[j] = self._bisect(lambda x: self.umbra(r_ext, x), sec[i0[j] - 1], sec[i0[j]])
        j = np.nonzero(i1 < sec.size - 1)[0]
        if j.size:
            b[j] = self._bisect(lambda x: self.umbra(r_ext, x), sec[i1[j]], sec[i1[j] + 1])
        return a, b

    # ---- 一颗卫星 ----
    def satellite_windows(self, sat, edge_margin):
        """返回 [(测站下标, 起, 止)]：起止是相对起点的整秒，已内缩并取整。

        返回 None 表示传播结果无效（NaN）。
        """
        sec = self.sec
        n = sec.size
        r_ext = np.asarray(sat.at(self.t_ext).position.km, dtype=np.float64)   # (3, n_ext) GCRS
        if not np.isfinite(r_ext).all():
            return None
        r = self._to_main(r_ext)

        lit_a, lit_b = self._lit_intervals(r_ext, self._margin(r, self.sun_shadow_km))
        if lit_a.size == 0:
            return []
        lit_a_list, lit_b_list = lit_a.tolist(), lit_b.tolist()

        alt = np.empty((self.n_sta, n), dtype=np.float64)
        for k in range(self.n_sta):
            d = r - self.sta_main[:, k, :]
            rng = np.sqrt(np.einsum("it,it->t", d, d))
            sin_alt = np.einsum("it,it->t", d, self.up_main[:, k, :]) / rng
            alt[k] = np.degrees(np.arcsin(np.clip(sin_alt, -1.0, 1.0)))

        # ---- 10° 以上的段；两端求 10° 穿越点 ----
        rows, i0, _, i1 = true_runs(alt >= self.min_alt)
        if rows.size == 0:
            return []
        ta, tb = sec[i0].copy(), sec[i1].copy()
        j = np.nonzero(i0 > 0)[0]
        if j.size:
            ta[j] = self._bisect(lambda x: self.elevation(r_ext, x, rows[j]) - self.min_alt,
                                 sec[i0[j] - 1], sec[i0[j]])
        j = np.nonzero(i1 < n - 1)[0]
        if j.size:
            tb[j] = self._bisect(lambda x: self.elevation(r_ext, x, rows[j]) - self.min_alt,
                                 sec[i1[j]], sec[i1[j] + 1])

        # ---- 85° 上限：采样上已经超过 85° 的段 ----
        excl = []                                   # (测站下标, 起, 止)
        r85, j0, _, j1 = true_runs(alt > self.max_alt)
        if r85.size:
            owner = np.searchsorted(rows * n + i0, r85 * n + j0, side="right") - 1
            lo = np.where(j0 > i0[owner], sec[np.maximum(j0 - 1, 0)], ta[owner])
            hi = np.where(j1 < i1[owner], sec[np.minimum(j1 + 1, n - 1)], tb[owner])
            c1 = self._bisect(lambda x: self.elevation(r_ext, x, r85) - self.max_alt, lo, sec[j0])
            c2 = self._bisect(lambda x: self.elevation(r_ext, x, r85) - self.max_alt, sec[j1], hi)
            excl.extend(zip(r85.tolist(), c1.tolist(), c2.tolist()))

        # ---- 85° 上限：采样之间漏掉的过顶 ----
        # 每段取采样最高点，在它前后各一个网格点之间找真实峰值（一次过境是单峰的），
        # 峰值超过 85° 就在 85° 处切开。低轨过顶时仰角几秒内能从 78° 跳到 89°，
        # 采样可能全都落在 85° 以下，所以不能只靠"采样超过 85°"或固定阈值来判断。
        flat = alt.ravel()
        starts, ends = rows * n + i0, rows * n + i1 + 1
        im = np.array([s + int(np.argmax(flat[s:e])) for s, e in zip(starts.tolist(), ends.tolist())],
                      dtype=np.int64)
        keep = flat[im] <= self.max_alt
        if keep.any():
            im = im[keep]
            pr, pi = im // n, im % n
            lo, hi = sec[np.maximum(pi - 1, 0)], sec[np.minimum(pi + 1, n - 1)]
            tp, pv = self._golden_max(lambda x: self.elevation(r_ext, x, pr), lo, hi)
            over = pv > self.max_alt
            if over.any():
                pr, lo, hi, tp = pr[over], lo[over], hi[over], tp[over]
                c1 = self._bisect(lambda x: self.elevation(r_ext, x, pr) - self.max_alt, lo, tp)
                c2 = self._bisect(lambda x: self.elevation(r_ext, x, pr) - self.max_alt, tp, hi)
                excl.extend(zip(pr.tolist(), c1.tolist(), c2.tolist()))

        # ---- 10° 段减去 85° 排除段 ----
        excl_by_sta = {}
        for k, c1, c2 in excl:
            excl_by_sta.setdefault(k, []).append((c1, c2))
        windows = []
        for k, a, b in zip(rows.tolist(), ta.tolist(), tb.tolist()):
            ex = excl_by_sta.get(k)
            if not ex:
                windows.append((k, a, b))
                continue
            ex.sort()
            cur = a
            for c1, c2 in ex:
                if c2 <= cur:
                    continue
                if c1 >= b:
                    break
                if c1 > cur:
                    windows.append((k, cur, min(c1, b)))
                cur = max(cur, c2)
            if cur < b:
                windows.append((k, cur, b))

        # ---- 与黑夜、受照求交；内缩；取整 ----
        out = []
        for k, a, b in windows:
            na, nb = self.night[k]
            ends = self.night_ends[k]
            p = bisect.bisect_right(ends, a)
            while p < na.size and na[p] < b:
                lo, hi = max(a, na[p]), min(b, nb[p])
                if hi > lo:
                    q = bisect.bisect_right(lit_b_list, lo)
                    while q < lit_a.size and lit_a_list[q] < hi:
                        lo2, hi2 = max(lo, lit_a_list[q]), min(hi, lit_b_list[q])
                        if hi2 > lo2:
                            aq = math.ceil(lo2 + edge_margin - 1e-9)
                            bq = math.floor(hi2 - edge_margin + 1e-9)
                            if bq > aq:
                                out.append((k, aq, bq))
                        q += 1
                p += 1
        return out


# --------------------------------------------------------------------------- #
# 4. 进程调度
# --------------------------------------------------------------------------- #
WORKER_COMMIT_GB = 0.35


def commit_budget_gb():
    """系统当前还能提交多少 GB 内存（取不到返回 None）。"""
    try:
        if sys.platform == "win32":
            import ctypes

            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullExtendedVirtual", ctypes.c_ulonglong)]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return None
            return float(status.ullAvailPageFile) / (1024.0 ** 3)
        values = {}
        with open("/proc/meminfo", encoding="ascii", errors="replace") as fh:
            for line in fh:
                key, _, rest = line.partition(":")
                values[key.strip()] = float(rest.strip().split()[0]) / (1024.0 ** 2)
        limit, committed = values.get("CommitLimit"), values.get("Committed_AS")
        if limit is None or committed is None:
            return None
        return max(0.0, limit - committed)
    except Exception:
        return None


def auto_jobs() -> int:
    """并行度：核数 - 1，上限 16，再按可提交内存收敛。"""
    n = os.cpu_count() or 1
    if n <= 1:
        return 1
    jobs = min(n - 1, 16)
    budget = commit_budget_gb()
    if budget is not None:
        by_memory = int(budget // WORKER_COMMIT_GB)
        jobs = 1 if by_memory < 1 else min(jobs, by_memory)
    return max(1, jobs)


def shard_path(shard_dir: str, k: int, min_dur: float) -> str:
    return os.path.join(shard_dir, f".win_shard_{k:02d}_min{min_dur:g}.csv")


def write_windows(path: str, rows, meta, start):
    """rows: [(轨道序号, 站号, 起, 止)]，已按 (站号, 起, 轨道序号) 排好。"""
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(COLUMNS)
        for idx, sid, aq, bq in rows:
            cid, nm, level, pts = meta[idx]
            writer.writerow([cid, nm, level, pts, sid, format_time(start, aq), format_time(start, bq),
                             round(float(bq - aq), 1)])


def summarize(tag: str, rows, meta, start, out_path: str):
    if not rows:
        print(f"[{tag}] 没有窗口")
        return
    durs = np.array([r[3] - r[2] for r in rows], dtype=np.float64)
    sats = {r[0] for r in rows}
    by_station, by_level = {}, {}
    for _idx, sid, _a, _b in rows:
        by_station[sid] = by_station.get(sid, 0) + 1
    for idx in sats:
        lv = meta[idx][2]
        by_level[lv] = by_level.get(lv, 0) + 1
    print(f"  [{tag}] 窗口总数 {len(rows):,}  覆盖目标 {len(sats):,} / {len(meta):,}"
          f"  时长 最短 {durs.min():.0f}s 中位 {float(np.median(durs)):.0f}s 最长 {durs.max():.0f}s"
          f"  合计 {durs.sum() / 1e6:.2f} 百万秒")
    print(f"  [{tag}] 各站窗口数 {dict(sorted(by_station.items()))}")
    print(f"  [{tag}] 分级覆盖 " + "  ".join(f"{LEVEL_NAME.get(k, k)}={v}" for k, v in sorted(by_level.items())))
    print(f"  [{tag}] 输出文件 {out_path}")


def compute(items, meta, searcher, min_durs, edge_margin, station_ids, tag=""):
    """顺序算完一批卫星 → {最短时长: [(轨道序号, 站号, 起, 止)]}。

    items: [(轨道序号, (编目号, 名称, 行1, 行2))]，轨道序号是卫星在轨道.txt 里的位置。
    """
    rows = {m: [] for m in min_durs}
    n_fail, t_loop, total, done = 0, time.perf_counter(), len(items), 0
    for n, (cat, nm, l1, l2) in items:
        try:
            sat = EarthSatellite(l1, l2, nm, searcher.ts)
        except Exception:
            try:
                number = decode_catalog(cat)
            except ValueError:
                number = n
            try:
                sat = EarthSatellite(sanitise(l1, number), sanitise(l2, number), nm, searcher.ts)
            except Exception:
                n_fail += 1
                continue
        try:
            wins = searcher.satellite_windows(sat, edge_margin)
        except Exception as exc:
            if n_fail < 3:
                import traceback
                print(f"  [debug] 目标 {nm} ({cat}) 出错: {type(exc).__name__}: {exc}", flush=True)
                traceback.print_exc()
            n_fail += 1
            continue
        if wins is None:
            n_fail += 1
            continue
        for k, aq, bq in wins:
            dur = bq - aq
            for m in min_durs:
                if dur >= m:
                    rows[m].append((n, station_ids[k], aq, bq))
        done += 1
        if done % 200 == 0 or done == total:
            el = time.perf_counter() - t_loop
            eta = el / done * (total - done)
            print(f"  目标 {done:6d}/{total:<6d} 窗口 {len(rows[min_durs[0]]):9,d}"
                  f"  用时 {el:6.1f}s  预计剩余 {eta:5.0f}s{tag}", flush=True)
    return rows, n_fail


def run_parallel(args, jobs, outs):
    """按卫星分片起子进程，再合并。成功返回 {最短时长: rows}；任何异常返回 None。"""
    shard_dir = os.path.dirname(os.path.abspath(next(iter(outs.values()))))
    base = [sys.executable, os.path.abspath(__file__)] + sys.argv[1:]
    procs = []
    try:
        for k in range(jobs):
            cmd = base + ["--jobs", "1", "--shard", str(k), "--shards", str(jobs), "--shard-dir", shard_dir]
            procs.append(subprocess.Popen(cmd))
    except Exception as exc:
        print(f"  [并行] 启动失败：{type(exc).__name__}: {exc}")
        for p in procs:
            try:
                p.kill()
            except Exception:
                pass
        return None
    failed = False
    for k, p in enumerate(procs):
        code = p.wait()
        if code != 0:
            print(f"  [并行] 分片 {k} 异常退出（退出码 {code}）")
            failed = True
    merged = {m: [] for m in outs}
    for k in range(jobs):
        for m in outs:
            path = shard_path(shard_dir, k, m)
            if os.path.exists(path):
                with open(path, encoding="utf-8-sig", newline="") as fh:
                    rd = csv.reader(fh)
                    next(rd, None)
                    for row in rd:
                        merged[m].append((int(row[0]), int(row[1]), int(row[2]), int(row[3])))
                os.remove(path)
            elif not failed:
                print(f"  [并行] 分片 {k} 缺少结果文件 {os.path.basename(path)}")
                failed = True
    return None if failed else merged


def main() -> int:
    ap = argparse.ArgumentParser(description="可见窗口搜索（Skyfield，圆锥本影口径）")
    ap.add_argument("--data-dir", default=None, help="数据目录，默认脚本所在目录")
    ap.add_argument("--start", default=DEFAULT_START)
    ap.add_argument("--end", default=DEFAULT_END)
    ap.add_argument("--step", type=float, default=DEFAULT_STEP, help="时间网格步长（秒）")
    ap.add_argument("--min-dur", default=DEFAULT_MIN_DUR,
                    help="最短窗口（秒），逗号分隔可给多个，每个值输出一份文件")
    ap.add_argument("--edge-margin", type=float, default=DEFAULT_EDGE_MARGIN,
                    help="窗口两端向内收缩的秒数")
    ap.add_argument("--min-alt", type=float, default=None)
    ap.add_argument("--max-alt", type=float, default=None)
    ap.add_argument("--night-sun-alt", type=float, default=NIGHT_SUN_ALT,
                    help="太阳高度角低于它才算黑夜（度）")
    ap.add_argument("--shadow-model", choices=["cone", "cylinder"], default="cone",
                    help="受照口径：cone=本影锥（默认），cylinder=圆柱影（与 skyfield is_sunlit 一致）")
    ap.add_argument("--max-sats", type=int, default=None, help="只算前 N 颗（调试用）")
    ap.add_argument("--only-ids", default=None, help="只算指定编目号，逗号分隔")
    ap.add_argument("--jobs", type=int, default=0, help="并行进程数：0=自动，1=串行")
    ap.add_argument("--out", default=None, help="输出 CSV 路径（只在 --min-dur 给了单个值时可用）")
    ap.add_argument("--illum", action="store_true", help="兼容参数：光照约束恒开，无需指定")
    ap.add_argument("--fast", action="store_true", help="兼容参数：本程序恒为矢量快速模式")
    ap.add_argument("--shard", type=int, default=-1, help=argparse.SUPPRESS)
    ap.add_argument("--shards", type=int, default=1, help=argparse.SUPPRESS)
    ap.add_argument("--shard-dir", default=None, help=argparse.SUPPRESS)
    args = ap.parse_args()

    t_begin = time.perf_counter()
    data_dir = args.data_dir or HERE
    start, end = parse_utc(args.start), parse_utc(args.end)
    if args.step <= 0:
        sys.exit("--step 必须为正数")
    min_durs = sorted({max(1.0, float(x)) for x in str(args.min_dur).replace("，", ",").split(",") if x.strip()})
    if not min_durs:
        sys.exit("--min-dur 至少给一个值")
    if args.out and len(min_durs) > 1:
        sys.exit("--min-dur 给了多个值时不能指定 --out（文件名里要标出最短时长）")

    tle_path = os.path.join(data_dir, "轨道.txt")
    st_path = os.path.join(data_dir, "站址.txt")
    bsp_path = os.path.join(data_dir, "de421.bsp")
    for p in (tle_path, st_path, bsp_path):
        if not os.path.exists(p):
            sys.exit(f"缺少输入文件：{p}")
    tles = read_tle_file(tle_path)
    if not tles:
        sys.exit("TLE 解析结果为空，请检查文件格式")
    if args.only_ids:
        want = {decode_catalog(x) for x in args.only_ids.replace("，", ",").split(",") if x.strip()}
        tles = [t for t in tles if decode_catalog(t[0]) in want]
    if args.max_sats:
        tles = tles[: args.max_sats]
    if not tles:
        sys.exit("没有要算的卫星")
    stations, file_min, file_max = read_stations(st_path)
    if not stations:
        sys.exit("站址.txt 没有解析出测站")
    min_alt = args.min_alt if args.min_alt is not None else file_min
    max_alt = args.max_alt if args.max_alt is not None else file_max

    prio = read_priorities(data_dir)
    meta = []
    for cat, nm, _l1, _l2 in tles:
        try:
            cid = decode_catalog(cat)
        except ValueError:
            cid = -1
        level, pts = prio.get(cid, ("unknown", 0))
        meta.append((cid, nm, level, pts))

    def out_path(m):
        if args.out:
            return args.out
        model = "" if args.shadow_model == "cone" else "_cylinder"
        return os.path.join(data_dir, f"windows_{start:%Y%m%d}_{end:%Y%m%d}_{args.step:g}s{model}_min{m:g}.csv")

    outs = {m: out_path(m) for m in min_durs}
    worker = args.shard >= 0
    if not worker:
        print("=" * 74)
        print("可见窗口搜索 · Skyfield · 圆锥本影")
        print("=" * 74)
        print(f"数据目录 : {data_dir}")
        print(f"观测期   : {start:%Y-%m-%d %H:%M:%S} → {end:%Y-%m-%d %H:%M:%S} UTC"
              f"  ({(end - start).total_seconds() / 86400:.2f} 天)")
        print(f"目标数量 : {len(tles):,} 颗（轨道.txt）")
        matched = sum(1 for m in meta if m[2] != "unknown")
        print(f"优先级   : 已匹配 {matched}/{len(meta)}")
        print(f"测站数量 : {len(stations)} 个，仰角 {min_alt:g}°–{max_alt:g}°，"
              f"黑夜 太阳高度角 < {args.night_sun_alt:g}°（不含折射），"
              f"受照 {'本影锥之外' if args.shadow_model == 'cone' else '圆柱影之外（= skyfield is_sunlit）'}")
        print(f"网格步长 : {args.step:g} s，边界二分精修；两端内缩 {args.edge_margin:g} s；"
              f"最短窗口 {', '.join(f'{m:g}' for m in min_durs)} s", flush=True)

    searcher = WindowSearcher(stations, start, end, args.step, min_alt, max_alt,
                              args.night_sun_alt, bsp_path, shadow_model=args.shadow_model)
    if not worker:
        print(f"时间网格 : {searcher.sec.size:,} 个历元", flush=True)

    if worker:
        shard_items = list(enumerate(tles))[args.shard::args.shards]
        rows, n_fail = compute(shard_items, meta, searcher, min_durs, args.edge_margin,
                               searcher.station_ids, tag=f"  [分片 {args.shard + 1}/{args.shards}]")
        for m in min_durs:
            with open(shard_path(args.shard_dir, args.shard, m), "w", encoding="utf-8-sig", newline="") as fh:
                w = csv.writer(fh)
                w.writerow(["tle_index", "station", "start_s", "end_s"])
                w.writerows(rows[m])
        return 0

    jobs = args.jobs if args.jobs > 0 else auto_jobs()
    print(f"并行进程 : {jobs}", flush=True)
    rows = None
    n_fail = 0
    if jobs > 1:
        rows = run_parallel(args, jobs, outs)
        if rows is None:
            print("  [回退] 并行模式不可用，自动改用单进程串行计算")
    if rows is None:
        rows, n_fail = compute(list(enumerate(tles)), meta, searcher, min_durs, args.edge_margin,
                                searcher.station_ids)

    print()
    print("=" * 74)
    print("完成")
    print("=" * 74)
    for m in min_durs:
        rows[m].sort(key=lambda r: (r[1], r[2], r[0]))
        write_windows(outs[m], rows[m], meta, start)
        summarize(f"最短 {m:g}s", rows[m], meta, start, outs[m])
    if n_fail:
        print(f"传播失败 : {n_fail} 颗")
    print(f"总耗时   : {time.perf_counter() - t_begin:.1f} s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
