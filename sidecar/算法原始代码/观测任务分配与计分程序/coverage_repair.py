"""覆盖率补洞 —— 在已有计划上把未覆盖目标尽量补到全覆盖。

输入：
  --schedule  已有计划 CSV（兼容 7 列或 10 列输出）
  --windows   窗口表 CSV
输出：
  --out       同 schedule_均衡.csv 的 7 列格式：
              station,sat_id,start_utc,end_utc,dwell_s,points,score

思路：
  1. 先尝试在目标任一窗口内直接找 120 s 空档；
  2. 找不到时，允许驱逐同一时段内“已有 ≥2 次观测”的目标的重复观测
     （只减复测，不减覆盖），腾出 120 s；
  3. 补洞后复核 30 s 切换、48 h 间隔、窗口包含和时长范围，并输出。
"""
from __future__ import annotations

import argparse
import bisect
import collections
import csv
import datetime as dt
import os
import sys

GUARD = 30.0
D = 120.0
MAX_DWELL = 240.0


def frac(d: float) -> float:
    if d <= D:
        return 0.6
    if d >= MAX_DWELL:
        return 1.0
    return 0.6 + 0.4 * (d - D) / (MAX_DWELL - D)


def parse_ts(s: str, epoch: dt.datetime) -> float:
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(
        tzinfo=dt.timezone.utc).timestamp() - epoch.timestamp()


def fmt_ts(t: float, epoch: dt.datetime) -> str:
    return dt.datetime.fromtimestamp(t + epoch.timestamp(), dt.timezone.utc).strftime(
        "%Y-%m-%d %H:%M:%S")


def load_windows(path: str, epoch: dt.datetime):
    wins = collections.defaultdict(list)
    meta = {}
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            if float(r["dur_s"]) < D:
                continue
            sid = int(r["sat_id"])
            wins[sid].append((int(r["station"]),
                              parse_ts(r["start_time"], epoch),
                              parse_ts(r["end_time"], epoch)))
            meta[sid] = (r["sat_name"], r["level"], int(r["points"]))
    for v in wins.values():
        v.sort(key=lambda x: x[1])
    return wins, meta


def load_schedule(path: str, epoch: dt.datetime):
    tasks = []
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            tasks.append([int(r["station"]), int(r["sat_id"]),
                          parse_ts(r["start_utc"], epoch),
                          parse_ts(r["end_utc"], epoch),
                          float(r["dwell_s"]), int(r["points"])])
    return tasks


