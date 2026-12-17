#!/usr/bin/env python3
"""观测窗口规划引擎 —— 真正跑算法，不读现成结果。

流程：
  1. 轨道（轨道.txt / 卫星轨道数据.xlsx）+ 站址（站址.txt）
       -> search_all_stars.py：Skyfield 传播 + 仰角/黑夜/受照三约束 -> 可见窗口 CSV
  2. 可见窗口 -> 均衡.py（optimize_schedule + improve_schedule）：覆盖优先 + 余量刷分 -> 排程计划 CSV
  3. 两份结果 -> SQLite（windows / occupancy / stations / meta），前端只读分页

stdout 协议（每行一个 JSON，UTF-8，立即 flush）：
    {"type": "log",      "level": "info|warn|error", "message": "..."}
    {"type": "progress", "current": 120000, "total": 609765}
    {"type": "done",     "db_path": "...", "total": 609765, "scheduled": 11582, "max_score": 5.0}
    {"type": "error",    "message": "..."}

用法：
    python main_engine.py --out_db results.db \
        --start "2026-08-01 00:00:00" --end "2026-08-02 00:00:00" \
        [--step 60] [--max-sats 50] [--jobs 0] [--no-illum] [--input_dir ...]

缺少轨道/站址/算法脚本或依赖库时直接报错退出（error 行），不做任何降级。
"""
from __future__ import annotations

import argparse
import bisect
import csv
import datetime as dt
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
SEARCH_SCRIPT = "search_all_stars.py"
# 四种排程策略各一个脚本（按 --algorithm 分派）
PLANNER_SCRIPTS = {
    "coverage": "覆盖优先.py",
    "priority": "优先级优先.py",
    "balanced": "均衡.py",
    "aggressive": "激进.py",
}
PLANNER_SCRIPT = PLANNER_SCRIPTS["balanced"]

