"""覆盖率优先排程入口 —— 开运联合算法接口。

固定文件名与 CLI：
    python 覆盖优先.py --windows <windows.csv> --out <schedule.csv>

策略：
  1) 机会稀缺目标优先，120 s 尽早覆盖；
  2) 对仍未覆盖目标补洞（优先空档，必要时驱逐重复观测）；
  3) 压实、再插入、尾部加长；
  4) 输出接口 §4.2 格式（window_start_utc + 裁剪区间）。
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
    ap = argparse.ArgumentParser(description="覆盖率优先排程（开运联合算法接口）")
    ap.add_argument("--windows", required=True, help="windows.csv")
    ap.add_argument("--out", required=True, help="schedule.csv")
    ap.add_argument("--min-points", type=int, default=2)
    args = ap.parse_args(argv)
    if not os.path.exists(args.windows):
        sys.exit(f"[coverage] 找不到窗口表: {args.windows}")

    py = sys.executable
    t0 = time.perf_counter()
    out_dir = os.path.dirname(os.path.abspath(args.out)) or "."
    fd, marker = tempfile.mkstemp(prefix=".kaoyun_coverage_", suffix=".tmp", dir=out_dir)
    os.close(fd)
    try:
        base = marker + ".base.csv"
        repaired = marker + ".repaired.csv"
        refined = marker + ".refined.csv"

        print(f"[coverage] 窗口表: {args.windows}", flush=True)
        print("[coverage] 阶段 1/3：覆盖优先初始解", flush=True)
        run([py, os.path.join(HERE, "optimize_schedule.py"),
             "--windows", args.windows, "--min-points", str(args.min_points),
             "--first", "earliest", "--out", base], "coverage")

        print("[coverage] 阶段 2/3：未覆盖目标补洞", flush=True)
        run_best_effort([py, os.path.join(HERE, "coverage_repair.py"),
                         "--schedule", base, "--windows", args.windows,
                         "--levels", "all", "--out", repaired, "--quiet"],
                        "coverage", base, repaired)

        print("[coverage] 阶段 3/3：压实 + 再插入 + 尾部加长", flush=True)
        run([py, os.path.join(HERE, "improve_schedule.py"),
             "--schedule", repaired, "--windows", args.windows,
             "--out", refined], "coverage")

        convert_to_interface(refined, args.windows, args.out, prefix="coverage")
    finally:
        for p in (marker, base, repaired, refined):
            try:
                os.remove(p)
            except OSError:
                pass

    st = validate_interface(args.out, args.windows)
    print(f"[coverage] 覆盖 {st['covered']:,}/10,000，任务 {st['rows']:,}，"
          f"得分 {st['score']:,.1f}", flush=True)
    print(f"[coverage] 校验: 时长 {st['bad_dur']}, 窗口 {st['bad_window']}, "
          f"30s {st['bad_switch']}, 48h {st['bad_48']}, >3次 {st['over_3']}", flush=True)
    if st["over_3"]:
        # 赛题没有"单目标最多 3 次"的限制，这只是内部策略上限，命中不算违规
        print(f"[coverage] 提示：{st['over_3']} 颗目标观测超过 3 次（内部上限，赛题不限制）", flush=True)
    print(f"[coverage] 完成，耗时 {time.perf_counter() - t0:.1f}s", flush=True)
    ok = all(st[k] == 0 for k in ("bad_dur", "bad_window", "bad_switch", "bad_48"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
