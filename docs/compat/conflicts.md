# 插件宿主接缝静态冲突矩阵

对象：`dsh-note-it@0.1.0`，对照本轮扫描到的 23 个已装插件。扫描只读入口文件，未执行插件。

## 与本插件共享接缝的插件

| 插件 | 版本 | 共享事件 | 共享插槽 | 共享注入/服务 | 路由交集 | 工具交集 |
| --- | --- | --- | --- | --- | --- | --- |
| dsh-baton-host | 0.6.23 | `session/event` | — | `agentDefaultModel`<br>`agents`<br>`webServer` | — | — |
| dsh-computer-use-win | 0.6.9 | — | — | `agents`<br>`tools`<br>`webServer` | — | — |
| dsh-flash-presets | 0.4.0 | `agent/created`<br>`agent/pre-step`<br>`agent/turn-stopping`<br>`session/event` | — | `webServer` | — | — |
| dsh-free-search | 1.0.7 | — | `main`<br>`sidebar.panellist`<br>`sidebar.right.pane.tab` | `systemPrompt`<br>`tools`<br>`webServer` | — | — |
| dsh-mobile | 0.9.15 | `session/event` | — | — | — | — |
| dsh-tauri-notification | 1.0.0 | `session/event` | — | — | — | — |
| dshmarket | 1.87.1 | — | `main`<br>`sidebar.panellist` | `webServer` | — | — |
| dsh-better-sidebar | 0.33.0 | `session/event` | `sidebar.right.pane.tab` | — | — | — |
| dsh-compaction-weave | 0.8.0 | `agent/pre-step`<br>`session/event` | — | `tools` | — | — |
| dsh-deep-ptc-mode | 2.7.3 | `agent/pre-step`<br>`system-prompt/assemble`<br>`tools/change` | `sidebar.right.pane.tab` | `skills`<br>`systemPrompt`<br>`webServer` | — | — |
| dsh-rewind-plugin | 0.26.0 | `agent/created`<br>`agent/pre-step` | — | `workingDirectory` | — | — |

## 事件热点

| 事件 | 同时监听的插件数 | 涉及插件 |
| --- | --- | --- |
| `session/event` | 7 | dsh-note-it、dsh-baton-host、dsh-flash-presets、dsh-mobile、dsh-tauri-notification、dsh-better-sidebar、dsh-compaction-weave |
| `agent/pre-step` | 5 | dsh-note-it、dsh-flash-presets、dsh-compaction-weave、dsh-deep-ptc-mode、dsh-rewind-plugin |
| `agent/created` | 3 | dsh-note-it、dsh-flash-presets、dsh-rewind-plugin |
| `agent/turn-stopping` | 2 | dsh-note-it、dsh-flash-presets |
| `system-prompt/assemble` | 2 | dsh-note-it、dsh-deep-ptc-mode |
| `tools/change` | 2 | dsh-note-it、dsh-deep-ptc-mode |

## 硬冲突结论

- 路由：无路径重叠，`/note-it/*` 为独占前缀。
- 工具：`project_note` 与已装插件无同名工具。
- 插槽：存在同名插槽名，但插槽 key 还需看运行时注册 id。
- 存储：本插件使用独立 `dataDir` 与 `<workspace>/.plame`，未发现与其他插件共用目录声明。

## 全部插件路由重名（横向参考）

无。

> 注：客户端插槽只提取到插槽名（如 `main`、`sidebar.panellist`），注册时使用的 key 由各插件自己的字符串决定，运行时用 DOM 与 console 冲突检测补足。
