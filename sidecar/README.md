# Python 引擎（Sidecar）

`main_engine.py` 负责「真实计算 + 落库 + 推进度」，不读取任何现成 CSV。

## 协议（每行一个 JSON，UTF-8）

| 行 | 说明 |
| --- | --- |
| `{"type":"progress","current":3,"total":100}` | 进度（阶段加权到 0–100） |
| `{"type":"log","level":"info","message":"…"}` | 日志 |
| `{"type":"done","db_path":"…","total":200582,"scheduled":3793,"max_score":5.0}` | 完成 |
| `{"type":"error","message":"…"}` | 失败（缺依赖/缺数据/算法退出非 0） |

## 参数

```
main_engine.py --out_db <结果库>
    [--start "2026-08-01 00:00:00"] [--end "2026-08-03 00:00:00"]
    [--step 60] [--max-sats 0] [--jobs 0] [--no-illum]
    [--tle <轨道.txt>] [--stations <站址.txt>] \
    [--high-priority <高优先级目标.txt>] [--mid-priority <中优先级目标.txt>] \
    [--low-priority <低优先级目标.txt>] [--input_dir <算法目录>]
```

## 它调用什么

```
search_all_stars.py --data-dir <data> --start ... --end ... --step 60 \
    --min-dur 1 --edge-margin 0 --fast --jobs N --out <run>/windows.csv [--illum] [--max-sats N]
均衡.py --windows <run>/windows.csv --out <run>/schedule.csv
```

## 优先级清单

三份文件都是「逗号/空格分隔的编目号」，算法按文件名读取：

| 文件 | 等级 | 分值 |
| --- | --- | --- |
| 高优先级目标.txt | high | 5 |
| 中优先级目标.txt | mid | 3 |
| 低优先级目标.txt | low | 2 |

`--high-priority/--mid-priority/--low-priority` 给的是导入路径，引擎会先复制成上面三个文件名再交给算法；没给的等级沿用随包清单。

## 依赖

`numpy 2.5.5 · skyfield 1.55 · sgp4 · jplephem`，装在
`final/final-codes/.venv`（Python 3.14.7）。Rust 会自动找到它，也可用 `PLANNER_PYTHON` 覆盖。