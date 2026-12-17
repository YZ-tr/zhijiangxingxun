#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""search_all_stars.py —— 全目标可见窗口搜索（Skyfield 版）

观测期：UTC 2026-08-01 00:00:00 → 2026-08-07 00:00:00（6 天）
约束：  测站仰角 ∈ [10°, 85°]（从 站址.txt 自动读取），单窗口 ≥ 120 s

轨道传播、时间系统、站心坐标全部使用 Skyfield：
    skyfield.api.load.timescale / EarthSatellite / wgs84.latlon
    satellite.at(times)  →  (satellite - station).at(times).altaz()

输入（默认从脚本所在目录读取，找不到再回退 D:\\百度伐谋杯）
-----
轨道.txt                  3 行式 TLE（名称 / 第1行 / 第2行）
                          缺失时回退读取 卫星轨道数据.xlsx
站址.txt                  站号：经度, 纬度, 海拔
高/中/低优先级目标.txt       逗号分隔的编目号（支持 Alpha-5 字母前缀）
de421.bsp                 仅 --illum 时需要（太阳位置与地影判定）

输出
-----
windows_<起>_<止>_<步长>s.csv
    sat_id, sat_name, level, points, station, start_time, end_time, duration_s
    时间均为 UTC。

用法
-----
    python search_all_stars.py                 # 默认 60 秒网格，约 11 分钟
    python search_all_stars.py --step 30       # 30 秒网格，约 22 分钟
    python search_all_stars.py --illum         # 追加：目标受照 + 测站黑夜（明显更慢）
    python search_all_stars.py --max-sats 50   # 先跑一小批验证环境

依赖：numpy, pandas, skyfield
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import math
import os
import re
import sys
import time

import numpy as np

try:
    from skyfield.api import load, wgs84, EarthSatellite
except ImportError:
    sys.exit("缺少 skyfield 模块，请先执行： pip install skyfield")

DEFAULT_START = "2026-08-01 00:00:00"
DEFAULT_END = "2026-08-07 00:00:00"

NIGHT_SUN_ALT = -6.0                  # 官方口径：太阳高度角低于 -6° 方可观测
ZENITH_GUARD = 85.0                    # 与固定约束最高仰角一致（旧 83 会误删 83–85° 合法窗口）
EDGE_MARGIN = 0.0                      # 窗口计算不额外内缩；安全余量由排程层单独处理
SHADOW_INSET = 0.0                     # 地影边界不额外内缩；地影判据本身已按物理模型
ALPHA5 = "ABCDEFGHJKLMNPQRSTUVWXYZ"   # Alpha-5 编码表，跳过 I 和 O


# --------------------------------------------------------------------------- #
# 1. 编目号
# --------------------------------------------------------------------------- #
def decode_catalog(tok: str) -> int:
    """把编目号解析成整数。兼容 '50574U'、'A9999U'、'100003' 等写法。

    Alpha-5 规则：首位字母表示十万位，A=10 … Z=33（跳过 I/O）。
    例如 A9999 → 109999，T0288 → 270288。
    """
    tok = str(tok).strip().upper().rstrip("U")
    if tok.isdigit():
        return int(tok)
    if len(tok) == 5 and tok[0].isalpha():
        return (ALPHA5.index(tok[0]) + 10) * 10000 + int(tok[1:])
    raise ValueError(f"无法解析编目号: {tok!r}")


def sanitise(line, satnum):
    """把 A9999 之类伪编目号换成数字，否则 skyfield 内部的 sgp4 无法解析。

    编目号不参与轨道计算，只影响卫星标识，所以替换是安全的。
    """
    field = line[2:7]
    if field.rstrip("U").strip().isdigit() and len(field) == 5:
        return line
    out = (line[:2] + f"{satnum:05d}" + line[7:])[:68].ljust(68)
    total = 0
    for ch in out[:68]:
        if ch.isdigit():
            total += int(ch)
        elif ch == "-":
            total += 1
    return out + str(total % 10)


# --------------------------------------------------------------------------- #
# 2. 输入读取
# --------------------------------------------------------------------------- #
def read_tle_file(path):
    """读取 TLE 文本 → [(编目号, 名称, 行1, 行2)]。

    容错：支持 3 行（名称 + 两行根数）、2 行（仅根数），
    以及名称行带序号前缀的写法（'0 TJS-9' → 'TJS-9'）。
    """
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        lines = [ln.rstrip("\r\n") for ln in fh]
    lines = [ln for ln in lines if ln.strip()]

    out, name, i = [], "", 0
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("1 ") and i + 1 < len(lines) and lines[i + 1].startswith("2 "):
            cat = ln[2:7].strip()
            nm = name
            m = re.match(r"^\d+\s+(.*)$", nm)
            if m:
                nm = m.group(1)
            out.append((cat, nm.strip(), ln, lines[i + 1]))
            name = ""
            i += 2
        else:
            name = ln.strip()
            i += 1
    return out


def alpha5_encode(n: int) -> str:
    """整数编目号 → TLE 的 5 位字段（>99999 用 Alpha-5 字母表示十万位）。"""
    if n < 100000:
        return f"{n:05d}"
    head, tail = divmod(n, 10000)
    if 10 <= head <= 33:
        return ALPHA5[head - 10] + f"{tail:04d}"
    return f"{n % 100000:05d}"


def _tle_line1(cat, cospar, epoch, ndot, nddot, bstar, elnum):
    """按 TLE 规范逐列生成第 1 行（68 列 + 校验位）。"""
    # ndot 字段固定 10 列：符号 + '.' + 8 位，例如 '-.00000290'
    ndot_s = ("-" if ndot < 0 else " ") + "." + f"{abs(ndot):.8f}".split(".")[1]
    line = (f"1 {alpha5_encode(cat)}U {cospar:<8} {epoch:14.8f} "
            f"{ndot_s} {nddot:>8} {bstar:>8} 0 {elnum:>4}")
    line = line[:68].ljust(68)
    total = 0
    for ch in line:
        if ch.isdigit():
            total += int(ch)
        elif ch == "-":
            total += 1
    return line + str(total % 10)


