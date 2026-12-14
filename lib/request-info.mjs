/**
 * 请求概要：从会话日志里读「上一次真实请求」的模型与参数。
 *
 * 报文页过去只有一个巨大的纯文本。宿主的 `request/header` / `request/context`
 * 事件其实已经记下了 provider、model、上下文窗口和工具表；`assistant/message`
 * 还带 usage。这里只做只读折叠，不猜配置、不调用模型。
 *
 * @module dsh-note-it/request-info
 */

/**
 * 数字或 null。
 *
 * @param {unknown} value - 原值。
 * @returns {number|null} 数字。
 */
function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

/**
 * 任意有限数字或 null（temperature 可以是 0）。
 *
 * @param {unknown} value - 原值。
 * @returns {number|null} 数字。
 */
function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * 字符串或空串。
 *
 * @param {unknown} value - 原值。
 * @returns {string} 字符串。
 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * token 数：允许 0，拒绝负数与非数字。
 *
 * @param {unknown} value - 原值。
 * @returns {number|null} 非负整数或 null。
 */
function tokenNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

/**
 * 从一条 usage 对象里取三个计数。
 *
 * 空对象、全空字段都不算「有实测用量」，不能拿它覆盖前一条有效记录。
 * 旧日志可能只有 promptTokens / completionTokens，也一并认。
 *
 * @param {unknown} value - usage 对象。
 * @returns {{inputTokens: number|null, outputTokens: number|null, totalTokens: number|null}|null} 用量。
 */
function usageOf(value) {
  if (value === null || typeof value !== 'object') return null
  const inputTokens = tokenNumber(value.inputTokens ?? value.promptTokens)
  const outputTokens = tokenNumber(value.outputTokens ?? value.completionTokens)
  let totalTokens = tokenNumber(value.totalTokens)
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens
  }
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null
  return { inputTokens, outputTokens, totalTokens }
}

/**
 * 从会话日志折出请求概要。
 *
 * `strict` 用于「上次实发」：只读记录下来的 request/header，不拿当前模型或后来的
 * model/selection 兜底。普通预演才允许用当前选中项补齐缺失字段。
 *
 * @param {object[]} events - 会话事件。
 * @param {object} [fallback] - 当前 agent.model.current() 的结果。
 * @param {object} [options] - `{ strict: boolean, closing: object }`。`closing` 是
 *   liveWindow 的边界 assistant/message：只用来取这一次请求的 usage，不参与
 *   header/context 的折叠。
 * @returns {object} 请求概要。
 */
