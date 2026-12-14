// 对 AGENTS.md 正文做最小外科手术：只在目标区间切片替换，区间之外的字节原样保留。
//
// 全部是纯函数：不读磁盘、不碰 fs、不认识宿主。小节 / 段落边界复用
// sources.mjs 的 splitInstructionText，保证与来源扫描、注入的切分规则完全一致。
//
// 保真约定：
// - 锚点匹配不到一律 changed: false 并原样返回，绝不猜测、绝不整体重写；
// - 新增 / 替换的正文换行统一为探测到的 eol，其余字节一个都不动；
// - BOM（文本首字符 U+FEFF）、CRLF、文件末尾有无换行、相邻段落间的空行数量都按原样保留。
import { splitInstructionText } from './sources.mjs'

const BOM = '\uFEFF'
const EOL_LF = '\n'
const EOL_CRLF = '\r\n'

/** 与 sources.mjs 的 sectionText 语义一致：CRLF 归一为 LF，再 trim。 */
export function sectionText(text) {
  return String(text ?? '').split('\r\n').join('\n').trim()
}

/**
 * 探测文件风格：BOM 与首个换行序列。
 *
 * @param {string} text - 文件正文。
 * @returns {{bom: boolean, eol: '\r\n'|'\n'}} 风格；没有换行时默认 LF。
 */
export function detectStyle(text) {
  const source = String(text ?? '')
  return { bom: source.startsWith(BOM), eol: firstEol(source) }
}

function firstEol(source) {
  const index = source.indexOf('\n')
  if (index <= 0) return EOL_LF
  return source[index - 1] === '\r' ? EOL_CRLF : EOL_LF
}

function isEolChar(ch) {
  return ch === '\n' || ch === '\r'
}

/** 开头可跳过的空白：空格、制表、换行与 BOM（trim 语义里 BOM 也是空白）。 */
function isPrefixBlank(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === BOM
}

function normalizeEol(text, eol) {
  const lf = String(text ?? '').split('\r\n').join('\n').split('\r').join('\n')
  return eol === EOL_CRLF ? lf.split('\n').join(EOL_CRLF) : lf
}

function leadingNewlineEnd(text) {
  let index = 0
  while (index < text.length && isEolChar(text[index])) index += 1
  return index
}

function trailingNewlineStart(text) {
  let index = text.length
  while (index > 0 && isEolChar(text[index - 1])) index -= 1
  return index
}

function countNewlines(text) {
  let count = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') count += 1
  }
  return count
}

function splitTrailingNewlines(text) {
  const index = trailingNewlineStart(text)
  const run = text.slice(index)
  return { head: text.slice(0, index), run, count: countNewlines(run) }
}

/** 取 run 里前 limit 个换行序列（保留 CRLF 成对），多余换行丢掉。 */
function takeNewlines(run, limit) {
  let index = 0
  let count = 0
  while (index < run.length && count < limit) {
    const ch = run[index]
    if (ch === '\r' && run[index + 1] === '\n') index += 2
    else if (ch === '\n' || ch === '\r') index += 1
    else break
    count += 1
  }
  return run.slice(0, index)
}

/** 去掉首尾换行、保留行内空白：插入 / 拼接时由调用点自己控制分隔空行。 */
function trimNewlines(text) {
  const start = leadingNewlineEnd(text)
  const end = trailingNewlineStart(text)
  return text.slice(start, Math.max(start, end))
}

/** 追加正文：换行统一为 eol，再去掉首尾多余换行（分隔空行由 insertSection 补齐）。 */
function cleanBody(body, eol) {
  const normalized = normalizeEol(body, eol)
  return trimNewlines(normalized).trimEnd()
}

function lineEndAt(text, from, to) {
  const index = text.indexOf('\n', from)
  return index < 0 || index >= to ? to : index + 1
}

/**
 * 列表式小节区间：`start` / `end` 是原始 UTF-16 偏移，含该小节全部内容
 * （标题行到下一标题之前，含结尾空行）。
 *
 * 小节正文来自 splitInstructionText 的 `sectionBody`（同一节的各段落共享它），
 * 用单调游标在原文里定位：切分没改动的字节自然留在区间之外（BOM、前言空白）。
 *
 * @param {string} text - 文件正文。
 * @returns {Array<{start:number,end:number,index:number,partStart:number,partEnd:number,paragraphs:Array<object>,title:string,heading:boolean,level:number,original:string}>} 小节。
 */
