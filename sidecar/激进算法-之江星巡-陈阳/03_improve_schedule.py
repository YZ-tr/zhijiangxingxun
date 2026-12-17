"""对已有观测计划做"压实 + 再插入"，提高站时利用率。

思路：
  现在每条窗口尾部都留 60–90 秒碎渣。若把任务在各自**窗口内**尽量往前挪，
  相邻窗口的碎渣会拼成 ≥150 秒的整块，就能再塞进新任务。

步骤：
  1. 读窗口表，给每条任务定位它所属的窗口（任务的起止必须落在某个窗口内）
  2. 压实：按开始时间排序，把每条任务移到 max(窗口起点, 前一条结束+30)
  3. 再插入：按 48h 冷却规则，把还能观测的目标塞进新出现的空隙
  4. 校验并输出

用法：
  python improve_schedule.py --schedule schedule.csv --windows windows_..._20s_valid.csv
"""
from __future__ import annotations

import argparse
import bisect
import collections
import csv
import datetime as dt
import os

D = 120.0
GUARD = 30.0
COOLDOWN = 48 * 3600.0
MAX_DWELL = 240.0


def frac(d):
    if d <= D:
        return 0.6
    if d >= MAX_DWELL:
        return 1.0
    return 0.6 + 0.4 * (d - D) / (MAX_DWELL - D)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--schedule", required=True)
    ap.add_argument("--windows", required=True)
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    ep = dt.timezone.utc
    def ts(s):
        return dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=ep).timestamp()

    # ---- 窗口 ----
    win = collections.defaultdict(list)
    with open(args.windows, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            a, b = ts(r["start_time"]), ts(r["end_time"])
            if b - a < D:
                continue
            win[(int(r["sat_id"]), int(r["station"]))].append((a, b, int(r["points"])))
    for k in win:
        win[k].sort()

    # ---- 计划 ----
    rows = list(csv.DictReader(open(args.schedule, encoding="utf-8-sig")))
    print(f"原计划 {len(rows):,} 条")

    # 每条任务定位所属窗口
    tasks = []
    miss = 0
    for r in rows:
        sid, st = int(r["sat_id"]), int(r["station"])
        a, b = ts(r["start_utc"]), ts(r["end_utc"])
        ws = win.get((sid, st), [])
        starts = [w[0] for w in ws]
        i = bisect.bisect_right(starts, a) - 1
        wa = wb = None
        for k in (i, i - 1, i + 1):
            if 0 <= k < len(ws) and ws[k][0] <= a and b <= ws[k][1]:
                wa, wb = ws[k][0], ws[k][1]
                break
        if wa is None:
            # 观测时长超出了窗口终点：退回"只要求包含起点"的匹配，好把它截回来
            for k in (i, i - 1, i + 1):
                if 0 <= k < len(ws) and ws[k][0] <= a < ws[k][1]:
                    wa, wb = ws[k][0], ws[k][1]
                    break
        if wa is None:
            miss += 1
            wa, wb = a, b
        tasks.append([st, sid, a, b, float(r["dwell_s"]), int(r["points"]), wa, wb])
    print(f"  其中 {miss} 条未能匹配到窗口（按自身边界处理）")

    # ---- 纠正越窗：加长时若越过窗口终点，截回窗口内（不足 120 s 的丢弃）----
    trimmed = 0
    keep = []
    for t in tasks:
        if t[3] > t[7] + 1e-6:
            t[3] = t[7]
            t[4] = t[3] - t[2]
            if t[4] < D - 1e-6:
                continue
            trimmed += 1
        keep.append(t)
    tasks = keep
    print(f"越窗纠正：{trimmed} 条截回窗口内")

    # ---- 压实 ----
    # 注意：多目标（有复测）的任务不能随便前移，否则会破坏 48h 间隔。
    # 只压实"该目标仅观测一次"的任务。
    obs_cnt = collections.Counter(t[1] for t in tasks)
    tasks.sort(key=lambda t: (t[0], t[2]))
    prev_end = {}
    moved = 0
    total_shift = 0.0
    for t in tasks:
        st = t[0]
        low = t[6]
        pe = prev_end.get(st)
        if pe is not None:
            low = max(low, pe + GUARD)
        if obs_cnt[t[1]] == 1 and t[2] > low + 0.5:
            total_shift += t[2] - low
            t[2] = low
            t[3] = low + t[4]
            moved += 1
        prev_end[st] = t[3]
    print(f"压实：移动 {moved:,} 条，累计前移 {total_shift/3600:.1f} 站·小时")

    # 压实可能把单次观测目标推到窗口尾部之后，必须再截一次
    trim2 = 0
    keep2 = []
    for t in tasks:
        if t[2] > t[6] + 1e-6 or t[3] > t[7] + 1e-6:
            t[3] = min(t[3], t[7])
            t[4] = t[3] - t[2]
            if t[4] < D - 1e-6:
                continue
            trim2 += 1
        keep2.append(t)
    tasks = keep2
    if trim2:
        print(f"压实后越窗纠正：{trim2:,} 条截回窗口内")

    # ---- 重建时间轴 ----
    tl = collections.defaultdict(lambda: ([], []))
    for st, sid, a, b, d, pt, _wa, _wb in tasks:
        s_list, e_list = tl[st]
        i = bisect.bisect_left(s_list, a)
        s_list.insert(i, a)
        e_list.insert(i, b)

    last = collections.defaultdict(list)
    last_end = {}
    for st, sid, a, b, d, pt, _wa, _wb in tasks:
        last[sid].append(a)
        last_end[sid] = max(last_end.get(sid, -1e18), b)
    for k in last:
        last[k].sort()

    def find_slot(st, ws, we, dwell):
        s_list, e_list = tl[st]
        t = ws
        n = len(s_list)
        if n == 0:
            return t if t + dwell <= we else None
        i = bisect.bisect_left(e_list, t - GUARD)
        while i < n:
            if s_list[i] >= t + dwell + GUARD:
                break
            if e_list[i] + GUARD > t:
                t = e_list[i] + GUARD
            if t + dwell > we:
                return None
            i += 1
        return t if t + dwell <= we else None

    def cd_ok(sid, t):
        # 决赛口径：后一次开始 >= 前一次结束 + 48h
        if t < last_end.get(sid, -1e18) + COOLDOWN:
            return False
        return all(abs(t - u) >= COOLDOWN for u in last.get(sid, ()))

    # ---- 再插入 ----
    added = 0
    candidates = []
    for (sid, st), lst in win.items():
        for a, b, pt in lst:
            candidates.append((pt, sid, st, a, b))
    candidates.sort(key=lambda x: -x[0])
    for pt, sid, st, a, b in candidates:
        if len(last.get(sid, ())) >= 3:
            continue
        base = a + 0.5
        if last.get(sid):
            base = max(base, last_end[sid] + COOLDOWN)
        if base + D > b - 0.5:
            continue
        slot = find_slot(st, base, b - 0.5, D)
        if slot is None:
            continue
        s_list, e_list = tl[st]
        i = bisect.bisect_left(s_list, slot)
        s_list.insert(i, slot)
        e_list.insert(i, slot + D)
        last[sid].append(slot)
        last[sid].sort()
        last_end[sid] = max(last_end.get(sid, -1e18), slot + D)
        tasks.append([st, sid, slot, slot + D, D, pt, a, b])
        added += 1
    print(f"再插入：新增 {added:,} 条")

    # ---- 尾部加长：把每条窗口尾部的碎渣吸收进最后一条任务的时长 ----
    # 时长从 120 增到最多 240，计分从 60% 升到 100%，不占用新时段、不影响覆盖。
    ext_cnt = 0
    ext_gain = 0.0
    tasks.sort(key=lambda t: (t[0], t[2]))
    for st in sorted({t[0] for t in tasks}):
        idx = [k for k, t in enumerate(tasks) if t[0] == st]
        for pos, k in enumerate(idx):
            t = tasks[k]
            nxt = tasks[idx[pos + 1]][2] if pos + 1 < len(idx) else 1e18
            # 上界是"本条任务起点 + 240 s"，不是"窗口起点 + 240 s"：
            # 任务常常排在窗口靠后的位置，用窗口起点会把本来还能加长的任务漏掉
            limit = min(t[2] + MAX_DWELL, t[7], nxt - GUARD)
            new_d = limit - t[2]
            if new_d > t[4] + 1e-6:
                ext_gain += t[5] * (frac(new_d) - frac(t[4]))
                t[3] = t[2] + new_d
                t[4] = new_d
                ext_cnt += 1
    print(f"尾部加长：{ext_cnt:,} 条延长，得分 +{ext_gain:,.1f}")

    # ---- 48h 修复：按"后一次开始 >= 前一次结束 + 48h"口径收口 ----
    # 加长会把观测尾部顶到下一次观测，这里把前一条截短；截不到位就剔掉后一条。
    by_sat = collections.defaultdict(list)
    for t in tasks:
        by_sat[t[1]].append(t)
    trim48 = drop48 = 0
    for sid, lst in by_sat.items():
        lst.sort(key=lambda x: x[2])
        kept = [lst[0]]
        for q in lst[1:]:
            p = kept[-1]
            if q[2] - p[3] < COOLDOWN - 1e-6:
                new_end = q[2] - COOLDOWN
                if new_end - p[2] >= D - 1e-6:
                    p[3] = new_end
                    p[4] = new_end - p[2]
                    trim48 += 1
                else:
                    drop48 += 1
                    continue
            kept.append(q)
        by_sat[sid] = kept
    if trim48 or drop48:
        keep = {id(t) for lst in by_sat.values() for t in lst}
        tasks = [t for t in tasks if id(t) in keep]
    print(f"48h 修复：截短 {trim48:,} 条，剔除 {drop48:,} 条")

    # 最终硬上限：同一目标最多 3 次（阶段四填缝/替换可能绕过阶段二上限）
    by_sat_cap = collections.defaultdict(list)
    for t in tasks:
        by_sat_cap[t[1]].append(t)
    over3 = 0
    capped = []
    for sid, lst in by_sat_cap.items():
        if len(lst) > 3:
            over3 += len(lst) - 3
            lst = sorted(lst, key=lambda t: (-t[5], -t[4], t[2]))[:3]
        capped.extend(lst)
    tasks = capped
    if over3:
        print(f"3 次上限修复：剔除 {over3:,} 条超额观测")

    # ---- 校验与统计 ----
    tasks.sort(key=lambda t: (t[0], t[2]))
    prev = {}
    dropped = 0
    keep = []
    for t in tasks:
        pe = prev.get(t[0])
        if pe is not None and t[2] - pe < GUARD - 1e-6:
            dropped += 1
            continue
        keep.append(t)
        prev[t[0]] = t[3]
    tasks = keep
    print(f"校验：剔除 {dropped} 条间隔不足的任务")

    by_sat = collections.defaultdict(list)
    for t in tasks:
        by_sat[t[1]].append(t[2])
    bad48 = sum(1 for sid, v in by_sat.items() for a, b in zip(sorted(v), sorted(v)[1:])
                if b - a < COOLDOWN - 1)
    total = sum(pt * frac(d) for _st, _sid, _a, _b, d, pt, _wa, _wb in tasks)
    used = sum(d + GUARD for _st, _sid, _a, _b, d, _pt, _wa, _wb in tasks)
    cap = 0.0
    for st, lst in tl.items():
        pass
    print("\n" + "=" * 60)
    print(f"任务     : {len(tasks):,}")
    print(f"覆盖目标 : {len(by_sat):,} / 10000")
    print(f"总得分   : {total:,.1f}")
    print(f"站时占用 : {used/1e6:.3f} 百万秒")
    print(f"48h 违规 : {bad48}")

    out = args.out or os.path.join(os.path.dirname(args.schedule), "schedule_v2.csv")
    with open(out, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station", "sat_id", "start_utc", "end_utc", "dwell_s", "points", "score"])
        for st, sid, a, b, d, pt, _wa, _wb in sorted(tasks, key=lambda x: (x[0], x[2])):
            w.writerow([st, sid,
                        dt.datetime.fromtimestamp(a, ep).strftime("%Y-%m-%d %H:%M:%S"),
                        dt.datetime.fromtimestamp(b, ep).strftime("%Y-%m-%d %H:%M:%S"),
                        f"{d:.1f}", pt, f"{pt*frac(d):.3f}"])
    print(f"输出: {out}")


if __name__ == "__main__":
    main()
