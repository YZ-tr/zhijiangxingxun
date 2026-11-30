"""均衡排程入口 —— 面向开运联合算法接口。

固定文件名与 CLI（引擎按文件名分派）：
    python 均衡.py --windows <windows.csv> --out <schedule.csv>

策略：
  1) 覆盖优先初始解：机会稀缺目标优先、120 s 尽早覆盖；
  2) 均衡后处理：优先补高/中优未覆盖目标，保留低优覆盖与高优复测；
  3) 复测与尾部加长：48 h 冷却、按优先级刷分；
  4) 输出算法接口推荐的 4.2 格式（裁剪区间 + window_start_utc）。

输出列：
  station,sat_id,window_start_utc,start_utc,end_utc,dwell_s,points,score,seq

说明：
  - 所有中间文件写在系统临时目录，不写算法目录（接口红线）；
  - 不含随机性，同一输入输出一致；
  - 默认保留约 5%–6% 站时余量，便于后续动态重规划插入任务。
"""
from __future__ import annotations

import argparse
import bisect
import collections
import csv
import datetime as dt
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
UTC = dt.timezone.utc


def run(cmd):
    print("[balanced] $ " + " ".join(cmd), flush=True)
    r = subprocess.run(cmd, cwd=HERE)
    if r.returncode != 0:
        sys.exit(f"[balanced] 步骤失败，退出码 {r.returncode}: {cmd[1]}")


def parse_time(s: str) -> float:
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(
        tzinfo=UTC).timestamp()


def load_windows_index(path: str):
    """(sat_id, station) -> [(window_start_ts, window_end_ts, start_str)]."""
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


def find_window(windows, a: float, b: float):
    """找包含 [a,b] 的窗口，优先 window_start 最接近的。"""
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


def convert_to_interface(schedule_path: str, windows_path: str, out_path: str):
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
        print(f"[balanced] 警告：{miss} 条任务未匹配到所属窗口，已跳过", flush=True)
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


def validate_interface(schedule_path: str):
    rows = list(csv.DictReader(open(schedule_path, encoding="utf-8-sig", newline="")))
    by_st = collections.defaultdict(list)
    by_sat = collections.defaultdict(list)
    bad_dur = bad_window = 0
    for r in rows:
        a = parse_time(r["start_utc"])
        b = parse_time(r["end_utc"])
        d = b - a
        if d < 120 - 1e-6 or d > 240 + 1e-6:
            bad_dur += 1
        by_st[int(r["station"])].append((a, b))
        by_sat[r["sat_id"]].append((a, b))
        ws = parse_time(r["window_start_utc"])
        if ws > a + 1e-6:
            bad_window += 1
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
    return {
        "rows": len(rows), "covered": len(by_sat),
        "score": sum(float(r["score"]) for r in rows),
        "bad_dur": bad_dur, "bad_window": bad_window,
        "bad_switch": bad_switch, "bad_48": bad_48, "over_3": over,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description="均衡排程（开运联合算法接口）")
    ap.add_argument("--windows", required=True, help="windows.csv")
    ap.add_argument("--out", required=True, help="schedule.csv")
    ap.add_argument("--levels", default="high,mid",
                    help="均衡模式补洞级别: high,mid（默认）/ all / high")
    ap.add_argument("--min-points", type=int, default=2,
                    help="只安排 points >= 该值的目标")
    args = ap.parse_args(argv)

    if not os.path.exists(args.windows):
        sys.exit(f"[balanced] 找不到窗口表: {args.windows}")

    # 子进程用 cwd=HERE 跑（脚本旁边取依赖），所以传给子进程的路径必须是绝对的，
    # 否则用户在别的目录用相对路径调用时，子进程会找不到 windows.csv。
    args.windows = os.path.abspath(args.windows)
    args.out = os.path.abspath(args.out)

    py = sys.executable
    t0 = time.perf_counter()
    # 中间文件直接放在输出目录（引擎传入的 --out 目录一定可写），不写算法目录。
    out_dir = os.path.dirname(os.path.abspath(args.out)) or "."
    fd, marker = tempfile.mkstemp(prefix=".kaoyun_balanced_", suffix=".tmp", dir=out_dir)
    os.close(fd)
    try:
        base = marker + ".base.csv"
        improved = marker + ".improved.csv"
        repaired = marker + ".repaired.csv"
        refined = marker + ".refined.csv"

        print(f"[balanced] 窗口表: {args.windows}", flush=True)
        print("[balanced] 阶段 1/4：覆盖优先初始解", flush=True)
        run([py, os.path.join(HERE, "optimize_schedule.py"),
             "--windows", args.windows, "--min-points", str(args.min_points),
             "--first", "earliest", "--out", base])

        print("[balanced] 阶段 2/4：尾部加长与再插入", flush=True)
        run([py, os.path.join(HERE, "improve_schedule.py"),
             "--schedule", base, "--windows", args.windows, "--out", improved])

        print(f"[balanced] 阶段 3/4：{args.levels} 优先补洞（保留低优覆盖）", flush=True)
        # 补洞是"尽力而为"：自检（窗口/时长/间隔）只要有一条不满足就返回 1，
        # 但计划通常仍然可用，保留上一阶段继续，别把前面几十秒的结果丢掉。
        rc = subprocess.run(
            [py, os.path.join(HERE, "coverage_repair.py"),
             "--schedule", improved, "--windows", args.windows,
             "--levels", args.levels, "--out", repaired, "--quiet"],
            cwd=HERE,
        ).returncode
        if rc != 0 or not os.path.exists(repaired):
            print("[balanced] 警告：补洞阶段自检未通过（退出码 %d），保留上一阶段计划继续" % rc, flush=True)
            shutil.copyfile(improved, repaired)

        print("[balanced] 阶段 4/4：均衡收尾（再插入 + 加长）", flush=True)
        run([py, os.path.join(HERE, "improve_schedule.py"),
             "--schedule", repaired, "--windows", args.windows, "--out", refined])

        convert_to_interface(refined, args.windows, args.out)
    finally:
        for p in (marker, base, improved, repaired, refined):
            try:
                os.remove(p)
            except OSError:
                pass

    st = validate_interface(args.out)
    print(f"[balanced] 覆盖 {st['covered']:,}/10,000，任务 {st['rows']:,}，"
          f"得分 {st['score']:,.1f}", flush=True)
    print(f"[balanced] 校验: 时长 {st['bad_dur']}, 窗口 {st['bad_window']}, "
          f"30s {st['bad_switch']}, 48h {st['bad_48']}, >3次 {st['over_3']}", flush=True)
    if st["over_3"]:
        # 赛题没有"单目标最多 3 次"的限制，这只是内部策略上限，命中不算违规
        print(f"[balanced] 提示：{st['over_3']} 颗目标观测超过 3 次（内部上限，赛题不限制）", flush=True)
    print(f"[balanced] 完成，耗时 {time.perf_counter() - t0:.1f}s", flush=True)
    ok = all(st[k] == 0 for k in ("bad_dur", "bad_window", "bad_switch", "bad_48"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
