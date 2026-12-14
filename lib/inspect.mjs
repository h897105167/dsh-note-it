/**
 * 提示词透视：把每一轮真实装配出来的系统提示词留在内存里，供面板查看。
 *
 * 两条设计约束来自宿主的组装语义：
 *
 * 1. 只在 `system-prompt/assemble` 的 waterfall 里采。裸 `assemble()` 不传 scope，
 *    看不到 agent 作用域的段，用它当「这一轮真实提示词」会骗人。
 * 2. 观测者自己必须调用 `next()` 并把返回值传下去。它拿到的结果因此包含下游
 *    （也就是后注册的、包括本插件自己）的全部改动，快照才是真要发出去的那份。
 *
 * 这个模块只读装配结果，不改 assembly，失败也不抛给宿主。系统提示词是每轮都跑
 * 的热路径，观测器出错的正确表现是「这一轮没有快照」，而不是「这一轮请求失败」。
 *
 * 最近一份快照会顺手落盘：宿主重启后内存表是空的，面板不该因此把已经跑过的
 * 会话显示成「还没有装配快照」。落盘失败同样吞掉，不影响观测本身。
 *
 * @module dsh-note-it/inspect
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { proposeNotes } from './slice.mjs'
import { writeSideFile } from './store.mjs'

/** 一段正文在列表里的预览长度。 */
const PREVIEW_CHARS = 220

/**
 * 从组装上下文里取会话标识。
 *
 * 宿主不同版本对 Session 的形状有过差别（`id` / `sessionId`），这里都认；取不到
 * 就归到空串，仍然保留一份「无会话」快照，方便排查启动期的装配。
 *
 * @param {object} context - AssembleContext。
 * @returns {string} 会话标识，可能为空串。
 */
export function sessionIdOf(context) {
  const session = context?.session
  if (session === undefined || session === null) return ''
  if (typeof session === 'string') return session
  const id = session.id ?? session.sessionId ?? session.key
  return typeof id === 'string' ? id : ''
}

/**
 * 一节的字节数。
 *
 * @param {string} text - 文本。
 * @returns {number} UTF-8 字节数。
 */
