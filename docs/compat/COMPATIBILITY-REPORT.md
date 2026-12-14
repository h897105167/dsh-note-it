# dsh-note-it 插件兼容性测试报告

- 被测版本：`dsh-note-it@0.1.0`（工作树，含未提交改动）
- 宿主：DSH `0.2.3-alpha.4`（`D:\DSH Tauri`，Windows）
- 测试日期：2026-12-11
- 方案来源：Codex `plan` 模式独立设计，见 `codex-compat-plan-20261211.txt`
- 独立复核：Codex `review` 两轮；首轮指出 Weave 证据边界、支持边界与补测项，次轮指出 Superpower/Tauri 标签与记录计数问题，均已按证据修订。
- 结论：**在已实际激活的插件范围内，核心兼容断言全部通过；1 个组合被上游版本问题阻塞；压缩提交、技能门控、加载顺序与并发写仍需补验。**

## 一、结论摘要

| 结论 | 内容 |
| --- | --- |
| 硬冲突 | 静态可提取项无路由/工具/存储冲突；插槽只做了名称级扫描，运行时仅在已执行组合中未见注册冲突。 |
| 核心行为 | 13 个插件同时加载时，便签前缀、项目记忆、`project_note` 工具、记忆面板全部正常。 |
| UI | 记忆面板与插件、插件市场、自动化任务、上下文洞察、免费搜索等入口共存，`.pm-root` 正常渲染，console 无插槽注册冲突。 |
| 压缩 | `compaction-basic` 的真实压缩已提交，压缩后记忆与便签前缀仍在；`compaction-weave` 因假模型摘要不合规未能提交，标记为**未验证**。 |
| 阻塞项 | `dsh-better-sidebar@0.33.0` 在当前 DSH core 上无法导入（`./surface` 导出缺失），与本插件无关。 |
| 有条件项 | `dsh-flash-presets` 的 profile 补丁读取失败（`dsh-app-boot` 解析不到），核心预设已加载，但 `fl-bash` 未启用。 |

## 二、环境与方法

- 隔离实例：`DSH_HOME=D:\plame-qa\home`，profile `pmcompat`，端口 `3101`；日常实例（3080）全程未触碰，原 QA 实例（3099）已停止。
- 假模型：`127.0.0.1:9345`，SSE 脚本化回复，记录每次请求到 `D:\plame-qa\logs\requests`。
- 浏览器：独立 headless Chrome，CDP `9446`。
- 数据隔离：插件 `dataDir=D:/plame-qa/compat/data`；工作区固定 `D:\plame-qa\ws\W1`，每轮清空插件状态并新建会话。
- 对照组：同样流程只装本插件（`baseline8`），作为所有断言的基线。
- 每个组合执行 8–13 条断言（早期 8 条，补了面板与压缩后为 10–13 条）：便签前缀只加一次、项目记忆 `<memory_payload>` 存在且不重复、`project_note` 仍在工具表、系统提示词非空、记忆面板入口存在并能打开、console 无插槽冲突、第二轮仍注入。共产生 30 次运行记录，报告归并为 20 行代表结果（含 1 条基线、1 个阻塞项）；重复基线与参数调试的失败重跑不单列。
- 静态扫描：对 24 个已装包入口做只读正则提取，见 `surfaces.md`；共享接缝见 `conflicts.md`。

## 三、静态冲突矩阵

扫描到 23 个对照插件，其中 11 个与本插件共享至少一个接缝：

- `session/event`：7 个监听者（本插件、baton-host、flash-presets、mobile、tauri-notification、better-sidebar、compaction-weave）
- `agent/pre-step`：5 个（本插件、flash-presets、compaction-weave、deep-ptc-mode、rewind）
- `agent/created`：3 个（本插件、flash-presets、rewind）
- `agent/turn-stopping`：2 个（本插件、flash-presets）
- `system-prompt/assemble`：2 个（本插件、deep-ptc-mode）
- `tools/change`：2 个（本插件、deep-ptc-mode）
- 客户端 `main` / `sidebar.panellist` / `sidebar.right.pane.tab`：free-search、dshmarket、better-sidebar、deep-ptc-mode 也注册
- 共享注入服务：`skills` / `systemPrompt`（与 deep-ptc-mode）、`tools`（与 computer-use-win、free-search、compaction-weave）、`webServer`（与 baton-host、free-search、dshmarket、deep-ptc-mode 等）

硬冲突扫描结果：

- 路由：无重叠，`/note-it/*` 独占。
- 工具：`project_note` 无同名。
- 存储：独立 `dataDir` 与 `<workspace>/.plame`，未发现共用。
- 全部 24 个包之间也没有同路径路由注册。

## 四、运行时结果