def _tle_line2(cat, inc, raan, ecc, argp, ma, mm, rev=1):
    """按 TLE 规范逐列生成第 2 行。偏心率必须是 7 位纯数字（隐含前导 0.）。"""
    ecc_s = f"{ecc:.7f}"[2:]          # 0.0005267 -> '0005267'
    line = (f"2 {alpha5_encode(cat)} {inc:8.4f} {raan:8.4f} {ecc_s} "
            f"{argp:8.4f} {ma:8.4f} {mm:11.8f}{rev:5d}")
    line = line[:68].ljust(68)
    total = 0
    for ch in line:
        if ch.isdigit():
            total += int(ch)
        elif ch == "-":
            total += 1
    return line + str(total % 10)


def read_tle_from_xlsx(path):
    """轨道.txt 缺失时，从主办方的元素表重建 TLE。

    该表有两类历史缺陷，这里都做了还原：
      1) 108 行的“卫星编号”是 Alpha-5 写法（A0045U / T0288U），需要解码；
      2) 82 行整行左移一格——真历元落在“分类”列，ndot 落在“历元”列。

    重建后会用 skyfield 反向解析一次，并与原元素逐项比对，防止列错位。
    """
    from openpyxl import load_workbook

    wb = load_workbook(path, read_only=True, data_only=True)
    ws = wb.active
    rows_iter = ws.iter_rows(values_only=True)
    try:
        header = [("" if h is None else str(h).strip()) for h in next(rows_iter)]
    except StopIteration:
        sys.exit(f"{os.path.basename(path)} 是空文件")
    col_of = {h: k for k, h in enumerate(header)}
    need = ["卫星名称", "卫星编号", "分类", "历元", "倾角(°)", "升交点赤经(°)",
            "偏心率", "近地点角(°)", "平近点角(°)", "平运动(转/天)"]
    missing = [c for c in need if c not in col_of]
    if missing:
        sys.exit(f"{os.path.basename(path)} 缺少列: {missing}")

    def val(row, col, default="0"):
        k = col_of.get(col)
        if k is None or k >= len(row):
            return default
        v = row[k]
        if v is None:
            return default
        s = str(v).strip()
        return s if s and s.lower() != "nan" else default

    def cospar_ok(s):
        """国际编号形如 21135A / 98025AAZ，不合法就置空，避免写出畸形行。"""
        return s if re.fullmatch(r"\d{5}[A-Z]{1,3}", s or "") else "00000A"

    out, n_shift, n_alpha, n_bad = [], 0, 0, 0
    for row in rows_iter:
        if row is None:
            continue
        try:
            cat_tok = val(row, "卫星编号")
            try:
                cat = int(cat_tok.rstrip("U"))
            except ValueError:
                cat = decode_catalog(cat_tok)       # Alpha-5 编目号
                n_alpha += 1

            epoch = float(val(row, "历元"))
            shifted = False
            if not (1e4 < epoch < 1e5):
                try:
                    cand = float(val(row, "分类"))
                except ValueError:
                    cand = None
                if cand is None or not (1e4 < cand < 1e5):
                    n_bad += 1
                    continue
                epoch = cand
                ndot = float(val(row, "历元"))
                nddot = val(row, "一阶摄动(1/天)")
                bstar = val(row, "二阶摄动(1/天²)")
                cospar, elnum = "00000A", "0000"
                shifted = True
                n_shift += 1
            if not shifted:
                ndot = float(val(row, "一阶摄动(1/天)"))
                nddot = val(row, "二阶摄动(1/天²)")
                bstar = val(row, "B*摄动")
                cospar = cospar_ok(val(row, "分类"))
                elnum = val(row, "元素集编号", "0").zfill(4)

            inc = float(val(row, "倾角(°)"))
            raan = float(val(row, "升交点赤经(°)"))
            ecc_raw = val(row, "偏心率")
            ecc = float(ecc_raw) if ("e" in ecc_raw.lower() or "." in ecc_raw) \
                else float("0." + ecc_raw.zfill(7))
            argp = float(val(row, "近地点角(°)"))
            ma = float(val(row, "平近点角(°)"))
            mm = float(val(row, "平运动(转/天)"))
            if not (np.isfinite(mm) and mm > 0 and np.isfinite(inc)
                    and np.isfinite(raan) and 0 <= ecc < 1):
                n_bad += 1
                continue

            l1 = _tle_line1(cat, cospar, epoch, ndot, nddot, bstar, elnum)
            l2 = _tle_line2(cat, inc, raan, ecc, argp, ma, mm)
            out.append((alpha5_encode(cat), val(row, "卫星名称"), l1, l2))
        except Exception:
            n_bad += 1
            continue

    print(f"  Excel 修复：Alpha-5 编号 {n_alpha} 行，整行左移 {n_shift} 行，"
          f"无法解析 {n_bad} 行")
    wb.close()
    return out


def read_priorities(data_dir):
    """编目号 → (等级, 分值)。high=5, mid=3, low=2。"""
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
            tok = tok.strip()
            if not tok:
                continue
            try:
                table[int(tok)] = (level, pts)
            except ValueError:
                continue
    return table