function bytesOf(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 把一次装配压成可展示、可检索的快照。
 *
 * 全文留在内存里（详情接口按名字取），列表接口只给预览。一整份系统提示词通常
 * 几十 KB，保留最近几轮不会造成压力。
 *
 * @param {object} presentation - PromptPresentation。
 * @param {object} [options]
 * @param {number} [options.previewChars] - 列表预览长度。
 * @returns {object} 快照。
 */
export function summarize(presentation, { previewChars = PREVIEW_CHARS } = {}) {
  const sections = []
  for (const entry of Array.isArray(presentation?.sections) ? presentation.sections : []) {
    if (entry === null || typeof entry !== 'object') continue
    const text = typeof entry.text === 'string' ? entry.text : ''
    sections.push({
      name: String(entry.name ?? ''),
      order: Number.isFinite(entry.order) ? entry.order : 0,
      complete: entry.complete === true,
      interpolate: entry.interpolate !== false,
      // retire 段是宿主给模型的「这个旧注册已下线」通知，renderPrompt 会把它整段
      // 过滤掉。面板要能标出这一点，否则用户会以为它真的进了提示词。
      retire: entry.retire === true,
      chars: text.length,
      bytes: bytesOf(text),
      preview: text.length > previewChars ? text.slice(0, previewChars) + '…' : text,
      text,
    })
  }

  const contexts = []
  for (const entry of Array.isArray(presentation?.contexts) ? presentation.contexts : []) {
    if (entry === null || typeof entry !== 'object') continue
    const text = typeof entry.text === 'string' ? entry.text : ''
    contexts.push({
      name: String(entry.name ?? ''),
      chars: text.length,
      bytes: bytesOf(text),
      preview: text.length > previewChars ? text.slice(0, previewChars) + '…' : text,
      text,
    })
  }

  const bytes = sections.reduce((sum, entry) => sum + entry.bytes, 0)
  const contextBytes = contexts.reduce((sum, entry) => sum + entry.bytes, 0)
  // 声明 complete 的那一段会在 waterfall 跑完后被平台恢复成唯一的系统段，其它段
  // 一律作废。快照是在 waterfall 里面采的，所以这里要把「最终真的只剩这一段」
  // 单独算出来，否则面板会把一堆不会发出去的段当成这一轮的提示词。
  // retire 段不参与「最终提示词」，统计也要排除，否则面板上的字节数会比实发大。
  const kept = sections.filter((entry) => entry.retire !== true)
  const keptBytes = kept.reduce((sum, entry) => sum + entry.bytes, 0)
  const completeSections = sections.filter((entry) => entry.complete === true && entry.retire !== true)
  const completeName = completeSections.length === 1 ? completeSections[0].name : ''
  return {
    at: Date.now(),
    sections,
    contexts,
    // 装配结果里带上的工具声明。宿主在 PTC 下把「派生出来的 run_code 声明」放在
    // 这里；run_code 名字不变、只是绑定集合变了的时候，只有这一份能反映变化。
    // 面板优先用它，实时工具表只作兜底。
    tools: Array.isArray(presentation?.tools)
      ? presentation.tools.filter((tool) => tool !== null && typeof tool === 'object')
      : null,
    bytes: keptBytes,
    // 原始段字节数（含 retire 通知），用来解释「为什么列表加起来和正文对不上」。
    rawBytes: bytes,
    retireCount: sections.length - kept.length,
    contextBytes,
    chars: kept.reduce((sum, entry) => sum + entry.chars, 0),
    completeCount: completeSections.length,
    completeName,
    // 单段 complete 时，这些段会被覆盖掉，最终不进入模型。
    superseded: completeName === '' ? 0 : sections.length - 1,
    effectiveBytes: completeName === '' ? bytes : completeSections[0].bytes,
    variables: presentation?.variables === undefined ? {} : presentation.variables,
  }
}

/**
 * 复制一份对外的快照：去掉全文，只留预览与统计。
 *
 * @param {object} snapshot - {@link summarize} 的结果。
 * @returns {object} 可 JSON 化的视图。
 */
function viewOf(snapshot) {
  return {
    at: snapshot.at,
    source: snapshot.source === 'preview' ? 'preview' : 'live',
    bytes: snapshot.bytes,
    rawBytes: snapshot.rawBytes,
    // 装配时宿主带上的工具声明（PTC 派生声明就在这里）。
    tools: Array.isArray(snapshot.tools) ? snapshot.tools : null,
    retireCount: snapshot.retireCount,
    contextBytes: snapshot.contextBytes,
    chars: snapshot.chars,
    completeCount: snapshot.completeCount,
    completeName: snapshot.completeName,
    superseded: snapshot.superseded,
    effectiveBytes: snapshot.effectiveBytes,
    variables: snapshot.variables === undefined ? {} : snapshot.variables,
    sections: snapshot.sections.map((entry) => ({
      name: entry.name,
      order: entry.order,
      complete: entry.complete,
      interpolate: entry.interpolate,
      retire: entry.retire === true,
      chars: entry.chars,
      bytes: entry.bytes,
      preview: entry.preview,
    })),
    contexts: snapshot.contexts.map((entry) => ({
      name: entry.name,
      chars: entry.chars,
      bytes: entry.bytes,
      preview: entry.preview,
    })),
  }
}

/**
 * 宿主的 `renderPrompt()` 在这里的等价实现。
 *
 * 面板必须按宿主真正发给模型的文本展示，否则「段全文」和「报文里的 system」
 * 会各说一套。宿主 `dsh-system-prompt` 的规则是：
 *
 * 1. `retire` 段被过滤掉——它只是给模型的「旧注册已下线」通知，不属于提示词；
 * 2. `interpolate === false` 的段保留字面量 `{{name}}`，其余段替换成变量值；
 * 3. 每段 `trim()` 后丢弃空串，再用一个空行连接。
 *
 * 变量缺失时宿主会抛错（未知变量 / 没有值）。面板不该因为一份提示词变量没就绪
 * 就整页失败：这里保留原样的 `{{name}}` 并把名字记进 `unresolved`，让界面能如实
 * 标出「这段没被插值」，而不是显示一份看起来正常、其实和实发不同的文本。
 *
 * @param {object} snapshot - {@link summarize} 的结果（含 variables）。
 * @returns {{text:string, unresolved:string[]}} 渲染文本与未解析变量。
 */
export function renderPromptText(snapshot) {
  const variables = snapshot?.variables !== null && typeof snapshot?.variables === 'object' ? snapshot.variables : {}
  const unresolved = new Set()
  const parts = []
  for (const entry of Array.isArray(snapshot?.sections) ? snapshot.sections : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (entry.retire === true) continue
    const raw = typeof entry.text === 'string' ? entry.text : ''
    const text = entry.interpolate === false ? raw : interpolateText(raw, variables, unresolved)
    const trimmed = text.trim()
    if (trimmed !== '') parts.push(trimmed)
  }
  return { text: parts.join('\n\n'), unresolved: [...unresolved] }
}

/**
 * 一条 system/message 里模型实际读到的正文。
 *
 * 宿主用 `extractTextContent(content, { separator: '\n\n', trim: true })` 拼正文：
 * 逐块 trim、丢空串、两个换行连接。报文页按同一规则读，才不会被自己拼的格式骗到。
 *
 * @param {object} message - system/message 的 message。
 * @returns {string} 正文。
 */
function systemMessageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of blocks) {
    const text = typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''
    const trimmed = text.trim()
    if (trimmed !== '') parts.push(trimmed)
  }
  return parts.join('\n\n')
}