| 组合 | 版本 | 结果 | 断言 | 备注 |
| --- | --- | --- | --- | --- |
| 仅本插件（基线） | 0.1.0 | 通过 | 10/10 | 基线：1 条 payload/首步，前缀 1 次 |
| dsh-flash-presets | 0.4.0 | 有条件通过 | 10/10 | `app-boot` 解析失败，`fl-bash` 未启用；核心预设加载 |
| dsh-compaction-weave | 0.8.0 | 通过（基础） | 8/8 | 非压缩路径正常 |
| dsh-deep-ptc-mode | 2.7.3 | 通过 | 8/8 | 请求工具表出现 `virtual_dsh`，确认激活 |
| dsh-rewind-plugin | 0.26.0 | 通过 | 8/8 | 回滚插件加载无异常 |
| dsh-free-search | 1.0.7 | 通过 | 8/8 | 系统提示词 8895 字符，双方片段共存 |
| dshmarket | 1.87.1 | 通过 | 8/8 | 面板入口共存 |
| dsh-session-manager | 0.7.13 | 通过 | 8/8 | 会话列表正常 |
| dsh-baton-host | 0.6.23 | 通过 | 8/8 | `session/event` 无异常 |
| dsh-mobile | 0.9.15 | 通过 | 8/8 | 移动入口正常 |
| dsh-context | 0.90.1 | 通过 | 10/10 | 新增“上下文洞察”入口，面板正常 |
| dsh-computer-use-win | 0.6.9 | 通过 | 10/10 | 系统提示词 11356 字符 |
| @wenaixi/dsh-superpower | 8.1.4 | 仅加载通过 | 10/10 | 无可观察行为标记，行为未验证 |
| dsh-tauri-ui | 1.0.0 | Web 断言通过 | 10/10 | CLI 下加载；原生 Tauri 桥未验证 |
| free-search + dshmarket | — | 通过 | 10/10 | 面板列表 6 项，console 0 冲突 |
| desktop 子集（5 插件） | — | 通过 | 8/8 | 含 compaction-weave/deep-ptc/rewind/session-manager/tauri-notification |
| 日常全量（13 插件） | — | Web 断言通过 | 11/11 | 面板渲染，系统提示词 13468 字符；原生 Tauri 桥未验证；**不含** flash-presets、better-sidebar |
| compaction-basic 手动压缩 | 宿主内置 | 通过 | 13/13 | 真实压缩提交；压缩后 payload=1、前缀保留 |
| compaction-weave 手动压缩 | 0.8.0 | 未验证（仅记忆断言 13/13） | 13/13 | 摘要被 `SUMMARY_STRUCTURE_INVALID` 拒绝，未提交；会话未崩，记忆仍注入 |
| dsh-better-sidebar | 0.33.0 | 阻塞 | — | `ERR_PACKAGE_PATH_NOT_EXPORTED: ./surface`，插件未激活；不在全量集内 |

日常全量组合为：`dsh-baton-host, dsh-compaction-weave, dsh-computer-use-win, dsh-context, dsh-deep-ptc-mode, dsh-free-search, dsh-rewind-plugin, dsh-session-manager, dsh-tauri-ui, dsh-tauri-notification, dshmarket, dsh-mobile, @wenaixi/dsh-superpower`。加载顺序固定为 profile bundle 声明顺序，本插件 insert 位于最后；未做反向顺序对照。

全量成员版本：baton-host 0.6.23、compaction-weave 0.8.0、computer-use-win 0.6.9、dsh-context 0.90.1、deep-ptc-mode 2.7.3、free-search 1.0.7、rewind 0.26.0、session-manager 0.7.13、tauri-ui 1.0.0、tauri-notification 1.0.0、dshmarket 1.87.1、mobile 0.9.15、superpower 8.1.4。

### 支持边界

- 本报告证明的是“可加载并激活的组合”内行为不变；不能据此声明对 `dsh-better-sidebar` 或完整 `dsh-flash-presets` 已兼容。
- `dsh-tauri-ui`、`dsh-tauri-notification` 只验证了 Web 进程内加载，原生 Tauri 桥不在覆盖范围。
- `@wenaixi/dsh-superpower` 没有可观察的行为标记，只有“bundle 成功加载”这一条证据。

## 五、关键观察