export function listSections(text) {
  const source = String(text ?? '')
  const parts = splitInstructionText(source)
  const sections = []
  let cursor = 0
  let at = 0
  while (at < parts.length) {
    const first = parts[at]
    let next = at + 1
    while (next < parts.length && parts[next].section === first.section) next += 1
    const whole = String(first.sectionBody ?? '')
    let found = whole === '' ? -1 : source.indexOf(whole, cursor)
    if (found < 0 && whole !== '') found = source.indexOf(whole)
    if (found >= 0) {
      let lead = 0
      while (lead < whole.length && isPrefixBlank(whole[lead])) lead += 1
      if (lead >= whole.length) lead = 0
      const start = found + lead
      const end = found + whole.length
      const paragraphs = []
      for (let item = at; item < next; item += 1) {
        paragraphs.push({ index: parts[item].index, title: parts[item].title, body: parts[item].body })
      }
      sections.push({
        start,
        end,
        index: first.section,
        partStart: at,
        partEnd: next - 1,
        paragraphs,
        title: String(first.sectionTitle ?? '（前言）'),
        heading: first.heading === true,
        level: Number(first.level) || 0,
        original: source.slice(start, end),
      })
      cursor = end
    }
    at = next
  }
  return sections
}

function matchSection(sections, source, anchor) {
  if (sections.length === 0) return null
  const wanted = sectionText(anchor?.original)
  if (wanted !== '') {
    const hits = sections.filter((section) => sectionText(source.slice(section.start, section.end)) === wanted)
    if (hits.length === 1) return hits[0]
    // 便签正文常常只是节里的某一段（sources.mjs 按段落拆卡）：按段落原文再找唯一的节。
    const byParagraph = sections.filter((section) => (
      section.paragraphs.some((paragraph) => sectionText(paragraph.body) === wanted)
    ))
    if (byParagraph.length === 1) return byParagraph[0]
  }
  const index = Number(anchor?.index)
  const title = String(anchor?.title ?? '')
  if (Number.isInteger(index) && index >= 0) {
    const hit = sections.find((section) => section.index === index && section.title === title)
    if (hit !== undefined) return hit
  }
  // 便签的 meta.index 是段落序号而不是小节序号：认那一枚段落自己的标题（或整节标题）。
  if (Number.isInteger(index) && index >= 0) {
    const byPart = sections.filter((section) => {
      const paragraph = section.paragraphs.find((item) => item.index === index)
      if (paragraph === undefined) return false
      return title === '' || paragraph.title === title || section.title === title
    })
    if (byPart.length === 1) return byPart[0]
  }
  if (title !== '') {
    const same = sections.filter((section) => section.title === title)
    if (same.length === 1) return same[0]
  }
  return null
}

/**
 * 锚定小节：先按归一化正文唯一匹配（整节原文，或节里某一段的原文——便签常按段落
 * 拆卡），再按 index + title（index 既可以是小节序号，也可以是段落序号），最后按
 * 唯一同 title。三级都不命中返回 null（调用方据此原样返回，不猜）。
 *
 * @param {string} text - 文件正文。
 * @param {{original?:string,index?:number,title?:string}} anchor - 锚点。
 * @returns {{start:number,end:number,index:number,title:string,original:string}|null} 区间。
 */
export function findSection(text, anchor) {
  const source = String(text ?? '')
  const hit = matchSection(listSections(source), source, anchor)
  if (hit === null) return null
  return { start: hit.start, end: hit.end, index: hit.index, title: hit.title, original: hit.original }
}