/**
 * 一条 system/message 的段记录（哪些段还是 active、哪些已 retire、是否 reset）。
 *
 * 没有 `source.sections` 的旧日志返回 undefined：这条消息只是整段正文，不是可
 * 按段归并的更新。
 *
 * @param {object} message - system/message 的 message。
 * @returns {{reset:boolean, active:object[], retired:string[]}|undefined} 段记录。
 */
function systemSectionRecords(message) {
  const source = message?.source
  const sections = source !== null && typeof source === 'object' && Array.isArray(source.sections)
    ? source.sections
    : null
  if (sections === null) return undefined
  const blocks = Array.isArray(message?.content) ? message.content : []
  const active = []
  const retired = []
  for (const section of sections) {
    if (section === null || typeof section !== 'object') continue
    const name = String(section.name ?? '')
    if (name === '') continue
    if (section.state === 'retired') {
      retired.push(name)
      continue
    }
    const index = Number(section.contentIndex)
    const block = Number.isInteger(index) && index >= 0 ? blocks[index] : undefined
    const text = (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : '').trim()
    active.push({ name, order: Number(section.order) || 0, text })
  }
  return { reset: source.reset === true, active, retired }
}

/**
 * 从会话日志里还原「上一次请求真正带着的 system/message」。
 *
 * 宿主只在系统提示词变化时 append 一条差量 `system/message`；要得到那一刻在生效
 * 的全文，必须按 surfaceOp（append / replace）和 `source.reset` 逐条折叠。这里
 * 复刻宿主 `inspectSystemPrompt()` 的折叠规则（不处理加载窗口外的不确定情况，
 * 调用方给的是完整日志）：
 *
 * - `replace` 会把旧节点按位置换掉，新节点继承 startSeq 的位置；
 * - `source.reset === true` 清空此前所有段；
 * - retired 段从生效集合里删除；
 * - 最终正文是全部非空节点按位置用空行连接，与宿主 `effective.text` 一致。
 *
 * 没有 system/message 时返回 null，调用方据此退回装配快照，并明确标注来源不是
 * 实发日志。
 *
 * @param {object[]} events - 会话事件（只应包含边界之前的部分）。
 * @returns {{text:string, sections:object[]|undefined, count:number}|null} 实发系统提示词。
 */
export function systemFromEvents(events) {
  const nodes = []
  const replacements = new Map()
  let sawSystem = false
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.type !== 'system/message') continue
    sawSystem = true
    const seq = Number(event.seq) || 0
    const message = event.data?.message ?? event.data
    const op = event.surfaceOp
    let position = seq
    if (op !== undefined && op !== null && op !== 'append' && typeof op === 'object') {
      const startSeq = Number(op.startSeq) || 0
      const endSeq = Number(op.endSeq) || startSeq
      position = replacements.get(startSeq) ?? startSeq
      // 位置在 [startSeq, endSeq] 的旧节点被这次替换顶掉。
      for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const node = nodes[index]
        if (node.position >= position && node.position <= endSeq) nodes.splice(index, 1)
      }
      for (const [key, value] of [...replacements]) {
        if (value >= position && value <= endSeq) replacements.delete(key)
      }
      replacements.set(seq, position)
    }
    nodes.push({
      position,
      seq,
      text: systemMessageText(message),
      records: systemSectionRecords(message),
    })
  }
  if (!sawSystem) return null
  nodes.sort((left, right) => left.position - right.position || left.seq - right.seq)
  const text = nodes
    .filter((node) => node.text !== '')
    .map((node) => node.text)
    .join('\n\n')
  // 段折叠：没有段元数据的非空消息让「按段还原」失效（sections = undefined），
  // 但正文仍然可用。
  let known = true
  let byName = new Map()
  for (const node of nodes) {
    if (node.records === undefined) {
      if (node.text !== '') known = false
      continue
    }
    if (!known) continue
    if (node.records.reset) byName = new Map()
    for (const section of node.records.active) byName.set(section.name, section)
    for (const name of node.records.retired) byName.delete(name)
  }
  const sections = known
    ? [...byName.values()].sort((left, right) => left.order - right.order || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    : undefined
  return { text, sections, count: nodes.length }
}

