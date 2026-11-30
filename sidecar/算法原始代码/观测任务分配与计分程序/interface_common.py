"""算法接口公共函数：4.2 格式转换与硬约束校验。"""
from __future__ import annotations

import bisect
import collections
import csv
import datetime as dt
import os
import shutil
import subprocess
import sys

UTC = dt.timezone.utc


def parse_time(s: str) -> float:
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(
        tzinfo=UTC).timestamp()


def run(cmd, prefix: str):
    print(f"[{prefix}] $ " + " ".join(cmd), flush=True)
    r = subprocess.run(cmd)
    if r.returncode != 0:
        sys.exit(f"[{prefix}] 步骤失败，退出码 {r.returncode}: {cmd[1]}")


def run_best_effort(cmd, prefix: str, fallback_from: str, fallback_to: str) -> bool:
    """跑一个"尽力而为"的阶段：失败不整体退出，保留上一阶段结果继续。

    补洞阶段的自检（窗口包含 / 时长 / 站点切换 / 48 h）只要有一条不满足就返回 1，
    但这时计划本身通常仍然可用；整条流水线因此失败会把前面几十秒算完的结果丢掉。
    """
    print(f"[{prefix}] $ " + " ".join(cmd), flush=True)
    code = subprocess.run(cmd).returncode
    if code != 0 or not os.path.exists(fallback_to):
        print(f"[{prefix}] 警告：{os.path.basename(cmd[1])} 自检未通过（退出码 {code}），"
              f"保留上一阶段计划继续", flush=True)
        if os.path.exists(fallback_from):
            shutil.copyfile(fallback_from, fallback_to)
        return False
    return True


def load_windows_index(path: str):
    idx = collections.defaultdict(list)
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            sid = r["sat_id"].strip()
            if not sid:
                continue
            st = int(float(r["station"]))
            a = parse_time(r["start_time"])
            b = parse_time(r["end_time"])
            if b - a < 120:
                continue
            idx[(sid, st)].append((a, b, r["start_time"].strip()))
    for v in idx.values():
        v.sort(key=lambda x: x[0])
    return idx


def find_window(windows, a: float, b: float):
    if not windows:
        return None
    starts = [w[0] for w in windows]
    i = bisect.bisect_right(starts, a + 1e-6) - 1
    best = None
    for k in (i, i - 1, i + 1):
        if not (0 <= k < len(windows)):
            continue
        wa, wb, ws = windows[k]
        if wa <= a + 1e-6 and b <= wb + 1e-6:
            if best is None or wa > best[0]:
                best = (wa, wb, ws)
    return best


def load_schedule(path: str):
    rows = []
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for r in csv.DictReader(fh):
            rows.append({
                "station": int(float(r["station"])),
                "sat_id": r["sat_id"].strip(),
                "start": r["start_utc"].strip(),
                "end": r["end_utc"].strip(),
                "dwell": float(r["dwell_s"]),
                "points": int(float(r["points"])),
                "score": float(r["score"]),
            })
    return rows


def convert_to_interface(schedule_path: str, windows_path: str, out_path: str,
                         prefix: str = "algorithm"):
    windows = load_windows_index(windows_path)
    rows = load_schedule(schedule_path)
    out = []
    miss = 0
    for r in rows:
        a = parse_time(r["start"])
        b = parse_time(r["end"])
        win = find_window(windows.get((r["sat_id"], r["station"]), ()), a, b)
        if win is None:
            miss += 1
            continue
        out.append((r["station"], r["sat_id"], win[2], r["start"], r["end"],
                    r["dwell"], r["points"], r["score"]))
    if miss:
        print(f"[{prefix}] 警告：{miss} 条任务未匹配到所属窗口，已跳过", flush=True)
    out.sort(key=lambda x: (x[0], parse_time(x[3])))
    seq = collections.Counter()
    with open(out_path, "w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(["station", "sat_id", "window_start_utc", "start_utc", "end_utc",
                    "dwell_s", "points", "score", "seq"])
        for st, sid, ws, a, b, d, pt, sc in out:
            seq[st] += 1
            w.writerow([st, sid, ws, a, b, f"{d:.1f}", pt, f"{sc:.3f}", seq[st]])
    return out


def validate_interface(schedule_path: str, windows_path: str | None = None):
    rows = list(csv.DictReader(open(schedule_path, encoding="utf-8-sig", newline="")))
    by_st = collections.defaultdict(list)
    by_sat = collections.defaultdict(list)
    bad_dur = 0
    for r in rows:
        a = parse_time(r["start_utc"])
        b = parse_time(r["end_utc"])
        d = b - a
        if d < 120 - 1e-6 or d > 240 + 1e-6:
            bad_dur += 1
        by_st[int(r["station"])].append((a, b))
        by_sat[r["sat_id"]].append((a, b))
    bad_switch = 0
    for st, lst in by_st.items():
        lst.sort()
        bad_switch += sum(1 for x, y in zip(lst, lst[1:]) if y[0] - x[1] < 30 - 1e-6)
    bad_48 = 0
    for sid, lst in by_sat.items():
        lst.sort()
        bad_48 += sum(1 for x, y in zip(lst, lst[1:])
                      if y[0] - x[1] < 48 * 3600 - 1e-6)
    over = sum(1 for lst in by_sat.values() if len(lst) > 3)
    bad_window = 0
    if windows_path:
        idx = load_windows_index(windows_path)
        for r in rows:
            a = parse_time(r["start_utc"])
            b = parse_time(r["end_utc"])
            ws = parse_time(r["window_start_utc"])
            win = None
            for wa, wb, wss in idx.get((r["sat_id"], int(r["station"])), ()):
                if abs(wa - ws) < 1e-6:
                    win = (wa, wb)
                    break
            if win is None or not (win[0] <= a + 1e-6 and b <= win[1] + 1e-6):
                bad_window += 1
    return {
        "rows": len(rows), "covered": len(by_sat),
        "score": sum(float(r["score"]) for r in rows),
        "bad_dur": bad_dur, "bad_window": bad_window,
        "bad_switch": bad_switch, "bad_48": bad_48, "over_3": over,
    }
