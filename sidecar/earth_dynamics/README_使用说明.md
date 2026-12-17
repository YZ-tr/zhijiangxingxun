# 观测排程环境改造 · 交付包使用说明

## 1. 这是什么

在 M4 原排程器（`plan_schedule.py` **一行未改**）的基础上，只替换"窗口表"：
给可见窗口加上四层环境约束，再把过滤后的窗口交给原排程器。

| 层 | 做什么 |
| --- | --- |
| 1 | EOP（IERS finals2000A）+ 固体潮（IERS 2010 二、三阶）精化 10 个站坐标，重算全部窗口边界 |
| 2 | 轨道不确定度 σ_along → 窗口两端时间保护带；删除终点仰角 ≥78° 的峰切上升段 |
| 3 | 地面天气掩膜（ARCO-ERA5 再分析，逐小时 0.25°）：云量 / 低云 / 降水 / 结露 |
| 4 | 月球杂光掩膜（de421.bsp 自算）：目标—月球夹角 <25°、月高 >0°、照度 >0.4 |

结果对比（同一套排程器、同一份输入）：

| 指标 | 标准方案 `方案_ds.json` | 本方案 `方案_env.json` |
| --- | ---: | ---: |
| 观测条数 | 11,845 | **9,203** |
| 覆盖目标 | 5,190 | **4,233** |
| base_score | 39,783.77 | **31,220.76** |
| 预计错误率 | 1.18% | **1.12%** |
| 权重 | 1.0 | **1.0** |
| 预计最终分 | 39,582.5 | **31,062.0** |

base 下降 21.5% 是**预期结果**：原方案有 44% 的窗口时长落在 tcc≥0.6 的云里、25% 落在月球 25° 内，
这些观测在实况中大概率拿不到数据，但官方评分模型不建模天气/月光，仍按满分计入。
技术细节、公式、数据来源、全部数字见 `env\改造说明.md`。

## 2. 目录结构

```
观测排程环境改造\
├─ README_使用说明.md          ← 本文件
├─ search_windows.py           原窗口程序（未改，供 envlib 复用其函数/类）
├─ plan_schedule.py            原排程器（未改，被 run_env 原样调用）
├─ 轨道.txt / 站址.txt / de421.bsp / 高·中·低优先级目标.txt
├─ 算法_deepseek改\
│   ├─ windows_safe_min1.csv   基线窗口表（--env off 时直接用）
│   ├─ 方案_ds.json            标准方案（对照用）
│   └─ schedule_ds.csv         标准方案排程表（对照用）
└─ env\
    ├─ run_env.py              ★ 统一入口
    ├─ report_stats.py         汇总所有报告数字
    ├─ validate_masks.py       独立复核月球/天气切分
    ├─ 改造说明.md             ★ 技术说明（公式、来源、逐层数字）
    ├─ envlib\                 实现：core / searcher_env / margin / weather / arco / moon / masks / cut
    ├─ 方案_env.json           ★ 新方案（提交用，格式同 方案_ds.json）
    ├─ schedule_env.csv        新方案排程表（window_start_utc 已还原为原窗口起点）
    ├─ windows_env_min1.csv    四层过滤后的窗口表
    ├─ windows_tide_min1.csv   第 1 层重算的原始窗口表
    ├─ station_refined.csv     10 站逐小时精化坐标（潮汐 + EOP）
    ├─ margin_table.csv        每颗星每扇窗口的 σ_along / σ_t / 保护带
    ├─ moon_mask.csv           被月球砍掉的时段
    ├─ weather_hourly.csv      10 站逐小时天气（ARCO-ERA5）
    ├─ weather_window.csv      每扇窗口的云量中位数与天气砍除量
    ├─ weather_source.json     天气来源、格点、交叉核对
    ├─ env_report.json / env_summary.json  机器可读汇总
    ├─ data\                   finals2000A.all、eopc04.txt、arco_values.json（天气缓存）
    └─ vendor\                 numcodecs 轮子（重下 ARCO 天气时才需要）
```

## 3. 环境要求

* Windows，Python 3.10+（推荐直接用赛题 sidecar 的 `python\python.exe`，3.14.7）。
* 必需：`numpy`、`skyfield`。
* 可选：`numcodecs` —— **只在"重新下载 ARCO 天气"时需要**；包里已带 `weather_hourly.csv` 和
  `data\arco_values.json`，正常复现不会触发下载。
* 不需要联网：EOP、天气、星历都在包里。

## 4. 怎么用

在包根目录（`观测排程环境改造\`）下执行：

### A. 只看结果
直接看 `env\方案_env.json`（9,203 条）和 `env\改造说明.md`。

### B. 复现全流程（推荐）

```bat
python env\run_env.py --env on --eop on --tide on --margin on --weather on --moon on --jobs 16
```

约 4 分钟（16 进程）：重算窗口 ~95 s + 余量 ~50 s + 掩膜求交 ~60 s + 排程 ~14 s。
天气走 `data\arco_values.json` 缓存，不会重新下载。

### C. 验证"全关与现状逐字节一致"

```bat
python env\run_env.py --env off
```

约 50 秒，输出 `env\方案_env.json` 应与 `算法_deepseek改\方案_ds.json` **逐字节相同**
（11,845 条、base 39,783.767）。

### D. 只重算某一层

```bat
:: 只做窗口+余量，不跑排程
python env\run_env.py --env on --eop on --tide on --margin on --skip-plan