export function latestRequestInfo(events, fallback = {}, options = {}) {
  const strict = options.strict === true
  let header = null
  let headerSeq = 0
  let context = null
  let usage = null
  let selection = null
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'request/header') {
      const value = event.data?.header ?? event.data
      if (value !== null && typeof value === 'object') {
        // request/header 是一条真实请求的起点。换请求时先清掉上一条的
        // context / usage，否则「新模型 + 旧窗口 + 旧用量」会被拼成一条
        // 根本不存在的请求。
        header = value
        headerSeq = Number(event.seq) || 0
        context = null
        usage = null
      }
      continue
    }
    if (event.type === 'request/context') {
      const value = event.data
      if (value !== null && typeof value === 'object') context = value
      continue
    }
    if (event.type === 'assistant/message') {
      // 宿主把 usage 挂在 message 下面；旧日志偶尔放在 data.usage，两个都认。
      // 空对象不能覆盖前一条有效用量。
      const parsed = usageOf(event.data?.message?.usage) ?? usageOf(event.data?.usage)
      if (parsed !== null) usage = parsed
      continue
    }
    if (!strict && (event.type === 'model/selection' || event.type === 'model-selection')) {
      const value = event.data?.selection ?? event.data
      if (value !== null && typeof value === 'object') selection = value
    }
  }

  // 「上一次实发」的 usage 挂在收尾那条 assistant/message 上，而 liveWindow 的边界
  // 不含这条回复（它不是请求内容）。看报文时却必须报告**这一次**请求的用量，
  // 不能退回上一条 assistant 的旧数字。调用方把边界事件作为 closing 传进来，
  // 这里只读它的 usage，不把它算进 header/context 的折叠。
  const hasClosing = options.closing !== undefined && options.closing !== null
  if (hasClosing) {
    // 有收尾回复时，这一次请求的 usage 只能是它的；哪怕它是空的，也不能退回
    // 窗口里更早那一条 assistant 的旧用量（那是上一次请求的）。
    usage = usageOf(options.closing.data?.message?.usage) ?? usageOf(options.closing.data?.usage)
  }

  const config = header?.config !== null && typeof header?.config === 'object' ? header.config : {}
  const tools = Array.isArray(header?.tools) ? header.tools : null
  const headerProvider = stringOf(config.provider)
  const contextProvider = stringOf(context?.provider)
  const selectionProvider = stringOf(selection?.provider)
  const fallbackProvider = stringOf(fallback?.provider)
  const headerModel = stringOf(config.model)
  const contextModel = stringOf(context?.model)
  const selectionModel = stringOf(selection?.model)
  const fallbackModel = stringOf(fallback?.model)
  // 当前选中的模型优先于日志里的历史请求：用户刚切了模型、还没发下一条时，
  // 「发送」页必须显示马上要用的那个，而不是上一条 request/header 里的旧值。
  // 当前选不到时才退回历史 header / context / selection。
  // 「上次实发」的 strict 模式反过来：只认这条 header，缺失就留空。
  const provider = strict ? headerProvider : (fallbackProvider || headerProvider || contextProvider || selectionProvider)
  const model = strict ? headerModel : (fallbackModel || headerModel || contextModel || selectionModel)
  const origin = strict
    ? (header !== null ? 'request' : 'none')
    : fallbackProvider !== '' || fallbackModel !== ''
      ? 'current'
      : header !== null || context !== null
        ? 'request'
        : selectionProvider !== '' || selectionModel !== '' ? 'selection' : 'none'
  const reasoningEffort = strict
    ? stringOf(config.reasoningEffort)
    : stringOf(fallback?.reasoningEffort)
      || stringOf(config.reasoningEffort)
      || stringOf(context?.reasoningEffort)
      || stringOf(selection?.reasoningEffort)
  const stop = Array.isArray(config.stop)
    ? config.stop.map((entry) => String(entry)).filter((entry) => entry !== '')
    : typeof config.stop === 'string' && config.stop !== '' ? [config.stop] : []

  return {
    provider,
    model,
    origin,
    reasoningEffort,
    temperature: finiteNumber(config.temperature),
    maxTokens: numberOrNull(config.maxTokens),
    stop,
    contextWindow: numberOrNull(context?.contextWindow),
    reason: stringOf(context?.reason),
    series: stringOf(context?.series),
    toolCount: tools === null ? null : tools.length,
    toolNames: tools === null ? [] : tools.map((tool) => stringOf(tool?.name)).filter((name) => name !== ''),
    tools: tools === null ? [] : tools,
    usage,
    seq: headerSeq,
  }
}

/**
 * 粗略 token 估算：中文约 1 字 1 token，英文约 4 字符 1 token。
 *
 * 只用于面板上的量级提示；真实计费与上下文占用以宿主返回的 usage 为准。
 *
 * @param {number} bytes - UTF-8 字节数。
 * @param {number} chars - 字符数。
 * @returns {number} 估算 token。
 */
export function estimateTokens(bytes, chars) {
  const byteValue = Number(bytes) || 0
  const charValue = Number(chars) || 0
  if (byteValue <= 0 && charValue <= 0) return 0
  // 以字节为主：英文 1 token ≈ 4 字节，中文 1 token ≈ 3 字节；取 3.6 折中。
  return Math.max(1, Math.round(Math.max(byteValue / 3.6, charValue / 1.6)))
}

