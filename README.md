# 卫星观测窗口规划工具 · Satellite Observation Planner

Tauri v2 + React 19 + TypeScript + Vite + TailwindCSS v4 + Zustand 的桌面端工程。

| 阶段 | 内容 |
| --- | --- |
| 第一阶段 | 单窗口 Docking 布局（顶栏 / 左栏 / 主视图 / 右栏 / 状态栏） |
| 第二阶段 | 60 万条量级的分页架构 + 虚拟滚动 + Rust → 前端进度事件 |
| 第三阶段 | 接入真实 Python 算法：**TLE + 站址 → 可见窗口 → 均衡排程 → SQLite → Rust 只读分页** |
| 第四阶段 | 任务中心（Launchpad）+ 任务配置持久化（app_data/tasks/*.json）+ 返回/重命名/计算中确认 |
| 第五阶段 | CesiumJS 离线 3D 场景 + ECharts 资源甘特图 + 选中窗口的三方联动 |

> **新同学先读 [第 12 节 · 团队协作](#12-团队协作新同学先读这节)** —— 环境准备、分支规则，以及怎么让 AI 助手把你的改动安全提交上来。
> 打包/发布相关的实现细节见 [docs/运行时打包说明.md](docs/运行时打包说明.md)。
> 重写 Python 算法（窗口搜索 / 均衡排程）前先读 [docs/算法接口.md](docs/算法接口.md) —— 输入输出 CSV、CLI、SQLite 结构、硬约束与自测清单都在里面。
> 最新安装包在 [Releases](https://github.com/YZ-tr/zhijiangxingxun/releases/latest)：下载 `Satellite Observation Planner_<版本>_x64-setup.exe`，当前用户安装、无需管理员；包未签名，首次运行点「更多信息 → 仍要运行」。

## 1. 数据流（现在是真的在算）

```
轨道.txt (TLE)  ┐
站址.txt        ├─▶ search_all_stars.py  (Skyfield 传播 + 仰角/黑夜/受照)
优先级目标.txt  ┘        │  逐行 stdout 进度
                        ▼
                   windows.csv（可见窗口）
                        │
                        ▼
                   均衡.py（optimize_schedule + improve_schedule）
                        │  覆盖优先 + 余量刷分
                        ▼
                   schedule.csv（已排程观测）
                        │
                        ▼
              main_engine.py 写入 results.db（SQLite + WAL）
                        │  {"type":"done","db_path":...}
                        ▼
  Rust: start_real_calculation 逐行读 stdout → calc-progress/calc-done
  Rust: get_windows_paginated  → SQLite LIMIT/OFFSET（每页 100）
  前端: 虚拟滚动 + 触底加载，60 万条不进 IPC
```

## 2. 计算环境（已配好，无需手动找路径）

`pypi.org` 在本机被 DNS 拦截，所以用清华镜像装着：

```
D:\北航中法学习资料\伐谋杯\开运联合\final\final-codes\.venv
  └─ Scripts\python.exe   Python 3.14.7
     numpy 2.5.5 · skyfield 1.55 · sgp4 2.27 · jplephem 2.24 · certifi
```

Rust 端 **自动按绝对路径** 解析解释器（`src-tauri/src/sidecar.rs::engine_python`）：

1. 环境变量 `PLANNER_PYTHON`（想换解释器只改这个）
2. `<仓库>/final/final-codes/.venv/Scripts/python.exe`（已存在）
3. `<app>/sidecar/
├─ satellite_track.py             # 单星星下点轨迹（按需，Skyfield）.venv/Scripts/python.exe`（可选）
4. 系统 `py -3 / python / python3`（缺依赖时引擎会明确报错）

判定标准是 `python -c "import numpy, skyfield"` 成功，失败会顺延到下一个候选。

> **安装版（v0.1.0-beta.1 起）不走上面这套路径。** 安装包自带便携 Python 运行时
> （`sidecar/python`，约 78 MB），`sidecar.rs` 会优先命中
> `<安装目录>/sidecar/python/python.exe`；第 2 条里的 `final-codes/.venv`
> 是编译期绝对路径，只对开发机有效。详见 [docs/运行时打包说明.md](docs/运行时打包说明.md)。

## 3. Python 引擎

`sidecar/main_engine.py` 现在**强制真实计算**，不再读取任何现成 CSV：

```bash
python main_engine.py --out_db results.db \
    --start "2026-08-01 00:00:00" --end "2026-08-03 00:00:00" \
    [--step 60] [--max-sats 0] [--jobs 0] [--no-illum] \
    [--tle 导入的TLE] [--stations 导入的站址] \
    [--high-priority 高优先级.txt] [--mid-priority 中优先级.txt] [--low-priority 低优先级.txt] \
    [--input_dir 算法目录]
```

| 阶段 | 动作 | 进度区间 |
| --- | --- | --- |
| 1/3 | `search_all_stars.py` 算可见窗口（`--fast --illum`） | 2 → 60% |
| 2/3 | `均衡.py` 生成排程（内部再调 optimize + improve） | 60 → 88% |
| 3/3 | 写 `windows / occupancy / stations / meta` | 88 → 100% |

- 缺 TLE / 站址 / 算法脚本 / numpy / skyfield 时直接 `{"type":"error"}` 退出，不降级；
- 导入的 TLE / 站址会先复制进 `runs/<时间戳>/data/` 再交给算法，不动原始目录；
- 中间产物（windows.csv / schedule.csv）保留在 `runs/<时间戳>/`，便于复核；
- 写库用 WAL，Rust 可并发只读。

stdout 协议：`progress {current,total}` / `log {level,message}` / `done {db_path,total,scheduled,max_score}` / `error {message}`。

## 4. Rust 端

| 命令 | 作用 |
| --- | --- |
| start_real_calculation | 用上面的 venv python 拉起引擎（`creation_flags(0x08000000)` 隐藏控制台），逐行转发事件 |
| get_windows_paginated | SQLite `COUNT(*)` + `ORDER BY score DESC, id LIMIT ? OFFSET ?` |
| get_occupancy / get_stations / get_db_info | 聚合表、站址表、meta |
| save_task_config / get_all_tasks / delete_task | 任务配置读写：app_data/tasks/<id>.json（id 只允许字母/数字/-/_，防路径穿越）；删除任务时顺带删掉它的结果库 |
| set_active_db | 切换当前活动结果库（app_data/results/<task_id>.db）；传空表示没有结果库 |
| get_gantt_data | 按任务取已排程窗口（station / start_time / duration / score）供甘特图 |
| get_satellite_trajectory | 单颗卫星星下点轨迹：跑一次 satellite_track.py（Skyfield），返回经纬高数组 |
| read_text_file / export_result / cancel_planning | 导入读取、导出、取消 |

依赖 `rusqlite 0.43 (bundled)`；连接只读 + `busy_timeout 5s`。

## 5. 前端

- 左栏拖入 TLE / 站址 → 拿到真实绝对路径（Tauri 原生拖拽）→ 随「开始规划」传给引擎；
- 左栏「优先级目标」可分别上传 **高 / 中 / 低** 三份清单（编目号逗号分隔，高 5 分 / 中 3 分 / 低 2 分）。点击选择时内容会落盘到 `%APPDATA%/com.kaiyun.satobs.planner/priority/`并拿到真实路径，拖拽则直接使用原路径；未上传的等级沿用随包清单；
- **观测时域可改**：「高级约束」抽屉顶部有「观测时域（UTC）」——开始时间输入框 + 2/3/6/7 天快捷按钮 + 自定义 1–720 h，结束时间实时回显；顶栏的日期/时长也可以点开这个抽屉。默认 6 天（2026-08-01 → 08-07）；
- 「高级约束」抽屉新增**计算规模**：时间网格（s）、目标上限（颗，0=全部）、光照约束开关；
- 窗口表 / 计划表不再支持导入（由算法现场生成，拖 CSV 会提示）；
- 列表、甘特图、详情、导出全部读结果库；`calc-done` 后自动刷新站址与分页；
- 浏览器预览（无 Tauri）用 `src/lib/preview.ts` 兜底，仅用于看界面。

## 6. 任务生命周期（Launchpad）

- 启动进入 **任务中心**：顶部「新建观测任务」+ 历史任务卡片（状态 / 创建时间 / TLE·站址·优先级 / 上次结果）。
- 卡片点击进入工作区；删除任务有二次确认；右上角可刷新。
- 工作区顶栏：`[← 返回任务列表]`、任务名（点击重命名）、状态标签、可点击的观测时域；
  计算进行中返回会弹「计算仍在进行中」确认，确认后终止计算再返回。
- 任务配置保存为 `app_data/tasks/<task_id>.json`，字段即 `TaskConfig`：
  `id / name / createdAt / updatedAt / status / filePaths（五份输入）/ startUtc / horizonHours / calcOptions / dbPath / totalWindows / scheduledWindows / lastRunAt`。
- 保存时机：工作区内 `currentTask` 任何变化（改名、导入、改时域、改计算规模、状态流转）都会防抖 500 ms 自动写盘；
  开始规划 / 完成 / 失败也会即时落盘。
- 视图切换只用一个布尔 `isInWorkspace`；事件监听（进度、拖拽、环境探测）挂在 App 层，切页面不会丢。

**任务与结果库一一对应**：每个任务的结果写在 `app_data/results/<task_id>.db`（`start_real_calculation` 的 `taskId` 决定路径），
Rust 端只读「当前活动库」，由 `set_active_db` 在进入任务时切换。新建任务会把活动库清空，所以右侧列表、甘特图、3D 场景的地面站、
状态栏的结果库信息全部是空的，直到这个任务自己跑完一次。删除任务会连它的结果库一起删。

> 兼容性：本次改动之前创建的任务，其结果都写在旧的共享 `results.db` 里；这些任务现在打开会是空的，重新跑一次即可生成属于自己的结果库。

## 7. 3D 场景与甘特图（第五阶段）

### CesiumJS（中间上半部分）

- `src/components/CesiumViewer.tsx`，**完全离线**初始化：
  `baseLayer: false` + `terrainProvider: new Cesium.EllipsoidTerrainProvider()`，不请求 Cesium Ion / 在线底图 / 在线地形；
  关闭 animation / timeline / geocoder / baseLayerPicker 等控件，隐藏 credit。
- 图形资源：`vite.config.ts` 在 dev 用中间件把 `node_modules/cesium/Build/Cesium` 挂到 `/cesium`，
  构建结束时复制 `Workers / ThirdParty / Assets / Widgets` 到 `dist/cesium`，并 `define: { CESIUM_BASE_URL: "/cesium" }`。
- 默认只画地球 + 当前任务的地面站（点 + 标签）。
- **按需轨迹**：点选一条窗口后调用 `get_satellite_trajectory(卫星名, 起, 止)`；
  Rust 用 venv 里的 Python 跑 `sidecar/satellite_track.py`（Skyfield 传播该星的 TLE，取 ±45 min 弧段），
  返回经纬高后画：轨道折线 + 采样点、星下点虚线（可选）、地面站到卫星的可见性波束，并 `camera.flyTo` 过去。

### ECharts 甘特图（中间下半部分）

- `src/components/GanttChart.tsx`（`echarts-for-react` + 现有 echarts 模块化注册，custom 系列）。
- 数据来自 `get_gantt_data(task_id)`：只取 `scheduled = 1` 的窗口，按开始时间排序，最多 3 万条。
- Y 轴为地面站，X 轴 UTC 时间；色块颜色随得分；`dataZoom`（inside + slider）都用 `filterMode: "weakFilter"`，
  初始只看 1/4 时间跨度，上万色块也只渲染可视范围；点色块可直接选中该窗口。

### 联动

| 触发 | 结果 |
| --- | --- |
| 右侧列表点选 | `selectedWindow` 更新；甘特图该块变金色 + 画垂直游标线；Cesium 飞到该星并画轨迹与波束 |
| 点甘特图色块 | 同上（并打开详情抽屉） |
| 取消选中 / 切换任务 | 轨迹与高亮一起清空 |

> 说明：无头浏览器（SwiftShader）对 Cesium 的 polyline 支持很差，所以轨道额外用采样点绘制；
> 桌面端 WebView2 下折线正常。

## 8. 实测（本机 Windows / 8 进程并行）

| 配置 | 结果 | 耗时 |
| --- | --- | --- |
| 50 颗 × 24 h × 60 s + 光照 | 296 窗口 / 50 已排程 | ~1.0 s |
| 500 颗 × 24 h × 60 s + 光照 | 3,283 窗口 / 500 已排程 | 1.9 s |
| 10,000 颗 × 48 h × 60 s | 200,582 窗口 / 3,793 已排程 | 44.3 s |
| 10,000 颗 × 48 h × 20 s | 204,494 窗口 / 3,748 已排程 | 60 s |
| **10,000 颗 × 6 天 × 60 s（应用默认）** | **599,158 窗口 / 11,718 已排程** | **174 s** |
| 10,000 颗 × 6 天 × 20 s（官方口径，对照原始 609,765） | 610,997 窗口 / 11,587 已排程 | 181 s |

窗口数随时域线性增长：48 h ≈ 20 万，6 天 ≈ 60 万（与 `final-codes` 的 609,765 条同一量级，差异来自 60 s vs 20 s 网格）。结果库在 `%APPDATA%/com.kaiyun.satobs.planner/results.db`，
分页查询首页 0.1 ms、第 500 页 1.4 ms、带过滤 2.8 ms。

Rust 单测 5 个全绿，其中 `engine_writes_sqlite_that_rust_can_page` 会真跑一次「20 颗 × 6 h」的
窗口搜索 + 排程 + 入库，再断言分页/过滤/站址。

## 9. 跑起来

```bash
pnpm install
pnpm tauri dev      # 桌面端：先进任务中心，新建 / 载入任务后进工作区
pnpm dev            # 浏览器预览（兜底数据）
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml

# 打安装包：必须先准备随包 Python 运行时，否则装出来的引擎没有解释器可用
pwsh -File scripts/prepare-engine-runtime.ps1
pnpm tauri build
```

## 10. 已修的上游问题

`search_all_stars.py` 并行模式在 `summarize_csv` 里引用了未定义的 `lv_name`，
会在结果写完后抛 `NameError`（退出码 1，窗口其实已经算完）。
已在 `sidecar/算法原始代码/` 和 `final/final-codes/` 两份副本里补上局部变量。

## 11. 下一步

1. 用 PyInstaller 把引擎打成无依赖 exe，替换 venv 依赖；
2. 深翻页改 keyset 分页；
3. CesiumJS 场景接单目标轨道；
4. 任务级结果库已落地，可继续做「多任务并行计算队列」。
## 12. 团队协作（新同学先读这节）

仓库：<https://github.com/YZ-tr/zhijiangxingxun>　　类型：**私有仓库**（需要被邀请才能 clone）

### 12.1 一次性环境准备（约 20 分钟）

| 需要 | 说明 |
| --- | --- |
| Git for Windows | <https://git-scm.com/download/win> |
| GitHub CLI（`gh`） | <https://cli.github.com/>　用来登录、开 PR，AI 助手也靠它干活 |
| Node.js 20/22 LTS + pnpm | 装完 Node 后：`corepack enable`，或 `npm i -g pnpm` |
| Rust（rustup）+ VS Build Tools | <https://rustup.rs/>　选 `stable-x86_64-pc-windows-msvc` |
| WebView2 | Win10/11 一般自带；缺的话装 Evergreen Runtime |

~~~bash
# 1) 用你自己的 GitHub 账号登录（浏览器会弹出来，点授权）
gh auth login

# 2) 告诉 Git 你是谁（只在本机生效，不会泄露给别人）
git config --global user.name  "你的名字"
git config --global user.email "你的邮箱"      # 建议用 GitHub 的私有邮箱：设置 → Emails

# 3) 克隆并跑起来
git clone https://github.com/YZ-tr/zhijiangxingxun.git
cd zhijiangxingxun
pnpm install
pnpm tauri dev
~~~

> 拿不到仓库 = 还没被加为协作者。管理员在仓库 <code>Settings → Collaborators → Add people</code> 里
> 填你的**用户名 / 全名 / 邮箱**都行；邮箱邀请有效期 7 天，过期请让管理员重发。

### 12.2 三条铁律

1. **main 只读**：谁都不直接往 main 推，更不许 `push --force`。
2. **一人一分支**：`feat/<你的名字>-<做什么>`，例：`feat/lisi-gantt-filter`。
3. **走 PR 合并**：PR 里至少跑通 `pnpm check`（类型检查），管理员 review 后合并。

### 12.3 用 AI 助手提交改动（推荐方式，不用背命令）

把下面**整段**复制给你的 AI 编程工具（Claude Code / Cursor / Codex / DSH / Copilot Agent 都可以），
把两个尖括号占位替换成你自己的内容，然后发送：

~~~text
仓库：https://github.com/YZ-tr/zhijiangxingxun（我当前的目录就是这个仓库）
我是该仓库的协作者。本次任务：<一句话说清你要改什么，比如「给结果表格加一个按卫星编号的筛选」>

请严格按下面的流程执行：
1. git switch main && git pull --ff-only
2. 新建分支：git switch -c feat/<简短英文描述>，例如 feat/sat-id-filter
3. 只改本次任务相关的文件；绝对不要动 node_modules/、dist/、src-tauri/target/、sidecar/python/、
   sidecar 下的 windows_*.csv（这些已被 .gitignore 排除，硬加进来会撑爆仓库）
4. 改完运行 pnpm check；如果改了 Rust 代码，再运行 cargo check --manifest-path src-tauri/Cargo.toml
5. 运行 git status 和 git diff --stat 自查：确认没有夹带密钥、日志、临时文件、大文件
6. 用 Conventional Commits 格式提交（feat: / fix: / docs: / refactor: / chore: + 中文说明）
7. git push -u origin feat/<简短英文描述>
8. 用 gh pr create --base main --title "<标题>" --body "<改了什么 / 为什么 / 怎么验证>" 开 PR
9. 把 PR 链接发给我

任何一步报错（权限、冲突、编译失败），把完整报错原文贴出来并解释原因，不要跳过或猜测。
~~~

三个高频场景，直接对 AI 说一句话就行：

| 你想做的事 | 对 AI 说的话 |
| --- | --- |
| 提交我改的东西 | 「按仓库协作流程提交我现在的改动，并开 PR」 |
| 同步最新代码 | 「拉一下 main 的最新代码，把我的分支变基上去，冲突你解决」 |
| 冲突了 | 「我的分支和 main 冲突了，逐处解决并告诉我每处怎么取舍」 |

### 12.4 AI 也禁止做的四件事

- 不许 `git push --force` 到 main 或别人的分支
- 不许提交 `node_modules` / `dist` / `src-tauri/target` / `sidecar/python` / `.env` / 任何 token、账号密码
- 不许提交 `sidecar/**/windows_*.csv`（40 MB+ 的算法生成物，需要时重新算）
- 不许为了让检查变绿去改测试、删断言、注释掉 `pnpm check`

### 12.5 不用 AI 的等价命令

~~~bash
git switch main && git pull --ff-only
git switch -c feat/你的名字-任务
# ……改代码……
pnpm check
git add -A
git commit -m "feat: 一句话说明改动"
git push -u origin feat/你的名字-任务
gh pr create --fill        # 用提交信息自动填 PR 标题/正文
~~~

### 12.6 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `fatal: 需要指定 user.email` / `Author identity unknown` | 没配身份，回到 12.1 的第 2 步 |
| `remote: Permission denied` / `403` | 登录的不是被邀请的账号；`gh auth login` 换成自己账号，或确认邀请已接受 |
| `! [rejected] ... (fetch first)` | 远端有新提交，先 `git pull --rebase` 再 push |
| 邀请链接 7 天后失效 | 管理员 `Settings → Collaborators` 重发 |
| `pnpm install` 报 `ERR_PNPM_OUTDATED_LOCKFILE` | 不要删 lockfile，先 `pnpm install --frozen-lockfile` 看提示 |
| 装出来的应用点「开始规划」没反应 | 缺 `sidecar/python` 运行时：跑 `scripts/prepare-engine-runtime.ps1` 重新打包 |