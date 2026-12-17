"""均衡版搜索程序 —— 先保覆盖，再用余量刷分。

策略（对应 optimize_schedule.py 的 --min-points 2）：
  阶段一  按机会稀缺度排序，用 120 s 把每个目标各覆盖一次（取最早窗口）
  阶段二  剩余时段做 48 h 后的复测，高分目标优先
  阶段三  相邻有空隙的把 120 s 升到 240 s
  阶段四  按站点空隙反向填空
  收尾    压实 + 再插入 + 尾部加长（improve_schedule.py）

实测结果（2026-08 数据，20 s 网格，60.9 万条窗口）：
  覆盖 9,981 / 10,000 = 99.8%
  总得分 24,460.3
  观测 11,577 次，站时利用率 94.1%

用法：
  python 均衡.py                          # 用同目录下的窗口表
  python 均衡.py --windows 别的表.csv      # 指定窗口表
  python 均衡.py --out 我的计划.csv         # 指定输出
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_WINDOWS = "windows_20260801_20260807_20s_valid.csv"


def pick_output(path):
    """目标文件若被别的程序占用（Excel/VSCode 打开着），自动换一个名字。"""
    base, ext = os.path.splitext(path)
    for cand in [path, base + "_新" + ext, base + "_新2" + ext, base + "_新3" + ext]:
        try:
            with open(cand, "a", encoding="utf-8"):
                pass
            if cand != path:
                print(f"注意：{os.path.basename(path)} 被占用，改写到 {os.path.basename(cand)}")
            return cand
        except PermissionError:
            continue
    sys.exit("输出文件都被占用，请关闭正在打开它的程序后重试")


def run(cmd):
    print("  $ " + " ".join(cmd))
    r = subprocess.run(cmd, cwd=HERE)
    if r.returncode != 0:
        sys.exit(f"步骤失败，退出码 {r.returncode}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--windows", default=None, help="窗口表（默认同目录下的 20s_valid）")
    ap.add_argument("--out", default=None, help="输出计划（默认 schedule_均衡.csv）")
    ap.add_argument("--data-dir", default=HERE)
    args = ap.parse_args()

    win = args.windows or os.path.join(HERE, DEFAULT_WINDOWS)
    if not os.path.exists(win):
        sys.exit(f"找不到窗口表: {win}")
    out = args.out or os.path.join(HERE, "schedule_均衡.csv")
    out = pick_output(out)
    # 中间文件用唯一名，避免上一次异常退出留下的句柄把文件锁住
    tmp = os.path.join(HERE, f"_均衡中间_{os.getpid()}_{int(time.time())}.csv")

    py = sys.executable
    t0 = time.perf_counter()

    print("=" * 66)
    print("均衡版：全覆盖优先 + 余量刷分")
    print("=" * 66)
    print(f"窗口表 : {win}")
    print(f"输出   : {out}\n")

    print("[1/2] 生成初始计划（覆盖优先）")
    run([py, os.path.join(HERE, "optimize_schedule.py"),
         "--windows", win, "--min-points", "2", "--first", "earliest",
         "--out", tmp])

    print("\n[2/2] 压实 + 再插入 + 尾部加长")
    run([py, os.path.join(HERE, "improve_schedule.py"),
         "--schedule", tmp, "--windows", win, "--out", out])

    if os.path.exists(tmp):
        try:
            os.remove(tmp)
        except OSError:
            pass
    print(f"\n完成，总耗时 {time.perf_counter()-t0:.1f} 秒")
    print(f"计划文件: {out}")


if __name__ == "__main__":
    main()
