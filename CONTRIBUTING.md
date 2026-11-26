# 贡献指南 · Contributing

> 完整的上手步骤、AI 助手提交流程、常见问题都在 [README 第 12 节](README.md#12-团队协作新同学先读这节)。
> 本文件只放**规范**部分，方便提交前对照。

## 1. 分支命名

| 类型 | 命名 | 例子 |
| --- | --- | --- |
| 新功能 | <code>feat/&lt;名字&gt;-&lt;功能&gt;</code> | <code>feat/lisi-gantt-filter</code> |
| 修 bug | <code>fix/&lt;名字&gt;-&lt;问题&gt;</code> | <code>fix/wangwu-scroll-jump</code> |
| 文档 | <code>docs/&lt;主题&gt;</code> | <code>docs/api-contract</code> |
| 重构/杂务 | <code>refactor/</code>、<code>chore/</code> | <code>chore/upgrade-deps</code> |

<code>main</code> 只读，所有人通过 PR 合并。

## 2. 提交信息（Conventional Commits）

~~~text
<type>(<可选范围>): <一句话说明>
~~~

| type | 用途 |
| --- | --- |
| feat | 新功能 |
| fix | 修缺陷 |
| docs | 只改文档 |
| refactor | 不改功能的代码调整 |
| perf | 性能优化 |
| chore | 构建、依赖、配置 |
| test | 测试相关 |

示例：<code>feat(results): 结果表格增加按卫星编号筛选</code>

## 3. 提交前自查清单

- [ ] <code>pnpm check</code> 通过（TypeScript 类型检查）
- [ ] 改了 Rust 代码：<code>cargo check --manifest-path src-tauri/Cargo.toml</code> 通过
- [ ] <code>git status</code> 里没有 <code>node_modules</code>、<code>dist</code>、<code>src-tauri/target</code>、日志、临时文件
- [ ] 没有提交任何密钥、token、账号密码、<code>.env</code>
- [ ] 没有提交 <code>sidecar/**/windows_*.csv</code>（40 MB+ 的算法生成物）
- [ ] 改动范围与 PR 标题一致，没有夹带无关修改

## 4. 代码风格

- 前端：函数组件 + Hooks；状态进 Zustand 单一 Store，组件不做跨层状态传递
- 类型：<code>src/types/index.ts</code> 是唯一契约来源，前后端字段以它为准
- 样式：TailwindCSS v4 + <code>src/styles/app.css</code> 里的设计变量，不写内联色值
- Rust：<code>snake_case</code> 命令名，<code>invoke</code> 的参数用结构体接收
- Sidecar：stdout 只输出 JSON 行（见 <code>sidecar/README.md</code> 的协议表），调试信息走 stderr

## 5. 合并规则

- 一个 PR 只做一件事，标题与分支类型一致
- 至少一名管理员 review；有冲突先本地 rebase 解决，不要用 <code>--force</code> 推到 main
- 合并方式统一 squash merge，保持 main 历史线性

