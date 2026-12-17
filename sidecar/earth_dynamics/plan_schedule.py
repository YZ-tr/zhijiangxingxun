#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""plan_schedule.py —— 观测任务规划（时间轴扫描 + 按单位站时收益分档）

输入：窗口 CSV（search_windows.py 的输出）
输出：排程 CSV  station, sat_id, window_start_utc, start_utc, end_utc, dwell_s, points, score
      提交 JSON  [{"noradId":…, "siteCode":"site_N", "startTime":"…Z", "endTime":"…Z"}, …]

目标：最大化 Σ 优先级分 × 时长系数，并且不产生任何硬错误、软错误。
      时长系数 120 s → 0.6，120–240 s 线性，≥240 s → 1.0。
      错误率 = 1 − 错误条数 / 覆盖卫星数，所以一条错误约等于总分除以覆盖数，
      规划时宁可少排一条，也不碰窗口边界。

为什么这样排
------------
一条观测占用的站时 = 时长 + 30 s 切换。单位站时收益（分/秒）：

    高优 新观测 120 s   3.0 / 150 = 0.0200
    高优 加长 120→240   2.0 / 120 = 0.0167
    中优 新观测 120 s   1.8 / 150 = 0.0120
    中优 加长           1.2 / 120 = 0.0100
    低优 新观测 120 s   1.2 / 150 = 0.0080
    低优 加长           0.8 / 120 = 0.0067

站时是瓶颈（10 个站 7 天的夜间时段合计约 686 h），所以：

    1. 高优直接按 240 s 铺满（加长比再塞一条中优更值钱）
    2. 中优按 120 s 填剩下的空隙，再把每个空隙的零头加长
    3. 低优同理
    4. 局部搜索：低分槽位换成高分卫星；再填一轮、再加长一轮

硬约束（每条观测都检查）
------------------------
    · 落在同一扇窗口内（窗口两端已在窗口程序里内缩 5 s，这里再内缩 --inset，默认 5 s）
    · 时长 120–240 s
    · 同站相邻两条：后一条开始 − 前一条结束 ≥ 30 s
    · 同星相邻两条：后一条开始 − 前一条结束 ≥ 48 h（比"开始→开始"更严）
    · 都在观测期内

用法
----
    python plan_schedule.py --windows windows_20260731_20260806_10s_cylinder_min1.csv
    python plan_schedule.py --windows … --out schedule.csv --json 方案.json
    python plan_schedule.py --windows … --only-ids 20217,41310      # 小样本