/**
 * 「上次实发」的消息边界。
 *
 * 宿主**不是**每一步都写 `request/header`：`dsh-agent-loop` 只在
 * `!requestHeaderLogged`（本次进程第一条）、header 变了、或新开一个 series 时才
 * append 一条。所以拿最后一条 request/header 的 seq 当边界是错的——
 *
 *   user1  header  assistant1  user2  assistant2
 *
 * 这四轮里只有一条 header（在第一轮之前）。按它截断，上一次实发会只剩 user1，
 * 而真实发出去的是「user1 + assistant1 + user2」。
 *
 * 正确边界是**最后一条 assistant/message**：每一次请求都恰好由一条 assistant
 * 回复收尾，所以「最后一条 assistant 之前的一切」就是最后一次真正发出去的
 * 请求内容。它天然覆盖：
 *
 * - `system/message`（工作区指令、技能目录等注入）——同一条请求之内，在 assistant 前；
 * - `tool/result`——同一轮里工具调用的结果，下一条请求带着它；
 * - `developer/message`（工具表变更等）；
 * - 而 `user3`（用户刚输入、还没发）在最后一条 assistant 之后，会被正确排除。
 *
 * 没有任何 assistant 回复时（第一条消息刚发出、还在等回复）返回 0，调用方据此
 * 明确报「还没有完成过一次请求」，而不是把当前草稿当成实发。
 *
 * @param {object[]} events - 会话事件（按 seq 升序）。
 * @returns {{seq:number, kind:string}} 边界；找不到时为 { seq: 0, kind: 'none' }。
 */
export function liveBoundary(events) {
  const list = Array.isArray(events) ? events : []
  let assistantSeq = 0
  let headerSeq = 0
  for (const event of list) {
    if (event === null || typeof event !== 'object') continue
    const seq = Number(event.seq) || 0
    if (event.type === 'assistant/message') {
      // 取最后一条：它收尾的那次请求才是「上一次实发」。
      if (seq > assistantSeq) assistantSeq = seq
    } else if (event.type === 'request/header') {
      if (seq > headerSeq) headerSeq = seq
    }
  }
  if (assistantSeq > 0) return { seq: assistantSeq, kind: 'assistant' }
  // 一条 assistant 都没有：这条会话还没有完成过任何请求。
  return { seq: 0, kind: 'none' }
}

/**
 * 只保留「最后一次真正发出的请求」包含的事件。
 *
 * 边界**不含**边界那条 assistant/message 本身：它是回复，不是请求内容。
 *
 * @param {object[]} events - 会话事件。
 * @param {object} [options]
 * @param {boolean} [options.fallbackHeader] - 没有任何 assistant 回复时，是否退回最后一条 request/header 当边界（首轮已发出、回复未到的旧场景）。默认 false。
 * @returns {{events:object[], boundary:object, closing:object|null, fallback:boolean}} 裁剪结果、边界、收尾回复与是否使用 header 兜底。
 */
export function liveWindow(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const boundary = liveBoundary(list)
  if (boundary.seq > 0) {
    const closing = list.find((event) => (Number(event?.seq) || 0) === boundary.seq) ?? null
    return {
      events: list.filter((event) => (Number(event?.seq) || 0) < boundary.seq),
      boundary,
      // 收尾回复：只用于取这一次请求的 usage。
      closing,
      fallback: false,
    }
  }
  // 旧场景：首轮用户消息已发出（request/header 已记）、回复还没回来时没有
  // assistant/message。此时不能把窗口判成空、让报文页说「没有实发」；退回
  // 最后一条 request/header 当边界，窗口就是这次已开始发出的请求内容。
  // 默认不开启，避免把「刚输入、还没发」误当实发（现有调用方与测试依赖 0）。
  if (options.fallbackHeader === true) {
    let headerSeq = 0
    for (const event of list) {
      if (event?.type !== 'request/header') continue
      const seq = Number(event?.seq) || 0
      if (seq > headerSeq) headerSeq = seq
    }
    if (headerSeq > 0) {
      return {
        // 包含 header 本身：latestRequestInfo 要从它折出模型/参数/工具。
        events: list.filter((event) => (Number(event?.seq) || 0) <= headerSeq),
        boundary: { seq: headerSeq, kind: 'header' },
        closing: null,
        fallback: true,
      }
    }
  }
  return { events: [], boundary, closing: null, fallback: false }
}