/**
 * 把整节正文换成本文：只在 [start,end) 切片替换，区间外字节不动。
 *
 * 新正文的换行统一为探测到的 eol；结尾换行数量沿用原小节（原文以几个换行结尾，
 * 替换后仍以同样多的换行结尾），所以相邻空行数量不变。
 *
 * @param {string} text - 文件正文。
 * @param {object} anchor - 见 {@link findSection}。
 * @param {string} newBody - 新小节正文（含标题行）。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function replaceSection(text, anchor, newBody) {
  const source = String(text ?? '')
  const hit = findSection(source, anchor)
  if (hit === null) return { text: source, changed: false }
  const style = detectStyle(source)
  const body = cleanBody(newBody, style.eol)
  if (body === '') return removeSection(source, anchor)
  const current = source.slice(hit.start, hit.end)
  const trailing = splitTrailingNewlines(current)
  const replacement = body + style.eol.repeat(trailing.count)
  if (replacement === current) return { text: source, changed: false }
  return { text: source.slice(0, hit.start) + replacement + source.slice(hit.end), changed: true }
}

/**
 * 删掉一整节：只切掉 [start,end)，再就地把删除点两侧多余的换行压到最多 3 个
 * （最多 2 个空行）。压缩只动删除点附近纯空白字节，别处一个字节都不碰。
 *
 * @param {string} text - 文件正文。
 * @param {object} anchor - 见 {@link findSection}。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function removeSection(text, anchor) {
  const source = String(text ?? '')
  const hit = findSection(source, anchor)
  if (hit === null) return { text: source, changed: false }
  const style = detectStyle(source)
  const before = source.slice(0, hit.start)
  const after = source.slice(hit.end)
  const out = capJunction(before, after, style.eol)
  return { text: out, changed: out !== source }
}

function capJunction(before, after, eol, max = 3) {
  if (before === '' || after === '') return before + after
  const trailing = splitTrailingNewlines(before)
  const leadEnd = leadingNewlineEnd(after)
  const lead = after.slice(0, leadEnd)
  const leadCount = countNewlines(lead)
  const total = trailing.count + leadCount
  if (total <= max) return before + after
  const keepHead = Math.min(trailing.count, max)
  const keepLead = Math.min(leadCount, max - keepHead)
  return trailing.head + eol.repeat(keepHead) + takeNewlines(lead, keepLead) + after.slice(leadEnd)
}

/**
 * 插入新小节：`at` 是 0-based 小节序号（插到该小节之前）或 'end'。
 *
 * 新小节与相邻小节之间留 1 个空行；正文换行统一为 eol；文件为空时直接返回正文
 * （原文以 eol 结尾才补一个 eol）；末尾没有换行的文件插入后仍然没有尾换行。
 *
 * @param {string} text - 文件正文。
 * @param {string} body - 新小节正文（含标题行）。
 * @param {{at?:number|'end'}} [options] - 插入位置。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function insertSection(text, body, options = {}) {
  const at = options.at === undefined ? 'end' : options.at
  const source = String(text ?? '')
  const style = detectStyle(source)
  const core = cleanBody(body, style.eol)
  if (core === '') return { text: source, changed: false }
  if (sectionText(source) === '') {
    const prefix = style.bom ? BOM : ''
    const tail = source.endsWith('\n') ? style.eol : ''
    const out = prefix + core + tail
    return { text: out, changed: out !== source }
  }
  const numericAt = typeof at === 'string' && at.trim() === '' ? Number.NaN : Number(at)
  if (Number.isFinite(numericAt)) {
    const sections = listSections(source)
    const position = Math.trunc(numericAt)
    const target = sections.find((section) => section.index === position) ?? sections[position]
    if (target !== undefined) {
      const head = source.slice(0, target.start)
      const trailing = splitTrailingNewlines(head)
      const separator = sectionText(head) === ''
        ? ''
        : (trailing.count >= 2 ? '' : style.eol.repeat(2 - trailing.count))
      const out = head + separator + core + style.eol + style.eol + source.slice(target.start)
      return { text: out, changed: out !== source }
    }
  }
  const trailing = splitTrailingNewlines(source)
  const separator = trailing.count >= 2 ? '' : style.eol.repeat(2 - trailing.count)
  const tail = trailing.count >= 1 ? style.eol : ''
  const out = source + separator + core + tail
  return { text: out, changed: out !== source }
}

/**
 * 只改小节第一行的 ATX 标题文本：保留 `#` 级数、`#` 后的空白与行尾。
 * 没有标题时在正文前补 `## ` + title + eol + eol。
 *
 * @param {string} text - 文件正文。
 * @param {object} anchor - 见 {@link findSection}。
 * @param {string} title - 新标题。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function retitleSection(text, anchor, title) {
  const source = String(text ?? '')
  const hit = findSection(source, anchor)
  if (hit === null) return { text: source, changed: false }
  const clean = String(title ?? '').split('\r').join(' ').split('\n').join(' ').trim()
  if (clean === '') return { text: source, changed: false }
  const style = detectStyle(source)
  const firstEnd = lineEndAt(source, hit.start, hit.end)
  const raw = source.slice(hit.start, firstEnd)
  const bare = raw.endsWith('\n') ? raw.slice(0, raw.endsWith('\r\n') ? -2 : -1) : raw
  const rest = raw.slice(bare.length)
  const parsed = splitAtxLine(bare)
  if (parsed !== null) {
    const line = parsed.prefix + clean + parsed.suffix + rest
    const out = source.slice(0, hit.start) + line + source.slice(firstEnd)
    return { text: out, changed: out !== source }
  }
  const out = source.slice(0, hit.start) + '## ' + clean + style.eol + style.eol + source.slice(hit.start)
  return { text: out, changed: out !== source }
}

/** 拆一行 ATX 标题：级数、`#` 后的空白、标题文本、行尾空白。 */
function splitAtxLine(line) {
  let level = 0
  while (level < line.length && line[level] === '#') level += 1
  if (level < 1 || level > 6 || level >= line.length) return null
  if (line[level] !== ' ' && line[level] !== '\t') return null
  let cursor = level
  while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1
  let end = line.length
  while (end > cursor && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1
  return { level, prefix: line.slice(0, cursor), suffix: line.slice(end) }
}

/**
 * 重排小节：`anchors` 是期望顺序。仅当它恰好覆盖全部小节且是原小节的排列时执行：
 * 各节正文（去掉首尾空白行）按新顺序用 1 个空行拼接，首尾保留原文的 BOM、
 * 开头空白与结尾换行语义；否则 changed: false 原样返回。
 *
 * @param {string} text - 文件正文。
 * @param {Array<object>} anchors - 期望顺序的锚点数组。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function reorderSections(text, anchors) {
  const source = String(text ?? '')
  const sections = listSections(source)
  const list = Array.isArray(anchors) ? anchors : []
  if (sections.length === 0 || list.length !== sections.length) return { text: source, changed: false }
  let cursor = sections[0].start
  for (const section of sections) {
    if (section.start < cursor) return { text: source, changed: false }
    if (sectionText(source.slice(cursor, section.start)) !== '') return { text: source, changed: false }
    cursor = section.end
  }
  if (sectionText(source.slice(cursor)) !== '') return { text: source, changed: false }
  const used = new Set()
  const order = []
  for (const anchor of list) {
    const remaining = sections.filter((section) => !used.has(section))
    const hit = matchSection(remaining, source, anchor)
    if (hit === null) return { text: source, changed: false }
    used.add(hit)
    order.push(hit)
  }
  if (used.size !== sections.length) return { text: source, changed: false }
  // 没有标题的前言只能待在文件开头：挪到中间会并进上一节，结构被吃掉，直接拒绝。
  for (let index = 0; index < order.length; index += 1) {
    if (order[index].heading !== true && index !== 0) return { text: source, changed: false }
  }
  const style = detectStyle(source)
  const prefix = source.slice(0, sections[0].start)
  const chunks = order.map((section) => trimNewlines(source.slice(section.start, section.end)))
  const joined = chunks.join(style.eol + style.eol)
  const tail = source.endsWith('\n') ? style.eol : ''
  const out = prefix + joined + tail
  return { text: out, changed: out !== source }
}

/* ───────────────────────── 卡片（段落）级操作 ─────────────────────────
 *
 * sources.mjs 把每个小节按空行再拆成若干「段落卡」：
 *
 *   # A          ← 小节标题（属于第一张卡）
 *   
 *   First        ← 卡 1 的正文
 *   
 *   Second       ← 卡 2
 *   
 *   # B          ← 下一节
 *
 * 面板上用户看到的是**卡**，编辑的也是卡。过去 replaceSection/removeSection 直接
 * 按整节操作，于是「只改 First」会把 Second 一起吃掉。这里补一组按卡的等价操作，
 * 边界与 splitInstructionText 完全一致（围栏里的空行不切、标题前的纯空白并进首卡）。
 */

/**
 * 精确切掉一段区间，不做接缝压缩。
 *
 * 「关闭」用它：切掉的字节与放回去的字节必须完全一致，中间不能有任何规范化。
 * 区间从 0 开始时 BOM 留在文件里（它是文件属性，不属于这一段）。
 *
 * @param {string} text - 文件正文。
 * @param {{start:number,end:number}} range - 区间。
 * @returns {{text:string, changed:boolean, removed:string}} 结果。
 */
export function cutRange(text, range) {
  const source = String(text ?? '')
  const start = Number(range?.start)
  const end = Number(range?.end)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > source.length || end <= start) {
    return { text: source, changed: false, removed: '' }
  }
  const keepsBom = start === 0 && source.startsWith(BOM)
  // BOM 留在文件里，也**不**进暂存：它是文件属性，不是这一段的内容。把它一起
  // 暂存再插回去，重开时就会出现两个 BOM。
  const removed = source.slice(keepsBom ? 1 : start, end)
  const out = source.slice(0, start) + (keepsBom ? BOM : '') + source.slice(end)
  return { text: out, changed: out !== source, removed, offset: start + (keepsBom ? 1 : 0) }
}