/**
 * 一段正文里的 `{{variable}}` 替换。
 *
 * 只认完整、简单的 `{{name}}`（与宿主同一个正则）；变量名非法或没有注册值时
 * 原样保留并记下来。孤立的 `{{` 后面没有 `}}` 时是普通文本，与宿主一致。
 *
 * @param {string} text - 原文。
 * @param {object} variables - 变量表。
 * @param {Set<string>} unresolved - 收集未解析的变量名。
 * @returns {string} 替换后的文本。
 */
function interpolateText(text, variables, unresolved) {
  const source = String(text ?? '')
  if (!source.includes('{{')) return source
  let out = ''
  let last = 0
  for (let open = source.indexOf('{{'); open >= 0; open = source.indexOf('{{', last)) {
    const match = /^\{\{([^{}]*)\}\}/.exec(source.slice(open))
    if (match === null) {
      // 后面还有 `}}` 说明这是一个畸形引用；宿主会抛错，这里原样留着并记一笔。
      if (source.indexOf('}}', open + 2) >= 0) unresolved.add(source.slice(open, open + 16))
      out += source.slice(last, open + 2)
      last = open + 2
      continue
    }
    const name = match[1]
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !Object.hasOwn(variables, name) || variables[name] === undefined) {
      unresolved.add(name)
      out += source.slice(last, open) + match[0]
      last = open + match[0].length
      continue
    }
    out += source.slice(last, open) + String(variables[name])
    last = open + match[0].length
  }
  return out + source.slice(last)
}

/**
 * 宿主的 `renderContextSections()` + `joinContextSections()` 在这里的等价实现。
 *
 * 运行时上下文在真实请求里是一条独立的 user 消息，格式由 `dsh-agent-loop` 的
 * `RuntimeContextProjection.project()` 决定：
 *
 * ```
 * <system-reminder>
 * The following information describes your current session:
 *
 * <各段用空行连接>
 * </system-reminder>
 * ```
 *
 * 并且正文里任何 `</system-reminder>` 都会被转义成 `<\/system-reminder>`，避免提前
 * 闭合。首份快照没有「取代此前版本」那句，后续快照才有——报文页要能区分。
 *
 * @param {object[]} contexts - 快照里的 contexts。
 * @param {object} [options]
 * @param {object} [options.variables] - 提示词变量表。
 * @param {boolean} [options.replaces] - 是否是「取代此前快照」的那一版。
 * @returns {{text:string, unresolved:string[], sections:object[]}} 消息正文与各段。
 */
export function renderContextMessage(contexts, { variables = {}, replaces = false } = {}) {
  const unresolved = new Set()
  const sections = []
  for (const entry of Array.isArray(contexts) ? contexts : []) {
    if (entry === null || typeof entry !== 'object') continue
    const raw = typeof entry.text === 'string' ? entry.text : ''
    const text = entry.interpolate === false ? raw : interpolateText(raw, variables, unresolved)
    if (text.length === 0) continue
    sections.push({ name: String(entry.name ?? ''), text })
  }
  if (sections.length === 0) {
    return {
      text: '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>',
      unresolved: [...unresolved],
      sections: [],
    }
  }
  const intro = replaces
    ? 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    : 'The following information describes your current session:'
  const body = sections.map((section) => section.text).join('\n\n')
    .replace(/<\/system-reminder\s*>/gi, (tag) => '<\\' + tag.slice(1))
  return {
    text: '<system-reminder>\n' + intro + '\n\n' + body + '\n</system-reminder>',
    unresolved: [...unresolved],
    sections,
  }
}