:: 复用已算好的窗口表/余量表，只重做掩膜与排程（快，约 2 分钟）
python env\run_env.py --env on --eop on --tide on --margin on --weather on --moon on ^
    --reuse-windows env\windows_tide_min1.csv --reuse-margin env\margin_table.csv
```

### E. 复核

```bat
python env\report_stats.py      :: 汇总本文所有数字 → env\env_summary.json
python env\validate_masks.py    :: 独立复核 8 条月球切分 + 8 条天气切分（skyfield 原生路径）
```

## 5. 命令行开关（默认全关）

| 开关 | 默认 | 说明 |
| --- | --- | --- |
| `--env on\|off` | off | 总开关；off 时直接复制基线窗口表，行为与现状一致 |
| `--eop on\|off` | off | 接 IERS EOP 实测（finals2000A，缺失时 C04）；off 时用 skyfield 内置近似 |
| `--tide on\|off` | off | 固体潮（IERS 2010 二、三阶） |
| `--margin on\|off` | off | 轨道不确定度 → 时间保护带 |
| `--margin-sigma` | 2 | 余量系数 k |
| `--margin-cap` | 15 | 余量上限（秒） |
| `--peak-cut-drop on\|off` | on | 删除终点仰角 ≥78° 的峰切上升段 |
| `--weather on\|off` | off | 天气掩膜（默认源 ARCO-ERA5） |
| `--weather-source arco\|openmeteo` | arco | 天气源 |
| `--weather-file` | — | 复用已有 weather_hourly.csv |
| `--tcc-max / --lcc-max / --precip-max` | 0.60 / 0.60 / 0.0 | 云量/降水判据 |
| `--moon on\|off` | off | 月球杂光掩膜 |
| `--moon-sep / --moon-illum / --moon-alt` | 25 / 0.4 / 0 | 夹角（°）/ 照度 / 月高（°） |
| `--jobs` | 16 | 重算窗口的进程数 |

## 6. 数据来源（都已落盘，可离线复现）

* **EOP**：`env\data\finals2000A.all`（IERS finals2000A，1973-01-02 → 2026-11-05，观测期全为 I 类实测）；
  缺失时自动退回 `eopc04.txt`（IERS EOP 20 C04）。
* **天气**：ARCO-ERA5 公开桶 `gs://gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3`，
  6 变量 × 168 小时 = 1008 个分块；抽出的 10 站值缓存在 `data\arco_values.json`。
  与 Open-Meteo 的 ERA5 交叉核对：tcc 最大差 0.005、阈值翻转 5/1680。
* **月球/太阳**：`de421.bsp`，几何全部自算。
* **TLE/站址**：`轨道.txt`、`站址.txt`（赛题原件）。

## 7. 已知局限（重要，别当成 bug）

1. **σ_along、云量映射、25°/0.4/0° 阈值都是未标定的工程假设**，用的是题目默认值，
   只用公开 SGP4/TLE 精度量级做过量级对齐，没有用实测成功率拟合。
2. **微量降水**：ERA5 的 tp 有 0.01 mm 量化，按题目 `tp>0 → 不可用` 的严格口径，
   0.01~0.05 mm/h 的微量降水也会整小时判不可用。要忽略这一档用 `--precip-max 0.05`，
   可多约 550 条、base 多约 1,625 分（详见 `改造说明.md` 7.6）。
3. **"可用但降权"没有落成分数权重**：评分口径固定、排程器不改，0.25≤tcc<0.6 只能按"可用"处理并记录。
4. **官方错误率模型不含天气/月光**：本文的 1.12% 只统计"窗口是否对得上"，
   天气/月光导致的实况失败不在这个模型里。
5. 窗口边界在**擦地平/85° 峰顶**对站坐标敏感（切向几何），个别端点可差到几十秒；
   常规边界 <1 s。

## 8. 常见问题

* **报 `ModuleNotFoundError: skyfield`**：装 `pip install numpy skyfield`，或用赛题 sidecar 的 python。
* **报 `ModuleNotFoundError: numcodecs`**：只有重新下载 ARCO 天气才会用到。把 `env\vendor` 里的
  `numcodecs-0.17.1-cp314-cp314-win_amd64.whl` 解压进 site-packages 即可；或直接复用 `--weather-file`。
* **跑得慢**：`--jobs` 按核数调；窗口重算是最重的一步（10,000 颗 × 10 站 × 10 s 网格）。
* **路径**：包内全部用相对路径，整个文件夹随便挪，只要保持 `env\` 与同级输入文件的相对位置。
* **不要改**：`windows_safe_min1.csv`、`schedule_ds.csv`、`方案_ds.json` 是基线对照，改了 `--env off` 就复现不了。
