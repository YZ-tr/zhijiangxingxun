# 卫星观测窗口规划工具 · UI_example

「卫星观测窗口规划工具」任务规划工作台的 React + Vite + TypeScript 实现，像素级对齐设计稿 `design/satellite-window-planner/index.html`（1440×900，逐像素差异 0.0%）。

## 运行

```bash
npm install
npm run dev
```

开发地址：http://127.0.0.1:5173/

生产构建：`npm run build`，输出在 `dist/`。

## 结构

```
src/
├─ App.tsx                    # 四区布局与共享状态
├─ main.tsx                   # 入口，引入设计变量与全局样式
├─ data/planner.ts            # 10 个地面站占用条、8 条观测窗口、3 个候选方案
├─ components/
│  ├─ TopBar.tsx              # 产品名 / 可编辑任务名 / UTC 时间范围 / 三个操作
│  ├─ ParamsPanel.tsx         # 四个可折叠分组、上传虚线框、预设下拉
│  ├─ ScenePane.tsx           # CesiumJS 场景占位与图层开关
│  ├─ GanttPane.tsx           # 地面站资源占用甘特图
│  ├─ ResultsPanel.tsx        # 统计、过滤、窗口表、详情抽屉、方案对比
│  ├─ StatusBar.tsx           # 进度、收敛占位、数据告警、日志入口
│  └─ IconSprite.tsx          # 全部线性 SVG 图标
└─ styles/
   ├─ tokens.css              # 设计变量（颜色 / 字号 / 间距 / 圆角）
   └─ app.css                 # 布局与组件样式，直接沿用设计稿
```

## 与设计稿的差异

- 无视觉差异；字体走系统字体栈，跨机器渲染可能与设计截图有亚像素级差别。
- 交接说明里安装了 `react-router-dom`，但本设计只有 `/` 一屏，暂未挂路由。
- 下拉预设、窗口选中、方案单选、时间范围、过滤输入为受控交互，设计稿中为静态展示。