/**
 * 列出全部段落卡，带原始偏移。
 *
 * 每张卡：`{ start, end, section, index, title, body }`。`start`/`end` 是原始 UTF-16
 * 偏移，`body` 是原文切片（可能带 BOM、CRLF 与结尾空行）。
 *
 * @param {string} text - 文件正文。
 * @returns {Array<object>} 卡片。
 */
export function listParagraphs(text) {
  const source = String(text ?? '')
  const parts = splitInstructionText(source)
  const cards = []
  let cursor = 0
  for (const part of parts) {
    const body = String(part.body ?? '')
    if (body === '') continue
    // 段落正文在原文里是连续的一段；用单调游标定位，保证同文段落按出现顺序认领，
    // 也保证区间外（BOM、节间空行）不会被算进任何一张卡。
    let found = source.indexOf(body, cursor)
    if (found < 0) found = source.indexOf(body)
    if (found < 0) continue
    cards.push({
      start: found,
      end: found + body.length,
      section: Number(part.section) || 0,
      index: Number(part.index) || 0,
      title: String(part.title ?? ''),
      body,
    })
    cursor = found + body.length
  }
  return cards
}

/**
 * 锚定一张卡。
 *
 * 匹配顺序与 {@link matchSection} 同构，但只在卡这一级比较：
 * 1. 归一化正文唯一相同（最常见：便签的 `original` 就是这张卡的正文）；
 * 2. 段落序号 + 标题（便签的 `meta.index` 是段落序号）；
 * 3. 唯一同标题。
 *
 * 三级都不命中返回 null，调用方据此原样返回——不猜、不整节替换。
 *
 * @param {string} text - 文件正文。
 * @param {{original?:string,index?:number,title?:string}} anchor - 锚点。
 * @returns {object|null} 卡片。
 */
