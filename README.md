# 卫星观测窗口规划工具 · Satellite Observation Planner

Tauri v2 + React 19 + TypeScript + Vite + TailwindCSS v4 + Zustand 的桌面端工程。

> **新同学先读 [第 9 节 · 团队协作](#9-团队协作新同学先读这节)** —— 环境准备、分支规则，以及怎么让 AI 助手把你的改动安全提交上来。

- **第一阶段**：单窗口 Docking 布局骨架（顶栏 / 左栏 / 主视图 / 右栏 / 状态栏）+ Python Sidecar 管道。
- **第二阶段**：海量窗口的分页架构（60 万条不进内存）+ 无限滚动列表 + Rust → 前端的进度事件链路。

## 1. 技术栈

| 层 | 选型 |
| --- | --- |
| 桌面容器 | Tauri v2（Rust 1.97 / WebView2） |
| 前端 | React 19 + TypeScript 6 + Vite 8 |
| 样式 | TailwindCSS v4（@theme 设计变量，深色专业工程风） |
| 状态 | Zustand 5（单一全局 Store，只存分页切片） |
| 大数据量 | @tanstack/react-virtual（虚拟滚动 + 触底加载）+ ECharts 6（占用热力 / 仰角曲线） |
| 计算后端 | Rust 指令 + Tauri Event（第三阶段接 Python Sidecar 真实算法） |

## 2. 目录

```
src/
├─ types/index.ts              # WindowData / WindowFilters / OccupancyCell / 任务与运行时模型
├─ mocks/windowApi.ts          # mockFetchWindows（分页）+ mockFetchOccupancy（聚合），500 ms 延时
├─ store/useStore.ts           # Zustand：windowsList / totalWindowsCount / isLoadingWindows / windowFilters
├─ hooks/
│  ├─ useWindowFeed.ts         # 分页驱动器：过滤重载、触底翻页、过期响应丢弃
│  ├─ useCalcProgress.ts       # listen('calc-progress') -> Store
│  └─ usePlannerBridge.ts      # 启动时探测 Tauri / Python 环境
├─ components/
│  ├─ TopBar.tsx               # 顶栏：开始规划 -> invoke('start_mock_calculation')
│  ├─ LeftSidebar.tsx          # 数据源 + 高级约束入口
│  ├─ ScenePane.tsx            # 3D 场景占位（按需单目标轨道）
│  ├─ GanttPane.tsx            # 站 × 1 h 占用热力（只吃聚合结果）
│  ├─ ResultsPanel.tsx         # 过滤栏 + 统计栏 + 表格 + 页脚
│  ├─ ResultTable.tsx          # 虚拟滚动 + 触底加载
│  ├─ WindowDetailDrawer.tsx   # 仰角曲线 / 得分构成
│  ├─ ConstraintDrawer.tsx     # 高级约束
│  ├─ LogPanel.tsx             # 日志 & 告警
│  └─ StatusBar.tsx            # 计算中: current / total + 告警 + 日志开关
├─ lib/backend.ts              # invoke / listen 封装 + 导出（浏览器直开时用本地模拟兜底）
└─ styles/app.css              # 设计变量 + 组件层

src-tauri/src/calc.rs          # start_mock_calculation / start_planning / cancel_planning / export_result
src-tauri/src/sidecar.rs       # Python 解释器与 Sidecar 脚本定位
sidecar/planner_worker.py      # Sidecar 协议实现（第三阶段接真实算法）
```

## 3. 分页架构（第二阶段核心）

总数据量按 600,000 条设计，**前端永远只持有已加载的分页切片**：

| Store 字段 | 含义 |
| --- | --- |
| windowsList | 已加载到内存的窗口，只用于追加渲染（初始 0，每页 +100） |
| totalWindowsCount | 后端返回的总记录数（未过滤时 600,000） |
| isLoadingWindows | 是否有下一页在途 |
| windowFilters | 生效中的过滤条件（minScore / onlyScheduled），由数据源执行 |

动作：appendWindows / setTotalCount / setFilters / resetWindows（另有 setLoadingWindows、setWindowError 两个内部辅助）。

统计栏口径：

```
当前显示: windowsList.length 条 / 总计: totalWindowsCount 条
```

加载流程：

1. 挂载或过滤条件变化 -> useWindowFeed 作废在途请求（自增 token）-> resetWindows() -> 拉第 0 页；
2. 表格滚动到距底部 240 px 以内 -> onLoadMore -> 拉下一页（pageSize = 100）；
3. 响应回来先比对 token，过期响应直接丢弃，避免快速切筛选时把旧页拼进新列表；
4. windowsList.length >= totalWindowsCount 时停止翻页，页脚显示「已加载全部」。

## 4. Mock 数据接口

```ts
mockFetchWindows(page: number, pageSize: number, filters: WindowFilters)
  : Promise<{ data: WindowData[]; total: number }>   // 固定 500 ms 延时

mockFetchOccupancy(stations: string[], horizonHours: number)
  : Promise<OccupancyCell[]>                          // 站 × 1 h 聚合，同样 500 ms
```

生成是确定性的（mulberry32 + 行号种子）：同一页、同一过滤条件永远返回同一批行；
列表按得分降序分页，开始时间在 48 h 内散开，方便肉眼核对分页是否真的在往后翻。
过滤条件会同时影响返回行与 total（例如 minScore = 80 时 total 降到 200,000），
对应真实后端的 WHERE + COUNT(*)。

接真实后端时只替换这两个函数（改为 invoke('fetch_windows', ...)），Store 与组件不用动。
甘特图同理：60 万条窗口不可能全部下发，它只吃服务端聚合后的「站 × 小时」占用。

## 5. Tauri 通信

| 命令 | 作用 |
| --- | --- |
| start_mock_calculation | 需求 2·任务 3：tauri::async_runtime::spawn + tokio 每 100 ms 一次，循环 100 次 |
| cancel_planning | 置取消位并 kill Sidecar，Mock 循环下一次 tick 退出 |
| start_planning | 第三阶段预留：启动 Python Sidecar |
| probe_environment | 返回 Python / 脚本路径 / 平台，写进状态栏 |
| export_result | 把已加载的切片写成 CSV，返回路径 |

事件契约：

```
calc-progress  { current: number, total: number }
```

前端 useCalcProgress() 在 App 挂载时 listen 一次，回调写入 Store：

```
setCalcProgress(current, total)  -> 计算中: 45 / 100、阶段文案、耗时
current >= total                -> finishCalc()（任务转为已保存 + 完成日志与告警）
```

浏览器直开（无 Tauri IPC）时，backend.ts 用同样的 100 步 × 100 ms 定时器本地模拟，
所以界面、状态栏、日志在纯前端也能完整验证。

## 6. 验收对照

第二阶段：

- [x] types/index.ts 定义 WindowData / WindowFilters（字段与需求一致）
- [x] Store 只保留 windowsList / totalWindowsCount / isLoadingWindows / windowFilters 与四个指定动作
- [x] 右侧列表 @tanstack/react-virtual 虚拟滚动 + 触底加载，pageSize = 100
- [x] mockFetchWindows 模拟 600,000 条、500 ms 延时、按页确定性生成
- [x] 统计栏动态显示「当前显示: N 条 / 总计: M 条」
- [x] 开始规划 -> invoke('start_mock_calculation')，Rust 100 次 × 100 ms emit calc-progress
- [x] useCalcProgress 监听事件并实时渲染「计算中: 45 / 100」进度条
- [x] Rust 单测：事件载荷序列化、Sidecar 协议行解析、端到端 Sidecar 调用

第一阶段（保持）：五大区块 100vh 布局、预设/权重下拉、数据源导入、高级约束抽屉、
3D 场景占位（按需单目标轨道）、甘特占用热力、详情抽屉、日志/告警面板。

## 7. 运行

```bash
pnpm install
pnpm tauri dev      # 桌面端（Rust + WebView2，走真实的 IPC / 事件）
pnpm dev            # 只跑前端：http://localhost:1420（本地模拟进度兜底）
pnpm build          # tsc + vite build
cargo test --manifest-path src-tauri/Cargo.toml
```

> src-tauri/.cargo/config.toml 指向 rsproxy 镜像（国内直连 index.crates.io 会卡住）；
> 能直连时删掉该文件即可，Cargo.lock 里记录的仍是标准源。

## 8. 第三阶段建议

1. 把 mockFetchWindows / mockFetchOccupancy 换成 invoke('fetch_windows' / 'fetch_occupancy')，签名不变；
2. Rust 侧接 SQLite（窗口表 60 万行，建 (score DESC, start_time) 索引与 (station, hour) 聚合表），
   分页用 keyset 分页（WHERE (score, id) < (?, ?)）而不是 OFFSET/LIMIT；
3. start_mock_calculation 换成 start_real_calculation：拉起 Python Sidecar，解析它的 JSON 行，
   继续用 calc-progress 推进度，前端无需改动；
4. Cesium 场景改为接收单目标 orbit，选中窗口时按需加载。

## 9. 团队协作（新同学先读这节）

仓库：<https://github.com/YZ-tr/zhijiangxingxun>　　类型：**私有仓库**（需要被邀请才能 clone）

### 9.1 一次性环境准备（约 20 分钟）

| 需要 | 说明 |
| --- | --- |
| Git for Windows | <https://git-scm.com/download/win> |
| GitHub CLI（<code>gh</code>） | <https://cli.github.com/>　用来登录、开 PR，AI 助手也靠它干活 |
| Node.js 20/22 LTS + pnpm | 装完 Node 后：<code>corepack enable</code>，或 <code>npm i -g pnpm</code> |
| Rust（rustup） | <https://rustup.rs/>　选 <code>stable-x86_64-pc-windows-msvc</code> |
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

### 9.2 三条铁律

1. **main 只读**：谁都不直接往 main 推，更不许 <code>push --force</code>。
2. **一人一分支**：<code>feat/&lt;你的名字&gt;-&lt;做什么&gt;</code>，例：<code>feat/lisi-gantt-filter</code>。
3. **走 PR 合并**：PR 里至少能跑通 <code>pnpm check</code>（类型检查），管理员 review 后合并。

### 9.3 用 AI 助手提交改动（推荐方式，不用背命令）

把下面**整段**复制给你的 AI 编程工具（Claude Code / Cursor / Codex / DSH / Copilot Agent 都可以），
把两个尖括号占位替换成你自己的内容，然后发送：

~~~text
仓库：https://github.com/YZ-tr/zhijiangxingxun（我当前的目录就是这个仓库）
我是该仓库的协作者。本次任务：<一句话说清你要改什么，比如「给结果表格加一个按卫星编号的筛选」>

请严格按下面的流程执行：
1. git switch main && git pull --ff-only
2. 新建分支：git switch -c feat/<简短英文描述>，例如 feat/sat-id-filter
3. 只改本次任务相关的文件；绝对不要动 node_modules/、dist/、src-tauri/target/、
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

### 9.4 AI 也禁止做的四件事

- 不许 <code>git push --force</code> 到 main 或别人的分支
- 不许提交 <code>node_modules</code> / <code>dist</code> / <code>src-tauri/target</code> / <code>.env</code> / 任何 token、账号密码
- 不许提交 <code>sidecar/**/windows_*.csv</code>（40 MB+ 的算法生成物，需要时重新算）
- 不许为了让检查变绿去改测试、删断言、注释掉 <code>pnpm check</code>

### 9.5 不用 AI 的等价命令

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

### 9.6 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| <code>fatal: 需要指定 user.email</code> / <code>Author identity unknown</code> | 没配身份，回到 9.1 的第 2 步 |
| <code>remote: Permission denied</code> / <code>403</code> | 登录的不是被邀请的账号；<code>gh auth login</code> 换成自己账号，或确认邀请已接受 |
| <code>! [rejected] ... (fetch first)</code> | 远端有新提交，先 <code>git pull --rebase</code> 再 push |
| 邀请链接 7 天后失效 | 管理员 <code>Settings → Collaborators</code> 重发 |
| <code>pnpm install</code> 报 <code>ERR_PNPM_OUTDATED_LOCKFILE</code> | 不要删 lockfile，先 <code>pnpm install --frozen-lockfile</code> 看提示，再问管理员 |
| commit 里混进了 43 MB 的 CSV | 已被 .gitignore 排除；若已提交：<code>git rm --cached &lt;文件&gt;</code> 后重新提交，历史已污染则找管理员 |
| <code>cargo</code> 下载依赖卡住 | <code>src-tauri/.cargo/config.toml</code> 已指向 rsproxy 国内镜像，保持别删 |