/**
 * 建一个只读的透视器。
 *
 * @param {object} [options]
 * @param {number} [options.perSession] - 每个会话保留几轮。
 * @param {number} [options.maxSessions] - 最多保留几个会话。
 * @param {number} [options.previewChars] - 列表预览长度。
 * @param {string} [options.dataDir] - 插件数据目录；给了才把最近一份快照落盘。
 * @returns {object} { record, latest, history, section, slice, size }。
 */
export function createInspector({ perSession = 6, maxSessions = 24, previewChars = PREVIEW_CHARS, dataDir } = {}) {
  /** sessionId → 快照数组，最新的在前。 */
  const sessions = new Map()
  /**
   * sessionId → 最近一次「预演装配」。
   *
   * 预演不写历史、不落盘：它只是把「如果现在发送，系统提示词会是什么」算给面板看。
   * 每轮真实装配一到，实发快照会覆盖同一会话的展示位置，预演自动退居备胎。
   */
  const previews = new Map()
  /** 落盘文件：<dataDir>/inspect/<safe-session>.json。 */
  const snapshotDir = typeof dataDir === 'string' && dataDir !== '' ? join(dataDir, 'inspect') : null

  /**
   * 一个会话的落盘路径。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {string|null} 路径；没有 dataDir 时为 null。
   */
  const snapshotPath = (sessionId) => {
    if (snapshotDir === null) return null
    const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
    return safe === '' ? null : join(snapshotDir, safe + '.json')
  }

  /**
   * 读回落盘的最近一份快照。坏文件按不存在处理。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 完整快照。
   */
  const stored = (sessionId) => {
    const file = snapshotPath(sessionId)
    if (file === null) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.sections)) return null
      return parsed
    } catch {
      return null
    }
  }

  /**
   * 把一份快照写回磁盘；失败只丢这一次落盘，不影响观测。
   *
   * @param {object} snapshot - {@link summarize} 的结果。
   * @returns {void}
   */
  const persist = (snapshot) => {
    const file = snapshotPath(snapshot?.sessionId ?? '')
    if (file === null) return
    void writeSideFile(file, snapshot).catch(() => {})
  }

  /**
   * 按最旧的时间丢会话，保证内存不随会话数无限增长。
   *
   * @returns {void}
   */
  const trim = () => {
    while (sessions.size > maxSessions) {
      let oldestKey
      let oldestAt = Infinity
      for (const [key, list] of sessions) {
        const at = list.length === 0 ? 0 : list[list.length - 1].at
        if (at < oldestAt) {
          oldestAt = at
          oldestKey = key
        }
      }
      if (oldestKey === undefined) return
      sessions.delete(oldestKey)
    }
  }

  /**
   * 记一轮装配。
   *
   * @param {object} presentation - waterfall 的返回值。
   * @param {object} context - AssembleContext。
   * @returns {object|null} 记录下来的快照；失败返回 null。
   */
  const record = (presentation, context) => {
    try {
      if (presentation === null || typeof presentation !== 'object') return null
      // 两个字段都不是数组，说明拿到的不是装配结果（别的插件传了个怪东西）。
      // 记一条空快照会把面板上的「最近一轮」变成假的，所以直接不记。
      const hasSections = Array.isArray(presentation.sections)
      const hasContexts = Array.isArray(presentation.contexts)
      if (!hasSections && !hasContexts) return null
      const snapshot = summarize(presentation, { previewChars })
      snapshot.sessionId = sessionIdOf(context)
      snapshot.source = 'live'
      const list = sessions.get(snapshot.sessionId) ?? []
      list.unshift(snapshot)
      if (list.length > perSession) list.length = perSession
      sessions.set(snapshot.sessionId, list)
      trim()
      persist(snapshot)
      return snapshot
    } catch {
      return null
    }
  }

  /**
   * 记一次预演装配。
   *
   * 调用方用宿主的 `systemPrompt.assemble({ scope: agent })` 按真实源码路径算一遍，
   * 因此这里拿到的 sections/contexts 与真正发送时同源；区别只在它还没经过
   * 「首轮消息 + 宿主预算」这些发送期步骤，所以面板必须标成「预演」而不是「实发」。
   *
   * @param {object} presentation - assemble 的返回值。
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 完整快照；失败返回 null。
   */
  const preview = (presentation, sessionId) => {
    try {
      if (presentation === null || typeof presentation !== 'object') return null
      if (!Array.isArray(presentation.sections) && !Array.isArray(presentation.contexts)) return null
      const snapshot = summarize(presentation, { previewChars })
      snapshot.sessionId = String(sessionId ?? '')
      snapshot.source = 'preview'
      previews.set(snapshot.sessionId, snapshot)
      while (previews.size > maxSessions) {
        const oldest = previews.keys().next().value
        if (oldest === undefined) break
        previews.delete(oldest)
      }
      return snapshot
    } catch {
      return null
    }
  }

  /**
   * 取某会话最近一次预演快照。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 视图。
   */
  const latestPreview = (sessionId) => {
    const snapshot = previews.get(String(sessionId ?? ''))
    return snapshot === undefined ? null : viewOf(snapshot)
  }

  /**
   * 取某会话最近一轮快照。
   *
   * @param {string} sessionId - 会话标识，空串表示无会话的那份。
   * @returns {object|null} 视图。
   */
  const latest = (sessionId) => {
    const list = sessions.get(String(sessionId ?? ''))
    if (list !== undefined && list.length > 0) return viewOf(list[0])
    const saved = stored(sessionId)
    return saved === null ? null : viewOf(saved)
  }

  /**
   * 取某会话最近一轮的完整快照（含每段全文）。
   *
   * 给本机提示词页用：它要把「原文」放回编辑框，不能只有预览。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 完整快照。
   */
  const latestFull = (sessionId) => {
    const list = sessions.get(String(sessionId ?? ''))
    if (list !== undefined && list.length > 0) return list[0]
    const saved = stored(sessionId)
    if (saved !== null) return saved
    return previews.get(String(sessionId ?? '')) ?? null
  }

  /**
   * 取某会话的最近若干轮。
   *
   * @param {string} sessionId - 会话标识。
   * @param {number} [limit] - 条数。
   * @returns {object[]} 视图列表。
   */
  const history = (sessionId, limit = 10) => {
    const list = sessions.get(String(sessionId ?? ''))
    if (list !== undefined && list.length > 0) return list.slice(0, Math.max(1, limit)).map(viewOf)
    const saved = stored(sessionId)
    return saved === null ? [] : [viewOf(saved)]
  }

  /**
   * 取某一节的全文。
   *
   * 只在一个来源里找，绝不跨来源混选。过去这里按 `at` 把预演和实发排在一起取
   * 最新的，于是「上次实发」的展开全文可能来自一次更晚的预演——那是还没发出去
   * 的东西，把它标成实发就是在骗人。调用方要哪一份就明确说哪一份：
   *
   * - `live`：只看真实装配快照（内存里最近一轮，或落盘的那一份）；
   * - `preview`：只看最近一次预演。
   *
   * @param {string} sessionId - 会话标识。
   * @param {string} name - 段名。
   * @param {'live'|'preview'} [source] - 只读哪一个来源，默认 live。
   * @returns {object|null} { name, order, complete, chars, bytes, text, source }。
   */
  const section = (sessionId, name, source = 'live') => {
    const id = String(sessionId ?? '')
    let snapshot = null
    if (source === 'preview') {
      snapshot = previews.get(id) ?? null
    } else {
      const list = sessions.get(id)
      snapshot = list !== undefined && list.length > 0 ? list[0] : stored(id)
    }
    if (snapshot === null || !Array.isArray(snapshot.sections)) return null
    const found = snapshot.sections.find((entry) => entry.name === name)
    if (found === undefined) return null
    return {
      name: found.name,
      order: found.order,
      complete: found.complete,
      interpolate: found.interpolate,
      chars: found.chars,
      bytes: found.bytes,
      text: found.text,
      source: source === 'preview' ? 'preview' : 'live',
    }
  }

  /**
   * 把某一节切成便签建议（不落库）。
   *
   * @param {string} sessionId - 会话标识。
   * @param {string} name - 段名。
   * @param {object} [options] - 传给 {@link proposeNotes}。
   * @returns {object|null} { section, notes } 或 null。
   */
  const slice = (sessionId, name, options = {}) => {
    const found = section(sessionId, name)
    if (found === null) return null
    return {
      section: { name: found.name, chars: found.chars, bytes: found.bytes },
      notes: proposeNotes(found.text, options),
    }
  }

  return {
    record,
    preview,
    latest,
    latestPreview,
    latestFull,
    history,
    section,
    slice,
    size: () => sessions.size,
  }
}