class Repairer:
    def __init__(self, tasks, wins, meta):
        self.tasks = [t[:] for t in tasks]
        self.active = [True] * len(self.tasks)
        self.wins = wins
        self.meta = meta
        self.counts = collections.Counter(t[1] for t in self.tasks)
        self.tl = collections.defaultdict(lambda: ([], []))
        self.idx_at = collections.defaultdict(dict)
        for idx, (st, sid, a, b, d, pt) in enumerate(self.tasks):
            self._add_tl(idx)
        self.inserted = 0

    def _add_tl(self, idx):
        st, sid, a, b, d, pt = self.tasks[idx]
        s, e = self.tl[st]
        i = bisect.bisect_left(s, a)
        s.insert(i, a)
        e.insert(i, b)
        self.idx_at[st][a] = idx

    def _remove_tl(self, idx):
        st, sid, a, b, d, pt = self.tasks[idx]
        s, e = self.tl[st]
        i = bisect.bisect_left(s, a - 1e-9)
        if i < len(s) and abs(s[i] - a) < 1e-6:
            del s[i]
            del e[i]
        self.idx_at[st].pop(a, None)

    def add_task(self, st, sid, a, d, pt):
        idx = len(self.tasks)
        self.tasks.append([st, sid, a, a + d, d, pt])
        self.active.append(True)
        self.counts[sid] += 1
        self._add_tl(idx)
        self.inserted += 1

    def remove_idx(self, idx):
        if not self.active[idx]:
            return
        self.active[idx] = False
        self.counts[self.tasks[idx][1]] -= 1
        self._remove_tl(idx)

    def find_slot(self, st, a, b):
        s, e = self.tl[st]
        t = a
        i = bisect.bisect_left(e, t - GUARD)
        while i < len(s):
            if s[i] >= t + D + GUARD:
                break
            if e[i] + GUARD > t:
                t = e[i] + GUARD
            if t + D > b:
                return None
            i += 1
        return t if t + D <= b else None

    def conflicts(self, st, t):
        s, e = self.tl[st]
        out = []
        i = bisect.bisect_left(e, t - GUARD)
        while i < len(s):
            if s[i] >= t + D + GUARD:
                break
            if e[i] > t - GUARD and s[i] < t + D + GUARD:
                idx = self.idx_at[st].get(s[i])
                if idx is not None and self.active[idx]:
                    out.append(idx)
            i += 1
        return out

    def try_insert(self, sid):
        # 1) 直接找空档
        for st, a, b in self.wins[sid]:
            t = self.find_slot(st, a, b)
            if t is not None:
                self.add_task(st, sid, t, D, self.meta[sid][2])
                return True
        # 2) 驱逐重复观测
        best = None
        for st, a, b in self.wins[sid]:
            s, e = self.tl[st]
            cand = {a}
            i = bisect.bisect_left(e, a - GUARD)
            while i < len(s) and s[i] < b:
                cand.add(max(a, e[i] + GUARD))
                cand.add(max(a, s[i] - D - GUARD))
                i += 1
            for t in sorted(cand):
                if t < a or t + D > b:
                    continue
                conf = self.conflicts(st, t)
                if not conf or len(conf) > 3:
                    continue
                if not all(self.counts[self.tasks[j][1]] >= 2 for j in conf):
                    continue
                loss = sum(frac(self.tasks[j][4]) * self.tasks[j][5] for j in conf)
                if best is None or loss < best[0]:
                    best = (loss, st, t, conf)
        if best is None:
            return False
        _loss, st, t, conf = best
        removed = [self.tasks[j][:] for j in conf]
        for j in sorted(conf, reverse=True):
            self.remove_idx(j)
        free = all(not (x < t + D + GUARD and y > t - GUARD)
                   for x, y in zip(self.tl[st][0], self.tl[st][1]))
        if not free:
            for task in removed:
                self.add_task(task[0], task[1], task[2], task[4], task[5])
            self.inserted -= len(removed)
            return False
        self.add_task(st, sid, t, D, self.meta[sid][2])
        return True

    def run(self, levels=None, verbose=True):
        covered = {sid for sid, c in self.counts.items() if c > 0}
        uncovered = [sid for sid in self.wins if sid not in covered]
        if levels:
            uncovered = [sid for sid in uncovered if self.meta[sid][1] in levels]
        # 稀缺目标优先，其次高分
        order = sorted(uncovered, key=lambda s: (len(self.wins[s]), -self.meta[s][2], s))
        if verbose:
            print(f"待补目标: {len(order)}" + (f"（级别 {','.join(sorted(levels))}）" if levels else ""))
        for n, sid in enumerate(order, 1):
            ok = self.try_insert(sid)
            if verbose:
                print(f"  {n}/{len(order)}  sat={sid}  {'补入' if ok else '仍无法补入'}")
        return order

    def active_tasks(self):
        return [t for idx, t in enumerate(self.tasks) if self.active[idx]]

    def score(self):
        return sum(frac(t[4]) * t[5] for t in self.active_tasks())


def validate(tasks, wins, epoch):
    by_sat = collections.defaultdict(list)
    by_station = collections.defaultdict(list)
    for t in tasks:
        by_sat[t[1]].append(t)
        by_station[t[0]].append(t)
    bad_dur = sum(1 for t in tasks if not (D - 1e-6 <= t[4] <= MAX_DWELL + 1e-6))
    bad_win = 0
    for t in tasks:
        st, sid, a, b, d, pt = t
        if not any(wst == st and wa <= a + 1e-6 and b <= wb + 1e-6
                   for wst, wa, wb in wins.get(sid, ())):
            bad_win += 1
    bad_switch = 0
    for st, lst in by_station.items():
        lst.sort(key=lambda x: x[2])
        for x, y in zip(lst, lst[1:]):
            if y[2] - x[3] < GUARD - 1e-6:
                bad_switch += 1
    bad_48 = 0
    for sid, lst in by_sat.items():
        lst.sort(key=lambda x: x[2])
        for x, y in zip(lst, lst[1:]):
            if y[2] - x[3] < 48 * 3600 - 1e-6:
                bad_48 += 1
    over = sum(1 for sid, lst in by_sat.items() if len(lst) > 3)
    return {
        "tasks": len(tasks),
        "covered": len(by_sat),
        "score": sum(frac(t[4]) * t[5] for t in tasks),
        "bad_duration": bad_dur,
        "bad_window": bad_win,
        "bad_switch": bad_switch,
        "bad_48h": bad_48,
        "over_3": over,
        "repeats": len(tasks) - len(by_sat),
    }