1. **便签前缀稳定**：所有可测组合、两轮对话、以及已提交压缩（compaction-basic）前后，`COMPAT_PREFIX_BODY_9931` 都只出现 1 次；没有出现双前缀或丢失。
2. **项目记忆稳定**：首步 1 条 `<memory_payload>`，第二步历史累计 2 条，与基线一致；13 插件全量时仍为 1/2。
3. **工具表稳定**：所有取得请求工具表的组合中，`project_note` 都存在；deep-ptc 追加 `virtual_dsh` 但未挤掉它。
4. **UI 共存**：全量组合侧栏为“插件 / 插件市场 / 自动化任务 / 上下文洞察 / 免费搜索 / 记忆 / 更多”，记忆面板正常渲染，且面板的“系统提示词”页能同时列出 `dsh-context`、`free-search`、`plan`、`team` 等来源的段。
5. **无 console 插槽冲突**：所有证据目录中 `already registered / is not declared / duplicate` 命中数为 0。
6. **压缩路径**：`compaction-basic` 提交后历史被重写，下一轮仍重新注入项目记忆并重新加前缀；`compaction-weave` 的摘要校验拒绝了假模型的 12 字符回复，因此不能据此判定真实压缩后的表现。

## 六、问题与边界

- **better-sidebar 阻塞是上游版本问题**：`@deepseek-ai/dsh-session` 在 0.2.3-alpha.4 中没有 `./surface` 导出，`dsh-better-sidebar@0.33.0` 导入即失败。需要在更高版本 core 或匹配版本插件上复测它的右侧页签接管。
- **flash-presets 只加载了核心预设**：`@deepseek-ai/dsh-app-boot` 在 profile 解析不到，`fl-bash` 主动关闭；它对本插件没有造成行为变化，但“完整预设 + 本插件”仍未验证。
- **Tauri 原生能力未验证**：`dsh-tauri-ui`、`dsh-tauri-notification` 在 CLI Web 模式下能加载，原生窗口/通知桥未实际触发。
- **技能门控未验证**：QA home 没有可发现的技能目录，测试技能未出现在请求中；`system-prompt` 的技能目录与 deep-ptc 的技能管理只做了静态接缝判断。
- **加载顺序未反转**：所有组合固定按 profile bundle 顺序加载；`agent/pre-step` 是 5 个监听者，反向顺序可能改变消息改写结果，需要补测。
- **并发写未测**：两个会话同时对同一 `.plame` 目标执行 `project_note` 的 409 版本冲突路径未执行。
- **后台生成会话 + 压缩未测**：本插件的后台便签生成会创建会话，压缩插件是否会介入该会话未验证。

## 七、复现

```powershell
# 1. 启动假模型（若未运行）
node D:\plame-qa\tools\fake-llm.mjs

# 2. 运行一个组合（自动建 profile、启停实例、执行断言）
pwsh -NoProfile -File D:\plame-qa\compat\run-combo.ps1 `
  -Plugins 'dsh-free-search,dshmarket' -Tag ui-mix2

# 3. 手动压缩场景
$env:COMPACT='1'
pwsh -NoProfile -File D:\plame-qa\compat\run-combo.ps1 `
  -Plugins 'dsh-compaction-weave' -Tag weave-compact2
```

产物位置：

- 运行记录：`D:\plame-qa\compat\record-<tag>.json`
- 请求/系统提示词/面板/console：`D:\plame-qa\compat\evidence\<tag>\`
- 截图：`D:\plame-qa\evidence\compat\<tag>\panel.png`
- 静态扫描与矩阵：`docs/compat/surfaces.md`、`docs/compat/conflicts.md`

## 八、发版前必须补测

1. **Weave × Deep PTC × Rewind，正反两种加载顺序**：覆盖真实压缩提交、工具续步、回滚后的消息与前缀计数。这是当前共享 `agent/pre-step` 最密集、且未做顺序对照的一组。
2. **Weave 压缩提交**：用合规摘要夹具或真实模型跑一次 `/compact`，确认压缩提交后项目记忆仍按轮注入、前缀仍只加一次。
3. **技能门控**：在可发现技能目录下验证 deep-ptc-mode 与 flash-presets 并存时，技能目录和实际允拒是否一致。
4. **后台生成会话 + 压缩**：让复盘/便签生成会话在压缩插件存在时跑完，确认不被压缩介入、队列只完成一次。
5. **并发写**：先让两个会话并发新增两条便签，确认两条都保留；再对同一条记录做同版本竞写，经 HTTP 接口断言一成一 409。这是两条独立断言，不能混为一项。

## 九、建议

1. 把 `run-combo.ps1` 收敛成仓库内 `scripts/compat-smoke.ps1`，以 13 插件全量组合作为回归入口，输出脱敏后的记录。
2. 在 CI 外单独保留一条“真实模型压缩”用例，不放进日常快跑。
3. 升级 DSH core 或降级 better-sidebar 后，补测右侧页签接管；当前版本不具备验证条件。
4. 反向加载顺序作为一次性专项，不必每次回归都跑。
5. 报告中保留每个组合的激活标记（工具表差异、系统提示词长度、面板入口），避免把“加载了”误写成“兼容了”。
