"""观测任务搜索程序 —— 在给定窗口集合上最大化官方计分。

官方口径（答疑 #30 / #36）：
  · 覆盖数 与 总得分 是两个独立计分项，各占"得分 40%"的一半
  · 覆盖数分母 = 10000
  · 总得分无上限；同一目标两次观测间隔 ≥ 48 h 可重复计分
  · 单次观测 120–240 s，线性计分：120s=60%，240s=100%
  · 目标切换 30 s；单站同一时刻只能观测一个目标

策略（120 s 是单位站时收益最高的驻留时长）：
  阶段一  用 120 s 把能覆盖的目标各盖一次（机会稀缺的先排）
  阶段二  剩余容量做 48 h 后的复测，按目标价值优先
  阶段三  局部改进：为未覆盖目标腾位、把空闲缝隙塞满

用法：
  python optimize_schedule.py --windows windows_..._20s_valid.csv
  python optimize_schedule.py --windows ... --dwell 240 --no-repeat
"""
from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import os
import time

import numpy as np

DWELL = 120.0
GUARD = 30.0
COOLDOWN = 48 * 3600.0
MIN_DWELL = 120.0
MAX_DWELL = 240.0


def score_frac(d):
    if d <= MIN_DWELL:
        return 0.6
    if d >= MAX_DWELL:
        return 1.0
    return 0.6 + 0.4 * (d - MIN_DWELL) / (MAX_DWELL - MIN_DWELL)


class Timeline:
    """单站有序忙区间表。"""

    __slots__ = ("s", "e")

    def __init__(self):
        self.s = []
        self.e = []

    def find_slot(self, ws, we, dwell, guard=GUARD):
        t = ws
        n = len(self.s)
        if n == 0:
            return t if t + dwell <= we else None
        i = bisect.bisect_left(self.e, t - guard)
        while i < n:
            if self.s[i] >= t + dwell + guard:
                break
            if self.e[i] + guard > t:
                t = self.e[i] + guard
            if t + dwell > we:
                return None
            i += 1
        return t if t + dwell <= we else None

    def add(self, a, b):
        i = bisect.bisect_left(self.s, a)
        self.s.insert(i, a)
        self.e.insert(i, b)

    def remove(self, a):
        i = bisect.bisect_left(self.s, a - 1e-9)
        if i < len(self.s) and abs(self.s[i] - a) < 1e-6:
            del self.s[i]
            del self.e[i]
            return True
        return False

    def free(self, horizon):
        return horizon - sum(self.e) + sum(self.s)