export function findParagraphRange(text, anchor) {
  const cards = listParagraphs(text)
  if (cards.length === 0) return null
  // 按位置定位：重置要用它。改写之后原文已经不在文件里了（那张卡的正文就是改
  // 写后的内容），只能按「第几张卡」找回来，否则「恢复原文」永远找不到目标。
  if (anchor?.byIndex === true) {
    const index = Number(anchor?.index)
    const card = Number.isInteger(index) ? cards.find((entry) => entry.index === index) ?? null : null
    if (card === null) return null
    return { ...card, first: card, last: card, original: card.body }
  }
  const wanted = sectionText(anchor?.original)
  // 便签记的原文可能**跨多张卡**：`# A` 的标题行与它下面第一段在切分上是两张
  // （标题卡 + 段落卡），但面板上「第一段」这张便签的原文常常是「标题 + 首段」。
  // 因此先在「连续若干张卡的拼接」里找：命中就按这段区间整体替换 / 删除，
  // 区间之外（Second、下一节、BOM）一律不动。
  if (wanted !== '') {
    const index = Number(anchor?.index)
    const title = String(anchor?.title ?? '')
    const spans = []
    const MAX_SPAN = 8
    for (let start = 0; start < cards.length; start += 1) {
      for (let end = start; end < Math.min(cards.length, start + MAX_SPAN); end += 1) {
        const from = cards[start].start
        const to = cards[end].end
        if (sectionText(text.slice(from, to)) === wanted) spans.push({ start, end })
      }
    }
    if (spans.length > 0) {
      // 多个跨度都能匹配时优先「单卡」，其次序号 + 标题，最后取最短的那个。
      const single = spans.filter((span) => span.start === span.end)
      const pick = single.length === 1 ? single[0]
        : spans.filter((span) => (Number.isInteger(index) ? cards[span.start].index === index : true)
          && (title === '' || cards[span.start].title === title || cards[span.end].title === title))[0]
          ?? spans.sort((left, right) => (left.end - left.start) - (right.end - right.start))[0]
      return {
        start: cards[pick.start].start,
        end: cards[pick.end].end,
        first: cards[pick.start],
        last: cards[pick.end],
        index: cards[pick.start].index,
        section: cards[pick.start].section,
        title: cards[pick.start].title,
        original: text.slice(cards[pick.start].start, cards[pick.end].end),
      }
    }
  }
  // 最后一招：锚点可能只是**某张卡里的一段**（例如 "# A\n\nFirst" 这张标题卡在
  // 有 BOM 时被拆成两张，没有 BOM 时 First 并进了标题卡）。这时按「归一化后相等」
  // 在原文里逐字符找一段连续区间，再把结尾的空白一起吃进来。
  if (wanted !== '') {
    const found = locateSpan(text, wanted)
    if (found !== null) {
      const containing = cards.filter((card) => card.start <= found.start && card.end >= found.end)
      const first = containing[0] ?? cards.find((card) => card.start === found.start) ?? cards[0]
      const last = containing[containing.length - 1] ?? first
      return {
        start: found.start,
        end: found.end,
        first,
        last,
        index: first.index,
        section: first.section,
        title: first.title,
        original: text.slice(found.start, found.end),
      }
    }
  }
  const single = findParagraph(text, anchor)
  if (single === null) return null
  return { ...single, first: single, last: single, original: single.body }
}