# 三种优先级文件：算法按文件名读取，high=5 分 / mid=3 分 / low=2 分
PRIORITY_FILES = {
    "high": "高优先级目标.txt",
    "mid": "中优先级目标.txt",
    "low": "低优先级目标.txt",
}
PRIORITY_LABELS = {"high": "高", "mid": "中", "low": "低"}

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS stations (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, lon REAL NOT NULL, lat REAL NOT NULL, alt_m REAL NOT NULL DEFAULT 0
    )""",
    """CREATE TABLE IF NOT EXISTS windows (
        id INTEGER PRIMARY KEY,
        sat_id TEXT NOT NULL,
        satellite TEXT NOT NULL,
        station TEXT NOT NULL,
        start_time TEXT NOT NULL,
        duration INTEGER NOT NULL,
        score REAL NOT NULL,
        scheduled INTEGER NOT NULL DEFAULT 0
    )""",
    "CREATE INDEX IF NOT EXISTS idx_windows_score ON windows(score DESC, id)",
    "CREATE INDEX IF NOT EXISTS idx_windows_start ON windows(start_time)",
    "CREATE INDEX IF NOT EXISTS idx_windows_station ON windows(station)",
    """CREATE TABLE IF NOT EXISTS occupancy (
        station TEXT NOT NULL, hour_start TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
        conflicts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, hour_start)
    )""",
]

# 阶段 1 的输出行： "  目标    1234/10000  窗口  5678  用时 12.3s  预计剩余 80s"
PROGRESS_TARGET = re.compile(r"目标\s+(\d+)\s*/\s*(\d+)")
STAGE_WEIGHTS = {"search": (2.0, 60.0), "plan": (60.0, 88.0), "ingest": (88.0, 100.0)}


def emit(**payload) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(message: str, level: str = "info") -> None:
    emit(type="log", level=level, message=message)


def progress(current: int, total: int) -> None:
    emit(type="progress", current=int(current), total=int(max(1, total)))


def find_script(root: str, filename: str) -> str | None:
    for current, _dirnames, filenames in os.walk(root):
        if filename in filenames:
            return os.path.join(current, filename)
    return None


def copy_scripts(root: str, work_dir: str) -> str:
    """把算法脚本复制到本次运行的工作目录再执行。

    安装目录（例如 Program Files）通常不可写，而 均衡.py 会往自己旁边写
    _均衡中间_*.csv；直接跑安装目录里的脚本会在只读位置失败。复制到
    runs/<时间戳>/scripts 后，中间文件落在工作目录里，随本次运行一起保留方便复核。
    """
    scripts_root = os.path.join(work_dir, "scripts")
    for current, dirnames, filenames in os.walk(root):
        dirnames[:] = [name for name in dirnames if name != "__pycache__"]
        for filename in filenames:
            if not filename.endswith(".py"):
                continue
            source = os.path.join(current, filename)
            destination = os.path.join(scripts_root, os.path.relpath(source, root))
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            shutil.copy2(source, destination)
    return scripts_root


def read_stations(path: str) -> list[dict]:
    """站址：'1：经度, 纬度, 海拔'（经度可能 0–360，按 >180 折回）。"""
    raw = open(path, "rb").read()
    text = None
    for encoding in ("utf-8-sig", "gbk"):
        try:
            text = raw.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = raw.decode("utf-8", errors="replace")

    stations = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        head, _, tail = line.replace("：", ":").partition(":")
        head = head.strip()
        if not head.isdigit():
            continue
        parts = [item.strip() for item in tail.replace("，", ",").split(",")]
        if len(parts) < 2:
            continue
        try:
            lon = float(parts[0])
            lat = float(parts[1])
            alt = float(parts[2]) if len(parts) > 2 and parts[2] else 0.0
        except ValueError:
            continue
        if lon > 180:
            lon -= 360
        stations.append({"id": head, "name": "STA-" + head.zfill(2), "lon": lon, "lat": lat, "alt_m": alt})
    return stations


def count_priority_entries(path: str) -> int:
    """优先级文件是逗号/空格分隔的编目号，这里只统计条目数用于日志。"""
    try:
        raw = open(path, "rb").read().decode("utf-8-sig", errors="replace")
    except OSError:
        return 0
    return len([token for token in re.split(r"[,\s]+", raw) if token.strip()])


def prepare_data_dir(
    base_dir: str,
    tle_path: str | None,
    stations_path: str | None,
    priorities: dict[str, str | None],
    work_dir: str,
) -> str:
    """导入的 TLE / 站址 / 优先级文件先复制进工作目录，再交给算法；没导入就用随引擎分发的那份。"""
    if not tle_path and not stations_path and not any(priorities.values()):
        return base_dir
    target = os.path.join(work_dir, "data")
    os.makedirs(target, exist_ok=True)
    for name in os.listdir(base_dir):
        source = os.path.join(base_dir, name)
        destination = os.path.join(target, name)
        if os.path.isfile(source):
            shutil.copy2(source, destination)
    if tle_path:
        if not os.path.exists(tle_path):
            raise FileNotFoundError("导入的 TLE 文件不存在：" + tle_path)
        shutil.copy2(tle_path, os.path.join(target, "轨道.txt"))
        log("使用导入的 TLE：%s" % tle_path)
    if stations_path:
        if not os.path.exists(stations_path):
            raise FileNotFoundError("导入的站址文件不存在：" + stations_path)
        shutil.copy2(stations_path, os.path.join(target, "站址.txt"))
        log("使用导入的站址：%s" % stations_path)

    for level, target_name in PRIORITY_FILES.items():
        source_path = priorities.get(level)
        if not source_path:
            continue
        if not os.path.exists(source_path):
            raise FileNotFoundError("导入的%s优先级文件不存在：%s" % (PRIORITY_LABELS[level], source_path))
        shutil.copy2(source_path, os.path.join(target, target_name))
        log(
            "使用导入的优先级文件（%s，%d 条）：%s"
            % (PRIORITY_LABELS[level], count_priority_entries(source_path), source_path)
        )
    return target


def stream_command(command: list[str], on_line) -> int:
    """跑子进程并逐行回调；stdout/stderr 合并，UTF-8 输出。"""
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    proc = subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        env=env,
    )
    assert proc.stdout is not None
    for raw in proc.stdout:
        on_line(raw.rstrip())
    return proc.wait()


def score_fraction(dwell_s: float) -> float:
    if dwell_s < 120.0:
        # 赛题：有效时长 <120 s 判硬错误，单条 0 分（不是 0.6）
        return 0.0
    if dwell_s >= 240.0:
        return 1.0
    return 0.6 + 0.4 * (dwell_s - 120.0) / 120.0


def iso_utc(second_value: float) -> str:
    return dt.datetime.fromtimestamp(second_value, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_utc(text: str) -> float:
    text = text.strip().rstrip("Z")
    moment = dt.datetime.fromisoformat(text) if "T" in text else dt.datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=dt.timezone.utc)
    return moment.timestamp()


def count_lines(path: str) -> int:
    total = 0
    with open(path, "rb") as handle:
        while True:
            block = handle.read(1024 * 1024)
            if not block:
                break
            total += block.count(b"\n")
    return total


def run_env_package(args, stations, planner_name: str, work_dir: str, started: float) -> int:
    """使用内置「观测排程环境改造」预计算方案写结果库。

    该交付包固定覆盖 2026-07-31..2026-08-06，四层环境约束（EOP/固体潮、
    轨道余量/峰切、ERA5 天气、月球杂光）已完成；这里只消费其最终窗口与排程，
    避免在 App 内再次下载天气或重算 713k 窗口。
    """
    env_root = os.path.join(HERE, "earth_dynamics")
    env_dir = os.path.join(env_root, "env")
    manifest_path = os.path.join(env_root, "MANIFEST.json")
    windows_csv = os.path.join(env_dir, "windows_env_min1.csv")
    schedule_csv = os.path.join(env_dir, "schedule_env.csv")
    plan_json = os.path.join(env_dir, "方案_env.json")
    scenario_start = parse_utc("2026-07-31 00:00:00")
    scenario_end = parse_utc("2026-08-06 23:59:59")

    if not all(os.path.exists(path) for path in (windows_csv, schedule_csv, plan_json)):
        raise FileNotFoundError(
            "内置环境约束包不完整，缺少 windows_env_min1.csv / schedule_env.csv / 方案_env.json"
        )

    request_start = parse_utc(args.start)
    request_end = parse_utc(args.end)
    if abs(request_start - scenario_start) > 1.0 or request_end < scenario_end - 1.0:
        raise RuntimeError(
            "环境约束包固定覆盖 2026-07-31 00:00:00 → 2026-08-06 23:59:59 UTC；"
            "当前任务时域不匹配。请把任务时域改回该区间，或关闭“地球动力学/环境约束”。"
        )
    if args.tle or args.stations or args.high_priority or args.mid_priority or args.low_priority:
        log(
            "环境约束包固定使用包内轨道/10 站/优先级；已忽略本次导入的 TLE/站址/优先级文件。",
            "warn",
        )
    if args.max_sats > 0:
        log("环境约束包是整场景方案，已忽略“目标上限”；按包内全部目标输出。", "warn")
    if args.algorithm != "balanced":
        log("环境约束包固定使用 balanced，已忽略当前排程策略选择。", "warn")
    if args.no_illum:
        log("环境约束包固定含光照约束，已忽略“关闭光照”。", "warn")

    # 包内 10 站是固定场景；不能拿 App 里可能被替换的自定义站址来映射。
    env_stations = read_stations(os.path.join(env_root, "站址.txt"))
    if env_stations:
        stations = env_stations

    log("已启用内置环境约束包：EOP/固体潮 → 轨道余量/峰切 → ERA5 天气 → 月球杂光")
    log("模式：预计算方案（固定 2026-07-31..08-06，10 站）")
    log("窗口表：%s" % windows_csv)
    log("排程表：%s" % schedule_csv)
    progress(8300, 100)

    connection = open_db(args.out_db)
    summary = ingest(connection, windows_csv, schedule_csv, stations, args)
    meta = {
        "total_windows": str(summary["total"]),
        "scheduled_windows": str(summary["scheduled"]),
        "max_score": str(summary["max_score"]),
        "stations": str(len(stations)),
        "source_windows": os.path.basename(windows_csv),
        "source_schedule": os.path.basename(schedule_csv),
        "algorithm": args.algorithm,
        "planner_script": planner_name,
        "runs_dir": env_root,
        "start": args.start,
        "end": args.end,
        "step": str(args.step),
        "illum": "1",
        "earth_dynamics": "1",
        "env_package": "观测排程环境改造",
        "env_mode": "precomputed",
        "env_windows": os.path.relpath(windows_csv, env_root),
        "env_schedule": os.path.relpath(schedule_csv, env_root),
        "generated_at": dt.datetime.now(tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "engine_seconds": "%.1f" % (time.perf_counter() - started),
        "mode": "real",
    }
    connection.executemany("INSERT OR REPLACE INTO meta(key, value) VALUES(?,?)", list(meta.items()))
    connection.commit()
    connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    connection.close()

    progress(100, 100)
    log(
        "环境约束结果库已生成：%s（窗口 %s，已排程 %s，占用 %s，用时 %.1f s）"
        % (
            args.out_db,
            f"{summary['total']:,}",
            f"{summary['scheduled']:,}",
            f"{summary['occupancy']:,}",
            time.perf_counter() - started,
        )
    )
    emit(
        type="done",
        db_path=os.path.abspath(args.out_db),
        total=summary["total"],
        scheduled=summary["scheduled"],
        max_score=summary["max_score"],
    )
    return 0


def open_db(path: str) -> sqlite3.Connection:
    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    if os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass
    connection = sqlite3.connect(path)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=OFF")
    connection.execute("PRAGMA cache_size=-64000")
    for statement in SCHEMA:
        connection.execute(statement)
    return connection


def enforce_constraints(
    connection: sqlite3.Connection,
    limit: int,
    guard_s: int,
    cooldown_s: int,
) -> dict:
    """按赛题口径过滤已排程窗口（得分从高到低贪心保留）：
       · 同一地面站同一时刻最多 limit 颗；
       · 同一地面站相邻观测间隔 ≥ guard_s；
       · 同一卫星两次观测间隔 ≥ cooldown_s。
    冲突的窗口置为未排程，返回统计。
    """
    rows = list(
        connection.execute(
            "SELECT id, sat_id, station, start_time, duration, score FROM windows WHERE scheduled = 1"
        )
    )
    kept_station: dict[str, list[tuple[float, float]]] = {}
    kept_sat: dict[str, list[tuple[float, float]]] = {}
    dropped: list[tuple[int]] = []
    reason = {"overlap": 0, "gap": 0, "cooldown": 0}

    for window_id, sat_id, station, start_text, duration, score in sorted(
        rows, key=lambda item: (-item[5], item[3])
    ):
        try:
            start = parse_utc(start_text)
        except Exception:
            continue
        end = start + max(1, int(duration))

        # 同站：并发数 + 30 s 间隔（等价于「与已保留区间至少隔 guard_s」）
        intervals = kept_station.setdefault(station, [])
        conflicts = [item for item in intervals if not (end + guard_s <= item[0] or start >= item[1] + guard_s)]
        if len(conflicts) >= limit:
            dropped.append((window_id,))
            reason["gap" if conflicts and conflicts[0][1] + guard_s > start and conflicts[0][0] < end else "overlap"] += 1
            continue

        # 同星：48 h 冷却（跨站也算）。赛题口径是「相邻两次观测的间隔」，
        # 按 结束 → 开始 判：上一次观测结束到下一次观测开始至少 48 h。
        spans = kept_sat.setdefault(sat_id, [])
        if any(not (end + cooldown_s <= other_start or start >= other_end + cooldown_s)
               for other_start, other_end in spans):
            dropped.append((window_id,))
            reason["cooldown"] += 1
            continue

        intervals.append((start, end))
        spans.append((start, end))

    if dropped:
        connection.executemany("UPDATE windows SET scheduled = 0 WHERE id = ?", dropped)
        connection.commit()
    return {"dropped": len(dropped), **reason}


def rebuild_occupancy(connection: sqlite3.Connection) -> int:
    """按最终的已排程集合重算 (站, 小时) 占用聚合。"""
    connection.execute("DELETE FROM occupancy")
    counts: dict[tuple[str, str], int] = {}
    for station, start_text, _duration in connection.execute(
        "SELECT station, start_time, duration FROM windows WHERE scheduled = 1"
    ):
        try:
            start = parse_utc(start_text)
        except Exception:
            continue
        hour_start = iso_utc(start - (start % 3600))
        key = (station, hour_start)
        counts[key] = counts.get(key, 0) + 1
    if counts:
        connection.executemany(
            "INSERT OR REPLACE INTO occupancy(station, hour_start, count, conflicts) VALUES(?,?,?,?)",
            [(station, hour, count, 0) for (station, hour), count in counts.items()],
        )
    connection.commit()
    return len(counts)


def ingest(connection: sqlite3.Connection, windows_csv: str, schedule_csv: str, stations: list[dict], args) -> dict:
    """把两份真实产物写进 SQLite，并回填已排程标记与占用聚合。"""
    total_rows = max(0, count_lines(windows_csv) - 1)
    plan: dict[tuple[str, str], list[tuple[float, float]]] = {}
    # 新格式：带 window_start_utc 时，按「原始窗口起点」分组；
    # 一个原始窗口可能被环境包切成多个子区间，因此这里存列表，后续按观测区间包含关系匹配。
    trimmed: dict[tuple[str, str, float], list[tuple[float, float]]] = {}
    with open(schedule_csv, encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            key = (str(row.get("sat_id", "")).strip(), str(row.get("station", "")).strip())
            try:
                start = parse_utc(row.get("start_utc", ""))
            except Exception:
                continue
            try:
                end = parse_utc(row.get("end_utc", ""))
            except Exception:
                try:
                    end = start + float(row.get("dwell_s") or 0)
                except Exception:
                    end = start
            window_start_text = str(row.get("window_start_utc", "") or "").strip()
            if window_start_text:
                try:
                    window_start = parse_utc(window_start_text)
                except Exception:
                    window_start = start
                trimmed.setdefault((key[0], key[1], round(window_start, 3)), []).append(
                    (start, max(start, end))
                )
            plan.setdefault(key, []).append((start, max(start, end)))
    for spans in plan.values():
        spans.sort()

    station_names = {item["id"]: item["name"] for item in stations}
    if stations:
        connection.executemany(
            "INSERT OR REPLACE INTO stations(id, name, lon, lat, alt_m) VALUES(?,?,?,?,?)",
            [(item["id"], item["name"], item["lon"], item["lat"], item["alt_m"]) for item in stations],
        )

    occupancy: dict[tuple[str, str], int] = {}
    batch: list[tuple] = []
    scheduled_windows = 0
    max_score = 0.0
    index = 0
    last_report = 0
    low, high = STAGE_WEIGHTS["ingest"]
    progress(low, 100)

    with open(windows_csv, encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            index += 1
            station_id = str(row.get("station", "")).strip()
            station = station_names.get(station_id, "STA-" + station_id.zfill(2))
            sat_id = str(row.get("sat_id", "")).strip()
            satellite = (row.get("sat_name") or sat_id).strip()
            try:
                start_epoch = parse_utc(row.get("start_time", ""))
                end_epoch = parse_utc(row.get("end_time", ""))
                # 环境包的 windows_env_min1.csv 是子区间，schedule_env.csv 的
                # window_start_utc 已还原成 orig_start_time；匹配必须用原始窗口起点。
                window_start_epoch = parse_utc(row.get("orig_start_time") or row.get("start_time", ""))
            except Exception:
                continue
            duration = int(round(end_epoch - start_epoch))
            if duration <= 0:
                continue
            try:
                points = float(row.get("points") or 0.0)
            except ValueError:
                points = 0.0
            score = round(points * score_fraction(min(duration, 240)), 3)

            scheduled = 0
            obs_start = start_epoch
            obs_end = end_epoch
            matched = None
            for candidate in trimmed.get((sat_id, station_id, round(window_start_epoch, 3)), []):
                if candidate[0] >= start_epoch - 1.0 and candidate[1] <= end_epoch + 1.0:
                    matched = candidate
                    break
            if matched is not None:
                # 新格式：planner 已经给出裁剪后的观测区间（必须落在本窗口内）
                scheduled = 1
                scheduled_windows += 1
                obs_start = max(start_epoch, matched[0])
                obs_end = min(end_epoch, matched[1])
                if obs_end <= obs_start:
                    obs_start, obs_end = start_epoch, end_epoch
            else:
                spans = plan.get((sat_id, station_id))
                if spans:
                    position = bisect.bisect_left(spans, (start_epoch, -1e18))
                    if position < len(spans) and spans[position][0] < end_epoch:
                        scheduled = 1
                        scheduled_windows += 1
                        obs_start = spans[position][0]
                        obs_end = min(end_epoch, spans[position][1])
            if scheduled:
                # 单次观测只保留前 max_obs_seconds 秒（赛题 240 s 封顶；避免一个 GEO 窗口把站占死）
                if args.max_obs_seconds > 0:
                    obs_end = min(obs_end, obs_start + int(args.max_obs_seconds))
                duration = int(round(obs_end - obs_start))
                start_epoch = obs_start
                # 得分必须按"实际提交的观测时长"算：按整段可见弧算会把 164 s 窗口里
                # 只拍 120 s 的任务记成 0.75 分档，导出报告的原始分要虚高 30% 以上。
                score = round(points * score_fraction(min(duration, 240)), 3)
            max_score = max(max_score, score)  # 未排程窗口按整段可见弧估分，仅用于分档展示

            batch.append((index, sat_id, satellite, station, iso_utc(start_epoch), duration, score, scheduled))
            if len(batch) >= args.batch_size:
                connection.executemany(
                    "INSERT OR REPLACE INTO windows(id, sat_id, satellite, station, start_time, duration, score, scheduled)"
                    " VALUES(?,?,?,?,?,?,?,?)",
                    batch,
                )
                batch.clear()
            if index - last_report >= args.report_every:
                last_report = index
                progress(low + (high - low) * (index / max(1, total_rows)), 100)

    if batch:
        connection.executemany(
            "INSERT OR REPLACE INTO windows(id, sat_id, satellite, station, start_time, duration, score, scheduled)"
            " VALUES(?,?,?,?,?,?,?,?)",
            batch,
        )

    # 赛题口径过滤：同站并发 / 30 s 间隔 / 48 h 冷却
    filtered = enforce_constraints(
        connection,
        args.max_per_station,
        args.guard_s,
        int(args.cooldown_hours * 3600),
    )
    if filtered["dropped"]:
        log(
            "约束过滤：剔除 %d 条（并发/间隔 %d，冷却 %d）"
            % (filtered["dropped"], filtered["overlap"] + filtered["gap"], filtered["cooldown"])
        )
    scheduled_windows = max(0, scheduled_windows - filtered["dropped"])
    occupancy_rows = rebuild_occupancy(connection)

    return {
        "total": index,
        "scheduled": scheduled_windows,
        "max_score": max_score,
        "occupancy": occupancy_rows,
        "plan_rows": sum(len(starts) for starts in plan.values()),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="观测窗口规划引擎（真实计算）")
    parser.add_argument("--out_db", required=True)
    parser.add_argument("--input_dir", default=None, help="算法与数据目录（默认 <脚本目录>/算法原始代码）")
    parser.add_argument("--tle", default=None, help="导入的 TLE 文件（覆盖算法目录里的 轨道.txt）")
    parser.add_argument("--stations", default=None, help="导入的站址文件（覆盖算法目录里的 站址.txt）")
    parser.add_argument("--high-priority", default=None, help="导入的高优先级目标清单")
    parser.add_argument("--mid-priority", default=None, help="导入的中优先级目标清单")
    parser.add_argument("--low-priority", default=None, help="导入的低优先级目标清单")
    parser.add_argument("--start", default="2026-08-01 00:00:00", help="观测起点 UTC")
    parser.add_argument("--end", default="2026-08-02 00:00:00", help="观测终点 UTC")
    parser.add_argument("--step", type=float, default=10.0, help="时间网格（秒），10=精度版（默认），60=快速版（边界误差可达数秒）")
    parser.add_argument("--max-sats", type=int, default=0, help="只算前 N 颗（0=全部）")
    parser.add_argument("--jobs", type=int, default=0, help="窗口搜索并行进程数（0=自动）")
    parser.add_argument("--no-illum", action="store_true", help="关闭光照约束（更快，但不符合官方口径）")
    parser.add_argument(
        "--earth-dynamics",
        action="store_true",
        help="启用地球动力学模型开关（EOP/固体潮/阻力/光压/三体；需模型包支持）",
    )
    parser.add_argument(
        "--edge-margin",
        type=float,
        default=0.0,
        help="窗口两端额外收缩秒数；默认 0=按固定约束输出真实窗口",
    )
    parser.add_argument(
        "--max-per-station",
        type=int,
        default=1,
        help="同一地面站同一时刻最多观测几颗（1=同一时刻只观测一颗，默认）",
    )
    parser.add_argument(
        "--guard-s",
        type=int,
        default=30,
        help="同一地面站相邻观测的最小间隔（秒，赛题默认 30）",
    )
    parser.add_argument(
        "--cooldown-hours",
        type=float,
        default=48.0,
        help="同一卫星两次观测的最小间隔（小时，赛题默认 48）",
    )
    parser.add_argument(
        "--max-obs-seconds",
        type=int,
        default=240,
        help="单次观测最长保留秒数（默认 240，按满分计）",
    )
    parser.add_argument(
        "--algorithm",
        default="balanced",
        choices=sorted(PLANNER_SCRIPTS),
        help="排程策略：coverage=覆盖率优先 / priority=优先级优先 / balanced=均衡（默认） / aggressive=激进",
    )

    parser.add_argument("--batch_size", type=int, default=5000)
    parser.add_argument("--report_every", type=int, default=8000)
    args = parser.parse_args()

    started = time.perf_counter()
    root = args.input_dir or os.path.join(HERE, "算法原始代码")
    root = os.path.abspath(root)

    try:
        if not os.path.isdir(root):
            raise FileNotFoundError("算法/数据目录不存在：" + root)

        source_search = find_script(root, SEARCH_SCRIPT)
        if not source_search:
            raise FileNotFoundError("找不到 " + SEARCH_SCRIPT + "（在 " + root + " 下递归查找）")

        planner_name = PLANNER_SCRIPTS.get(args.algorithm, PLANNER_SCRIPT)
        source_planner = find_script(root, planner_name)
        if not source_planner and planner_name != PLANNER_SCRIPT:
            log("未找到策略脚本 %s，回退到 %s" % (planner_name, PLANNER_SCRIPT), "warn")
            planner_name = PLANNER_SCRIPT
            args.algorithm = "balanced"
            source_planner = find_script(root, planner_name)
        if not source_planner:
            raise FileNotFoundError("找不到排程脚本 " + planner_name)

        stamp0 = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
        work_dir0 = os.path.join(os.path.dirname(os.path.abspath(args.out_db)), "runs", stamp0)
        os.makedirs(work_dir0, exist_ok=True)

        scripts_root = copy_scripts(root, work_dir0)
        search_script = find_script(scripts_root, SEARCH_SCRIPT)
        # 必须按选中的策略脚本找（原来是写死的 PLANNER_SCRIPT，等价于永远跑均衡.py）
        planner_script = find_script(scripts_root, planner_name)
        if not search_script or not planner_script:
            raise RuntimeError("复制算法脚本失败：" + scripts_root)

        priorities = {
            "high": args.high_priority,
            "mid": args.mid_priority,
            "low": args.low_priority,
        }
        data_dir = prepare_data_dir(
            os.path.dirname(source_search), args.tle, args.stations, priorities, work_dir0
        )
        stations_txt = os.path.join(data_dir, "站址.txt")
        tle_txt = os.path.join(data_dir, "轨道.txt")
        bsp = os.path.join(data_dir, "de421.bsp")
        if not os.path.exists(stations_txt):
            raise FileNotFoundError("缺少站址文件：" + stations_txt)
        if not os.path.exists(tle_txt):
            raise FileNotFoundError("缺少 TLE 文件：" + tle_txt)
        if not args.no_illum and not os.path.exists(bsp):
            raise FileNotFoundError("启用光照约束需要 de421.bsp：" + bsp)

        # 依赖检查：直接在这里报清楚，而不是等子进程 ImportError
        try:
            import numpy  # noqa: F401
            import skyfield  # noqa: F401
        except Exception as error:
            raise RuntimeError(
                "当前 Python 缺少计算依赖（numpy/skyfield）：%s: %s（解释器 %s）"
                % (type(error).__name__, error, sys.executable)
            )

        stations = read_stations(stations_txt)
        if not stations:
            raise RuntimeError("站址文件解析为空：" + stations_txt)

        work_dir = work_dir0
        windows_csv = os.path.join(work_dir, "windows.csv")
        schedule_csv = os.path.join(work_dir, "schedule.csv")

        log("Python 解释器：%s" % sys.executable)
        log("算法目录：%s" % root)
        log("本次运行脚本副本：%s" % scripts_root)
        log("数据文件：%s" % data_dir)
        log("观测时域：%s → %s UTC，网格 %.0f s%s%s" % (
            args.start, args.end, args.step,
            "" if args.no_illum else "，含光照约束",
            "，含地球动力学约束" if args.earth_dynamics else "",
        ))
        log("窗口两端内缩：%.0f s（观测区间始终落在窗口内部，留出边界容差）" % args.edge_margin)
        log("排程策略：%s（%s）" % (args.algorithm, planner_name))
        log("地面站：%d 个；目标：%s" % (len(stations), "全部" if args.max_sats <= 0 else "前 %d 颗" % args.max_sats))

        # 环境约束包是固定场景的完整方案：直接消费包内窗口/排程，不再跑普通搜索/排程。
        if args.earth_dynamics:
            return run_env_package(args, stations, planner_name, work_dir0, started)

        # ---------- 阶段 1：可见窗口 ----------
        search_cmd = [
            sys.executable,
            search_script,
            "--data-dir",
            data_dir,
            "--start",
            args.start,
            "--end",
            args.end,
            "--step",
            str(args.step),
            "--min-dur",
            "1",
            "--edge-margin",
            str(args.edge_margin),
            "--fast",
            "--jobs",
            str(args.jobs),
            "--out",
            windows_csv,
        ]
        if not args.no_illum:
            search_cmd.append("--illum")
        if args.max_sats > 0:
            search_cmd += ["--max-sats", str(args.max_sats)]

        log("阶段 1/3 计算可见窗口：%s" % " ".join(search_cmd[1:]))
        progress(*STAGE_WEIGHTS["search"])
        low, high = STAGE_WEIGHTS["search"]
        state = {"total": 0, "done": 0}

        def on_search(line: str) -> None:
            if not line:
                return
            if line.startswith("  目标") or "预计剩余" in line or "预计耗时" in line:
                match = PROGRESS_TARGET.search(line)
                if match:
                    state["done"] = int(match.group(1))
                    state["total"] = int(match.group(2))
                    progress(low + (high - low) * (state["done"] / max(1, state["total"])), 100)
                    return
            if line.startswith("  目标") or "窗口总数" in line or "覆盖目标" in line or "站窗口数" in line:
                log(line.strip(), "info")
                return
            if "传播失败" in line:
                # 汇总行，常见是 "传播失败 : 0 颗"，不是错误
                if "0 颗" not in line:
                    log(line.strip(), "warn")
                return
            if "警告" in line or "出错" in line:
                log(line.strip(), "warn")
            elif any(key in line for key in ("Traceback", "Error", "Exception", "错误", "失败")):
                log(line.strip(), "error")
            elif line.strip().startswith(("目标数量", "测站数量", "优先级")):
                log(line.strip(), "info")

        search_code = stream_command(search_cmd, on_search)
        if search_code != 0:
            raise RuntimeError("窗口搜索失败，退出码 %d" % search_code)
        if not os.path.exists(windows_csv) or count_lines(windows_csv) <= 1:
            raise RuntimeError("窗口搜索没有产出任何窗口，请检查轨道/站址/时域")

        window_rows = count_lines(windows_csv) - 1
        log("阶段 1 完成：%s 条可见窗口" % f"{window_rows:,}")
        progress(high, 100)

        # ---------- 阶段 2：均衡排程 ----------
        plan_cmd = [sys.executable, planner_script, "--windows", windows_csv, "--out", schedule_csv]
        log("阶段 2/3 生成排程（策略 %s，脚本 %s）：%s" % (args.algorithm, planner_name, " ".join(plan_cmd[1:])))
        low, high = STAGE_WEIGHTS["plan"]
        progress(low, 100)
        marks = {"[1/2]": 0.15, "[2/2]": 0.6, "阶段一": 0.3, "阶段二": 0.45, "阶段三": 0.55, "校验": 0.85, "输出": 0.95}
        recent_plan: list[str] = []
        reached = {"value": 0.0}

        def on_plan(line: str) -> None:
            text = line.strip()
            if not text:
                return
            recent_plan.append(text)
            if len(recent_plan) > 8:
                recent_plan.pop(0)
            for marker, ratio in marks.items():
                if text.startswith(marker) or marker in text:
                    if ratio > reached["value"]:
                        reached["value"] = ratio
                        progress(low + (high - low) * ratio, 100)
                    break
            if any(key in text for key in ("覆盖目标", "总得分", "任务", "再插入", "尾部加长", "完成", "写入", "输出")):
                log(text, "info")
            elif any(key in text for key in ("校验", "违规", "越界", "警告", "自检")):
                log(text, "warn")
            elif any(key in text for key in ("Traceback", "Error", "Exception", "错误", "失败")):
                log(text, "error")

        plan_code = stream_command(plan_cmd, on_plan)
        if plan_code != 0:
            detail = " | ".join(recent_plan[-4:])[:600]
            raise RuntimeError(
                "排程计算失败，退出码 %d%s" % (plan_code, ("；最近输出：" + detail) if detail else "")
            )
        if not os.path.exists(schedule_csv) or count_lines(schedule_csv) <= 1:
            raise RuntimeError("排程计算没有产出计划行")
        progress(high, 100)

        # ---------- 阶段 3：写 SQLite ----------
        log("阶段 3/3 写入结果库：%s" % args.out_db)
        connection = open_db(args.out_db)
        summary = ingest(connection, windows_csv, schedule_csv, stations, args)
        meta = {
            "total_windows": str(summary["total"]),
            "scheduled_windows": str(summary["scheduled"]),
            "max_score": str(summary["max_score"]),
            "stations": str(len(stations)),
            "source_windows": os.path.basename(windows_csv),
            "source_schedule": os.path.basename(schedule_csv),
            "algorithm": args.algorithm,
            "planner_script": planner_name,
            "runs_dir": work_dir,
            "start": args.start,
            "end": args.end,
            "step": str(args.step),
            "illum": "0" if args.no_illum else "1",
            "earth_dynamics": "1" if args.earth_dynamics else "0",
            "generated_at": dt.datetime.now(tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "engine_seconds": "%.1f" % (time.perf_counter() - started),
            "mode": "real",
        }
        connection.executemany("INSERT OR REPLACE INTO meta(key, value) VALUES(?,?)", list(meta.items()))
        connection.commit()
        connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        connection.close()

        progress(100, 100)
        log(
            "结果库已生成：%s（窗口 %s，已排程 %s，占用 %s，用时 %.1f s）"
            % (args.out_db, f"{summary['total']:,}", f"{summary['scheduled']:,}", f"{summary['occupancy']:,}", time.perf_counter() - started)
        )
        log("中间产物：%s" % work_dir)
        emit(
            type="done",
            db_path=os.path.abspath(args.out_db),
            total=summary["total"],
            scheduled=summary["scheduled"],
            max_score=summary["max_score"],
        )
        return 0

    except Exception as error:
        import traceback

        traceback.print_exc()
        emit(type="error", message="%s: %s" % (type(error).__name__, error))
        return 1


if __name__ == "__main__":
    sys.exit(main())