def load_windows(path):
    ep = dt.timezone.utc
    rows = []
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            t0 = dt.datetime.strptime(r["start_time"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=ep).timestamp()
            t1 = dt.datetime.strptime(r["end_time"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=ep).timestamp()
            if t1 - t0 < MIN_DWELL:
                continue
            rows.append((int(r["sat_id"]), int(r["station"]), t0, t1,
                         int(r["points"]), r["level"], r["sat_name"]))
    return rows


def build_index(rows):
    """(sat) -> [(station, t0, t1, points)]，按 t0 排序；以及 rank 的辅助信息。"""
    by_sat = {}
    for sid, st, t0, t1, pt, lv, nm in rows:
        by_sat.setdefault(sid, []).append((st, t0, t1, pt))
    for k in by_sat:
        by_sat[k].sort(key=lambda x: x[1])
    return by_sat


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--windows", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--dwell", type=float, default=120.0, help="驻留时长（120 最优）")
    ap.add_argument("--no-repeat", action="store_true")
    ap.add_argument("--ls", action="store_true", help="启用替换式局部搜索（很慢，收益小）")
    ap.add_argument("--min-points", type=int, default=2,
                    help="只覆盖分值 >= 该值的目标；设 3 则放弃低优，把时段让给高分复测")
    ap.add_argument("--order", choices=["scarce", "points", "ratio"], default="scarce")
    ap.add_argument("--first", choices=["earliest", "longest", "edf"], default="earliest",
                    help="首测选窗：earliest 尽早首测；edf 最早截止优先（装箱更紧）")
    ap.add_argument("--horizon-start", default="2026-08-01 00:00:00")
    ap.add_argument("--horizon-end", default="2026-08-07 00:00:00")
    args = ap.parse_args()

    t_begin = time.perf_counter()
    ep = dt.timezone.utc
    H0 = dt.datetime.strptime(args.horizon_start, "%Y-%m-%d %H:%M:%S").replace(tzinfo=ep).timestamp()
    H1 = dt.datetime.strptime(args.horizon_end, "%Y-%m-%d %H:%M:%S").replace(tzinfo=ep).timestamp()
    horizon = H1 - H0
    D = args.dwell

    rows = load_windows(args.windows)
    by_sat = build_index(rows)
    stations = sorted({r[1] for r in rows})
    tl = {s: Timeline() for s in stations}

    cap = sum(tl[s].free(horizon) for s in stations)
    print(f"窗口 {len(rows):,} 条，覆盖 {len(by_sat):,} 颗，{len(stations)} 个测站")
    print(f"任务期 {horizon/86400:.0f} 天，驻留 {D:.0f}s，切换 {GUARD:.0f}s")

    # ---------- 阶段一：覆盖 ----------
    meta = {}
    for sid, lst in by_sat.items():
        meta[sid] = (lst[0][3], sum(b - a for _s, a, b, _p in lst))
    if args.order == "scarce":
        order = sorted(meta, key=lambda k: (meta[k][1], -meta[k][0]))
    elif args.order == "points":
        order = sorted(meta, key=lambda k: (-meta[k][0], meta[k][1]))
    else:
        order = sorted(meta, key=lambda k: -(meta[k][0] / max(meta[k][1], 1.0)))

    tasks = []          # (station, sat, start, end, dwell, points, level, name)
    last = {}           # sat -> [已排时刻]
    covered = set()

    def place(st, sid, slot, dwell, pt):
        tl[st].add(slot, slot + dwell)
        # 冷却按"上一次观测结束 → 下一次开始"的口径记录
        last.setdefault(sid, []).append((slot, slot + dwell))
        tasks.append((st, sid, slot, slot + dwell, dwell, pt))
        covered.add(sid)

    def cd_ok(sid, t, dwell=D):
        for (s, e) in last.get(sid, ()):
            if t >= e + COOLDOWN:
                continue
            if t + dwell <= s - COOLDOWN:
                continue
            return False
        return True

    print("\n阶段一：覆盖")
    for n, sid in enumerate(order, 1):
        if sid in covered:
            continue
        if meta[sid][0] < args.min_points:
            continue
        wins = by_sat[sid]
        if args.first == "earliest":
            wins = sorted(wins, key=lambda x: x[1])
        elif args.first == "edf":
            wins = sorted(wins, key=lambda x: x[2])
        else:
            wins = sorted(wins, key=lambda x: -(x[2] - x[1]))
        for st, a, b, pt in wins:
            slot = tl[st].find_slot(a, b, D)
            if slot is None:
                continue
            place(st, sid, slot, D, pt)
            break
        if n % 2000 == 0:
            print(f"  {n}/{len(order)}  已覆盖 {len(covered)}")
    print(f"阶段一完成：覆盖 {len(covered):,} / {len(order):,}")

    # ---------- 阶段二：48h 复测 ----------
    added = 0
    blocked = []        # 因站点被占而放不下的候选 (sid, st, base, we, pt)
    if not args.no_repeat:
        print("\n阶段二：复测（间隔 ≥48h）")
        cand = sorted(rows, key=lambda r: (-r[4], r[2]))
        stat = {"cap": 0, "cd": 0, "busy": 0}
        for n, (sid, st, a, b, pt, lv, nm) in enumerate(cand, 1):
            if len(last.get(sid, ())) >= 3:
                stat["cap"] += 1
                continue
            ws, we = a + 0.5, b - 0.5
            # 直接跳到"距最近一次观测已满 48h"之后开始找位，
            # 而不是先找空位再看冷却——后者会把大量窗口白白跳过
            base = ws
            prev = last.get(sid, ())
            if prev:
                base = max(base, max(e for _s, e in prev) + COOLDOWN)
            if base + D > we:
                stat["cd"] += 1
                continue
            slot = tl[st].find_slot(base, we, D)
            if slot is None:
                # 窗口内再往后找几处，避免被单个占用的时段一票否决
                t = base
                for _ in range(6):
                    nxt = t + 600.0
                    if nxt + D > we:
                        break
                    t = nxt
                    s2 = tl[st].find_slot(t, we, D)
                    if s2 is not None:
                        slot = s2
                        break
            if slot is not None:
                place(st, sid, slot, D, pt)
                added += 1
            else:
                stat["busy"] += 1
                blocked.append((sid, st, base, we, pt))
            if n % 100000 == 0:
                print(f"  候选 {n:,}  已加 {added:,}")
        print(f"阶段二完成：复测 {added:,} 次")
        print(f"  跳过原因：已满 3 次 {stat['cap']:,}，冷却未满 {stat['cd']:,}，站点占满 {stat['busy']:,}")

    # ---------- 阶段三：相邻空隙足够则升到 240s ----------
    # 延长必须同时满足：① 不超过任务起点+240s；② 不越出该任务所属窗口（可见性）；
    # ③ 不压缩同目标下一次观测的 48h 冷却。
    def window_end_of(st, sid, a, b):
        for (wst, w0, w1, _p) in by_sat.get(sid, ()):
            if wst == st and w0 <= a + 1e-6 and b <= w1 + 1e-6:
                return w1
        return b

    next_obs_start = {}
    starts_by_sat = {}
    for k, (st, sid, a, b, d, pt) in enumerate(tasks):
        starts_by_sat.setdefault(sid, []).append((a, k))
    for sid, lst in starts_by_sat.items():
        lst.sort()
        for (a1, k1), (a2, _k2) in zip(lst, lst[1:]):
            next_obs_start[k1] = a2

    upgraded = 0
    gain = 0.0
    for k in sorted(range(len(tasks)), key=lambda i: -tasks[i][5]):
        st, sid, a, b, d, pt = tasks[k]
        if d >= MAX_DWELL - 1e-9:
            continue
        need_to = min(a + MAX_DWELL, window_end_of(st, sid, a, b))
        if k in next_obs_start:
            need_to = min(need_to, next_obs_start[k] - COOLDOWN)
        if need_to <= b + 1e-6:
            continue
        tls = tl[st]
        i = bisect.bisect_left(tls.s, b)
        if i < len(tls.s) and tls.s[i] < need_to + GUARD:
            continue
        tls.remove(a)
        slot = tls.find_slot(a + d, need_to, MAX_DWELL - d)
        if slot is not None and abs(slot - (a + d)) < 1e-6:
            tls.add(a, need_to)
            tasks[k] = (st, sid, a, need_to, MAX_DWELL, pt)
            gain += pt * (score_frac(MAX_DWELL) - score_frac(d))
            upgraded += 1
        else:
            tls.add(a, b)
    print(f"\n阶段三：升级 {upgraded:,} 条到 {MAX_DWELL:.0f}s，得分 +{gain:,.1f}")

    # ---------- 阶段四：按空隙反向填空 ----------
    # 前面都是"按窗口找空位"，剩下的碎片是"有空位但窗口分散"。
    # 这里改成枚举每站的空隙，再反向找能塞进去的目标。
    wins_by_st = {}
    for sid, st, a, b, pt, lv, nm in rows:
        wins_by_st.setdefault(st, []).append((a, b, sid, pt))
    for st in wins_by_st:
        wins_by_st[st].sort(key=lambda x: x[0])
    st_keys = {st: np.array([w[0] for w in ws]) for st, ws in wins_by_st.items()}

    def free_gaps(tls, lo, hi):
        # 空隙必须容得下"驻留 + 30s 切换"，否则会与下一条任务冲突
        gaps, cur = [], lo
        for a, b in zip(tls.s, tls.e):
            if a - GUARD - cur >= D:
                gaps.append((cur, a - GUARD))
            cur = max(cur, b + GUARD)
        if hi - cur >= D:
            gaps.append((cur, hi))
        return gaps

    filled = 0
    fgain = 0.0
    for n, st in enumerate(stations, 1):
        ws = wins_by_st.get(st, [])
        if not ws:
            continue
        st_arr = st_keys[st]
        for gs, ge in free_gaps(tl[st], H0, H1):
            lo = int(np.searchsorted(st_arr, ge)) - 1
            best = None
            for k in range(max(0, lo - 400), lo + 1):
                if k < 0 or k >= len(ws):
                    continue
                a, b, sid, pt = ws[k]
                t = max(a, gs)
                if t + D > min(b, ge):
                    continue
                if len(last.get(sid, ())) >= 3:
                    continue
                if not cd_ok(sid, t):
                    continue
                if best is None or pt > best[2]:
                    best = (sid, t, pt)
            if best is None:
                continue
            sid, t, pt = best
            place(st, sid, t, D, pt)
            filled += 1
            fgain += pt * score_frac(D)
        if n % 3 == 0:
            print(f"  站 {n}/{len(stations)}，已填 {filled:,}")
    print(f"\n阶段四：填缝 {filled:,} 次，得分 +{fgain:,.1f}")

    # ---------- 阶段五：替换式局部搜索 ----------
    # 只驱逐"该目标还有别的观测"的任务（不伤覆盖），且新任务价值更高时才换。
    freed = 0
    fgain5 = 0.0
    if blocked and not args.no_repeat and args.ls:
        print(f"\n阶段五：替换式局部搜索（候选 {len(blocked):,} 个）")
        # 维护观测次数计数，避免每个候选都重扫一遍任务表（那是 O(候选×任务)）
        cnt = {}
        for t_ in tasks:
            cnt[t_[1]] = cnt.get(t_[1], 0) + 1
        for sid, st, base, we, pt in sorted(blocked, key=lambda x: -x[4]):
            if len(last.get(sid, ())) >= 3 or base + D > we:
                continue
            conf = [k for k, t_ in enumerate(tasks)
                    if t_[0] == st and t_[3] > base - GUARD and t_[2] < base + D + GUARD
                    and cnt.get(t_[1], 0) >= 2]
            if not conf:
                continue
            conf.sort(key=lambda k: (tasks[k][5], -tasks[k][1]))
            done = False
            for n_ev in range(1, len(conf) + 1):
                ev = conf[:n_ev]
                if sum(tasks[j][5] for j in ev) >= pt:
                    break
                for j in ev:
                    tl[tasks[j][0]].remove(tasks[j][2])
                slot = tl[st].find_slot(base, we, D)
                if slot is not None and cd_ok(sid, slot):
                    for j in sorted(ev, reverse=True):
                        s_ev, t_ev = tasks[j][1], tasks[j][2]
                        tasks.pop(j)
                        lst_ev = last.get(s_ev, [])
                        for idx_ev, (s_ev0, e_ev0) in enumerate(lst_ev):
                            if abs(s_ev0 - t_ev) < 1e-6:
                                lst_ev.pop(idx_ev)
                                break
                    place(st, sid, slot, D, pt)
                    freed += len(ev)
                    done = True
                    break
                for j in ev:
                    tl[tasks[j][0]].add(tasks[j][2], tasks[j][3])
            if done:
                fgain5 += pt * score_frac(D)
        print(f"阶段五完成：净替换 {freed} 条低价值任务")

    # ---------- 收尾：剔除任何违反 30s 切换间隔的任务 ----------
    tasks.sort(key=lambda x: (x[0], x[2]))
    kept = []
    prev_end = {}
    dropped = 0
    for t in tasks:
        st, sid, a, b, d, pt = t
        pe = prev_end.get(st)
        if pe is not None and a - pe < GUARD - 1e-6:
            dropped += 1
            continue
        kept.append(t)
        prev_end[st] = b
    tasks = kept
    covered = {t[1] for t in tasks}
    if dropped:
        print(f"\n收尾：剔除 {dropped} 条违反切换间隔的任务")

    # ---------- 硬约束复核：窗口包含 + 48h（结束→开始）----------
    win_viol = sum(1 for (st, sid, a, b, d, pt) in tasks
                   if b > window_end_of(st, sid, a, b) + 1e-6)
    per_sat = {}
    for (st, sid, a, b, d, pt) in tasks:
        per_sat.setdefault(sid, []).append((a, b))
    cd_viol = 0
    for sid, lst in per_sat.items():
        lst.sort()
        cd_viol += sum(1 for (a1, b1), (a2, _b2) in zip(lst, lst[1:])
                       if a2 - b1 < COOLDOWN - 1e-6)
    print(f"\n硬约束复核：窗口越界 {win_viol} 条，48h(结束→开始) 违规 {cd_viol} 处")

    # ---------- 汇总 ----------
    tot_pts = sum(p * score_frac(d) for _s, _i, _a, _b, d, p in tasks)
    by_level = {}
    nm_of = {r[0]: r[6] for r in rows}
    lv_of = {r[0]: r[5] for r in rows}
    for sid in covered:
        by_level[lv_of[sid]] = by_level.get(lv_of[sid], 0) + 1
    used = sum(d + GUARD for _s, _i, _a, _b, d, p in tasks)
    # 真实可用站时 = 各站窗口并集
    cap = 0.0
    for st in stations:
        iv = sorted((a, b) for s, a, b, _p in [(r[1], r[2], r[3], r[4]) for r in rows] if s == st)
        cur_s = cur_e = None
        for a, b in iv:
            if cur_s is None:
                cur_s, cur_e = a, b
            elif a <= cur_e:
                cur_e = max(cur_e, b)
            else:
                cap += cur_e - cur_s
                cur_s, cur_e = a, b
        if cur_s is not None:
            cap += cur_e - cur_s

    print("\n" + "=" * 66)
    print("结果")
    print("=" * 66)
    print(f"观测次数     : {len(tasks):,}")
    print(f"覆盖目标     : {len(covered):,} / 10000   ({len(covered)/10000*100:.2f}%)")
    print(f"  分级覆盖   : {by_level}")
    print(f"总得分       : {tot_pts:,.1f}")
    print(f"站时占用     : {used/1e6:.3f} 百万秒（含切换）")
    print(f"可用站时     : {cap/1e6:.3f} 百万秒，占用率 {used/cap*100:.1f}%，"
          f"剩余 {cap-used:,.0f} 秒（约 {(cap-used)/150:,.0f} 次）")
    print(f"平均每目标   : {len(tasks)/len(covered):.2f} 次")
    extra = [sid for sid in covered if len(last.get(sid, ())) > 1]
    print(f"有复测的目标 : {len(extra):,}，总复测 {sum(len(last[s])-1 for s in covered):,} 次")

    out = args.out or os.path.join(os.path.dirname(args.windows), "schedule.csv")
    with open(out, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station", "sat_id", "sat_name", "level", "points",
                    "start_utc", "end_utc", "dwell_s", "score", "seq"])
        for k, (st, sid, a, b, d, pt) in enumerate(sorted(tasks, key=lambda x: (x[0], x[2])), 1):
            w.writerow([st, sid, nm_of[sid], lv_of[sid], pt,
                        dt.datetime.fromtimestamp(a, ep).strftime("%Y-%m-%d %H:%M:%S"),
                        dt.datetime.fromtimestamp(b, ep).strftime("%Y-%m-%d %H:%M:%S"),
                        f"{d:.1f}", f"{pt*score_frac(d):.3f}", k])
    print(f"\n输出: {out}")
    print(f"耗时: {time.perf_counter()-t_begin:.1f} s")


if __name__ == "__main__":
    main()