/**
 * 在原文里按「归一化后相等」定位一段连续区间。
 *
 * 便签记的正文是归一化过的（CRLF 折成 LF、首尾 trim），磁盘上可能带 BOM、CRLF
 * 和结尾空行。这里逐起点试几种长度，找到第一段归一化后与锚点相等的区间，再把
 * 紧随其后的空白一起吃进来（那一行属于这一段，不属于下一段）。
 *
 * @param {string} text - 原文。
 * @param {string} wanted - 已归一化的锚点。
 * @returns {{start:number, end:number}|null} 区间；找不到为 null。
 */
function locateSpan(text, wanted) {
  const source = String(text ?? '')
  const breaks = wanted.split('\n').length - 1
  for (let start = 0; start < source.length; start += 1) {
    // 归一化长度 = 锚点长度 + 被折掉的 CR 数量（0 / 1 / 2 倍都试）。",
    for (const extra of [0, breaks, breaks * 2]) {
      const end = start + wanted.length + extra
      if (end > source.length) continue
      if (sectionText(source.slice(start, end)) !== wanted) continue
      let tail = end
      while (tail < source.length && (source[tail] === ' ' || source[tail] === '\t' || source[tail] === '\n' || source[tail] === '\r')) tail += 1
      // 必须停在词/行边界上：否则 "First" 会匹配到 "FirstChanged" 的前五个字符，
      // 一次「关闭」就把一张卡从中间切成 "Changed"。
      if (tail < source.length && !/\s/.test(source[tail]) && source[tail - 1] !== '\n' && source[tail - 1] !== '\r') continue
      return { start, end: tail }
    }
  }
  return null
}

/**
 * 锚定一张卡。
 *
 * @param {string} text - 文件正文。
 * @param {{original?:string,index?:number,title?:string}} anchor - 锚点。
 * @returns {object|null} 卡片。
 */
