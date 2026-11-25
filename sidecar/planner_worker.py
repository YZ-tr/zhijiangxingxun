#!/usr/bin/env python3
"""规划计算 Sidecar —— 与 Tauri 后端通过 stdout 的 JSON 行通信。

协议（每行一个 JSON 对象，UTF-8，立即 flush）：
    {"type": "log",      "level": "info|warn|error", "message": "..."}
    {"type": "progress", "current": 3, "total": 24, "phase": "覆盖阶段（稀缺优先）"}
    {"type": "result",   "windows": 342, "score": 8241.6, "out": "C:/.../schedule.csv"}
    {"type": "error",    "message": "..."}

本文件在第一阶段提供**可运行的模拟实现**：不依赖 numpy / skyfield，
用来跑通「Rust 启动 Python → stdout 推进度 → Tauri Event → 前端状态栏」的完整链路。

接真实算法（final/final-codes）时用 --engine 指向该目录：
    planner_worker.py --engine "D:/.../final/final-codes/观测任务分配与计分程序" \
                      --windows windows_20260801_20260807_20s_valid.csv --out plan.csv
届时会调用 optimize_schedule.py 并把它的输出转成同一条协议。

标准库实现，Python 3.9+ 可运行。
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import os
import platform
import subprocess
import sys
import time

PHASES = [
    "初始化求解器",
    "载入窗口表",
    "覆盖阶段（稀缺优先）",
    "48 h 复测",
    "压实与再插入",
    "校验计划",
]

CSV_HEADER = ["station", "sat_id", "start_utc", "end_utc", "dwell_s", "points", "score"]

# Windows 上 pipe 的默认编码是 cp936，Rust 端按 UTF-8 解析，这里强制 UTF-8
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def emit(**payload) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(message: str, level: str = "info") -> None:
    emit(type="log", level=level, message=message)


def progress(current: int, total: int, phase: str) -> None:
    emit(type="progress", current=current, total=total, phase=phase)


def phase_of(current: int, total: int) -> str:
    if total <= 0:
        return PHASES[0]
    ratio = min(0.9999, current / float(total))
    return PHASES[min(len(PHASES) - 1, int(ratio * len(PHASES)))]


def load_windows(path: str) -> list[dict]:
    with open(path, encoding="utf-8-sig", newline="") as handle:
        return list(csv.DictReader(handle))


def synthesize(count: int, station_count: int, dwell: float) -> list[dict]:
    """没有窗口表时生成一份确定性的占位计划，保证链路可验证。"""
    base = dt.datetime(2026, 11, 25, tzinfo=dt.timezone.utc)
    rows: list[dict] = []
    for index in range(count):
        station = "ST%02d" % (index % max(1, station_count) + 1)
        start = base + dt.timedelta(seconds=(index * 7919) % (48 * 3600))
        end = start + dt.timedelta(seconds=dwell)
        score = 60.0 + ((index * 37) % 390) / 10.0
        rows.append(
            {
                "station": station,
                "sat_id": str(1000 + index % 240),
                "start_utc": start.strftime("%Y-%m-%d %H:%M:%S"),
                "end_utc": end.strftime("%Y-%m-%d %H:%M:%S"),
                "dwell_s": round(dwell, 1),
                "points": int(score),
                "score": round(score, 3),
            }
        )
    return rows


def write_plan(path: str, rows: list[dict]) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    if directory and not os.path.isdir(directory):
        os.makedirs(directory, exist_ok=True)
    with open(path, "w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(CSV_HEADER)
        for row in rows:
            writer.writerow([row[key] for key in CSV_HEADER])
    log("计划已写入 %s（%d 行）" % (path, len(rows)))


def run_engine(engine_dir: str, windows: str | None, out: str, total: int, step_delay: float) -> int:
    """调用 final-codes 里的真实算法，把子进程输出转成同一套 JSON 协议。"""
    optimize = os.path.join(engine_dir, "optimize_schedule.py")
    if not os.path.exists(optimize):
        emit(type="error", message="引擎目录里找不到 optimize_schedule.py：%s" % engine_dir)
        return 1
    if not windows or not os.path.exists(windows):
        emit(type="error", message="真实算法需要 --windows 指向可见窗口表 CSV")
        return 1

    command = [sys.executable, optimize, "--windows", windows, "--out", out]
    log("调用真实算法：%s" % " ".join(command))
    started = time.perf_counter()
    process = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )
    step = 0
    assert process.stdout is not None
    for line in process.stdout:
        text = line.rstrip()
        if not text:
            continue
        level = "warn" if ("警告" in text or "跳过" in text) else "info"
        log(text, level)
        step = min(total, step + 1)
        progress(step, total, phase_of(step, total))
        time.sleep(step_delay / 4.0)
    code = process.wait()
    log("真实算法退出码 %d，用时 %.1f s" % (code, time.perf_counter() - started), "info" if code == 0 else "error")
    if code != 0:
        emit(type="error", message="optimize_schedule.py 退出码 %d（通常是缺少 numpy 或窗口表）" % code)
        return code

    count, score = summarize(out)
    progress(total, total, PHASES[-1])
    emit(type="result", windows=count, score=score, out=out)
    return 0


def summarize(path: str) -> tuple[int, float]:
    if not os.path.exists(path):
        return 0, 0.0
    count = 0
    score = 0.0
    with open(path, encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            count += 1
            try:
                score += float(row.get("score") or 0.0)
            except ValueError:
                pass
    return count, round(score, 3)


def main() -> int:
    parser = argparse.ArgumentParser(description="卫星观测窗口规划 Sidecar")
    parser.add_argument("--total", type=int, default=24, help="进度总步数（与前端进度条一致）")
    parser.add_argument("--window-count", type=int, default=12000, help="预计写入的窗口数")
    parser.add_argument("--station-count", type=int, default=10)
    parser.add_argument("--min-elev", type=float, default=10.0)
    parser.add_argument("--dwell", type=float, default=120.0)
    parser.add_argument("--max-dwell", type=float, default=240.0)
    parser.add_argument("--guard", type=float, default=30.0)
    parser.add_argument("--cooldown", type=float, default=48.0)
    parser.add_argument("--max-simultaneous", type=int, default=3)
    parser.add_argument("--weights", default="{}", help="权重方案 JSON，原样透传日志")
    parser.add_argument("--windows", default=None, help="可见窗口表 CSV（真实算法必需）")
    parser.add_argument("--out", default=None, help="输出计划 CSV")
    parser.add_argument("--engine", default=None, help="final-codes 算法目录，给出则调用真实算法")
    parser.add_argument("--step-delay", type=float, default=0.5, help="每步之间的间隔（秒）")
    args = parser.parse_args()

    total = max(1, args.total)
    out = args.out or os.path.join(os.getcwd(), "schedule_plan.csv")

    log("Sidecar 启动：Python %s / %s" % (platform.python_version(), platform.platform()))
    log(
        "参数：站 %d / 仰角 ≥%.1f° / 驻留 %.0f–%.0f s / 切换 %.0f s / 冷却 %.0f h / 同站 %d / 窗口 %d"
        % (
            args.station_count,
            args.min_elev,
            args.dwell,
            args.max_dwell,
            args.guard,
            args.cooldown,
            args.max_simultaneous,
            args.window_count,
        )
    )
    log("权重方案：%s" % args.weights)

    progress(0, total, PHASES[0])
    time.sleep(args.step_delay)

    if args.engine:
        return run_engine(args.engine, args.windows, out, total, args.step_delay)

    if args.windows and os.path.exists(args.windows):
        windows = load_windows(args.windows)
        log("载入窗口表 %s（%d 行）" % (os.path.basename(args.windows), len(windows)))
        plan = windows[: max(1, len(windows) // 10)]
    else:
        if args.windows:
            log("窗口表不存在，改用占位计划：%s" % args.windows, "warn")
        plan = synthesize(max(1, args.window_count // 36), args.station_count, args.dwell)

    for step in range(1, total):
        time.sleep(args.step_delay)
        progress(step, total, phase_of(step, total))
        if step == 2:
            log("覆盖阶段：按机会稀缺度排序，逐个目标首测")
        elif step == total // 2:
            log("复测阶段：同目标间隔 ≥48 h 才允许重复计分")
        elif step == total - 2:
            log("压实与再插入：把窗口尾部碎渣拼成可用整块")

    time.sleep(args.step_delay)
    write_plan(out, plan)
    count, score = summarize(out)
    progress(total, total, PHASES[-1])
    emit(type="result", windows=count, score=score, out=out)
    return 0


if __name__ == "__main__":
    sys.exit(main())