"""
from __future__ import annotations

import argparse
import bisect
import collections
import csv
import datetime as dt
import heapq
import json
import os
import random
import sys
import time

UTC = dt.timezone.utc
FMT = "%Y-%m-%d %H:%M:%S"
T0 = dt.datetime(2026, 7, 31, tzinfo=UTC)
INF = 10 ** 12

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def parse_time(text: str) -> int:
    """'2026-07-31 00:00:05' → 相对 2026-07-31 00:00:00 UTC 的秒数。"""
    return int((dt.datetime(int(text[0:4]), int(text[5:7]), int(text[8:10]),
                           int(text[11:13]), int(text[14:16]), int(text[17:19]),
                           tzinfo=UTC) - T0).total_seconds())


def fmt_time(sec: int) -> str:
    return (T0 + dt.timedelta(seconds=int(sec))).strftime(FMT)


def iso_time(sec: int) -> str:
    return (T0 + dt.timedelta(seconds=int(sec))).strftime("%Y-%m-%dT%H:%M:%SZ")


def duration_factor(d: float) -> float:
    if d <= 120:
        return 0.6
    if d >= 240:
        return 1.0
    return 0.6 + (d - 120) / 300.0


def load_windows(path: str, inset: int, min_dur: int, only_ids: set[int] | None):
    """→ [(sat_id, station, a, b, wa, points)]。a/b 已内缩；wa 是文件里的原始窗口起点。"""
    out = []
    with open(path, encoding="utf-8-sig", newline="") as fh:
        rd = csv.reader(fh)
        header = next(rd)
        col = {name.strip(): i for i, name in enumerate(header)}
        i_sid, i_st = col["sat_id"], col["station"]
        i_a, i_b, i_p = col["start_time"], col["end_time"], col["points"]
        for r in rd:
            pts = int(float(r[i_p]))
            if pts <= 0:                       # 不在任何清单里：排了也不得分
                continue
            sid = int(r[i_sid])
            if only_ids is not None and sid not in only_ids:
                continue
            wa, wb = parse_time(r[i_a]), parse_time(r[i_b])
            a, b = wa + inset, wb - inset
            if b - a < min_dur:
                continue
            out.append((sid, int(float(r[i_st])), a, b, wa, pts))
    return out


class Planner:
    def __init__(self, windows, min_dur=120, max_dur=240, guard=30, cooldown=48 * 3600):
        self.min_dur, self.max_dur, self.guard, self.cooldown = min_dur, max_dur, guard, cooldown
        self.points = {}
        self.sat_win = collections.defaultdict(list)                       # sid → [(a, b, st, wa)]
        self.st_win = collections.defaultdict(lambda: collections.defaultdict(list))   # st → pts → [(a, b, sid, wa)]
        st_all = collections.defaultdict(list)
        for sid, st, a, b, wa, pts in windows:
            self.points[sid] = pts
            self.sat_win[sid].append((a, b, st, wa))
            self.st_win[st][pts].append((a, b, sid, wa))
            st_all[st].append((a, b))
        for v in self.sat_win.values():
            v.sort()
        self.sat_starts = {sid: [w[0] for w in v] for sid, v in self.sat_win.items()}
        # 每颗星"从第 i 扇窗口起还剩多少个 270 s 槽位"，用来判断它还有多少机会
        self.sat_slots = {}
        for sid, v in self.sat_win.items():
            acc, total = [], 0
            for a, b, _st, _wa in reversed(v):
                total += (b - a + self.guard) / (self.max_dur + self.guard)
                acc.append(total)
            self.sat_slots[sid] = acc[::-1]
        for d in self.st_win.values():
            for v in d.values():
                v.sort()
        self.levels = sorted(set(self.points.values()), reverse=True)
        self.clamped = 0                               # 加长时被迫取 120 s 的次数（应为 0）
        self.tl = {st: [] for st in self.st_win}       # 每站已排观测的起点（升序）
        self.rec = {st: {} for st in self.st_win}      # (站, 起点) → [止, sid, 窗口起, 窗口止, 原始窗口起]
        self.sat_obs = collections.defaultdict(list)   # sid → [(起, 止)]
        self.st_avail = {}                             # 每站可用时段总长（所有窗口的并集）
        for st, iv in st_all.items():
            iv.sort()
            total, cur_a, cur_b = 0, iv[0][0], iv[0][1]
            for a, b in iv[1:]:
                if a <= cur_b:
                    cur_b = max(cur_b, b)
                else:
                    total += cur_b - cur_a
                    cur_a, cur_b = a, b
            self.st_avail[st] = total + cur_b - cur_a

    # ------------------------------------------------------------------ #
    # 时间线
    # ------------------------------------------------------------------ #
    def place(self, st: int, s: int, e: int, sid: int, a: int, b: int, wa: int) -> None:
        """记一条观测。a/b 是内缩后的窗口，wa 是文件里的原始窗口起点（输出用）。"""
        bisect.insort(self.tl[st], s)
        self.rec[st][s] = [e, sid, a, b, wa]
        bisect.insort(self.sat_obs[sid], (s, e))

    def unplace(self, st: int, s: int):
        starts = self.tl[st]
        i = bisect.bisect_left(starts, s)
        e, sid, a, b, wa = self.rec[st].pop(s)
        del starts[i]
        obs = self.sat_obs[sid]
        del obs[bisect.bisect_left(obs, (s, e))]
        return e, sid, a, b, wa

    def sat_ok(self, sid: int, s: int, e: int) -> bool:
        """[s, e] 与该星已排的观测都隔开 48 h 吗？"""
        cool = self.cooldown
        for a, b in self.sat_obs[sid]:
            if not (e + cool <= a or s >= b + cool):
                return False
        return True

    def sat_ok_except(self, sid: int, s_old: int, s: int, e: int) -> bool:
        """同上，但忽略该星起点为 s_old 的那条（它正在被挪动）。"""
        cool = self.cooldown
        for a, b in self.sat_obs[sid]:
            if a == s_old:
                continue
            if not (e + cool <= a or s >= b + cool):
                return False
        return True

    def _open_gap(self, st: int, prev_start: int, nxt: int, value: float):
        """把 prev_end 与 nxt 之间的空隙撑到 180 s（30 + 120 + 30）。

        先把后一条往后挪（不花代价），不够再把前一条缩短 δ 秒（代价 δ × 分值/300）。
        撑不开就恢复原样，返回 None。
        """
        need, guard = self.min_dur, self.guard
        rec, starts = self.rec[st], self.tl[st]
        prev_end = rec[prev_start][0]
        delta = need + 2 * guard - (nxt - prev_end)
        if delta <= 0:
            return prev_end, nxt
        e, sid, a_n, b_n, wa_n = rec[nxt]
        j = bisect.bisect_right(starts, nxt)
        room = b_n - e
        if j < len(starts):
            room = min(room, starts[j] - guard - e)
        room = max(0, min(room, delta))
        while room > 0 and not self.sat_ok_except(sid, nxt, nxt + room, e + room):
            room -= 1
        if room > 0:
            self.unplace(st, nxt)
            self.place(st, nxt + room, e + room, sid, a_n, b_n, wa_n)
        rest = delta - room
        if rest > 0:
            e_p, sid_p, a_p, b_p, wa_p = rec[prev_start]
            if e_p - rest - prev_start >= need and rest * self.points[sid_p] / 300.0 < value:
                self.unplace(st, prev_start)
                self.place(st, prev_start, e_p - rest, sid_p, a_p, b_p, wa_p)
                return e_p - rest, nxt + room
            if room > 0:                       # 撑不开：后移撤回
                self.unplace(st, nxt + room)
                self.place(st, nxt, e, sid, a_n, b_n, wa_n)
            return None
        return prev_end, nxt + room

    # ------------------------------------------------------------------ #
    # 时间轴扫描填槽
    # ------------------------------------------------------------------ #
    def sweep(self, pts: int, want: int, must=None) -> int:
        """把所有站上 pts 档能放的观测按时间先后塞进空闲时段。

        每个站有一个"当前空闲时刻"，全局用堆按时刻从小到大处理，所以同星 48 h 冷却
        在各站之间也是按时间先后判定的。每个时刻：
          · 优先选窗口能覆盖 want 秒的卫星：已排次数少的优先，其次窗口结束早的优先；
          · 没有就选能覆盖 120 s 的，取最长；
          · 空隙不够 120 s 时先试着撑开（后一条后移，或前一条缩短），撑不开就跳过去。
        want：最高分档传 240（直接铺满），其余档传 120（零头留给加长阶段）。
        must：{卫星: {时段号}}，这些卫星在指定时段（每 48 h 一段）里优先占位，
              用来在多轮重排里把上一轮"没排上"的卫星顶上去。
        """
        need, guard, cool = self.min_dur, self.guard, self.cooldown
        wins = {st: self.st_win[st].get(pts, []) for st in self.tl}
        size = {st: len(v) for st, v in wins.items()}
        ptr = {st: 0 for st in wins}                  # 窗口指针
        active = {st: [] for st in wins}
        heap = [(v[0][0], st) for st, v in wins.items() if v]
        heapq.heapify(heap)
        added = 0
        while heap:
            cur, st = heapq.heappop(heap)
            tl, rec = self.tl[st], self.rec[st]
            i = bisect.bisect_left(tl, cur)
            if i > 0 and rec[tl[i - 1]][0] + guard > cur:        # 落在前一条的切换时间里
                cur = rec[tl[i - 1]][0] + guard
                i = bisect.bisect_left(tl, cur)
            nxt = tl[i] if i < len(tl) else None
            g1 = nxt - guard if nxt is not None else INF
            if g1 - cur < need and nxt is not None and i > 0 and cur < g1:
                res = self._open_gap(st, tl[i - 1], nxt, pts * 0.6)
                if res is not None:
                    cur = max(cur, res[0] + guard)
                i = bisect.bisect_left(tl, cur)          # 后一条可能被挪动过，重新定位
                nxt = tl[i] if i < len(tl) else None
                g1 = nxt - guard if nxt is not None else INF
            if g1 - cur < need:                          # 还是放不下：跳到后一条之后
                if nxt is None:
                    continue
                heapq.heappush(heap, (rec[nxt][0] + guard, st))
                continue
            ws, act, p = wins[st], active[st], ptr[st]
            while p < size[st] and ws[p][0] <= cur:
                act.append(ws[p])
                p += 1
            ptr[st] = p
            if act:
                act = [x for x in act if x[1] >= cur + need]
                active[st] = act
            best, best_key, best_d = None, None, 0
            for a, b, sid, wa in act:
                d = min(want, b - cur, g1 - cur)
                if d < need or not self.sat_ok(sid, cur, cur + d):
                    continue
                full = d >= want
                # 剩余机会：过了这次，这颗星在冷却结束后还剩多少个槽位
                obs = self.sat_obs[sid]
                t_from = cur if not obs else max(cur, obs[-1][1] + cool)
                k = bisect.bisect_left(self.sat_starts[sid], t_from)
                rem = self.sat_slots[sid][k] if k < len(self.sat_slots[sid]) else 0.0
                # 已排次数少的优先；其次剩余机会少的（再错过就少一次）；再其次窗口能铺满的；最后窗口结束早的
                key = (len(obs), rem, 0 if full else 1, b, sid)
                if must is not None and min(3, cur // 172800) in must.get(sid, ()):
                    key = (0,) + key
                if best_key is None or key < best_key:
                    best_key, best, best_d = key, (a, b, sid, wa), d
            if best is not None:
                a, b, sid, wa = best
                self.place(st, cur, cur + best_d, sid, a, b, wa)
                added += 1
                heapq.heappush(heap, (cur + best_d + guard, st))
                continue
            cand = ws[p][0] if p < size[st] else INF          # 下一个窗口起点
            if nxt is not None and rec[nxt][0] + guard < cand:
                cand = rec[nxt][0] + guard
            if cand < INF:
                heapq.heappush(heap, (cand, st))
        return added

    # ------------------------------------------------------------------ #
    # 加长
    # ------------------------------------------------------------------ #
    def phase_extend(self, pts: int) -> None:
        """把 pts 档的观测在窗口内加长到最多 240 s（所有站一起做）。

        先把所有站上这一档的观测取出来，按时间排序：
          1. 自右向左算每条"最晚能从哪里开始"——它自己和后面每条都还放得下 120 s，
             同站 30 s、同星 48 h 都守得住；
          2. 自左向右逐条取满，后面的被前面推着走。
        两遍都按全局时间顺序走，跨站的 48 h 约束不会互相踩。
        """
        need, maxd, guard, cool = self.min_dur, self.max_dur, self.guard, self.cooldown
        blocks = []                       # (旧起, 旧止, sid, 站, 窗口起, 窗口止, 原始窗口起)
        for st in self.tl:
            rec, starts = self.rec[st], self.tl[st]
            keep = []
            for s in starts:
                e, sid, a, b, wa = rec[s]
                if self.points[sid] == pts:
                    blocks.append((s, e, sid, st, a, b, wa))
                    del rec[s]
                    obs = self.sat_obs[sid]
                    del obs[bisect.bisect_left(obs, (s, e))]
                else:
                    keep.append(s)
            if len(keep) != len(starts):
                starts[:] = keep
        if not blocks:
            return
        blocks.sort()
        n = len(blocks)
        nxt_st = [None] * n            # 同站下一条（在 blocks 里）
        nxt_sat = [None] * n           # 同星下一次（在 blocks 里）
        last_st, last_sat = {}, {}
        for i, (s0, _e0, sid, st, _a, _b, _wa) in enumerate(blocks):
            if st in last_st:
                nxt_st[last_st[st]] = i
            last_st[st] = i
            if sid in last_sat:
                nxt_sat[last_sat[sid]] = i
            last_sat[sid] = i
        fix_prev, fix_next = [None] * n, [None] * n    # 前后最近的其它档观测
        for i, (s0, _e0, _sid, st, _a, _b, _wa) in enumerate(blocks):
            tl = self.tl[st]
            j = bisect.bisect_left(tl, s0)
            if j > 0:
                fix_prev[i] = self.rec[st][tl[j - 1]][0]
            if j < len(tl):
                fix_next[i] = tl[j]

        def other_prev_end(sid, s0):
            best = None
            for _x, y in self.sat_obs[sid]:
                if y <= s0:
                    best = y
            return best

        # 1) 自右向左：最晚起点
        latest = [0] * n
        for i in range(n - 1, -1, -1):
            s0, _e0, sid, _st, _a, b, _wa = blocks[i]
            lim = b - need
            if nxt_st[i] is not None:
                lim = min(lim, latest[nxt_st[i]] - guard - need)
            if fix_next[i] is not None:
                lim = min(lim, fix_next[i] - guard - need)
            if nxt_sat[i] is not None:
                lim = min(lim, latest[nxt_sat[i]] - cool - need)
            latest[i] = lim
        # 2) 自左向右：逐条取满
        prev_end = {}
        for i, (s0, _e0, sid, st, a, b, wa) in enumerate(blocks):
            lo = a
            if st in prev_end:
                lo = max(lo, prev_end[st] + guard)
            if fix_prev[i] is not None:
                lo = max(lo, fix_prev[i] + guard)
            y = other_prev_end(sid, s0)
            if y is not None and y + cool > lo:
                lo = y + cool
            d = min(maxd, b - lo)
            if nxt_st[i] is not None:
                d = min(d, latest[nxt_st[i]] - guard - lo)
            if fix_next[i] is not None:
                d = min(d, fix_next[i] - guard - lo)
            hi = INF
            if nxt_sat[i] is not None:              # 同星下一次最晚能推到 latest[nxt_sat]
                hi = latest[nxt_sat[i]] - cool
            d = min(d, hi - lo)
            if d < need:                      # 理论上不会发生，记下来便于发现
                self.clamped += 1
                d = need
            self.place(st, lo, lo + d, sid, a, b, wa)
            prev_end[st] = lo + d

    # ------------------------------------------------------------------ #
    # 局部搜索：低分槽位换高分卫星
    # ------------------------------------------------------------------ #
    def phase_upgrade(self, st: int, lo_pts: int, hi_pts: int) -> int:
        """站 st 上 lo_pts 档的观测，如果换成 hi_pts 档的卫星也落在窗口里，就换。"""
        starts, rec = self.tl[st], self.rec[st]
        wins = self.st_win[st].get(hi_pts)
        if not wins or not starts:
            return 0
        need = self.min_dur
        n = 0
        for a, b, sid, wa in wins:
            i = bisect.bisect_left(starts, a)
            while i < len(starts) and starts[i] + need <= b:
                s = starts[i]
                e, old = rec[s][0], rec[s][1]
                if self.points[old] == lo_pts and e <= b and self.sat_ok(sid, s, e):
                    obs = self.sat_obs[old]
                    del obs[bisect.bisect_left(obs, (s, e))]
                    bisect.insort(self.sat_obs[sid], (s, e))
                    rec[s] = [e, sid, a, b, wa]
                    n += 1
                i += 1
        return n

    def phase_insert_top(self) -> int:
        """高优补排：还没排满 4 次的高优星，去顶掉一扇窗口里正好能覆盖的中/低优观测。

        顶掉后在新窗口里尽量取长（往左、往右各留 30 s 切换）。一条高优 240 s 观测
        至少 3 分，比它顶掉的中优 120 s（1.8 分）值钱。
        """
        top = self.levels[0]
        need, maxd, guard = self.min_dur, self.max_dur, self.guard
        n = 0
        for sid, wins in self.sat_win.items():
            if self.points[sid] != top:
                continue
            while len(self.sat_obs[sid]) < 4:
                done = False
                for a, b, st, wa in wins:
                    tl, rec = self.tl[st], self.rec[st]
                    i = bisect.bisect_left(tl, a)
                    while i < len(tl) and tl[i] < b:
                        s = tl[i]
                        e, old = rec[s][0], rec[s][1]
                        if self.points[old] < top and e <= b:
                            g0 = rec[tl[i - 1]][0] + guard if i > 0 else a
                            g1 = tl[i + 1] - guard if i + 1 < len(tl) else b
                            ns = max(a, g0, e - maxd)
                            ne = min(b, g1, ns + maxd)
                            if ne - ns >= need and self.sat_ok(sid, ns, ne):
                                self.unplace(st, s)
                                self.place(st, ns, ne, sid, a, b, wa)
                                n += 1
                                done = True
                                break
                        i += 1
                    if done:
                        break
                if not done:
                    break
        return n

    # ------------------------------------------------------------------ #
    def reset(self) -> None:
        for st in self.tl:
            self.tl[st].clear()
            self.rec[st].clear()
        self.sat_obs.clear()
        self.clamped = 0

    def snapshot(self):
        return ({st: list(v) for st, v in self.tl.items()},
                {st: dict(v) for st, v in self.rec.items()},
                {sid: list(v) for sid, v in self.sat_obs.items()})

    def restore(self, snap) -> None:
        tl, rec, obs = snap
        for st in self.tl:
            self.tl[st][:] = tl[st]
            self.rec[st].clear()
            self.rec[st].update(rec[st])
        self.sat_obs.clear()
        self.sat_obs.update({sid: list(v) for sid, v in obs.items()})

    def run(self, log=print, restarts=40) -> None:
        t = time.perf_counter()
        top = self.levels[0]
        # 高优：直接按 240 s 铺。扫一遍会有卫星在某个 48 h 时段里没排上，
        # 下一轮让它在那个时段优先占位；多跑几轮，取得分最高的一轮。
        rng = random.Random(20260806)
        must, best, best_score = None, None, -1.0
        for rnd in range(max(1, restarts)):
            self.reset()
            self.sweep(top, self.max_dur, must)
            self.phase_extend(top)
            sc = self.score()
            if sc > best_score:
                best, best_score = self.snapshot(), sc
            missed = collections.defaultdict(set)
            for sid, p in self.points.items():
                if p != top or len(self.sat_obs[sid]) >= 4:
                    continue
                for e in range(4):
                    if not any(e * 172800 <= s < (e + 1) * 172800 for s, _x in self.sat_obs[sid]):
                        missed[sid].add(e)
            must = {sid: {e for e in es if rng.random() < 0.5} for sid, es in missed.items()}
            must = {sid: es for sid, es in must.items() if es}
        self.restore(best)
        n = sum(len(v) for v in self.tl.values())
        log(f"  阶段 1  {top} 分铺满 + 加长：{n:,} 条  得分 {self.score():,.1f}  ({time.perf_counter() - t:.1f}s)")
        for pts in self.levels[1:]:
            n = self.sweep(pts, self.min_dur)       # 中、低优：先按 120 s 铺，再把零头加长
            self.phase_extend(pts)
            log(f"  阶段 2  {pts} 分填缝 + 加长：新增 {n:,} 条  得分 {self.score():,.1f}  ({time.perf_counter() - t:.1f}s)")
        for rnd in (1, 2):
            n = self.phase_insert_top()
            for lo_pts in reversed(self.levels[1:]):
                for hi_pts in self.levels:
                    if hi_pts <= lo_pts:
                        break
                    for st in self.tl:
                        n += self.phase_upgrade(st, lo_pts, hi_pts)
            for pts in self.levels[1:]:
                n += self.sweep(pts, self.min_dur)
                self.phase_extend(pts)
            for pts in self.levels:
                self.phase_extend(pts)
            log(f"  局部搜索 第 {rnd} 轮：调整 {n:,} 处  得分 {self.score():,.1f}  ({time.perf_counter() - t:.1f}s)")

    # ------------------------------------------------------------------ #
    def rows(self):
        """[(station, sat_id, 窗口起, 起, 止, points)]，按站号、开始时间排序。"""
        out = []
        for st in sorted(self.tl):
            rec = self.rec[st]
            for s in self.tl[st]:
                e, sid, _a, _b, wa = rec[s]
                out.append((st, sid, wa, s, e, self.points[sid]))
        return out

    def score(self) -> float:
        return sum(p * duration_factor(e - s) for _st, _sid, _wa, s, e, p in self.rows())

    def validate(self) -> list[str]:
        """把所有硬约束再查一遍，返回问题列表。"""
        bad = []
        rows = self.rows()
        need, maxd, guard, cool = self.min_dur, self.max_dur, self.guard, self.cooldown
        by_st = collections.defaultdict(list)
        by_sat = collections.defaultdict(list)
        for st, sid, wa, s, e, _p in rows:
            if not (need <= e - s <= maxd):
                bad.append(f"时长 {e - s}s 站{st} 星{sid}")
            win = next((w for w in self.sat_win[sid] if w[3] == wa and w[2] == st), None)
            if win is None or not (win[0] <= s and e <= win[1]):
                bad.append(f"越出窗口 站{st} 星{sid} {fmt_time(s)}")
            by_st[st].append((s, e, sid))
            by_sat[sid].append((s, e, st))
        for st, lst in by_st.items():
            lst.sort()
            for x, y in zip(lst, lst[1:]):
                if y[0] - x[1] < guard:
                    bad.append(f"同站间隔 {y[0] - x[1]}s 站{st} {fmt_time(x[0])}")
        for sid, lst in by_sat.items():
            lst.sort()
            for x, y in zip(lst, lst[1:]):
                if y[0] - x[1] < cool:
                    bad.append(f"同星间隔 {(y[0] - x[1]) / 3600:.2f}h 星{sid}")
        return bad

    def report(self) -> None:
        rows = self.rows()
        by_pts = collections.defaultdict(lambda: [0, 0.0, 0])
        per_sat = collections.Counter()
        per_st = collections.Counter()
        for st, sid, _wa, s, e, p in rows:
            d = e - s
            by_pts[p][0] += 1
            by_pts[p][1] += p * duration_factor(d)
            by_pts[p][2] += d
            per_sat[sid] += 1
            per_st[st] += 1
        print("-" * 74)
        print(f"观测条数 : {len(rows):,}")
        print(f"覆盖目标 : {len(per_sat):,} / {len(self.points):,}")
        print(f"预计得分 : {self.score():,.1f}（错误率按 1 计）")
        for p in sorted(by_pts, reverse=True):
            n, sc, dur = by_pts[p]
            print(f"  {p} 分档 : {n:6,d} 条  得分 {sc:9,.1f}  平均时长 {dur / n:5.1f} s")
        print(f"每星观测次数 : {dict(sorted(collections.Counter(per_sat.values()).items()))}")
        print("各站利用 :")
        for st in sorted(self.tl):
            occ = sum(self.rec[st][s][0] - s + self.guard for s in self.tl[st])
            avail = self.st_avail[st]
            print(f"  站 {st:2d}: {per_st[st]:5,d} 条  占用 {occ / 3600:6.1f} h / 可用 {avail / 3600:6.1f} h  ({occ / avail * 100:5.1f}%)")


def main() -> int:
    ap = argparse.ArgumentParser(description="观测任务规划（时间轴扫描 + 按单位站时收益分档）")
    ap.add_argument("--windows", required=True, help="窗口 CSV")
    ap.add_argument("--out", default=None, help="排程 CSV 路径")
    ap.add_argument("--json", default=None, help="提交 JSON 路径")
    ap.add_argument("--inset", type=int, default=5, help="窗口两端再内缩的秒数（默认 5）")
    ap.add_argument("--min-dur", type=int, default=120)
    ap.add_argument("--max-dur", type=int, default=240)
    ap.add_argument("--guard", type=int, default=30, help="同站相邻观测的最小间隔（秒）")
    ap.add_argument("--cooldown-hours", type=float, default=48.0, help="同星相邻观测的最小间隔（小时）")
    ap.add_argument("--only-ids", default=None, help="只排这些编目号（调试用），逗号分隔")
    ap.add_argument("--restarts", type=int, default=40, help="高优铺底重排的轮数（默认 40，每轮约 1 秒）")
    args = ap.parse_args()

    t_begin = time.perf_counter()
    only = {int(x) for x in args.only_ids.replace("，", ",").split(",") if x.strip()} if args.only_ids else None
    windows = load_windows(args.windows, args.inset, args.min_dur, only)
    if not windows:
        sys.exit("没有可用的窗口")
    sats = {w[0] for w in windows}
    sts = {w[1] for w in windows}
    print("=" * 74)
    print("观测任务规划 · 时间轴扫描 + 按单位站时收益分档")
    print("=" * 74)
    print(f"窗口文件 : {args.windows}")
    print(f"可用窗口 : {len(windows):,} 条（内缩 {args.inset} s 后 ≥ {args.min_dur} s），"
          f"{len(sats):,} 颗星，{len(sts)} 个站")
    print(f"约束     : 时长 {args.min_dur}–{args.max_dur} s，同站间隔 ≥ {args.guard} s，"
          f"同星间隔 ≥ {args.cooldown_hours:g} h（结束→开始）", flush=True)

    planner = Planner(windows, args.min_dur, args.max_dur, args.guard, int(args.cooldown_hours * 3600))
    planner.run(restarts=args.restarts)
    planner.report()
    bad = planner.validate()
    print(f"硬约束自检 : {'全部通过' if not bad else f'{len(bad)} 处问题'}"
          + (f"（加长被迫取最短 {planner.clamped} 次）" if planner.clamped else ""))
    for line in bad[:20]:
        print("   " + line)

    stem = os.path.splitext(args.windows)[0]
    out_csv = args.out or stem.replace("windows_", "schedule_") + ".csv"
    out_json = args.json or os.path.splitext(out_csv)[0] + ".json"
    rows = planner.rows()
    with open(out_csv, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station", "sat_id", "window_start_utc", "start_utc", "end_utc", "dwell_s", "points", "score"])
        for st, sid, wa, s, e, p in rows:
            w.writerow([st, sid, fmt_time(wa), fmt_time(s), fmt_time(e), f"{e - s:.1f}", p,
                        f"{p * duration_factor(e - s):.3f}"])
    with open(out_json, "w", encoding="utf-8") as fh:
        json.dump([{"noradId": sid, "siteCode": f"site_{st}", "startTime": iso_time(s), "endTime": iso_time(e)}
                   for st, sid, _wa, s, e, _p in rows], fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    print(f"排程 CSV : {out_csv}")
    print(f"提交 JSON: {out_json}")
    print(f"总耗时   : {time.perf_counter() - t_begin:.1f} s")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
