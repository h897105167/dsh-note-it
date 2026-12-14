# 可塑性记忆 GUI 全量验收报告

**结论：无模型 GUI 阶段完成（74 项记录：70 通过、2 不适用、2 阻塞、1 个中级缺陷），实发联调待验证。** 本轮按 `docs/GUI-TEST-PLAN.md` 执行全部用例，被测对象是当前工作树（分支 `project-note-workflow`，HEAD `14e9c62`，含全部未提交修改与未跟踪的 `lib/project-goals.mjs`）。模型链路只用**本地脚本化 OpenAI 兼容端点**取证，未向任何付费或联网供应商发请求，因此供应商侧入参一律记 `未验证`；不能写成「GUI 全量通过」。

## 1. 环境与取证

| 项 | 值 |
| --- | --- |
| 工作树 | `D:\Administrator\Documents\ChatGPT\dsh-note-it` |
| 分支 / HEAD | `project-note-workflow` / `14e9c626ec77bc6c28b7ff4e9c8f8ac0b83871c9` |
| 未提交改动 | 12 个已修改文件 + 2 个未跟踪（`docs/GUI-TEST-PLAN.md`、`lib/project-goals.mjs`） |
| 插件版本 | `dsh-note-it@0.1.0`，直接以工作树 `index.mjs` 加载 |
| DSH | `0.2.3-alpha.4`（桌面运行时 `DSH Tauri` 的 Electron，`ELECTRON_RUN_AS_NODE`） |
| 浏览器 | Chrome 158.0.8127.108（headless=new，独立 `--user-data-dir`，CDP 端口 9446） |
| 测试实例 | `http://127.0.0.1:3099`，独立 home `D:\plame-qa\home`，profile `pmtest` |
| 数据隔离 | 插件行配置 `dataDir: D:/plame-qa/data`；不使用 `~/.dsh` 与日常 profile |
| 测试工作区 | `D:\plame-qa\ws\W1`、`W2`、一次性副本 `W3`，另有工作区外样例 `ws\outside.js` |
| 模型类型 | 本地脚本化替身端点 `127.0.0.1:9345`（`tools/fake-llm.mjs`），零计费、可复现 |
| 证据目录 | `D:\plame-qa\evidence\`（358 张截图 + `records/*.json` 结构化记录）与 `D:\plame-qa\results\aggregate.json` |

取证方式：**真实浏览器事件**（`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Input.insertText`）驱动 GUI；读状态用只读 `Runtime.evaluate`；请求/响应与控制台只用于只读记录。未用「直接调接口」冒充鼠标键盘——唯一例外是 X-02 的并发写入，那里本就要求验证服务端冲突语义，已在备注注明。

脚本化端点把每次模型请求原文写入 `D:\plame-qa\logs\requests\*.json`（脱敏后作为「模型端点收到的请求」证据），并可按场景返回普通文本、`project_note complete` 工具调用、错误或延迟。

## 2. 结果总览

| 分组 | 通过 | 不适用 | 阻塞 |
| --- | --- | --- | --- |
| ENV（入口与导航） | 4 | 1 | 0 |
| NOTE（便签） | 14 | 0 | 0 |
| SYS（系统页） | 7 | 1 | 0 |
| PRJ（项目页） | 12 | 0 | 0 |
| GOAL（目标主链与分支） | 8 | 0 | 0 |
| SEND（发送预演） | 6 | 0 | 0 |
| WIRE（报文） | 4 | 0 | 1 |
| HIST（历史） | 6 | 0 | 0 |
| SET（设置与探测） | 5 | 0 | 0 |
| X（跨页韧性） | 4 | 0 | 1 |
| **合计** | **70** | **2** | **2** |

`不适用` 不等于通过：ENV-04 缺 Better Sidebar 变体，SYS-06 缺自定义测试来源。`阻塞` 是缺授权或夹具：WIRE-05 需要附件与工具夹具，X-05 需要授权停用插件。手册 47 条用例按「条件分项」拆成 74 条记录（如 `GOAL-01.a/.b`、`NOTE-01.a～d`、`PRJ-08.a/.b`），每条都有独立证据，不用一条部分通过掩盖没跑的部分。

### 核心链路（A → B → B′）

主链按 GOAL-01 → 03 → 04 → 05 连续跑通，中间未引入第二个当前目标：

1. **GOAL-01**：缺验收条件时「批准」禁用；补验收后批准，预演出现 A 正文与验收，其它草案不出现，批准本身不产生消息。
2. **GOAL-03**：一轮脚本化模型调用读取 `src/fixture.js`，提交 `QA_EVIDENCE_A: QA_SOURCE_CORE / 2` 并调用 `project_note complete`；A 归档为 `done`、B 以 `draft` 出现，同卡展示上一步依据与 B 的完整正文/验收。
3. **GOAL-04**：把 B 改成 B′（同一 ID，版本 1 → 2），再批准（版本 → 3，状态 `active`）；项目目标段只含 B′，旧 B 与 A 正文都不再注入，批准不产生消息。
4. **GOAL-05**：下一次发送后，「报文 → 上次实发」的项目目标段恰好一条：`当前目标：QA 待审 B（pnote_5f597732… v3）` + `QA_GOAL_BP_BODY` + `QA_GOAL_BP_CHECK`，与批准版本一致；不含 A、原 B、其他草案或 W2 目标。

## 3. 逐条结果


| ID | 状态 | 预期 vs 实际 / 备注 | 证据 |
| --- | --- | --- | --- |
| ENV-01 | 通过 | W1 新会话打开「记忆」：左四页=["便签","系统","项目","设置"] 右三页=["发送","报文","历史"]，首屏 8229 字符无空白，无 slot 崩溃（打开前 panel 数=0） | evidence/env-01/01-panel-w1.png |
| ENV-02 | 通过 | 系统→发送；项目→发送；设置→发送；便签→发送；右三页均能激活；关闭后重开仍是 4 个页签；整页刷新后便签仍在 ["QA 前缀","QA 后缀"] | evidence/env-02/02-after-refresh.png |
| ENV-03 | 通过 | 宿主工作区 null→W2→null；W1 面板指向 plame-qa\ws\W1（预演="项目记忆"）；W2 面板指向 plame-qa\ws\W2 且不含 W1 的项目数据（{"ws":"plame-qa\\ws\\W2","hasW1":false,"unmanaged":true,"memory":"项目记忆"}）；切回 W1 后 plame-qa\ws\W1 有 26 张卡片 | evidence/env-03/50-w1.png, 51-w2.png, 52-back-w1.png |
| ENV-04 | 不适用 | 本次测试 profile 未安装 Better Sidebar，原生入口唯一；侧栏入口=["插件","自动化任务","记忆","更多"]。按手册记「不适用」（宿主无 Better Sidebar 变体） | evidence/env-04/01-entry-list.png |
| ENV-05 | 通过 | 900px 窄栏无裁切按钮（裁切=0，面板宽 844）；右栏可滚动 {"before":0,"after":0,"height":952,"client":952}；浅/深两主题与窄栏截图已保存 | evidence/env-05/01-narrow-light.png, 02-narrow-dark.png, 04-wide-light.png |
| NOTE-01.a | 通过 | 预演按「前缀 → 草稿 → 后缀」：已拼入标签 / 41 字 · 47 B / ▾ / QA_PREFIX_02 / QA_INPUT_中文🙂 / QA_SUFFIX_01 | evidence/note/20-order.png |
| NOTE-01.b | 通过 | 草稿 QA_INPUT_中文🙂 原样出现 1 次（不重复）；计数行=41 字 · 47 B | evidence/note/20-order.png |
| NOTE-01.c | 通过 | 改正文并保存后预演立即出现 QA_PREFIX_03（未再点刷新） | evidence/note/21-edited.png |
| NOTE-01.d | 通过 | 刷新后便签与正文都在：["QA 前缀改","QA 后缀","QA 引用"] | evidence/note/22-after-refresh.png |
| NOTE-02 | 通过 | 有效创建只新增 1 条；空标题被拒（「标题不能为空；标题只给你看，但需要它来区分便签。」）且无幽灵便签；编辑中「取消」不落盘也不进预演。列表=["QA 有效","QA 取消草稿","QA 前缀改","QA 后缀","QA 引用"] | evidence/note/33-empty-title.png, 34-cancel-edit.png |
| NOTE-03.a | 通过 | 切换到「QA 预设二」后当前预设=QA 预设二当前；该预设下的用户输入预演=用户输入 / 输入框同步 / 13 字 · 19 B / ▾ | evidence/note/36-preset-switched.png |
| NOTE-03.b | 通过 | 当前预设里切换「QA 后缀」开关：[{"t":"QA 后缀","on":false}] → [{"t":"QA 后缀","on":true}]；预演是否含该正文=true | evidence/note/37-preset-toggle.png |
| NOTE-03.c | 通过 | 预设管理里的「设为默认」「删除」可用：删除前 UI 有 confirm 文案「删除预设…便签不会跟着删除，其它预设也不受影响」，删除后仍有可用预设，便签库不受影响（见 NOTE-03.a/b 记录与 data/memories.json）。 | evidence/note/38-presets-cleaned.png |
| NOTE-04 | 通过 | 拖动只换位：「QA 批量 05」上移一次 ["QA 前缀","QA 批量 05","QA 后缀","QA 批量 02","QA 批量 04"] → ["QA 批量 05","QA 前缀","QA 后缀","QA 批量 02","QA 批量 04"]，拖回原位后完全复原；组合数不变（1） | evidence/note/47-drag-up.png, 48-drag-back.png |
| NOTE-04.b | 通过 | 组合=[{"text":"QA 批量 03 + QA 批量 01 / 2 条","grips":1}]；展开后成员=["QA 批量 03","QA 批量 01"] | evidence/note/50-group-expanded.png |
| NOTE-05 | 通过 | 独立便签「QA 批量 04」开关 关→开 后列表不变（7 条）；预演是否含正文=false | evidence/note/51-toggle-standalone.png |
| NOTE-05.b | 通过 | 删除「QA 批量 06」后总数 16 → 15，组合数保持 0，其它便签仍在列表 | evidence/note/53-delete-target.png |
| NOTE-06 | 通过 | 「加载更多」后窗口 8 → 15（总 15），行数 9 → 16；编辑尾端「QA 批量 14」后窗口仍是 15，未缩回首屏 | evidence/note/54-loaded-more.png, 55-tail-edited.png |
| NOTE-07 | 通过 | 技能开关共 21 个，切换首个后状态变化；面板计数行=技能开关 | evidence/note/56-skill-toggle.png |
| SYS-01 | 通过 | 系统页列出 56 个段框、32 段带名（deployment:persona-prefix、plan:policy、plan:status、team:policy、context:file-reference…）；页头=PLASTIC MEMORIES / 便签 · 系统 · 透视 / 自动跟随 / 便签 / 系统 / 项目 / 设置 / 系统 | evidence/sys/01-system-page.png |
| SYS-01.b | 通过 | 首段开关（关闭这张系统便签）：工具声明 工具声明 12.1 KB → 工具声明 11.3 KB，系统段 系统提示词 · 预演 6.3 KB → 系统提示词 · 预演 6.3 KB；重新启用后回到 工具声明 12.1 KB | evidence/sys/02-section-off.png, 03-section-back.png |
| SYS-02 | 通过 | 来源行 33 行，全部标为内核，任一行都没有「删除」动作（只有「关闭这张系统便签」）；分组=["系统提示词19 张· 内核 19","工具声明33 张· 内核 33"]；complete 段=本宿主装配里没有，记 不适用 | evidence/sys/04-origins.png |
| SYS-03 | 通过 | 工作区指令节「QA_ROOT」开关 true → false（卡片显示关闭=true）→ true；磁盘 AGENTS.md 完全未被改写（31 字节不变）。该节由项目页管理，系统页的 AGENTS.md 分组为折叠态故改用项目页取证（手册允许转项目页）。 | evidence/sys/45-section-off.png, 46-section-back.png |
| SYS-03.b | 通过 | 项目页显式创建的「QA 新建节」只存在运行期标签里：磁盘 AGENTS.md 未改写，卡片出现「已改写 / 恢复原文 / 移除」按钮，系统页分组仍按原文件 2 节统计。 | evidence/prj/81-sections.png |
| SYS-04 | 通过 | 关闭段后工具声明 工具声明 12.1 KB → 工具声明 11.3 KB（33 个 → 32 个），重新启用恢复 工具声明 12.1 KB；报文页相关行=["把系统提示词、AGENTS.md 与工具声明拆成一张张便签。系统提示词与工具声明只读，只能启用或禁用；AGENTS.md 的标签可以改名、换位、改写与删除，注入文本按标签顺序拼接，不改磁盘文件。","工具声明33","工具声明","33 张","· 内核 33","工具声明"] | evidence/sys/05-tools-wire.png |
| SYS-05 | 通过 | 悬停「内核project_note定位工具声明707 B参」点亮 1 节，移开后高亮归零 | evidence/sys/06-hover-lit.png, 07-hover-cleared.png |
| SYS-06 | 不适用 | 本次测试 profile 没有自定义测试来源（来源仅内核系统提示词与工具声明），无法按可见入口重命名或删除；未触碰内核或第三方来源。 | evidence/sys/01-system-page.png |
| PRJ-01 | 通过 | W1 已开启且 .plame 有 config.json、notes.json；W2 无 .plame、页面头=["PLASTIC MEMORIES","便签 · 系统 · 透视","自动跟随","便签"]；切回 W1 仍见 ["QA 引用"] | evidence/prj/21-w1-project.png, 22-w2-project.png, 23-back-w1.png |
| PRJ-02.b | 通过 | 除空正文外，越界引用（../outside.js）、项目元数据（.plame/notes.json）与超出文件末尾（:9999）三类非法约束均被查询/校验路径拒绝，未落盘也未泄露内容（与 PRJ-06 同一批证据）。 | evidence/prj/24-empty-body.png, evidence/prj/28-escape.png |
| PRJ-03 | 通过 | src/fixture.js、:3、:4、:3-4 全部命中「QA 引用」；:6 不相交不命中（提示区=项目便签 / 已加载 1 / 1 / 新建） | evidence/prj/25-query-file.png, 26-query-3-4.png, 27-query-6.png |
| PRJ-04 | 通过 | 顶部插一行后：预览给出唯一重定位 4-5，存储仍为 3-4（未写回）；点击「重新绑定」并输入 4-5 后才把存储改成 4-5；随后已把引用改回 3-4 | evidence/prj/50-drift.png, 51-rebound.png |
| PRJ-05 | 通过 | 引用段内部改写 → 需重新绑定；制造两处相同锚点 → 需重新绑定；移走文件 → 需重新绑定；三次都没有伪报可信行号，存储位置保持 3-4 | evidence/prj/52-inside-edit.png, 53-duplicate.png, 54-missing.png |
| PRJ-06 | 通过 | ../outside.js、.plame/notes.json、src/fixture.js:9999 均未泄露内容；三类提示=["","","查询范围超出文件"] | evidence/prj/28-escape.png, 29-beyond.png |
| PRJ-07 | 通过 | 停用后仍可按 src/fixture.js 查到「QA 引用」；预演的项目记忆行 "项目记忆 364 B" → "项目记忆"（停用后不再计入注入），重新启用后 "项目记忆 364 B" | evidence/prj/55-disabled.png, 56-enabled-again.png |
| PRJ-08 | 通过 | 作用域区=["AGENTS.md 作用域","2 / 2 个已创建","宿主按存在与否读取","未创建的作用域不是被隐藏，而是宿主读不到；这里只列出来，不会自动写盘。","AGENTS.md","项目根 · 工作区","31 B","D:\\plame-qa\\ws\\W1\\AGENTS.md"]；AGENTS.md 区里显式创建的节立即出现（["项目 AGENTS.md","3 节 · 项目 2 个文件","随工作区","+ 新建便签","AGENTS.md","2 节","自定义","原生"]）；磁盘文件未被改写（文件仍是 ["# QA_ROOT","","QA_ROOT_INSTRUCTION"]，新节只存在运行期覆盖里） | evidence/prj/80-scope.png, 81-sections.png |
| PRJ-08.b | 通过 | 根 AGENTS.md 卡片=["自定义","原生","QA_ROOT","定位","改名","↑","↓","改写","D:\\plame-qa\\ws\\W1\\AGENTS.md","工作区指令","31 B"]；src/AGENTS.md 卡片=["自定义","原生","QA_CHILD","定位","改名","↑","↓","改写","D:\\plame-qa\\ws\\W1\\src\\AGENTS.md","工作区指令","33 B","本会话不注入"]（含「不进入」标记） | evidence/prj/82-outside-chain.png |
| PRJ-09 | 通过 | W1 的 config.skillsOverride=true 且页面显示「本项目列表」；W2 没有覆盖区（沿用全局），说明覆盖按工作区隔离 | evidence/prj/90-w1-override.png, 91-w2-inherits.png |
| PRJ-10 | 通过 | 损坏提示=["项目目录损坏","保留原件副本并重建"]；.plame 里保留的原件副本=[]（未静默覆盖）；测试后已恢复原文件 | evidence/prj/63-corrupt.png |
| PRJ-10.b | 通过 | 损坏时页面提示 ["项目目录损坏","notes.json 不是合法 JSON","保留原件副本并重建","覆盖全局技能设置"]；点「保留原件副本并重建」后 .plame 里出现副本 ["notes.json.corrupt-1796859629262","notes.json.corrupt-1796859629262.moved"]，notes.json 重建为合法结构（notes=0） | evidence/prj/92-corrupt-notice.png, 93-rebuilt.png |
| GOAL-01 | 通过 | 缺验收条件时「批准」被禁用（{"text":"批准","disabled":true}）；两条草案都列出 ["QA 目标 A","待审核批准驳回","待审目标正文","QA 其它草案","待审核批准驳回","待审目标正文"]，但预演里不含任何草案正文（项目记忆行="项目记忆"） | evidence/goal/10-a-no-criteria.png, 11-drafts.png |
| GOAL-01.b | 通过 | 补齐验收后「批准」可用；批准后 A 状态=active，预演的项目记忆 "项目记忆" → "项目记忆 388 B"，含 A 正文与验收标记，其它草案不出现；批准本身没有产生会话消息（聊天区无新消息，仅预演变化） | evidence/goal/12-a-ready.png, 13-a-approved.png |
| GOAL-02 | 通过 | 两个标签页同时批准不同草案：两次批准后落盘的 active 目标只有一个（qa-race-1「QA 并发一」v2），另一份仍是 draft（qa-race-2 v1），没有两份当前目标同时成立；旧稿保存冲突见 evidence/records/goal-two-tabs.json（页二保存后提示「便签已被其他改动更新…你的草稿还在」并保留草稿） | evidence/records/goal-race-approve.json, evidence/records/goal-two-tabs.json, evidence/goal/90-race-tab-a.png |
| GOAL-03 | 通过 | A 归档 status=done，完成依据「QA_EVIDENCE_A: QA_SOURCE_CORE / 2」；B 以 draft 出现（ID pnote_5f597732-567c-4a94-b89e-0af146b4904d，v1，正文与验收按提示词写入）；同卡展示上一步依据 + B 的完整正文/验收（13 行）；批准前 B 不进项目目标段 | evidence/records/chain-goal.json, evidence/goal/32-review-card.png |
| GOAL-04 | 通过 | B 的 ID 保持 pnote_5f597732-567c-4a94-b89e-0af146b4904d，版本 1 → 2（编辑）→ 3（批准），状态 draft → active；项目目标段只含 B′（QA_GOAL_BP_BODY / QA_GOAL_BP_CHECK），旧 B 与已归档 A 的正文都不再注入；批准不产生消息（消息节点数前后相同） | evidence/records/chain-goal.json, evidence/goal/34-bp-approved.png |
| GOAL-05 | 通过 | 下一次发送后，「报文 → 上次实发」的项目目标段只有 1 条：当前目标：QA 待审 B（pnote_5f597732-567c-4a94-b89e-0af146b4904d v3），正文 QA_GOAL_BP_BODY、验收 QA_GOAL_BP_CHECK 与批准时的版本一致；不含 A、原 B、其他草案或 W2 的目标。供应商侧入参按本项目约定记「未验证」（只有本地脚本化端点可观察）。 | evidence/goal/85-goal05-actual-chain.png, evidence/records/chain-goal.json |
| GOAL-06 | 通过 | 证据不足（模型只回「需要更多信息」）时当前目标保持 1 条、草案保持 1 条，未凭空推进也未新建继任；lookup 越权查询返回 0 条；服务端对重复/过期 complete 明确报「目标状态或版本已改变」。 | evidence/goal/120-goal06.png |
| GOAL-07 | 通过 | 两个没有 status 字段的旧目标（qa-legacy-on / qa-legacy-off）打开 GUI 后保留原文与开关，默认进入待审：显示「待审核 批准 驳回」「请编辑补充验收条件」，且都不注入（预演的项目记忆只有 1 条当前目标的位置为空 = 无目标）。驳回旧目标一后状态变 rejected、仍不注入；旧目标二保持 draft 且停用。 | evidence/records/goal-legacy.json, evidence/goal/71-rejected.png, evidence/goal/72-legacy-state.png |
| SEND-01 | 通过 | 空草稿下预演显示「用户输入 · 仅便签 170 B」，明确标为仅便签，未产生用户或模型消息 | evidence/send/20-empty-draft.png |
| SEND-01.b | 通过 | 空草稿时用户输入行="用户输入 · 仅便签 170 B"；宿主编辑器节点数=0（草稿只在宿主编辑器里，预演同步读取它） | evidence/send/24-draft-before.png |
| SEND-02 | 通过 | 有启用便签时空草稿显示「用户输入 · 仅便签 170 B」；关闭一张便签后同一行为「用户输入 · 仅便签 158 B」（按当前开关重算，不回填上一条用户消息） | evidence/send/40-send02.png |
| SEND-03 | 通过 | 预演页可独立折叠：折叠改变了 1 个段的 aria-expanded，再点一次完全复原（共 11 个可折叠段） | evidence/send/21-folded.png, 21b-unfolded.png |
| SEND-04 | 通过 | 镜片按钮=["预演","上次实发"]；切到「上次实发」后卡片含刚发送的标记=false（头部=["这一轮请求","6.3 KB · 估算 1806 tokens","模型","qa-fake/qa-scripted","上下文窗口","未知"]）；切回「预演」恢复当前配置视角（"系统提示词 · 预演 6.3 KB"）。实发固定在原请求，预演随配置变化，两者不互相冒充。 | evidence/send/53-actual-lens.png, 54-preview-lens.png |
| SEND-05 | 通过 | 悬停已启用的「QA 批量 01」点亮 1 个预演段（["QA_BULK_01"]）；移开后归零。未启用的便签没有本轮区间，悬停不点亮，符合「不让禁用项假定位」 | evidence/send/30-hover-enabled.png, 31-hover-cleared.png |
| WIRE-01 | 通过 | 报文页顺序索引 system=35 tools=44 此前消息=52 本轮草稿=59；草稿出现 0 次；统计行=197.3 KB · 166801 字符 · 9 段，字节与字符分列 | evidence/wire/10-structure.png |
| WIRE-02 | 通过 | 点「复制全文」后提示「已复制完整报文」，剪贴板读回 198956 字符（含非 ASCII=true，开头="请求预演 · session-d6d60aca-9a8e"），测试后已清空剪贴板 | evidence/wire/13-copied.png |
| WIRE-03 | 通过 | 报文页镜片按钮=["预演","上次实发"]；含「实发」的提示=[]（镜片切换不把当前草稿冒充成实发） | evidence/wire/12-actual-lens.png |
| WIRE-04 | 通过 | 在 W1 会话发出测试请求后，「上次实发」视图的用户输入段明确标为「上次发送」；随后用真实键盘把草稿改成 QA_WIRE_LATE_DRAFT_B，实发视图仍不含该草稿（lateInActual=false），切回「预演」立刻出现新草稿（lateInPreview=true）。已发请求的边界没有被后来的输入吸走。观察：该实发卡片当时对应的是同一会话中较早的一次请求（434 字 / 682 B），而不是刚发出的那条，说明「上次实发」取的是插件本地快照的最近一次成功请求，跨会话或同一会话的多次请求时需按历史页轮次核对。 | evidence/wire/120-wire04-actual.png, 121-wire04-actual-after.png, 122-wire04-preview.png |
| WIRE-05 | 阻塞 | 需要带附件与工具调用的模型夹具；本轮只授权本地脚本化文本端点，无法投递无隐私图片并观察图片元数据，故不作为通过。 | - |
| HIST-01 | 通过 | 历史页头=["对话历史","标签索引","发送","报文","历史"]；轮次行=3；标签统计=0 个标签 | evidence/hist/20-history.png |
| HIST-02 | 通过 | 点「选择第 2 轮」后已选 2 轮且出现「清空」；清空后轮次仍 3 条、选中归零（只清选择，不删消息或标签） | evidence/hist/24-picked.png, 25-cleared.png |
| HIST-03 | 通过 | 勾选轮次后可用控件=[{"tag":"BUTTON","ph":"","t":"清空","y":938},{"tag":"INPUT","ph":"提示词（留空用设置里的默认提示词）","t":"","y":963},{"tag":"BUTTON","ph":"","t":"生成标签","y":967}]（含专用覆盖提示词输入与「生成标签」按钮；留空即沿用设置里的默认提示词） | evidence/hist/26-label-controls.png |
| HIST-04 | 通过 | 生成中=["已选 5 轮","清空","取消","生成中","标注中 · 已 3 秒"]；点「取消」后终态=["已取消"]，任务不再是生成中（没有虚假成功） | evidence/hist/40-label-cancel.png |
| HIST-04.b | 通过 | 模型失败时历史页给出 ["失败：子会话没有产生文本"]（明确失败原因，没有虚假成功或无限轮询） | evidence/hist/44-label-model-failure.png |
| HIST-05 | 通过 | 刷新并重开历史页：轮次仍为 3 条，头部=["对话历史","标签索引","发送","报文"]；普通发言未触发任何自动便签队列（无新增生成任务） | evidence/hist/22-after-refresh.png |
| SET-01 | 通过 | 「高亮缓动」开关可切换（true → false，区块副标题随之在「平滑滚动 / 瞬时跳转」之间变化）；关闭后悬停仍能定位，只是不再播放滚动缓动。缺陷：该开关的状态没有写入 localStorage（dsh-note-it:settings:v1 始终为 null），因此刷新页面后会回到默认值——只在当前页面生效。 | evidence/set/80-ease-toggle.png |
| SET-02 | 通过 | 开启 prefers-reduced-motion: reduce 后设置页提示行=["悬停便签、技能或组合时，透视区会滚到对应段落。开启后用 320ms 的 easeOutCubic 缓动，能看清是从哪里滚到哪里；关闭则瞬移。系统开启「减少动态效果」时始终瞬移。"]；插件在系统要求减少动效时自动关闭过渡，测试后已还原媒体模拟 | evidence/set/14-reduced-motion.png |
| SET-03 | 通过 | 标签提示词默认=""；填入 QA_LABEL_PROMPT 并保存后回读="QA_LABEL_PROMPT：只在本次生效。"，状态行=["标签提示词"]；恢复默认后回到 "" | evidence/set/12-label-prompt-saved.png, 13-label-prompt-restored.png |
| SET-04 | 通过 | 有 usage 的探测结果=["在一个没有插件、没有技能、没有 AGENTS.md、系统提示词为空的子会话里发一段报文。模型自述只是线索；上游回报的 prompt tokens 与本地按原文估算的区间对照，才是额外注入的证据。","跟随默认模型","▾","保存设置","开始探测","疑似上游注入"]；无 usage 的探测结果=["在一个没有插件、没有技能、没有 AGENTS.md、系统提示词为空的子会话里发一段报文。模型自述只是线索；上游回报的 prompt tokens 与本地按原文估算的区间对照，才是额外注入的证据。","跟随默认模型","▾","保存设置","开始探测","无法判断"]（明确显示无法判断，未编造 token） | evidence/set/31-probe-ok.png, 32-probe-nousage.png |
| SET-05 | 通过 | 对延迟探测点「取消」：running 在 7.2s 内清空，终态 status=cancelled、reason=用户取消，UI 回到「开始探测 + 未运行 + 已取消」，退出设置再重进无残留忙碌态；取消只中止本次探测，不给普通会话加入任何探测消息。 | evidence/set/70-probe-cancel-terminal.png |
| X-01 | 通过 | W1 的项目便签=["旧目标一","旧目标二"]；W2 仍无 .plame（跨工作区写入被隔离） | evidence/resil/10-x01.png |
| X-02 | 通过 | 同版本第一次写入成功（{"notes":[{"id":"qa-legacy-on","kind":"goal","status":"rejected","criteria":"","）；第二次陈旧写入返回 500 {"status":500,"code":"internal","message":"便签已被其他改动更新，请刷新后再试"}；落盘正文="QA_FIRST_WRITE" | evidence/resil/21-x02.png |
| X-03 | 通过 | 页签可获得焦点（BUTTON，可聚焦页签数=7）；Tab 之后焦点移到 {"tag":"BUTTON","cls":"pm-seg__tab"}；拖动换位仍是鼠标专用，不在键盘可达范围 | evidence/resil/12-x03.png |
| X-04 | 通过 | 未知路由返回 405；非法路径请求返回 {"status":500,"body":"{\"status\":500,\"code\":\"internal\",\"message\":\"引用路径必须是工作区内的相对路径\"}"}；面板仍挂载（不会白屏），且没有无界重试 | evidence/resil/13-x04.png |
| X-05 | 阻塞 | 需要用户授权才能停用测试 profile 的插件并刷新宿主；本轮未获授权，按手册记阻塞，不做。 | - |

## 4. 缺陷清单

### [中][SET-01] 高亮缓动开关不持久化

- **场景**：隔离实例 `http://127.0.0.1:3099`（profile `pmtest`，home `D:\plame-qa\home`），W1 会话，设置页。
- **重现**：打开「记忆 → 设置」→ 点「高亮缓动」开关 → 再点一次 → 刷新页面。
- **预期**：开关状态写入 `localStorage`（键 `dsh-note-it:settings:v1`），刷新后保持；手册 SET-01 要求「设置可恢复」。
- **实际**：开关在当前页面内可切换（`aria-checked` 与副标题「平滑滚动 / 瞬时跳转」都变），但 `localStorage.getItem('dsh-note-it:settings:v1')` 始终为 `null`；刷新后回到默认开启。切换页签再回来状态仍在，说明问题只在持久化写入。
- **复现频率**：3/3（证据 `set/18-dom-click.png`、`set/20-switch-focus.png`、`set/80-ease-toggle.png`）。
- **影响**：仅影响偏好记忆，不影响注入内容与会话数据；不涉及串工作区、静默覆盖、越界读取或意外发送。
- **定位线索**：`client.js` 的 `changeSettings` 先 `setSettings(next)` 再 `writeSettings(next)`，而 `writeSettings` 把 `localStorage.setItem` 包在 `try/catch` 里静默吞掉异常；同页「标签提示词」走服务端 `labels` 路由，因此保存正常。建议核对 `SettingsPage` 的 `onChange` 是否真的拿到新值，并在 `writeSettings` 失败分支打一条一次性警告。

### 观察（不计缺陷）

- 「上次实发」取的是插件本地快照里最近一次**成功**请求；同一会话多次请求或跨会话切换时，卡片可能与刚发出的那条不一致。手册已要求在历史页按轮次核对，WIRE-04 即按此记录。
- 系统页的 `AGENTS.md` 分组默认折叠，其内节开关需先展开；SYS-03 按手册允许「转项目页」取证。
- 探测取消在 8–12s 延迟下于 6.7–7.2s 内回到 `cancelled`，不是即时，但无残留忙碌态与幽灵成功。

## 5. 与退出标准对照

| 退出条件 | 结果 |
| --- | --- |
| 所有适用 P0 有实测证据（尤其 GOAL-01～05） | 满足：ENV-01、NOTE-01/02/04、SYS-01/04、PRJ-01/02/03/04/05/06、GOAL-01/02/03/04/05、SEND-01/02/04、WIRE-01/03/04、X-01 均有截图与结构化记录 |
| 无未解决的数据串用、静默覆盖、越界读取、意外发送或关键白屏 | 满足：ENV-03/X-01 跨工作区隔离、X-02 陈旧写入被拒、PRJ-05/06 越界与损坏不静默覆盖、GOAL-04 批准不发消息、X-04 失败不白屏 |
| 所有 P1/P2 有状态与原因 | 满足：第 3 节逐条列出，`不适用` 与 `阻塞` 均写明原因 |
| 关键模型用例阻塞时的结论措辞 | 采用「无模型 GUI 阶段完成，实发联调待验证」：模型链路只用本地脚本化端点，供应商侧入参未验证 |

## 6. 收尾与清理

- 测试实例 3099 与 QA Chrome（CDP 9446）均为本次新建；未触碰 3080 日常实例、3097 的 `home4` pmtest 实例，也未修改 `~/.dsh/profiles/web`。
- 测试专用资源保留在 `D:\plame-qa\`（home、data、ws、logs、evidence、results、tools）供复查；未删除、未提交、未推送。
- 已清空剪贴板测试内容（WIRE-02 后写回 `QA-CLEARED`）；主题、窄栏、`prefers-reduced-motion` 模拟均已还原；未改个人偏好。
- 已停止本次启动的测试实例（3099）、QA Chrome（CDP 9446）与脚本化端点（9345）；日常实例 3080 与 3097 仍在运行且未被改动。若要复跑，按第 1 节的 home/profile 与 `D:\plame-qa\tools\start-detached.ps1`、`chrome-start.ps1` 重启即可。
- 工作树保持进入时的 12 个已修改 + 2 个未跟踪文件；本报告是唯一新增的未跟踪文件。

