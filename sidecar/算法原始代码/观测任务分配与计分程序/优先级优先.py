"""优先级优先排程入口 —— 开运联合算法接口。

固定文件名与 CLI：
    python 优先级优先.py --windows <windows.csv> --out <schedule.csv>

策略：
  1) 先保高/中优目标，低优只作为剩余站时的补充；
  2) 高优目标优先复测、优先升级到 240 s；
  3) 高优未覆盖目标用重复观测补洞，保证重点目标覆盖；
  4) 输出接口 §4.2 格式（window_start_utc + 裁剪区间）。

定位：得分/重点目标优先，允许牺牲部分低优覆盖率换取高分复测。
"""
from __future__ import annotations

import argparse
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from interface_common import (  # noqa: E402
    convert_to_interface,
    run,
    run_best_effort,
    validate_interface,
)


def main(argv=None):
    ap = argparse.ArgumentParser(description="优先级优先排程（开运联合算法接口）")
    ap.add_argument("--windows", required=True, help="windows.csv")
    ap.add_argument("--out", required=True, help="schedule.csv")
    args = ap.parse_args(argv)
    if not os.path.exists(args.windows):
        sys.exit(f"[priority] 找不到窗口表: {args.windows}")

    py = sys.executable
    t0 = time.perf_counter()
    out_dir = os.path.dirname(os.path.abspath(args.out)) or "."
    fd, marker = tempfile.mkstemp(prefix=".kaoyun_priority_", suffix=".tmp", dir=out_dir)
    os.close(fd)
    try:
        base = marker + ".base.csv"
        improved = marker + ".improved.csv"
        repaired = marker + ".repaired.csv"
        refined = marker + ".refined.csv"

        print(f"[priority] 窗口表: {args.windows}", flush=True)
        print("[priority] 阶段 1/4：高/中优优先初始解", flush=True)
        run([py, os.path.join(HERE, "optimize_schedule.py"),
             "--windows", args.windows, "--min-points", "3",
             "--first", "earliest", "--out", base], "priority")

        print("[priority] 阶段 2/4：复测 + 尾部加长", flush=True)
        run([py, os.path.join(HERE, "improve_schedule.py"),
             "--schedule", base, "--windows", args.windows,
             "--out", improved], "priority")

        print("[priority] 阶段 3/4：高优未覆盖目标补洞", flush=True)
        run_best_effort([py, os.path.join(HERE, "coverage_repair.py"),
                         "--schedule", improved, "--windows", args.windows,
                         "--levels", "high", "--out", repaired, "--quiet"],
                        "priority", improved, repaired)

        print("[priority] 阶段 4/4：高优复测与时长收尾", flush=True)
        run([py, os.path.join(HERE, "improve_schedule.py"),
             "--schedule", repaired, "--windows", args.windows,
             "--out", refined], "priority")

        convert_to_interface(refined, args.windows, args.out, prefix="priority")
    finally:
        for p in (marker, base, improved, repaired, refined):
            try:
                os.remove(p)
            except OSError:
                pass

    st = validate_interface(args.out, args.windows)
    print(f"[priority] 覆盖 {st['covered']:,}/10,000，任务 {st['rows']:,}，"
          f"得分 {st['score']:,.1f}", flush=True)
    print(f"[priority] 校验: 时长 {st['bad_dur']}, 窗口 {st['bad_window']}, "
          f"30s {st['bad_switch']}, 48h {st['bad_48']}, >3次 {st['over_3']}", flush=True)
    if st["over_3"]:
        # 赛题没有"单目标最多 3 次"的限制，这只是内部策略上限，命中不算违规
        print(f"[priority] 提示：{st['over_3']} 颗目标观测超过 3 次（内部上限，赛题不限制）", flush=True)
    print(f"[priority] 完成，耗时 {time.perf_counter() - t0:.1f}s", flush=True)
    ok = all(st[k] == 0 for k in ("bad_dur", "bad_window", "bad_switch", "bad_48"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