def write_schedule(path, tasks, epoch):
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station", "sat_id", "start_utc", "end_utc",
                    "dwell_s", "points", "score"])
        for st, sid, a, b, d, pt in sorted(tasks, key=lambda x: (x[0], x[2])):
            w.writerow([st, sid, fmt_ts(a, epoch), fmt_ts(b, epoch),
                        f"{d:.1f}", pt, f"{pt * frac(d):.3f}"])


def main(argv=None):
    ap = argparse.ArgumentParser(description="覆盖率补洞（在已有计划上补未覆盖目标）")
    ap.add_argument("--schedule", required=True, help="已有计划 CSV")
    ap.add_argument("--windows", required=True, help="窗口表 CSV")
    ap.add_argument("--out", default=None, help="输出计划 CSV（7 列）")
    ap.add_argument("--epoch", default="2026-08-01 00:00:00", help="规划起点 UTC")
    ap.add_argument("--levels", default="all",
                    help="只补这些级别，逗号分隔: high,mid,low；all=全部")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    epoch = dt.datetime.strptime(args.epoch, "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc)
    levels = None if args.levels.strip().lower() in ("", "all", "*") else {
        x.strip().lower() for x in args.levels.split(",") if x.strip()
    }
    wins, meta = load_windows(args.windows, epoch)
    tasks = load_schedule(args.schedule, epoch)
    rep = Repairer(tasks, wins, meta)
    before = validate(rep.active_tasks(), wins, epoch)
    if not args.quiet:
        print("=" * 62)
        print("覆盖率补洞")
        print("=" * 62)
        print(f"原计划: 覆盖 {before['covered']:,} / 10,000, "
              f"观测 {before['tasks']:,}, 得分 {before['score']:,.1f}")
    rep.run(levels=levels, verbose=not args.quiet)
    final_tasks = rep.active_tasks()
    by_sat_cap = collections.defaultdict(list)
    for t in final_tasks:
        by_sat_cap[t[1]].append(t)
    capped_tasks = []
    for sid, lst in by_sat_cap.items():
        if len(lst) > 3:
            lst = sorted(lst, key=lambda t: (-t[5], -t[4], t[2]))[:3]
        capped_tasks.extend(lst)
    final_tasks = capped_tasks
    final = validate(final_tasks, wins, epoch)
    if not args.quiet:
        print("-" * 62)
        print(f"补洞后: 覆盖 {final['covered']:,} / 10,000 "
              f"({final['covered']/100:.2f}%), 观测 {final['tasks']:,}, "
              f"得分 {final['score']:,.1f}, 新增 {rep.inserted:,}")
        print(f"校验: 时长越界 {final['bad_duration']}, 窗口越界 {final['bad_window']}, "
              f"30s 切换违规 {final['bad_switch']}, 48h 违规 {final['bad_48h']}, "
              f"超过 3 次 {final['over_3']}")
    out = args.out or os.path.join(os.path.dirname(args.schedule), "schedule_覆盖优先.csv")
    write_schedule(out, final_tasks, epoch)
    # 这一行任何模式下都打印：调用方（三个入口脚本 / 引擎）据此知道自检为什么没过，
    # 否则 --quiet 下只剩一个退出码 1，无法定位。
    print(f"[补洞自检] 覆盖 {final['covered']:,} 观测 {final['tasks']:,} "
          f"得分 {final['score']:,.1f} 新增 {rep.inserted:,} | 时长越界 {final['bad_duration']} "
          f"窗口越界 {final['bad_window']} 30s违规 {final['bad_switch']} "
          f"48h违规 {final['bad_48h']} 超过3次 {final['over_3']}", flush=True)
    print(f"输出: {out}")
    # "单目标超过 3 次"是内部策略上限，赛题并不限制，不能拿它判失败；
    # 只把四项真正的硬约束（时长 / 窗口包含 / 30 s 切换 / 48 h）当退出码。
    hard_ok = (final["bad_duration"] == final["bad_window"] == final["bad_switch"]
               == final["bad_48h"] == 0)
    return 0 if hard_ok else 1


if __name__ == "__main__":
    sys.exit(main())
