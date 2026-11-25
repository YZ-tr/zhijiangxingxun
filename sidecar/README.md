# Python Sidecar 协议

Rust 后端（`src-tauri/src/calc.rs`）用系统 Python 启动 `planner_worker.py`，读它的 **stdout**（一行一个 JSON），
再通过 Tauri Event 推给前端。stderr 只用于调试，不参与协议。

## 事件契约

| stdout 行 | Rust 转发 | 前端消费 |
| --- | --- | --- |
| `{"type":"progress","current":3,"total":24,"phase":"覆盖阶段（稀缺优先）"}` | `calc-progress` | 底部状态栏进度条 |
| `{"type":"log","level":"info","message":"..."}` | `calc-log` | 日志面板 |
| `{"type":"result","windows":342,"score":8241.6,"out":"...csv"}` | `calc-finished` | 任务转为「已保存」+ 告警中心 |
| `{"type":"error","message":"..."}` | `calc-error` | 状态栏「已失败」+ 告警 |

## 参数

```
planner_worker.py --total 24 --window-count 12000 --station-count 10 \
                  --min-elev 10 --dwell 120 --out schedule.csv \
                  [--windows windows_xxx.csv] [--engine <final-codes 算法目录>]
```

## 接真实算法

第一阶段是标准库模拟实现（不依赖 numpy / skyfield），目的是先跑通链路。
把 `--engine` 指向 `final/final-codes/观测任务分配与计分程序` 且提供 `--windows` 时，
worker 会调用 `optimize_schedule.py` 并把它的控制台输出转成上面的协议。

真实算法的窗口表来自 `卫星可见窗口搜索程序/search_all_stars.py`（需要 skyfield + de421.bsp）：

```
python search_all_stars.py --data-dir <数据目录> \
  --start "2026-08-01 00:00:00" --end "2026-08-07 00:00:00" \
  --step 20 --fast --out windows.csv
```