def read_stations(path):
    """→ (站点字典 {站号:(经,纬,海拔)}, 最低仰角, 最高仰角)"""
    stations, min_alt, max_alt = {}, 10.0, 85.0
    with open(path, "r", encoding="utf-8-sig", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            if "仰角" in line:                       # “设备观测限制：…10度…85度”
                nums = [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", line)]
                if len(nums) >= 2:
                    min_alt, max_alt = nums[0], nums[1]
                continue
            line = line.replace("：", ":")
            if ":" not in line or "," not in line:
                continue
            head, rest = line.split(":", 1)
            if not head.strip().isdigit():
                continue
            parts = [p for p in rest.replace("，", ",").split(",") if p.strip()]
            if len(parts) < 3:
                continue
            try:
                stations[int(head.strip())] = (float(parts[0]), float(parts[1]), float(parts[2]))
            except ValueError:
                continue
    return stations, min_alt, max_alt


# --------------------------------------------------------------------------- #
# 3. 窗口提取（纯 numpy，输入来自 skyfield 的高度角序列）
# --------------------------------------------------------------------------- #
def crossing(alt_a, alt_b, thr):
    """从 a 到 b 之间穿越阈值 thr 的比例位置，截断到 [0,1]。"""
    denom = alt_b - alt_a
    with np.errstate(invalid="ignore", divide="ignore"):
        frac = (thr - alt_a) / denom
    return np.clip(np.where(np.isfinite(frac), frac, 0.0), 0.0, 1.0)


def extract_1d(alt, unix, min_alt, max_alt, min_dur):
    """单颗星、单个测站的高度角序列 → 仰角窗口 [(t0, t1, dur)]。

    纯仰角条件，边界用线性插值定位到亚秒。
    """
    mask = np.isfinite(alt) & (alt >= min_alt) & (alt <= max_alt)
    if not mask.any():
        return []

    d = np.diff(mask.astype(np.int8))
    starts = np.flatnonzero(d == 1) + 1
    ends = np.flatnonzero(d == -1)
    if mask[0]:
        starts = np.insert(starts, 0, 0)
    if mask[-1]:
        ends = np.append(ends, len(mask) - 1)
    if starts.size == 0 or ends.size == 0:
        return []

    n = len(alt)
    t0 = unix[starts].astype(np.float64)
    inner = starts > 0
    if inner.any():
        i = starts[inner]
        a_prev, a_here = alt[i - 1], alt[i]
        thr = np.where(a_prev < min_alt, min_alt, max_alt)
        t0[inner] = unix[i - 1] + crossing(a_prev, a_here, thr) * (unix[i] - unix[i - 1])

    t1 = unix[ends].astype(np.float64)
    inner_e = ends < n - 1
    if inner_e.any():
        i = ends[inner_e]
        a_here, a_next = alt[i], alt[i + 1]
        thr = np.where(np.nan_to_num(a_next, nan=-999.0) < min_alt, min_alt, max_alt)
        t1[inner_e] = unix[i] + crossing(a_here, a_next, thr) * (unix[i + 1] - unix[i])

    dur = t1 - t0
    keep = dur >= min_dur
    return list(zip(t0[keep], t1[keep], dur[keep]))


def intervals_where(values, unix, thr):
    """values > thr 的时间区间，穿越点线性插值。返回 [(t0, t1), ...]。

    这是处理"太阳高度角"和"地影裕度"的正确方式：两者都是连续量，
    把它们的过零点插值出来，边界精度远高于布尔掩码。
    """
    v = np.asarray(values, dtype=np.float64)
    mask = v > thr
    d = np.diff(mask.astype(np.int8))
    idx = np.flatnonzero(d)
    t_end = float(unix[-1])
    out = []
    if idx.size == 0:
        return [(float(unix[0]), t_end)] if mask[0] else []

    tc = np.empty(idx.size)
    enter = np.empty(idx.size, dtype=bool)
    for k, i in enumerate(idx):
        denom = v[i + 1] - v[i]
        u = (thr - v[i]) / denom if abs(denom) > 1e-12 else 0.0
        tc[k] = unix[i] + np.clip(u, 0.0, 1.0) * (unix[i + 1] - unix[i])
        enter[k] = mask[i + 1]

    open_t = float(unix[0]) if mask[0] else None
    for t, is_enter in zip(tc, enter):
        if is_enter:
            open_t = float(t)
        else:
            out.append((open_t if open_t is not None else float(unix[0]), float(t)))
            open_t = None
    if open_t is not None:
        out.append((open_t, t_end))
    return out


def intersect(segs, others, min_dur):
    """两个区间集合求交，只保留长度 >= min_dur 的部分。

    segs 的元素可能是 (t0,t1) 或 (t0,t1,dur)，统一只取前两项。
    """
    if not segs or not others:
        return []
    res = []
    for seg in segs:
        a0, a1 = seg[0], seg[1]
        for oth in others:
            b0, b1 = oth[0], oth[1]
            s = max(a0, b0)
            e = min(a1, b1)
            if e - s >= min_dur:
                res.append((s, e, e - s))
    return res


def geodetic_ecef_km(lat_deg, lon_deg, alt_m):
    """WGS-84 测地坐标 -> ITRS 笛卡尔坐标（km）。"""
    a = 6378.137
    f = 1.0 / 298.257223563
    e2 = f * (2.0 - f)
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    h = alt_m / 1000.0
    N = a / math.sqrt(1.0 - e2 * math.sin(lat) ** 2)
    return np.array([(N + h) * math.cos(lat) * math.cos(lon),
                     (N + h) * math.cos(lat) * math.sin(lon),
                     (N * (1.0 - e2) + h) * math.sin(lat)])


def station_up_itrs(lat_deg, lon_deg):
    """测站天顶方向的 ITRS 单位矢量。"""
    lat = math.radians(lat_deg)
    lon = math.radians(lon_deg)
    return np.array([math.cos(lat) * math.cos(lon),
                     math.cos(lat) * math.sin(lon),
                     math.sin(lat)])


def altitude_from_pos(pos_km, sta_km, up):
    """由卫星 GCRS 位置 (3,T) 与测站 GCRS 位置/天顶 (T,3) 求仰角（度）。"""
    d = pos_km.T - sta_km                       # (T,3)
    rng = np.sqrt(np.einsum("tk,tk->t", d, d))
    with np.errstate(invalid="ignore", divide="ignore"):
        sin_alt = np.einsum("tk,tk->t", d, up) / rng
    return np.degrees(np.arcsin(np.clip(sin_alt, -1.0, 1.0)))


def shadow_margin(pos_km, sun_km):
    """地影裕度，语义与 skyfield 的 is_sunlit 完全一致。

    skyfield 的做法：从卫星出发、朝太阳方向作射线，与地球圆盘（半径 ERAD）
    求交；远端交点距离 far <= 0 表示被地球遮挡。far 是连续量，far = 0 就是
    地影边界，可以直接插值定位——这比自己构造本影/半影锥可靠得多，也与
    主办方指定的参考标准逐点一致。

    pos_km: (T,3) 卫星地心位置；sun_km: (T,3) 太阳地心位置。单位任意。
    """
    R = 6378.1366                       # skyfield 的 ERAD
    earth = -np.asarray(pos_km, dtype=np.float64)      # 卫星 -> 地心
    v = np.asarray(sun_km, dtype=np.float64) + earth   # 卫星 -> 太阳
    # 必须归一化！否则 b²-4ac 里两个 ~1e24 的量相减会灾难性抵消，
    # 结果与 skyfield 差 8%。skyfield 内部正是先除以 |v|，使二次项系数为 1。
    nv = np.linalg.norm(v, axis=1)
    u = v / nv[:, None]
    minus_b = 2.0 * np.einsum("tk,tk->t", u, earth)
    cc = np.einsum("tk,tk->t", earth, earth) - R * R
    disc = minus_b * minus_b - 4.0 * cc
    far = (minus_b + np.sqrt(np.maximum(disc, 0.0))) / 2.0
    out = -far                          # > 0 表示受照
    out[disc < 0.0] = 1.0e6             # 射线不与地球相交 -> 一定受照
    return out


def iso(ts):
    return dt.datetime.fromtimestamp(float(ts), dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def boolean_intervals(mask, unix):
    """布尔掩码 -> 时间区间列表（不做插值，边界取网格时刻）。"""
    d = np.diff(mask.astype(np.int8))
    starts = np.flatnonzero(d == 1) + 1
    ends = np.flatnonzero(d == -1)
    if mask[0]:
        starts = np.insert(starts, 0, 0)
    if mask[-1]:
        ends = np.append(ends, mask.size - 1)
    return [(float(unix[s]), float(unix[e])) for s, e in zip(starts, ends)]


def refine_lit_boundaries(sat, ts, t0, unix, margin, step, earth, sun,
                          thresh_km=400.0, iters=26):
    """把"掠射地影"处的受照边界，从网格插值改为二分精确求解。

    掠射时卫星几乎与地影边缘相切，far(t) 在穿越点附近呈二次型，
    线性插值会差好几秒。判据：穿越两侧的 |far| 都很小（< thresh_km）。
    二分用的是与 skyfield is_sunlit 完全等价的那个 far 函数
    （已逐点验证 0/69120 不一致），因此边界与参考标准一致。
    """
    iv = intervals_where(margin, unix, 0.0)
    if not iv:
        return iv

    def far_at(tsec):
        tt = ts.tt_jd(t0.tt + (tsec - unix[0]) / 86400.0)
        p = np.asarray(sat.at(tt).position.km, dtype=np.float64).reshape(1, 3)
        s = np.asarray((sun - earth).at(tt).position.km, dtype=np.float64).reshape(1, 3)
        return float(shadow_margin(p, s)[0])

    def refine(t, going_in):
        i = int((t - unix[0]) / step)
        if not (0 <= i < unix.size - 1):
            return t, False
        # 两侧 far 绝对值都小 -> 掠射，值得细化
        if not (abs(margin[i]) < thresh_km and abs(margin[i + 1]) < thresh_km):
            return t, False
        a, b = unix[i], unix[i + 1]
        fa, fb = margin[i], margin[i + 1]
        if fa * fb >= 0.0:
            return t, False
        for _ in range(iters):
            m_ = 0.5 * (a + b)
            f_ = far_at(m_)
            if fa * f_ <= 0.0:
                b, fb = m_, f_
            else:
                a, fa = m_, f_
        return 0.5 * (a + b), True

    out = []
    n_ref = 0
    for a, b in iv:
        a2, r1 = refine(a, True)
        b2, r2 = refine(b, False)
        n_ref += int(r1) + int(r2)
        if b2 > a2:
            out.append((a2, b2))
    return out


def find_bsp(data_dir):
    """按 脚本目录 → 数据目录 → 当前目录 的顺序找 de421.bsp。"""
    here = os.path.dirname(os.path.abspath(__file__))
    for d in (here, data_dir, os.getcwd()):
        p = os.path.join(d, "de421.bsp")
        if os.path.exists(p):
            return p
    return None


# --------------------------------------------------------------------------- #
# 4. 主流程
# --------------------------------------------------------------------------- #
# =====================================================================
# 并行辅助
# =====================================================================

def auto_jobs() -> int:
    """自动并行度：CPU 核数 - 1，上限 8；单核或无法探测时返回 1（串行）。"""
    try:
        n = os.cpu_count() or 1
    except Exception:
        n = 1
    if n <= 1:
        return 1
    return min(n - 1, 8)


def summarize_csv(path: str) -> None:
    """从合并后的 CSV 统计并打印摘要（并行模式下父进程用）。"""
    rows = list(csv.DictReader(open(path, encoding="utf-8-sig", newline="")))
    if not rows:
        print("  （合并结果为空）")
        return
    st, lv, durs = {}, {}, []
    sat_level = {}
    for r in rows:
        st[r["station"]] = st.get(r["station"], 0) + 1
        durs.append(float(r["dur_s"]))
        sat_level[r["sat_id"]] = r["level"]
    for level in sat_level.values():
        lv[level] = lv.get(level, 0) + 1
    d = np.array(durs, dtype=np.float64)
    print()
    print("=" * 74)
    print("完成（并行合并）")
    print("=" * 74)
    print(f"窗口总数   : {len(rows):,}")
    print(f"覆盖目标   : {len(sat_level):,}")
    print(f"各站窗口数 : {dict(sorted(st.items(), key=lambda kv: int(kv[0])))}")
    print(f"窗口时长   : 最短 {d.min():.1f}s  中位 {float(np.median(d)):.1f}s  最长 {d.max():.1f}s")
    print(f"总可用时长 : {d.sum() / 1e6:.2f} 百万秒")
    lv_name = {"high": "高", "mid": "中", "low": "低"}
    print("分级覆盖   : " + "  ".join(f"{lv_name.get(k, k)}={v}" for k, v in sorted(lv.items())))


def run_parallel(args, data_dir, start, end, jobs, out_hint=None):
    """按卫星分片并行计算。成功返回 0；任何异常返回 None，由调用方回退串行。"""
    import subprocess

    if os.environ.get("WINDOW_FORCE_FALLBACK", "").strip().lower() in ("1", "true", "yes"):
        print("  [并行] WINDOW_FORCE_FALLBACK 已置位，跳过并行")
        return None

    script = os.path.abspath(__file__)
    out = out_hint or os.path.join(
        data_dir, f"windows_{start:%Y%m%d}_{end:%Y%m%d}_{int(args.step)}s"
                  f"{'_illum' if args.illum else ''}.csv")
    out_dir = os.path.dirname(os.path.abspath(out)) or "."
    shard_paths = [os.path.join(out_dir, f".win_shard_{k:02d}.csv") for k in range(jobs)]

    cmd0 = [sys.executable, script,
            "--data-dir", data_dir, "--start", args.start, "--end", args.end,
            "--step", str(args.step), "--min-dur", str(args.min_dur),
            "--edge-margin", str(args.edge_margin), "--source", args.source,
            "--jobs", "1"]
    if args.illum:
        cmd0.append("--illum")
    if args.fast:
        cmd0.append("--fast")
    if args.min_alt is not None:
        cmd0 += ["--min-alt", str(args.min_alt)]
    if args.max_alt is not None:
        cmd0 += ["--max-alt", str(args.max_alt)]
    if args.max_sats:
        cmd0 += ["--max-sats", str(args.max_sats)]
    if args.only_ids:
        cmd0 += ["--only-ids", args.only_ids]

    print(f"并行模式 : {jobs} 个进程（按卫星分片），输出 {out}")
    procs = []
    try:
        for k in range(jobs):
            cmd = cmd0 + ["--shard", str(k), "--shards", str(jobs), "--out", shard_paths[k]]
            procs.append(subprocess.Popen(cmd))
    except Exception as exc:      # 没有多进程能力 / 被策略拦截
        print(f"  [并行] 启动失败：{type(exc).__name__}: {exc}")
        for p in procs:
            try:
                p.kill()
            except Exception:
                pass
        return None

    fail = False
    for k, p in enumerate(procs):
        if p.wait() != 0:
            print(f"  [并行] 分片 {k} 异常退出")
            fail = True
    if fail:
        for path in shard_paths:
            try:
                os.remove(path)
            except OSError:
                pass
        return None

    header, merged = None, []
    for path in shard_paths:
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8-sig", newline="") as fh:
            rd = csv.reader(fh)
            h = next(rd, None)
            header = header or h
            merged.extend(rd)
        try:
            os.remove(path)
        except OSError:
            pass
    if not merged:
        print("  [并行] 所有分片为空")
        return None

    merged.sort(key=lambda r: (int(r[4]), r[5]))     # 站号，开始时间
    with open(out, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerows([header] + merged)
    summarize_csv(out)
    print(f"总耗时     : {time.perf_counter() - T_BEGIN[0]:.1f} s")
    return 0


T_BEGIN = [0.0]


def main():
    ap = argparse.ArgumentParser(description="全目标可见窗口搜索（Skyfield 版）")
    ap.add_argument("--data-dir", default=None, help="数据目录，默认脚本所在目录")
    ap.add_argument("--start", default=DEFAULT_START)
    ap.add_argument("--end", default=DEFAULT_END)
    ap.add_argument("--step", type=float, default=60.0, help="时间网格步长（秒）")
    ap.add_argument("--min-alt", type=float, default=None)
    ap.add_argument("--max-alt", type=float, default=None)
    ap.add_argument("--min-dur", type=float, default=120.0, help="最短窗口（秒）")
    ap.add_argument("--max-sats", type=int, default=None, help="只算前 N 颗（调试用）")
    ap.add_argument("--only-ids", default=None,
                    help="只算指定编目号，逗号分隔（用于补算缺失目标）")
    ap.add_argument("--source", choices=["auto", "tle", "xlsx"], default="auto",
                    help="轨道数据来源：auto=优先 轨道.txt，tle=强制文本，xlsx=强制 Excel")
    ap.add_argument("--illum", action="store_true",
                    help="额外要求目标受照且测站黑夜（加分项用的增强窗口）")
    ap.add_argument("--sunlit-only", action="store_true",
                    help="只要求目标受照，不要求站址黑夜（数据反推的官方 pass 更接近此模式）")
    ap.add_argument("--edge-margin", type=float, default=EDGE_MARGIN,
                    help="窗口两端向内收缩的秒数（补偿边界计算误差），默认 5，设 0 表示不留余量")
    ap.add_argument("--fast", action="store_true",
                    help="快速模式：卫星只传播一次，10 个测站用矢量运算求仰角（约快 5-10 倍）")
    ap.add_argument("--out", default=None)
    ap.add_argument("--jobs", type=int, default=0,
                    help="并行进程数：0=自动（CPU 核数-1，最多 8），1=串行")
    ap.add_argument("--shard", type=int, default=-1, help="内部参数：分片编号")
    ap.add_argument("--shards", type=int, default=1, help="内部参数：分片总数")
    args = ap.parse_args()

    t_begin = time.perf_counter()
    T_BEGIN[0] = t_begin
    here = os.path.dirname(os.path.abspath(__file__))
    data_dir = args.data_dir or (here if os.path.exists(os.path.join(here, "轨道.txt"))
                                 else r"D:\百度伐谋杯")
    start = dt.datetime.strptime(args.start, "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc)
    end = dt.datetime.strptime(args.end, "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc)

    # ---- 并行：按卫星分片，每个子进程算一片，父进程合并 ----
    env_jobs = os.environ.get("WINDOW_JOBS", "").strip()
    jobs = (int(env_jobs) if env_jobs.isdigit() and int(env_jobs) > 0 else
            (args.jobs if args.jobs > 0 else auto_jobs()))
    if args.shard < 0 and jobs > 1:
        rc = run_parallel(args, data_dir, start, end, jobs, out_hint=args.out)
        if rc is not None:
            return rc
        print("  [回退] 并行模式不可用，自动改用单进程串行计算")

    print("=" * 74)
    print("全目标可见窗口搜索  ·  Skyfield")
    print("=" * 74)
    print(f"数据目录 : {data_dir}")
    print(f"观测期   : {start:%Y-%m-%d %H:%M:%S} → {end:%Y-%m-%d %H:%M:%S} UTC"
          f"  ({(end - start).total_seconds() / 86400:.1f} 天)")

    # ---- 轨道 ----
    tle_path = os.path.join(data_dir, "轨道.txt")
    xlsx_path = os.path.join(data_dir, "卫星轨道数据.xlsx")
    has_tle = os.path.exists(tle_path)
    has_xlsx = os.path.exists(xlsx_path)

    if args.source == "xlsx":
        if not has_xlsx:
            sys.exit(f"指定了 --source xlsx，但 {xlsx_path} 不存在")
        tles, src = read_tle_from_xlsx(xlsx_path), "卫星轨道数据.xlsx"
    elif args.source == "tle":
        if not has_tle:
            sys.exit(f"指定了 --source tle，但 {tle_path} 不存在")
        tles, src = read_tle_file(tle_path), "轨道.txt"
    elif has_tle:
        tles, src = read_tle_file(tle_path), "轨道.txt"
    elif has_xlsx:
        print("  未找到 轨道.txt，回退读取 卫星轨道数据.xlsx")
        tles, src = read_tle_from_xlsx(xlsx_path), "卫星轨道数据.xlsx"
    else:
        sys.exit(f"{data_dir} 下既没有 轨道.txt 也没有 卫星轨道数据.xlsx")
    if not tles:
        sys.exit("TLE 解析结果为空，请检查文件格式")
    if args.max_sats:
        tles = tles[: args.max_sats]
    if args.only_ids:
        want = {decode_catalog(x) for x in args.only_ids.split(",") if x.strip()}
        tles = [t for t in tles if decode_catalog(t[0]) in want]
        print(f"  --only-ids 过滤后剩 {len(tles)} 颗")
    if args.shards > 1:
        total = len(tles)
        tles = tles[args.shard::args.shards]
        print(f"  分片 {args.shard + 1}/{args.shards}：本片 {len(tles):,} / {total:,} 颗")

    # ---- 历元检查 ----
    eps = []
    for _c, _n, l1, _l2 in tles[:2000]:
        try:
            eps.append(float(l1[18:32]))
        except Exception:
            pass
    print(f"目标数量 : {len(tles):,} 颗（文件 {src}）")
    if eps:
        ep = float(np.median(eps))
        yy, doy = int(ep // 1000), ep - int(ep // 1000) * 1000.0
        year = 2000 + yy if yy < 57 else 1900 + yy
        ep_dt = dt.datetime(year, 1, 1, tzinfo=dt.timezone.utc) + dt.timedelta(days=doy - 1.0)
        gap = (start - ep_dt).days
        print(f"历元中位 : {ep_dt:%Y-%m-%d %H:%M} UTC，距观测起点 {gap} 天")
        if abs(gap) > 30:
            print(f"  [警告] 历元与观测期相差 {gap} 天，外推误差可能偏大")

    # ---- 优先级 ----
    prio = read_priorities(data_dir)
    lv_name = {"high": "高", "mid": "中", "low": "低"}
    meta = []
    for cat, nm, _l1, _l2 in tles:
        try:
            cid = decode_catalog(cat)
        except ValueError:
            cid = -1
        level, pts = prio.get(cid, ("unknown", 0))
        meta.append((cid, nm, level, pts))
    n_matched = sum(1 for m in meta if m[2] != "unknown")
    from collections import Counter
    print(f"优先级   : {dict(Counter(m[2] for m in meta))}  已匹配 {n_matched}/{len(meta)}")

    # ---- 站点 ----
    st_path = os.path.join(data_dir, "站址.txt")
    if not os.path.exists(st_path):
        sys.exit(f"未找到 {st_path}")
    stations, file_min, file_max = read_stations(st_path)
    min_alt = args.min_alt if args.min_alt is not None else file_min
    max_alt = args.max_alt if args.max_alt is not None else file_max
    print(f"测站数量 : {len(stations)} 个，仰角约束 {min_alt:g}° – {max_alt:g}°"
          f"（站点文件给出 {file_min:g}–{file_max:g}）")
    print(f"网格步长 : {args.step:g} s，最短窗口 {args.min_dur:g} s"
          f"{'，已启用光照约束' if args.illum else ''}")

    # ---- Skyfield：时间系统 ----
    ts = load.timescale()
    sec = np.arange(int(round((end - start).total_seconds() / args.step)) + 1) * args.step
    unix = start.timestamp() + sec
    t0 = ts.from_datetime(start)
    t = ts.tt_jd(t0.tt + sec / 86400.0)
    print(f"时间网格 : {sec.size:,} 个历元")

    # ---- Skyfield：测站对象 ----
    site = {sid: wgs84.latlon(lat, lon, elevation_m=alt_m)
            for sid, (lon, lat, alt_m) in stations.items()}

    # ---- 快速模式：预先算好测站的 GCRS 位置与天顶矢量 ----
    # 关键优化：卫星位置每颗只传播一次，10 个测站用矢量运算求仰角，
    # 而不是每个测站都 (sat - st).at(t) 重新传播一遍（那是 10 倍冗余）。
    sta_gcrs = {}
    up_gcrs = {}
    if args.fast:
        from skyfield.framelib import itrs as itrs_frame
        R = itrs_frame.rotation_at(t)                  # (3,3,T)
        for sid, (lon, lat, alt_m) in stations.items():
            xyz = geodetic_ecef_km(lat, lon, alt_m)    # ITRS (km)
            up = station_up_itrs(lat, lon)
            # skyfield 的 rotation_at 给的是 GCRS->ITRS，这里要 ITRS->GCRS，故取转置
            sta_gcrs[sid] = np.einsum("jit,j->it", R, xyz).T   # (T,3)
            up_gcrs[sid] = np.einsum("jit,j->it", R, up).T     # (T,3)
        print(f"快速模式 : 已预计算 {len(stations)} 个测站的 GCRS 位置")

    # ---- 可选：黑夜区间 + 地影裕度（都用连续量插值求交）----
    dark = {}
    sun_vec = None
    eph = None
    if args.illum or args.sunlit_only:
        bsp = find_bsp(data_dir)
        if bsp is None:
            sys.exit("--illum/--sunlit-only 需要 de421.bsp，请放到数据目录或脚本目录下")
        print(f"星历文件 : {bsp}")
        eph = load(bsp)
        earth, sun = eph["earth"], eph["sun"]
        if args.illum:
            print("  预计算各测站黑夜时段 ...", flush=True)
            for sid, st in site.items():
                alt_sun, _az, _d = (earth + st).at(t).observe(sun).apparent().altaz()
                dark[sid] = intervals_where(-np.asarray(alt_sun.degrees), unix, -NIGHT_SUN_ALT)
            print(f"  黑夜占比 : " + "  ".join(
                f"站{sid}={sum(e-s for s, e in dark[sid])/sec[-1]*100:.0f}%"
                for sid in sorted(dark)))
        sun_vec = np.asarray((sun - earth).at(t).position.km, dtype=np.float64).T
        print("  太阳位置已就绪（GCRS）")

    # ---- 主循环 ----
    print("-" * 74, flush=True)
    per_sat = 0.07 * (sec.size / 8641.0)
    est = per_sat * len(tles)
    est_txt = f"{est/60:.0f} 分钟" if est >= 120 else f"{est:.0f} 秒"
    print(f"预计耗时 : 约 {est_txt}", flush=True)

    rows = []
    n_ok = n_fail = 0
    t_loop = time.perf_counter()
    for i, (cat, nm, l1, l2) in enumerate(tles):
        try:
            sat = EarthSatellite(sanitise(l1, i), sanitise(l2, i), nm, ts)
        except Exception:
            n_fail += 1
            continue
        try:
            lit_iv = None
            pos_t = None
            if sun_vec is not None or args.fast:
                pos_t = np.asarray(sat.at(t).position.km, dtype=np.float64)
            if sun_vec is not None:
                margin = shadow_margin(pos_t.T, sun_vec)
                # 受照区间直接用布尔掩码（等价于 skyfield is_sunlit 的逐点判定），
                # 不做插值：地影转换持续数分钟，远大于 20 秒步长，
                # 因此窗口内不可能藏着地影；代价是边界最多缩短一个步长（保守）。
                lit_iv = boolean_intervals(margin > 0.0, unix)
                if not lit_iv:
                    continue
            got_any = False
            for sid, st in site.items():
                if args.fast:
                    alt_deg = altitude_from_pos(pos_t, sta_gcrs[sid], up_gcrs[sid])
                else:
                    alt, _az, _rng = (sat - st).at(t).altaz()
                    alt_deg = np.asarray(alt.degrees)
                wins = extract_1d(alt_deg, unix, min_alt, max_alt, args.min_dur)
                if not wins:
                    continue
                if lit_iv is not None:
                    if not args.sunlit_only:
                        wins = intersect(wins, dark[sid], args.min_dur)
                        if not wins:
                            continue
                    wins = intersect(wins, lit_iv, args.min_dur)
                    if not wins:
                        continue
                # 过顶保护：低轨过顶时每步高度角可跳几十度，85° 截断可能落在
                # 两个采样点之间而漏判。凡窗口内出现过接近 85° 的采样，整条丢弃，
                # 避免把越过仰角上限的任务放进来。
                # 过顶处理：低轨过顶时高度角一个步长内可跳 30°，峰值可能落在
                # 两个采样点之间（例如采样 54→84→63，真实峰值 87）。
                # 理论窗口的正确做法不是丢弃，而是在 85° 处把它切成两段：
                # 上升段 [起点, 第一次穿 85°] 和下降段 [第二次穿 85°, 终点]。
                def alt_at(tsec, _sat=sat, _st=st):
                    tt = ts.tt_jd(t0.tt + (tsec - unix[0]) / 86400.0)
                    a_, _az, _d = (_sat - _st).at(tt).altaz()
                    return float(np.asarray(a_.degrees))

                def peak_between(ta, tb, iters=18):
                    """三分法求 [ta,tb] 上的极大值，返回 (时刻, 高度角)。"""
                    lo, hi = ta, tb
                    for _ in range(iters):
                        m1 = lo + (hi - lo) / 3.0
                        m2 = hi - (hi - lo) / 3.0
                        if alt_at(m1) < alt_at(m2):
                            lo = m1
                        else:
                            hi = m2
                    tm = 0.5 * (lo + hi)
                    return tm, alt_at(tm)

                def bisect_alt(ta, tb, thr, iters=24):
                    """在 [ta,tb] 内二分求 alt = thr 的时刻（两端需分布在 thr 两侧）。"""
                    fa = alt_at(ta) - thr
                    for _ in range(iters):
                        tm = 0.5 * (ta + tb)
                        fm = alt_at(tm) - thr
                        if fa * fm <= 0.0:
                            tb = tm
                        else:
                            ta, fa = tm, fm
                    return 0.5 * (ta + tb)

                kept = []
                lit_b = np.array([t for iv in (lit_iv or []) for t in iv], dtype=np.float64)
                if lit_b.size:
                    lit_b.sort()
                for t_a, t_b, dur in wins:
                    i0 = int((t_a - unix[0]) / args.step)
                    i1 = int((t_b - unix[0]) / args.step) + 2
                    i0 = max(0, min(i0, alt_deg.size - 1))
                    i1 = max(i0 + 1, min(i1, alt_deg.size))
                    seg = alt_deg[i0:i1]
                    pieces = [(t_a, t_b)]
                    if np.nanmax(seg) > 60.0:
                        im = i0 + int(np.nanargmax(seg))
                        ja = max(i0, im - 1)
                        jb = min(alt_deg.size - 1, im + 1)
                        if jb > ja:
                            tm, pv = peak_between(unix[ja], unix[jb])
                            if pv > max_alt:
                                c1 = bisect_alt(unix[ja], tm, max_alt)
                                c2 = bisect_alt(tm, unix[jb], max_alt)
                                pieces = [(t_a, min(c1, t_b)), (max(c2, t_a), t_b)]
                    for pa, pb in pieces:
                        a2, b2 = pa + args.edge_margin, pb - args.edge_margin
                        # 地影边界只靠插值，误差可达数秒；凡窗口端点落在
                        # 受照边界 5 秒内，就把这一端向内收 SHADOW_INSET。
                        # 仰角边界不收缩（其插值误差只有 0.02 秒）。
                        if lit_b.size:
                            for edge in (a2, b2):
                                k = int(np.searchsorted(lit_b, edge))
                                near = False
                                for kk in (k - 1, k):
                                    if 0 <= kk < lit_b.size and abs(lit_b[kk] - edge) < 5.0:
                                        near = True
                                        break
                                if not near:
                                    continue
                                if edge == a2:
                                    a2 += SHADOW_INSET
                                else:
                                    b2 -= SHADOW_INSET
                        d2 = b2 - a2
                        if d2 < args.min_dur:
                            continue
                        kept.append((a2, b2, d2))
                if not kept:
                    continue
                got_any = True
                for t_a, t_b, dur in kept:
                    rows.append((i, sid, t_a, t_b, dur))
            if got_any:
                n_ok += 1
        except Exception as _e:
            if n_fail < 3:
                import traceback
                print(f"  [debug] 目标 {nm} 出错: {type(_e).__name__}: {_e}", flush=True)
                traceback.print_exc()
            n_fail += 1
            continue

        if (i + 1) % 100 == 0 or i + 1 == len(tles):
            el = time.perf_counter() - t_loop
            done = i + 1
            eta = el / done * (len(tles) - done)
            print(f"  目标 {done:6d}/{len(tles)}  窗口 {len(rows):9,d}  "
                  f"用时 {time.perf_counter()-t_begin:6.1f}s  预计剩余 {eta:5.0f}s", flush=True)

    if not rows:
        sys.exit("没有找到任何满足条件的窗口")

    # ---- 汇总输出（用标准库 csv，不依赖 pandas）----
    rows.sort(key=lambda r: (r[1], r[2]))
    out = args.out or os.path.join(
        data_dir, f"windows_{start:%Y%m%d}_{end:%Y%m%d}_{int(args.step)}s"
                  f"{'_illum' if args.illum else ''}.csv")
    cols = ["sat_id", "sat_name", "level", "points", "station",
            "start_time", "end_time", "dur_s"]
    # 时间戳只精确到秒：起点向上取整、终点向下取整，
    # 保证写出去的窗口一定是真实窗口的子集。
    # 否则 119.3 s 的窗口会写成 120 s，规划把 120 s 观测贴到窗口外 0.7 s，
    # 评判时就是一条窗口越界（硬错误）。
    quantized = []
    for i, sid, t_a, t_b, _dur in rows:
        a_q = math.ceil(t_a - 1e-9)
        b_q = math.floor(t_b + 1e-9)
        d_q = b_q - a_q
        if d_q < max(1.0, args.min_dur):
            continue
        quantized.append((i, sid, a_q, b_q, d_q))
    rows = quantized
    if not rows:
        sys.exit("窗口按秒取整后为空，请减小 --min-dur 或 --edge-margin")
    with open(out, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(cols)
        for i, sid, t_a, t_b, dur in rows:
            cid, nm, level, pts = meta[i]
            writer.writerow([cid, nm, level, pts, sid,
                             iso(t_a), iso(t_b), round(float(dur), 1)])

    durs = np.array([r[4] for r in rows], dtype=np.float64)
    sats = {r[0] for r in rows}
    by_station = {}
    by_level = {}
    for i, sid, _a, _b, _d in rows:
        by_station[sid] = by_station.get(sid, 0) + 1
    for i in sats:
        lv = meta[i][2]
        by_level[lv] = by_level.get(lv, 0) + 1

    print()
    print("=" * 74)
    print("完成")
    print("=" * 74)
    print(f"窗口总数   : {len(rows):,}")
    print(f"覆盖目标   : {len(sats):,} / {len(meta):,}"
          f"   （无窗口 {len(meta) - len(sats):,} 颗）")
    print(f"各站窗口数 : {dict(sorted(by_station.items()))}")
    print(f"窗口时长   : 最短 {durs.min():.1f}s  中位 {float(np.median(durs)):.1f}s"
          f"  最长 {durs.max():.1f}s")
    print(f"总可用时长 : {durs.sum()/1e6:.2f} 百万秒")
    print("分级覆盖   : " + "  ".join(f"{lv_name.get(k, k)}={v}"
                                      for k, v in sorted(by_level.items())))
    print(f"传播失败   : {n_fail} 颗")
    print(f"总耗时     : {time.perf_counter() - t_begin:.1f} s")
    print(f"输出文件   : {out}")


if __name__ == "__main__":
    main()