export function findParagraph(text, anchor) {
  const cards = listParagraphs(text)
  if (cards.length === 0) return null
  if (anchor?.byIndex === true) {
    const index = Number(anchor?.index)
    return (Number.isInteger(index) ? cards.find((card) => card.index === index) : undefined) ?? null
  }
  const wanted = sectionText(anchor?.original)
  if (wanted !== '') {
    const hits = cards.filter((card) => sectionText(card.body) === wanted)
    if (hits.length === 1) return hits[0]
    // 同一段正文出现多次时不能瞎选：退回序号 + 标题再认一次。
    if (hits.length > 1) {
      const index = Number(anchor?.index)
      const title = String(anchor?.title ?? '')
      const precise = hits.filter((card) => (Number.isInteger(index) ? card.index === index : true)
        && (title === '' || card.title === title))
      if (precise.length === 1) return precise[0]
    }
  }
  const index = Number(anchor?.index)
  const title = String(anchor?.title ?? '')
  if (Number.isInteger(index) && index >= 0) {
    const hit = cards.find((card) => card.index === index && (title === '' || card.title === title))
    if (hit !== undefined) return hit
  }
  if (title !== '') {
    const same = cards.filter((card) => card.title === title)
    if (same.length === 1) return same[0]
  }
  return null
}

/**
 * 把一张卡换成本文，其它卡与相邻空行原样保留。
 *
 * 新正文的换行统一为探测到的 eol；结尾换行数量沿用这张卡（原文以几个换行结尾，
 * 替换后仍以同样多的换行结尾），所以「First 与 Second 之间的空行」不会被改动。
 *
 * @param {string} text - 文件正文。
 * @param {object} anchor - 见 {@link findParagraph}。
 * @param {string} newBody - 新卡正文。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function replaceParagraph(text, anchor, newBody) {
  const source = String(text ?? '')
  const hit = findParagraphRange(source, anchor)
  if (hit === null) return { text: source, changed: false }
  const style = detectStyle(source)
  const body = cleanBody(newBody, style.eol)
  if (body === '') return removeParagraph(source, anchor)
  const current = source.slice(hit.start, hit.end)
  const trailing = splitTrailingNewlines(current)
  const replacement = body + style.eol.repeat(trailing.count)
  if (replacement === current) return { text: source, changed: false }
  // 区间从 0 开始时可能把 BOM 包了进去：BOM 是文件属性，不属于这张卡，
  // 必须原样留在最前面，否则一次编辑就把它吃掉。区间不从 0 开始时前缀里本来
  // 就带着 BOM，原样保留即可。
  const keepsBom = hit.start === 0 && current.startsWith(BOM)
  const prefix = keepsBom ? BOM : source.slice(0, hit.start)
  const body0 = keepsBom && replacement.startsWith(BOM) ? replacement.slice(1) : replacement
  return { text: prefix + body0 + source.slice(hit.end), changed: true }
}

/**
 * 删掉一张卡，保留同节里的其它卡。
 *
 * 删除点两侧的纯空白压到最多 2 个换行（1 个空行）；别的字节一个都不动。
 * 这一节被删空时，小节标题行也一并清掉——只留一个空标题是坏结构。
 *
 * @param {string} text - 文件正文。
 * @param {object} anchor - 见 {@link findParagraph}。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function removeParagraph(text, anchor) {
  const source = String(text ?? '')
  const hit = findParagraphRange(source, anchor)
  if (hit === null) return { text: source, changed: false }
  // 精确切片：只切掉这张卡自己的字节，**不做**接缝压缩。
  //
  // 以前这里把删除点两侧的换行压到最多 2 个，于是「关闭再开启」会少一个空行：
  // 关掉时压掉的空行并不在这张卡的原样字节里，拼回去就再也补不回来。卡片区间
  // 本身就带自己的结尾空行，直接切是无损的——重开时原样放回即可逐字节还原。
  //
  // 删掉的是从 0 开始的卡时，BOM 要留下：它是文件属性，不是这张卡的内容。
  const keepsBom = hit.start === 0 && source.startsWith(BOM)
  const before = source.slice(0, hit.start) + (keepsBom ? BOM : '')
  const after = source.slice(hit.end)
  const out = before + after
  return { text: out, changed: out !== source }
}

/**
 * 按卡重排：`anchors` 是同一份文件里全部卡的期望顺序。
 *
 * 只有当 anchors 恰好覆盖全部卡、且是原卡的排列时才执行；卡之间用原文里那张卡
 * 自己的结尾换行数保持分隔，整体只重排、不改写任何卡的正文。
 *
 * @param {string} text - 文件正文。
 * @param {Array<object>} anchors - 期望顺序的锚点。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function reorderParagraphs(text, anchors) {
  const source = String(text ?? '')
  const cards = listParagraphs(source)
  const list = Array.isArray(anchors) ? anchors : []
  if (cards.length === 0 || list.length !== cards.length) return { text: source, changed: false }
  // 卡片区间必须首尾相接、中间只有空白：否则重排会丢掉未覆盖的字节。
  let cursor = 0
  for (const card of cards) {
    if (sectionText(source.slice(cursor, card.start)) !== '') return { text: source, changed: false }
    cursor = card.end
  }
  if (sectionText(source.slice(cursor)) !== '') return { text: source, changed: false }
  const used = new Set()
  const order = []
  for (const anchor of list) {
    const remaining = cards.filter((card) => !used.has(card))
    const wanted = sectionText(anchor?.original)
    let hit = wanted === '' ? null : remaining.find((card) => sectionText(card.body) === wanted) ?? null
    if (hit === null) {
      const index = Number(anchor?.index)
      if (Number.isInteger(index)) hit = remaining.find((card) => card.index === index) ?? null
    }
    if (hit === null) return { text: source, changed: false }
    used.add(hit)
    order.push(hit)
  }
  if (used.size !== cards.length) return { text: source, changed: false }
  const style = detectStyle(source)
  const prefix = source.slice(0, cards[0].start)
  const chunks = order.map((card) => trimNewlines(source.slice(card.start, card.end)))
  const joined = chunks.join(style.eol + style.eol)
  const tail = source.endsWith('\n') ? style.eol : ''
  const out = prefix + joined + tail
  return { text: out, changed: out !== source }
}

/**
 * 取出若干卡的原样字节，供「关闭」时暂存。
 *
 * 存的是**原文切片**而不是归一化正文：重开时要原样放回去，BOM、CRLF、结尾空行
 * 都必须与关掉之前逐字节相同。
 *
 * @param {string} text - 文件正文。
 * @param {Array<object>} anchors - 要取的卡。
 * @returns {Array<{body:string, index:number, section:number, title:string}>} 暂存项。
 */
