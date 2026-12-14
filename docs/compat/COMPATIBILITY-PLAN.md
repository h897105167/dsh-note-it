# 插件兼容性测试完整方案

- 来源：Codex `plan` 模式（2026-12-11），由执行侧补全为可执行文档
- 对象：`dsh-note-it@0.1.0` × 已装 DSH 插件
- 原则：隔离环境、假模型、脚本断言、先查硬冲突再验行为

## 1. 风险模型

| 接缝 | 冲突 | 降级 | 崩溃 | 观察信号 |
| --- | --- | --- | --- | --- |
| `agent/pre-step`（5 个监听者） | 消息重复注入、便签前缀加两次、项目 payload 被覆盖 | 只首步注入变成每步、顺序改变导致前缀丢失 | 抛异常导致轮次不结束 | 请求报文中的 payload 数、前缀计数、轮次完成 |
| `system-prompt/assemble`（2 个） | 一方整段覆盖另一方 | 技能目录/工具清单缺失 | 组装抛错 | 系统提示词长度与段落来源 |
| 技能目录/门控 | 同名技能互相遮蔽、全选误关 | 目录刷新滞后 | 技能加载失败 | 技能列表、`skill` 工具结果 |
| 工具注册 | `project_note` 同名覆盖 | 工具表抖动 | 工具 schema 缺失 | 请求 `tools[]` |
| HTTP 路由 | 同路径注册，后者覆盖 | 前缀误接 | 启动失败 | 22 条路由响应、启动日志 |
| 客户端插槽/页签 | 同 key 注册 | 面板顺序错乱、入口消失 | 客户端白屏 | DOM、console `already registered` |
| 后台会话/压缩 | 压缩摘要吞掉记忆、后台会话被压缩介入 | 压缩后首轮不注入 | 压缩卡死、会话中断 | 压缩前后 payload、轮次状态 |
| 存储/设置 | `dataDir` 或 `.plame` 共用 | 版本冲突、设置串写 | 文件损坏 | 目录差异、409 路径 |

判定：**通过** = 全部断言过；**有条件通过** = 主流程可用但某插件只部分激活；**阻塞** = 对照插件未激活或启动失败；**未验证** = 路径未真正发生（如压缩未提交）。

## 2. 优先级矩阵

**P0（必须）**

- 单装基线：本插件独立运行，建立 payload/前缀/工具基线。
- `flash-presets`：`pre-step`、`turn-stopping`、`agent/created` 三重共享。
- `compaction-weave`：`pre-step` + `session/event` + 工具注入，最可能改写历史。
- `deep-ptc-mode`：`system-prompt/assemble` + `pre-step` + `tools/change` + 技能。
- `rewind`：`agent/created` + `pre-step`。
- `better-sidebar`：`sidebar.right.pane.tab` + `session/event`。
- 日常 desktop 全量：13 插件冒烟。

**P1**

- web 全量：`free-search`、`dshmarket`、`baton-host`、`mobile`、`tauri-notification`、`session-manager`、`dsh-context`、`computer-use-win`、`superpower`。
- 手动 `/compact`（basic 与 weave 各一次）。
- 两个会话并发写同一项目目标（409）。

**P2**

- 原生 Tauri 窗口/通知桥、插件热载、安装/卸载过程、真实模型下的压缩质量。

静态判定：路由重名、工具重名、插槽名、注入服务。运行时判定：启动、请求报文、DOM、console、状态文件。

## 3. 环境构建

1. 复制 `pmtest` profile 为 `pmcompat`，保留本插件 insert，`dataDir` 指向 `D:/plame-qa/compat/data`。
2. 待测插件以 junction 放进 `pmcompat/node_modules`；只在 `dsh.profile.bundles` 中列出本次组合，避免残留。
3. 同一 `DSH_HOME`、不同 `--port`，每轮先停旧实例；只按 `--profile pmcompat --port 3101` 精确杀进程。
4. 每轮清空 `memories.json / ledger.json / isolation.json`，固定工作区 W1，每轮新建会话。
5. 浏览器用独立 user-data-dir；CDP 端口固定 9446；改端口时同步改 `BASE_URL`。
6. 禁止触碰日常实例 3080；禁止真实模型；禁止在用户 profile 写配置。

## 4. 用例写法

统一结构：`setup → 操作 → 断言 → 失败归类`。

- **前缀**：创建 policy=prefix 便签 → 发一条消息 → 断言最后一条用户消息含正文且计数=1 → 第二轮再断言一次。
- **项目记忆**：`/note-it/project {action:open}` 开启复盘 → 断言 `<memory_payload>` 存在、目标正文出现、payload 消息数不超过基线。
- **工具**：断言请求 `tools[]` 含 `project_note`；对照插件追加工具时不丢失。
- **系统提示词**：断言非空；记录长度与来源段，和基线比只增不减（允许其他插件新增段落）。
- **UI**：侧栏 `panelRow` 含“记忆” → 点击 → `.pm-root` 存在 → console 无插槽冲突。
- **压缩**：发 `/compact` → 等 18s → 再发一条消息 → 断言压缩后轮次完成、payload 存在、前缀存在；若摘要被拒，标“未验证”而不是通过。
- **并发写**：两个会话同时对同一目标 `project_note`，断言一个成功、一个 409。

## 5. 假模型配合

- 普通轮次返回固定 `QA_OK`；项目复盘请求返回评审 JSON；`currentGoal` 从 payload 中提取目标。
- 压缩摘要请求会被 weave 校验；当前假模型只返回 12 字符，必然 `SUMMARY_STRUCTURE_INVALID`，因此 weave 压缩只能验证“未崩溃 + 记忆仍注入”，不能验证“压缩已提交”。
- 要验证真实压缩，需让假模型按 weave 的摘要结构返回长文本，或改用真实模型跑一次。

## 6. 结果与报告

必填：插件版本、宿主版本、组合、加载顺序、每例预期/实测、失败归类、证据路径、复测项。证据保留请求 JSON、系统提示词、DOM 文本、截图、console、启动日志。

## 7. 时间顺序

0–1h 环境与基线；1–3h P0 两两组合；3–4h 压缩与并发；4–5h 全量与 UI；5–6h 复核与报告。先跑单装和全量，可以最早发现启动级冲突。

## 8. 方案自身风险

- 正则扫描会漏掉动态注册；以运行时请求与 DOM 为准。
- 插件“加载了”不等于“激活了”；用工具表、系统提示词长度、面板入口做激活标记。
- Tauri-only 插件在 CLI 下只能验证加载，不能验证原生桥。
- 假模型无法覆盖摘要质量与真实工具调用；相关项必须标注“未验证”。
