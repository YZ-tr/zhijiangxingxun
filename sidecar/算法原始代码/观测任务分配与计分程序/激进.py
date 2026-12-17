"""激进排程入口 —— 放弃低优目标，把站时集中投给高价值目标的复测。

固定文件名与 CLI（引擎按文件名分派）：
    python 激进.py --windows <windows.csv> --out <schedule.csv>

策略（等价于 optimize_schedule.py 的 --min-points 3 --order points）：
  1) 只排高/中优目标，按"分值优先"排序，先用 120 s 把高价值目标铺一遍；
  2) 压缩 + 再插入 + 尾部加长（120 s → 240 s），把碎片缝隙塞满；
  3) 输出接口 §4.2 格式（window_start_utc + 裁剪区间）。

和"优先级优先.py"的区别只在排序口径：那边按机会稀缺度保覆盖，这边直接按分值
把站时押在高价值目标上 —— 覆盖率会掉到 65%~70%，账面得分高 15% 左右。
前提是官方公式里确实没有"覆盖率"独立计分项（只有 Σ得分 × 错误率）。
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
    validate_interface,
)


def main(argv=None):
    ap = argparse.ArgumentParser(description="激进排程（开运联合算法接口）")
    ap.add_argument("--windows", required=True, help="windows.csv")
    ap.add_argument("--out", required=True, help="schedule.csv")
    ap.add_argument("--min-points", type=int, default=3,
                    help="只安排 points >= 该值的目标（激进路线默认 3，即放弃 2 分低优）")
    args = ap.parse_args(argv)
    if not os.path.exists(args.windows):
        sys.exit(f"[aggressive] 找不到窗口表: {args.windows}")

    py = sys.executable
    t0 = time.perf_counter()
    out_dir = os.path.dirname(os.path.abspath(args.out)) or "."
    fd, marker = tempfile.mkstemp(prefix=".kaoyun_aggressive_", suffix=".tmp", dir=out_dir)
    os.close(fd)
    try:
        base = marker + ".base.csv"
        refined = marker + ".refined.csv"

        print(f"[aggressive] 窗口表: {args.windows}", flush=True)
        print(f"[aggressive] 阶段 1/2：高价值目标优先铺开（min-points {args.min_points}，按分值排序）", flush=True)
        run([py, os.path.join(HERE, "optimize_schedule.py"),
             "--windows", args.windows, "--min-points", str(args.min_points),
             "--order", "points", "--first", "earliest", "--out", base], "aggressive")

        print("[aggressive] 阶段 2/2：压实 + 再插入 + 尾部加长", flush=True)
        run([py, os.path.join(HERE, "improve_schedule.py"),
             "--schedule", base, "--windows", args.windows,
             "--out", refined], "aggressive")

        convert_to_interface(refined, args.windows, args.out, prefix="aggressive")
    finally:
        for p in (marker, base, refined):
            try:
                os.remove(p)
            except OSError:
                pass

    st = validate_interface(args.out, args.windows)
    print(f"[aggressive] 覆盖 {st['covered']:,}/10,000，任务 {st['rows']:,}，"
          f"得分 {st['score']:,.1f}", flush=True)
    print(f"[aggressive] 校验: 时长 {st['bad_dur']}, 窗口 {st['bad_window']}, "
          f"30s {st['bad_switch']}, 48h {st['bad_48']}, >3次 {st['over_3']}", flush=True)
    if st["over_3"]:
        # 赛题没有"单目标最多 3 次"的限制，这只是内部策略上限，命中不算违规
        print(f"[aggressive] 提示：{st['over_3']} 颗目标观测超过 3 次（内部上限，赛题不限制）", flush=True)
    print(f"[aggressive] 完成，耗时 {time.perf_counter() - t0:.1f}s", flush=True)
    ok = all(st[k] == 0 for k in ("bad_dur", "bad_window", "bad_switch", "bad_48"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