export function extractParagraphs(text, anchors) {
  const source = String(text ?? '')
  const out = []
  for (const anchor of Array.isArray(anchors) ? anchors : []) {
    const hit = findParagraphRange(source, anchor)
    if (hit === null) continue
    out.push({
      body: source.slice(hit.start, hit.end),
      index: hit.index,
      section: hit.section,
      title: hit.title,
      // 字节偏移：重开时按它插回原位。只记卡序号是不够的——删掉一张卡之后，
      // 后面所有卡的序号都会前移，按序号插回会错位（实测丢一个空行、多一个空行）。
      offset: hit.start,
    })
  }
  return out
}

/**
 * 把暂存的卡放回文件。
 *
 * `at` 是期望的卡序号（放回第几张卡之前），越界或找不到锚点时追加到末尾；
 * 放回的是逐字节原文，不再做任何换行规范化。
 *
 * @param {string} text - 文件正文。
 * @param {string} body - 暂存的原文切片。
 * @param {{at?:number}} [options] - 位置。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function restoreParagraph(text, body, options = {}) {
  const source = String(text ?? '')
  const chunk = String(body ?? '')
  if (chunk === '' || sectionText(chunk) === '') return { text: source, changed: false }
  const at = Number(options.at)
  const offset = Number(options.offset)
  const cards = listParagraphs(source)
  // 优先用字节偏移插回：它是这张卡被切掉时的确切位置，不受其它卡序号变化影响。
  // 偏移处的前缀必须仍与切掉时一致（文件没被外部改过），否则退回按卡序号定位。
  if (Number.isInteger(offset) && offset >= 0 && offset <= source.length
    && (options.prefix === undefined || source.slice(0, offset) === options.prefix)) {
    const out = source.slice(0, offset) + chunk + source.slice(offset)
    return { text: out, changed: out !== source }
  }
  const target = Number.isInteger(at) ? cards.find((card) => card.index === at) ?? cards[at] : undefined
  // 原样插回：chunk 里已经带着它自己的结尾空行，**不要再补分隔空行**。
  // 补一个 eol+eol 就会在「关闭再开启」之后多出空行，文件也不再与关掉之前相同。
  const into = target !== undefined ? target.start : source.length
  const out = source.slice(0, into) + chunk + source.slice(into)
  return { text: out, changed: out !== source }
}
