/**
 * 来源便签：把宿主拼进请求的三块内容拆成可管理的便签。
 *
 * 三块内容分别是系统提示词的段、工作区指令文件（AGENTS.md / CLAUDE.md）的
 * 小节、以及工具声明。它们本来由内核或别的插件提供；本模块只做三件事：
 *
 * 1. 只读扫描：系统提示词取装配瀑布的基线，工作区指令读磁盘，工具声明读宿主
 *    的工具表；再从内核 / 插件 / 技能文件里建立「这个名字是谁提供的」索引。
 * 2. 拆成便签：一段、一节、一个工具各是一张来源便签，记下来历（内核 / 插件名 /
 *    自定义）、基线正文、开关和用户改写。
 * 3. 临时替代注入：装配时只改内存里的请求，不写内核、插件、技能或 profile 的
 *    任何文件；卸载插件后下一次请求自然恢复原文。
 *
 * 本模块是纯数据层：不订阅事件、不认识 cordis。读写入口由 index.mjs 接线。
 *
 * @module dsh-note-it/sources
 */

import { createHash } from 'node:crypto'

import { renderInstructionText } from './machine.mjs'
import { readSideFile, writeSideFile } from './store.mjs'

/** 来源便签的三种类型。 */
export const SOURCE_TYPES = Object.freeze(['system', 'instructions', 'tool'])

/** 类型在界面上的名字。 */
export const SOURCE_TYPE_LABELS = Object.freeze({
  system: '系统提示词',
  instructions: '工作区指令',
  tool: '工具声明',
})

/** 类型在界面上的顺序。 */
const TYPE_ORDER = Object.freeze({ system: 0, instructions: 1, tool: 2 })

/** 单张便签正文的上限：足够长，又不至于让一次扫描把整份日志写进 JSON。 */
const MAX_BODY_CHARS = 200000

/** 明确由内核提供的系统段前缀；旧数据里被插件扫描污染的归属按它修回。 */
const KERNEL_SECTION_PREFIXES = Object.freeze([
  'sys:harness:', 'sys:deployment:', 'sys:context:', 'sys:ui:', 'sys:app:',
  'sys:runtime:', 'sys:skills:', 'sys:mcp:',
])
const SELF_PLUGIN_NAME = 'dsh-note-it'

/**
 * 判断一个来源名是不是本插件自己。
 *
 * 只做规范化后的精确段匹配：`dsh-note-it-exporter` 这种前缀相同
 * 的第三方插件不能被当成自己，否则会把它真实提供的系统段误迁成内核。
 *
 * @param {unknown} name - 来源名或安装路径。
 * @returns {boolean} 是否本插件。
 */
function isSelfPluginName(name) {
  const normalized = String(name ?? '').replace(/\\/g, '/')
  if (normalized === SELF_PLUGIN_NAME) return true
  return normalized.endsWith('/' + SELF_PLUGIN_NAME) || normalized.includes('/' + SELF_PLUGIN_NAME + '/')
}

/**
 * 旧库迁移：`baseOrigin` 是 2.3.2 才写入的字段。之前的 `origin` 可能已经被
 * 归属扫描污染成插件名（本插件源码里出现段名就被当成提供者）。这里按内核
 * 前缀把基线修回内核，避免「一升级就仍然可删」。
 *
 * 2.3.2 自己也可能在第一次合并时把污染名写进 `baseOrigin`（merge 无条件跟随
 * `origin`），所以这里连「基线是插件名且名字就是本插件」的旧记录一起修。
 *
 * @param {object} entry - 旧便签。
 * @returns {object|undefined} 推断出的基线；无法判断时返回 undefined。
 */
function inferBaseOrigin(entry) {
  if (entry?.type !== 'system') return entry.baseOrigin
  const key = String(entry.key ?? '')
  if (!KERNEL_SECTION_PREFIXES.some((prefix) => key.startsWith(prefix))) return entry.baseOrigin
  const basePolluted = entry.baseOrigin?.kind === 'plugin' && isSelfPluginName(entry.baseOrigin?.name)
  const originPolluted = entry.origin?.kind === 'plugin' && isSelfPluginName(entry.origin?.name)
  // 基线被自己污染时，不管当前 origin 是插件还是已经扫回内核，都必须回内核。
  if (basePolluted || originPolluted) return { kind: 'kernel', name: '内核', detail: '' }
  // 有基线且不是自己污染的，保持基线；真实第三方插件段不能按 `sys:` 前缀一刀切。
  if (entry.baseOrigin !== undefined) return entry.baseOrigin
  // 没有基线、当前来源是真实第三方插件时，也保持插件；只有明确是自己才迁内核。
  return entry.baseOrigin
}

/** 内容去重只看正文，忽略行尾空白与换行风格。 */
function contentHash(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (normalized === '') return ''
  return createHash('sha1').update(normalized).digest('hex')
}

/** 小节原文比对只看正文，忽略首尾空白：磁盘小节常带结尾空行，便签不带。 */
export function sectionText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

/**
 * 路径归一：反斜杠换成正斜杠；Windows 下大小写不敏感。
 *
 * @param {string} path - 绝对路径。
 * @returns {string} 归一后的键。
 */
export function pathKey(path) {
  const text = String(path ?? '').replace(/\\/g, '/')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * 标题的稳定片段：只留可读字符，够区分同一文件里的重复标题。
 *
 * @param {string} title - 标题。
 * @returns {string} 片段。
 */
function slugOf(title) {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug === '' ? 'h' : slug
}

/**
 * 把一份 Markdown 指令文件切成来源便签。
 *
 * 切点有两级：先按围栏外的 ATX 标题切小节，再把每个小节的正文按围栏外的
 * 空行切段。标题行跟随它下面的第一段，不单独成一张卡；没有标题的文件同理
 * 按空行切段。每张便签的正文都是原文的精确切片：把所有未改动的便签按顺序
 * 拼回去，得到的字节与原文一致，连空行都不变。这是「不改文件」的前提。
 *
 * 段落正文包含它后面的空行分隔符；连续空行、文件开头的空行归下一段的前导
 * 空白，拼回去时一个字符都不能少。代码围栏里的空行和 `#` 行都不算切点。
 *
 * 小节第一段沿用旧版的 `sectionIndex:slug` 键，升级前的开关、改名、改写和
 * 排序都落在这一张上；小节里的后续段落用 `p<hash>-s<节号>`（同一节内完全相同
 * 的段落再追加 `-2`、`-3`），这样删掉另一节的同文段落时键不会整体挪位。
 * `keepSections` 里的整节不拆——用户改写过整节时，拆开会把改写硬塞进第一段，
 * 宁可保持一整张。
 *
 * `heading=false` 的段落没有标题可换，标签名只用于面板识别，不会在注入时
 * 凭空补一个 Markdown 标题。
 *
 * @param {string} text - 文件正文。
 * @param {object} [options]
 * @param {Array<string|{index:number,title:string,body:string}>} [options.keepSections] - 不拆分的整节：整节正文，或「节序号 + 标题 + 原文」锚点。
 * @returns {Array<{title:string, level:number, body:string, index:number, slug:string, keyTag:string, heading:boolean, section:number, sectionBody:string, sectionStart:boolean, sectionTag:string, wholeSection:boolean}>} 小节。
 */
export function splitInstructionText(text, { keepSections = [] } = {}) {
  const source = String(text ?? '')
  if (source.trim() === '') return []
  const marks = headingMarks(source)
  const keepBodies = new Set()
  const keepItems = []
  for (const item of Array.isArray(keepSections) ? keepSections : []) {
    if (typeof item === 'string') {
      const normalized = sectionText(item)
      if (normalized !== '') keepBodies.add(normalized)
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const normalized = sectionText(item.body)
    if (normalized !== '') keepBodies.add(normalized)
    keepItems.push(item)
  }

  const sections = []
  if (marks.length === 0) {
    sections.push({
      start: 0, end: source.length, contentStart: 0,
      title: '', level: 0, slug: '', sectionIndex: 0, heading: false,
    })
  } else {
    let leading = ''
    if (marks[0].start > 0) {
      const preface = source.slice(0, marks[0].start)
      if (preface.trim() !== '') {
        sections.push({
          start: 0, end: marks[0].start, contentStart: 0,
          title: '（前言）', level: 0, slug: 'preface', sectionIndex: 0, heading: false,
        })
      } else {
        // 标题前的空白不是独立小节，但也不能丢：没有改写时整篇要按字节还原。
        // 把它并进第一节正文，拼回去仍与磁盘逐字相同。
        leading = preface
      }
    }
    for (let i = 0; i < marks.length; i += 1) {
      const mark = marks[i]
      const end = i + 1 < marks.length ? marks[i + 1].start : source.length
      // 有前言时第一节从标题行开始；只有「标题前的纯空白」才并进第一节，
      // 从 0 开始切，否则前言会被算两遍。
      const start = i === 0 && sections.length === 0 ? 0 : mark.start
      const body = (i === 0 ? leading : '') + source.slice(mark.start, end)
      if (body.trim() === '') continue
      sections.push({
        start, end, contentStart: mark.end,
        title: mark.title, level: mark.level, slug: slugOf(mark.title),
        sectionIndex: sections.length, heading: true,
      })
    }
  }

  // 整节锚点只在前面的「整节原文」找不到对应小节时才启用：磁盘没改时按
  // 原文就能找到真正的节，不能因为节序号前移把前面新插入的节也整节保留。
  const keepAnchors = new Set()
  if (keepItems.length > 0) {
    const sectionTexts = new Set(sections.map((section) => sectionText(source.slice(section.start, section.end))))
    for (const item of keepItems) {
      const bodyText = sectionText(item.body)
      if (bodyText !== '' && sectionTexts.has(bodyText)) continue
      let target = sections.find((section) => (
        section.sectionIndex === Number(item.index) && section.title === String(item.title ?? '')
      ))
      if (target === undefined) {
        const sameTitle = sections.filter((section) => section.title === String(item.title ?? ''))
        if (sameTitle.length === 1) target = sameTitle[0]
      }
      if (target !== undefined) keepAnchors.add(target.sectionIndex + '\u0000' + target.title)
    }
  }

  const parts = []
  const occurrences = new Map()
  const sectioned = marks.length > 0
  for (const section of sections) {
    const sectionBody = source.slice(section.start, section.end)
    if (sectionBody.trim() === '') continue
    const keepWhole = keepBodies.has(sectionText(sectionBody))
      || (section.title !== '' && keepAnchors.has(section.sectionIndex + '\u0000' + section.title))
    // 节指纹用整节正文：同名异文节靠它区分。单节文件改正文时由
    // sectionTagsConflict 的“同标题唯一”放行，普通改段不会丢开关。
    const sectionTag = sectioned ? contentHash(sectionText(sectionBody)).slice(0, 16) : ''
    const ranges = keepWhole
      ? [{ start: section.start, end: section.end }]
      : paragraphRanges(source, section)
    for (let i = 0; i < ranges.length; i += 1) {
      const range = ranges[i]
      const body = source.slice(range.start, range.end)
      const first = i === 0
      let title = ''
      let level = 0
      let slug = ''
      let keyTag = ''
      let heading = false
      if (first && section.heading) {
        title = section.title
        level = section.level
        slug = section.slug
        keyTag = section.sectionIndex + ':' + section.slug
        heading = true
      } else if (first && section.title === '（前言）') {
        title = '（前言）'
        slug = 'preface'
        keyTag = section.sectionIndex + ':preface'
      } else {
        const hash = contentHash(body).slice(0, 8)
        // 有标题的文件按节隔离同文段落：两节各有一段相同正文时，删掉其中
        // 一节不会让另一节的键从 -2 掉回无后缀，开关和改写不会串位。
        const scope = sectioned ? '-s' + section.sectionIndex : ''
        const counter = hash + scope
        const occurrence = (occurrences.get(counter) ?? 0) + 1
        occurrences.set(counter, occurrence)
        const suffix = scope + (occurrence > 1 ? '-' + occurrence : '')
        title = paragraphTitle(body)
        slug = 'p-' + hash + suffix
        keyTag = 'p' + hash + suffix
      }
      parts.push({
        title,
        level,
        body,
        index: parts.length,
        slug,
        keyTag,
        heading,
        section: section.sectionIndex,
        sectionTitle: section.title || '（前言）',
        sectionBody,
        sectionStart: first,
        sectionTag,
        wholeSection: keepWhole,
      })
    }
  }
  return parts
}

/**
 * 从便签里挑出「用户改写过、不能按段落拆」的整节锚点。
 *
 * 旧版便签是一整节，键形如 `ins:<path>#<节序号>:<slug>`。段落化后第一段
 * 沿用这个键，但正文只剩标题和第一段；用户改过整节时不能拆，否则改写会被
 * 塞进第一段、后面的磁盘段落再发一次。这里同时带上整节原文和「节序号 +
 * 标题」两个锚点：磁盘正文改过一段时靠序号 + 标题仍能认出同一节。
 *
 * @param {object[]} notes - 同一份文件（或整个来源库）里的便签。
 * @returns {Array<string|{index:number,title:string,body:string}>} keepSections 参数。
 */
export function keepSectionsOf(notes) {
  const keep = []
  for (const note of Array.isArray(notes) ? notes : []) {
    if (note === null || typeof note !== 'object') continue
    if (note.type !== 'instructions' || note.deleted === true || note.meta?.manual === true) continue
    if (note.body === note.original) continue
    // 新版普通段落卡永远不锁整节：即使它正好是单段节、原文哈希等于节指纹，
    // 磁盘后补第二段时也必须继续按段落扫。只有用户改写过的整节卡才保留。
    if (note.meta?.split === true && note.meta?.wholeSection !== true) continue
    // 只有「整节粒度」的便签才需要保住整节：旧版便签没有 sectionTag，按整节
    // 处理；新版普通第一段也有 sectionTag，但它的原文只是第一段，改它不能
    // 把整节锁死，否则后面的段落会从扫描结果里消失。
    const sectionTag = typeof note.meta?.sectionTag === 'string' ? note.meta.sectionTag : ''
    if (sectionTag !== '' && note.meta?.wholeSection !== true
      && contentHash(sectionText(note.original)).slice(0, 16) !== sectionTag) continue
    const tag = String(note.key ?? '').split('#').pop() ?? ''
    const colon = tag.indexOf(':')
    if (colon > 0) {
      if (tag === '0:all' && String(note.title ?? '') === '全文') continue
      const index = Number(tag.slice(0, colon))
      if (Number.isFinite(index) && String(note.title ?? '') !== '') {
        // 没有 sectionTag 的旧库：如果同一节已经有后续段落兄弟（键里带
        // `-s<节号>` 且序号更大），说明这张已经是拆段后的第一段，不能再
        // 当整节锁住。旧版真正的整节便签没有这种兄弟。
        if (sectionTag === '') {
          const hasSplitSibling = (Array.isArray(notes) ? notes : []).some((other) => (
            other !== null && typeof other === 'object'
            && other !== note
            && other.type === 'instructions'
            && pathKey(other.meta?.path) === pathKey(note.meta?.path)
            && Number(other.meta?.index) > Number(note.meta?.index)
            && String(other.key ?? '').includes('-s' + index)
          ))
          if (hasSplitSibling) continue
        }
        keep.push({ index, title: String(note.title), body: String(note.original ?? '') })
        continue
      }
    }
    keep.push(String(note.original ?? ''))
  }
  return keep
}

/**
 * 围栏外的 ATX 标题。
 *
 * 旧实现用一条带 `m` 的正则扫全文，代码块里的 `# 注释` 也会被当成标题，
 * 把一段代码拆成两节。这里逐行跟踪 ``` / ~~~ 围栏，只认围栏外的标题。
 *
 * @param {string} source - 文件正文。
 * @returns {Array<{start:number,end:number,level:number,title:string}>} 标题行。
 */
function headingMarks(source) {
  const marks = []
  let fence = null
  for (const line of textLines(source, 0, source.length)) {
    const bare = line.text.replace(/\r?\n$/, '')
    if (fence !== null) {
      if (closesFence(bare, fence)) fence = null
      continue
    }
    const open = opensFence(bare)
    if (open !== null) {
      fence = open
      continue
    }
    // 允许行首 BOM：`\uFEFF# Alpha` 是带 BOM 文件的第一行，不能因为多了一个
    // 不可见字符就当成正文——那样整篇会被切成「（前言）」，标题、换位、改名、
    // 关闭全都落不到小节上（实测症状：列表里同时出现 "Alpha" 与 "（前言）"）。
    const match = /^\uFEFF?(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(bare)
    if (match === null) continue
    marks.push({
      start: line.start,
      end: line.end,
      level: match[1].length,
      title: match[2].trim(),
    })
  }
  return marks
}

/**
 * 一节正文的段落区间。
 *
 * 从 `contentStart` 开始逐行看空行；标题行本身不参与切段，标题后的连续空行
 * 也归第一段。围栏里的空行不是切点。返回的区间首尾相接，覆盖整节正文。
 *
 * @param {string} source - 文件正文。
 * @param {object} section - 见 {@link splitInstructionText}。
 * @returns {Array<{start:number,end:number}>} 段落区间。
 */
function paragraphRanges(source, section) {
  const ranges = []
  let chunkStart = section.start
  let seenContent = false
  let fence = null
  let pos = section.contentStart
  while (pos < section.end) {
    const line = nextLine(source, pos, section.end)
    const bare = line.text.replace(/\r?\n$/, '')
    if (fence !== null) {
      if (closesFence(bare, fence)) fence = null
      seenContent = true
      pos = line.end
      continue
    }
    const open = opensFence(bare)
    if (open !== null) {
      fence = open
      seenContent = true
      pos = line.end
      continue
    }
    if (bare.trim() === '') {
      if (seenContent) {
        ranges.push({ start: chunkStart, end: line.end })
        chunkStart = line.end
        seenContent = false
      } else if (ranges.length > 0) {
        // 连续空行全部归**上一段**，不要留给下一段。
        //
        // 不这样归，删掉中间一节（标题没了）之后，后面那张卡的正文会多出一个
        // 前导换行，与扫描时记下的正文对不上，于是重扫会给同一段再建一张便签
        // ——列表里出现两行 "A"（实测症状）。
        ranges[ranges.length - 1].end = line.end
        chunkStart = line.end
      }
    } else {
      seenContent = true
    }
    pos = line.end
  }
  if (chunkStart < section.end) ranges.push({ start: chunkStart, end: section.end })
  const out = []
  for (const range of ranges) {
    if (out.length > 0 && source.slice(range.start, range.end).trim() === '') {
      out[out.length - 1].end = range.end
      continue
    }
    out.push({ ...range })
  }
  return out
}

/**
 * 逐行切分 [from,to)，每行带起止偏移。
 *
 * @param {string} text - 原文。
 * @param {number} from - 起点。
 * @param {number} to - 终点。
 * @returns {Array<{start:number,end:number,text:string}>} 行。
 */
function textLines(text, from, to) {
  const lines = []
  let pos = from
  while (pos < to) {
    const line = nextLine(text, pos, to)
    lines.push(line)
    pos = line.end
  }
  return lines
}

/**
 * 从 pos 取一行；行尾包含换行符，最后一行可能没有换行。
 *
 * @param {string} text - 原文。
 * @param {number} pos - 行首。
 * @param {number} end - 区间终点。
 * @returns {{start:number,end:number,text:string}} 行。
 */
function nextLine(text, pos, end) {
  const nl = text.indexOf('\n', pos)
  const lineEnd = nl < 0 || nl >= end ? end : nl + 1
  return { start: pos, end: lineEnd, text: text.slice(pos, lineEnd) }
}

/**
 * 围栏开头：``` 或 ~~~，允许前置缩进和信息串。
 *
 * @param {string} line - 去掉换行的一行。
 * @returns {{char:string,length:number}|null} 围栏；不是围栏时 null。
 */
function opensFence(line) {
  const match = /^[ \t]*(`{3,}|~{3,})/.exec(line)
  if (match === null) return null
  const token = match[1]
  return { char: token[0], length: token.length }
}

/**
 * 围栏结尾：同种字符、不短于开头、后面只剩空白。
 *
 * @param {string} line - 去掉换行的一行。
 * @param {{char:string,length:number}} fence - 开围栏。
 * @returns {boolean} 是否是闭合行。
 */
function closesFence(line, fence) {
  const match = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)
  return match !== null && match[1][0] === fence.char && match[1].length >= fence.length
}

/**
 * 段落标题：第一个非空行，去掉引用 / 列表标记，过长截断。
 *
 * @param {string} body - 段落正文。
 * @returns {string} 标题。
 */
function paragraphTitle(body) {
  const first = String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '') ?? ''
  const cleaned = first
    .replace(/^>{1,}\s*/, '')
    .replace(/^([-*+]|\d+[.)])\s+/, '')
    .replace(/^#{1,6}\s+/, '')
  if (cleaned === '') return '段落'
  return cleaned.length > 40 ? cleaned.slice(0, 40) + '…' : cleaned
}

/**
 * 便签的键：类型前缀 + 稳定的来源标识。
 *
 * - 系统提示词：`sys:<段名>`
 * - 工作区指令：`ins:<文件键>#<序号>:<标题片段>`
 * - 工具声明：`tool:<工具名>`
 *
 * @param {'system'|'instructions'|'tool'} type - 类型。
 * @param {string} id - 来源标识。
 * @returns {string} 键。
 */
function noteKey(type, id) {
  return (type === 'system' ? 'sys' : type) + ':' + id
}

/**
 * 新建一张来源便签。
 *
 * @param {object} input - 来源描述。
 * @param {number} now - 时间戳。
 * @returns {object} 便签。
 */
function makeNote(input, now) {
  const defaultEnabled = typeof input.defaultEnabled === 'boolean'
    ? input.defaultEnabled
    : input.enabled !== false
  const origin = normalizeOrigin(input.origin)
  return {
    key: input.key,
    type: input.type,
    title: String(input.title ?? ''),
    body: String(input.body ?? ''),
    original: String(input.original ?? input.body ?? ''),
    origin,
    // 不可变的「原本是谁提供的」。旗标可以因为改写临时显示成插件接管，
    // 但内核段的锁定与可删除性永远按这条基线判断。
    baseOrigin: normalizeOrigin(input.baseOrigin ?? input.origin),
    // enabled 是旧版全局开关；v2 起真正的开关按预设存在 enabledByMode 里。
    enabled: defaultEnabled,
    defaultEnabled,
    enabledByMode: normalizeEnabledByMode(input.enabledByMode),
    deleted: false,
    missing: false,
    edited: false,
    order: Number(input.order) || 0,
    createdAt: now,
    updatedAt: now,
    meta: normalizeMeta(input.meta),
  }
}

/**
 * 每个预设的开关：只有显式写下的布尔值才算数，其余一律回落到默认值。
 *
 * @param {object|null} raw - 原始映射。
 * @returns {object} 规整后的映射。
 */
function normalizeEnabledByMode(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object') return out
  for (const [modeId, value] of Object.entries(raw)) {
    if (typeof modeId === 'string' && modeId !== '' && typeof value === 'boolean') out[modeId] = value
  }
  return out
}

/**
 * 这张来源便签在某个预设里是否启用。
 *
 * 默认值跟着便签走：宿主扫描出来的段默认开（新预设也开），手工新建的自定义段
 * 默认关（只在创建它的预设里显式开）。关闭只影响当前预设，不动别的预设。
 *
 * @param {object} note - 来源便签。
 * @param {string} [modeId] - 预设 id；空串表示用默认值。
 * @returns {boolean} 是否启用。
 */
export function enabledIn(note, modeId) {
  if (note === null || note === undefined) return false
  const id = String(modeId ?? '')
  if (id !== '' && note.enabledByMode !== null && typeof note.enabledByMode === 'object'
    && Object.prototype.hasOwnProperty.call(note.enabledByMode, id)) {
    return note.enabledByMode[id] === true
  }
  if (typeof note.defaultEnabled === 'boolean') return note.defaultEnabled
  return note.enabled !== false
}

/**
 * 写开关。给了预设就只改这个预设；没给就是旧版的全局开关。
 *
 * @param {object} note - 来源便签。
 * @param {boolean} enabled - 是否启用。
 * @param {string} [modeId] - 预设 id。
 * @returns {boolean} 是否真的变了。
 */
function setEnabled(note, enabled, modeId) {
  const id = String(modeId ?? '')
  const value = enabled === true
  if (id === '') {
    const changed = note.defaultEnabled !== value || Object.keys(note.enabledByMode ?? {}).length > 0
    note.defaultEnabled = value
    note.enabled = value
    note.enabledByMode = {}
    return changed
  }
  if (note.enabledByMode === null || typeof note.enabledByMode !== 'object') note.enabledByMode = {}
  const changed = note.enabledByMode[id] !== value
  note.enabledByMode[id] = value
  return changed
}

/**
 * 只留下已知的元数据字段，避免旧版本或手工编辑的脏字段一路带下去。
 *
 * @param {object} raw - 原始元数据。
 * @returns {object} 规整后的元数据。
 */
function normalizeMeta(raw) {
  const meta = raw !== null && typeof raw === 'object' ? raw : {}
  const out = {}
  if (typeof meta.section === 'string' && meta.section !== '') out.section = meta.section
  if (typeof meta.path === 'string' && meta.path !== '') out.path = meta.path
  if (typeof meta.display === 'string' && meta.display !== '') out.display = meta.display
  if (typeof meta.scope === 'string' && meta.scope !== '') out.scope = meta.scope
  if (Number.isInteger(meta.index)) out.index = meta.index
  if (Number.isInteger(meta.level)) out.level = meta.level
  if (meta.complete === true) out.complete = true
  if (meta.manual === true) out.manual = true
  if (typeof meta.label === 'string' && meta.label.trim() !== '') out.label = meta.label.trim().slice(0, 80)
  if (Number.isFinite(meta.tagOrder)) out.tagOrder = Number(meta.tagOrder)
  if (meta.archived === true) out.archived = true
  if (typeof meta.modeId === 'string' && meta.modeId !== '') out.modeId = meta.modeId
  if (Number.isFinite(meta.order)) out.order = Number(meta.order)
  if (meta.aggregate === true) out.aggregate = true
  if (meta.split === true) out.split = true
  if (meta.wholeSection === true) out.wholeSection = true
  if (meta.heading === true) out.heading = true
  // 写回磁盘时用：这张便签最后一次看到的文件内容哈希。外部编辑器改过文件后
  // 版本对不上，写回必须拒绝并提示刷新，而不是把别人的改动覆盖掉。
  if (typeof meta.fileRevision === 'string' && meta.fileRevision !== '') out.fileRevision = meta.fileRevision
  // 关闭时暂存的原样字节。**必须持久化**：不写进 meta 就等于把「重开时放回原位」
  // 的唯一凭据丢在内存里，重扫 / 重启之后只剩一个 enabled:false 的空壳，
  // 用户点「重新开启」什么也放不回来。
  if (Array.isArray(meta.stash) && meta.stash.length > 0) {
    const stash = []
    for (const item of meta.stash) {
      if (item === null || typeof item !== 'object') continue
      if (typeof item.body !== 'string') continue
      stash.push({
        body: item.body,
        index: Number.isFinite(item.index) ? Number(item.index) : 0,
        section: Number.isFinite(item.section) ? Number(item.section) : 0,
        title: typeof item.title === 'string' ? item.title : '',
        at: Number.isFinite(item.at) ? Number(item.at) : 0,
        // 字节偏移与前缀：重开时精确定位用，必须一起持久化。
        offset: Number.isFinite(item.offset) ? Number(item.offset) : -1,
        prefix: typeof item.prefix === 'string' ? item.prefix : '',
      })
    }
    if (stash.length > 0) out.stash = stash
  }
  // 首次扫描到的原文。改写会换掉 body，但「恢复原文」要回到这一份；
  // 重扫不能把它覆盖成改写后的正文，否则 reset 变成空操作。
  if (typeof meta.baseOriginal === 'string' && meta.baseOriginal !== '') out.baseOriginal = meta.baseOriginal
  // 由本插件新建的卡：磁盘上真实存在，但「删除」是用户明确要的，可以删。
  if (meta.owned === true) out.owned = true
  if (typeof meta.sectionTag === 'string' && meta.sectionTag !== '') out.sectionTag = meta.sectionTag
  if (typeof meta.sectionTitle === 'string' && meta.sectionTitle !== '') out.sectionTitle = meta.sectionTitle
  if (Number.isFinite(meta.paramsBytes)) out.paramsBytes = Math.max(0, Math.round(Number(meta.paramsBytes)))
  if (typeof meta.package === 'string' && meta.package !== '') out.package = meta.package
  return out
}

/**
 * 默认的空来源库。
 *
 * @returns {object} 状态。
 */
export function emptySourceState() {
  return {
    schemaVersion: 2,
    updatedAt: 0,
    lastScan: null,
    notes: {},
  }
}

/** 插件用过的段名前缀，按先后排列。 */
const LEGACY_SECTION_PREFIXES = ['plastic-memories:', 'dsh-notion-it:', 'notion-it:']

/** 改名后的段名前缀。 */
const SECTION_PREFIX = 'dsh-note-it:'

/**
 * 把便签键与段名上的旧插件名前缀换成新前缀。
 *
 * 只动插件自己生成的段（`plastic-memories:*`、`dsh-notion-it:*`）：扫描出来的宿主段名
 * （`tool:read`、`deployment:persona-prefix` 等）本来就是宿主的，不能跟着插件改名。
 * 插件中途改过两次名，两个旧前缀都得认，否则升级一次就丢一次存档。
 *
 * @param {object} raw - 反序列化后的库。
 * @returns {object} 迁移后的库；没有旧前缀时原样返回。
 */
function renameLegacySections(raw) {
  const notes = raw.notes !== null && typeof raw.notes === 'object' ? raw.notes : null
  if (notes === null) return raw
  // 键是 `sys:plastic-memories:machine-prompt` 这种带类型前缀的形式，旧前缀不一定
  // 在开头；按整段替换，只认插件自己的那几段。
  const rename = (value) => {
    if (typeof value !== 'string') return value
    let out = value
    for (const prefix of LEGACY_SECTION_PREFIXES) {
      if (out.includes(prefix)) out = out.split(prefix).join(SECTION_PREFIX)
    }
    return out
  }
  const out = {}
  let changed = false
  for (const [key, entry] of Object.entries(notes)) {
    const nextKey = rename(key)
    if (nextKey !== key) changed = true
    if (entry === null || typeof entry !== 'object') {
      out[nextKey] = entry
      continue
    }
    const section = entry.meta?.section
    const nextSection = rename(section)
    if (nextSection !== section) {
      changed = true
      out[nextKey] = { ...entry, meta: { ...entry.meta, section: nextSection } }
      continue
    }
    out[nextKey] = entry
  }
  if (!changed) return raw
  return { ...raw, notes: out }
}

/**
 * 把磁盘上的状态规整成已知形状。
 *
 * 来源便签不是用户手写的记忆库：字段不合法就丢掉，最多损失一张便签的显示，
 * 不能让整块功能因为旧版本残留而无法加载。
 *
 * @param {object|null} raw - 反序列化结果。
 * @returns {object} 状态。
 */
export function normalizeSourceState(raw) {
  const state = emptySourceState()
  if (raw === null || typeof raw !== 'object') return state
  // 旧版本写下的段名带着旧插件名前缀（plastic-memories:...）。改名只改了代码里
  // 新建的段名，已经落盘的便签仍带着旧前缀；不迁移的话，这些段在装配时对不上
  // 任何真实段名，会一直显示成「缺失」，而用户以为它们还在生效。
  raw = renameLegacySections(raw)
  state.updatedAt = Number(raw.updatedAt) || 0
  if (raw.lastScan !== null && typeof raw.lastScan === 'object') {
    state.lastScan = {
      at: Number(raw.lastScan.at) || 0,
      scanned: raw.lastScan.scanned !== null && typeof raw.lastScan.scanned === 'object' ? raw.lastScan.scanned : {},
      summary: raw.lastScan.summary !== null && typeof raw.lastScan.summary === 'object' ? raw.lastScan.summary : {},
      duplicateKeys: Array.isArray(raw.lastScan.duplicateKeys) ? raw.lastScan.duplicateKeys.slice(0, 50) : [],
    }
  }
  const notes = raw.notes !== null && typeof raw.notes === 'object' ? raw.notes : {}
  for (const [key, entry] of Object.entries(notes)) {
    if (entry === null || typeof entry !== 'object') continue
    if (!SOURCE_TYPES.includes(entry.type)) continue
    if (typeof entry.body !== 'string') continue
    const note = makeNote({
      key,
      type: entry.type,
      title: entry.title,
      body: entry.body,
      original: typeof entry.original === 'string' ? entry.original : entry.body,
      origin: entry.origin,
      baseOrigin: inferBaseOrigin({ ...entry, key }),
      enabled: entry.enabled !== false,
      defaultEnabled: typeof entry.defaultEnabled === 'boolean' ? entry.defaultEnabled : entry.enabled !== false,
      enabledByMode: entry.enabledByMode,
      order: entry.order,
      meta: entry.meta,
    }, Number(entry.createdAt) || 0)
    note.deleted = entry.deleted === true
    note.gravestoneText = typeof entry.gravestoneText === 'string' ? entry.gravestoneText : ''
    note.missing = entry.missing === true
    note.edited = note.body !== note.original
    note.updatedAt = Number(entry.updatedAt) || note.createdAt
    state.notes[key] = note
  }
  return state
}

/**
 * 合并一次扫描结果。
 *
 * 这一函数是「重新安装能继承」的核心：
 * - 同键已存在：保留用户的开关、改写与删除标记，只把基线正文更新到最新；
 * - 同键不存在但正文已有一份（同一段规则在另一个 AGENTS.md 里重复出现）：跳过，
 *   记一条去重记录，不再生成第二张一样的便签；
 * - 本次没扫到的来源：标记 missing，不删除——插件可能只是暂时没装回来；
 * - 内核便签永远不因为是「重新扫描」而消失。
 *
 * @param {object} state - 来源库状态（就地修改）。
 * @param {object[]} discovered - 扫描得到的来源。
 * @param {object} [options]
 * @param {number} [options.now] - 时间戳。
 * @param {object} [options.scanned] - 扫描范围统计。
 * @param {object} [options.families] - 本次真正扫到的类型；没扫到的类型不标记缺失。
 * @returns {{state:object, summary:object, created:string[], updated:string[], hidden:string[], duplicates:object[], missing:string[]}} 合并结果。
 */
export function mergeSourceNotes(state, discovered, { now = Date.now(), scanned = {}, families = {}, paths = null } = {}) {
  const created = []
  const updated = []
  const unchanged = []
  const hidden = []
  const duplicates = []
  const missing = []
  const seen = new Set()
  const list = Array.isArray(discovered) ? discovered : []

  // 扫描项可能只是旧整节的第一段：同时拿「本段正文」和「整节正文」当锚点，
  // 旧便签（原文是整节）才能认回该节第一段，而不是因为正文只剩第一段就
  // 被新建便签顶掉。第二段及以后没有 sectionStart，只按本段正文匹配。
  const entryAnchors = (entry) => {
    const anchors = [sectionText(entry.body)]
    if (entry.meta?.sectionStart === true && sectionText(entry.meta.sectionBody) !== '') {
      anchors.push(sectionText(entry.meta.sectionBody))
    }
    return anchors
  }
  const entryMatches = (entry, text) => entryAnchors(entry).includes(text)
  // 两张普通段落便签可能正文完全相同（两节各一个 repeat），但属于不同的
  // 父节。节指纹不同时不能互相认领，否则删掉前一节会把后一节的停用状态
  // 一起带走。整节便签不参与该判断：用户改写过整节时，磁盘改正文也要能
  // 靠节号 + 标题锚点留住改写。
  const sectionTagsConflict = (note, entry) => {
    if (note?.meta?.split !== true || note?.meta?.wholeSection === true) return false
    if (entry?.meta?.split !== true || entry?.meta?.wholeSection === true) return false
    const left = typeof note.meta?.sectionTag === 'string' ? note.meta.sectionTag : ''
    const right = typeof entry.meta?.sectionTag === 'string' ? entry.meta.sectionTag : ''
    if (left === '' || right === '' || left === right) return false
    const parentLeft = typeof note.meta?.sectionTitle === 'string' ? note.meta.sectionTitle : ''
    const parentRight = typeof entry.meta?.sectionTitle === 'string' ? entry.meta.sectionTitle : ''
    // 父节标题不同就是两节：即使段落标题同为 repeat，也不能互相认领。
    if (parentLeft !== '' && parentRight !== '' && parentLeft !== parentRight) return true
    // 父节标题唯一时，正文改了就是同一节在改：允许重绑，否则用户在节里
    // 加一段，所有段落卡都会失效重发。同名多节时才用指纹严格区分。
    const parent = parentLeft || parentRight
    // 按父节去重计数：同一节的多个段落算一节，不能因为段落多就误判同名多节。
    const sameParent = new Set(list.filter((item) => (
      item !== null && typeof item === 'object'
      && item.type === 'instructions'
      && pathKey(item.meta?.path) === pathKey(entry.meta?.path)
      && String(item.meta?.sectionTitle ?? '') === parent
    )).map((item) => item.meta?.section)).size
    if (parent !== '' && sameParent <= 1) return false
    return true
  }
  // 旧版整节便签第一次被拆成段落时，用户可能把整节关掉。停用状态要传给
  // 同一节的所有新段落，不能只留在第一段、后面几段又默认打开。
  const sectionKeyOf = (entry) => pathKey(entry.meta?.path) + '\u0000' + Number(entry.meta?.section ?? -1)
  const sectionOff = new Map()
  const hasParagraphSibling = (note) => {
    const tag = String(note.key ?? '').split('#').pop() ?? ''
    const colon = tag.indexOf(':')
    if (colon <= 0) return false
    const index = Number(tag.slice(0, colon))
    if (!Number.isFinite(index)) return false
    return Object.values(state.notes).some((other) => (
      other !== note
      && other.type === 'instructions'
      && pathKey(other.meta?.path) === pathKey(note.meta?.path)
      && Number(other.meta?.index) > Number(note.meta?.index)
      && String(other.key ?? '').includes('-s' + index)
    ))
  }
  // 扫描项最终落到哪张便签上：整篇快照迁移不能拿扫描键去 state 里找，
  // 同名冲突时真正的第一节可能被认领到 `~new` 或别的旧键。
  const assigned = new Map()
  // 预配对只认「原文」：改写后的正文可以等所有原文组配完再兜底，不能让
  // 磁盘新插入的同文小节先把改写便签抢走，否则原来的节会被当成新节重发。
  const noteAnchorMatches = (note, entry) => (
    !sectionTagsConflict(note, entry) && entryMatches(entry, noteAnchor(note))
  )
  const noteAnchor = (note) => sectionText(note.deleted
    ? (note.gravestoneText || note.original)
    : note.original)
  const noteMatches = (note, entry) => {
    if (sectionTagsConflict(note, entry)) return false
    const original = noteAnchor(note)
    return entryMatches(entry, original) || entryAnchors(entry).includes(sectionText(note.deleted ? noteAnchor(note) : note.body))
  }
  // 旧版无标题文件的整篇快照 `#0:all` 不是普通小节：它按「整篇」清理和
  // 迁移，不参与逐节配对，否则会被当成第一节的便签，正文只剩第一段。
  const isAggregate = (note) => (
    note?.type === 'instructions'
    && /#0:all(?:~|$)/.test(String(note.key ?? ''))
    && note.meta?.heading !== true
    && (note.meta?.aggregate === true || String(note.title ?? '') === '全文')
  )

  // 文件从「没有标题的整篇」变成「有标题的小节」时，旧的 #0:all 是整篇快照：
  // 新小节已经覆盖同一份文本，它却永远不会再匹配任何 part，继续留在库里只会
  // 在项目页多出一条既不能注入、又像是仍在生效的旧标签。先标出这些路径，
  // 合并结束后清掉它。
  const sectionedPaths = new Map()
  const aggregateTargets = new Map()
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions') continue
    const key = String(entry.key ?? '')
    const path = pathKey(entry.meta?.path)
    if (key.endsWith('#0:all') && (entry.meta?.aggregate === true || String(entry.title ?? '') === '全文')) {
      if (!aggregateTargets.has(path)) aggregateTargets.set(path, entry)
      continue
    }
    if (!sectionedPaths.has(path)) sectionedPaths.set(path, entry)
  }

  // 同名同文的多节在扫描时序号会整体后移，逐条按序号找会把两张旧便签
  // 都算到同一节，另一节被新建。先按「路径 + 标题 + 原文」分组，组内按
  // 相对顺序一对一预配对，停用项也参与。
  const planned = new Map()
  const plannedNotes = new Set()
  // 第一遍：原文唯一匹配的先锁给对应小节（含停用墓碑）。这比按序号兜底更可靠：
  // 同标题下 A、A、B 三节，B 删过并在前面插入 X 时，X 不能因为序号撞上 B 的
  // 墓碑就继承它的停用状态。
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions') continue
    const path = pathKey(entry.meta?.path)
    const title = String(entry.title ?? '')
    const text = sectionText(entry.body)
    if (text === '') continue
    const matches = Object.values(state.notes).filter((note) => {
      if (note.type !== 'instructions' || note.meta?.manual === true || plannedNotes.has(note)) return false
      if (isAggregate(note)) return false
      // 墓碑不参与预锁：它还要按标题/序号做一次挪位，先锁死会让前面插入的
      // 异名节只能新建，旧测试里「同 slug 不同标题」的复活路径就断了。
      if (note.deleted) return false
      if (pathKey(note.meta?.path) !== path || note.title !== title) return false
      if (sectionTagsConflict(note, entry)) return false
      return noteAnchorMatches(note, entry)
    })
    if (matches.length === 1) {
      planned.set(entry, matches[0])
      plannedNotes.add(matches[0])
    }
  }
  // 第二遍：同名同文的多节再按组内相对顺序配对，停用项也参与。
  const scanGroups = new Map()
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions' || planned.has(entry)) continue
    const text = entry.meta?.sectionStart === true && sectionText(entry.meta.sectionBody) !== ''
      ? sectionText(entry.meta.sectionBody)
      : sectionText(entry.body)
    const key = pathKey(entry.meta?.path) + '\u0000' + String(entry.title ?? '') + '\u0000'
      + String(entry.meta?.sectionTag ?? '') + '\u0000' + text
    if (!scanGroups.has(key)) scanGroups.set(key, [])
    scanGroups.get(key).push(entry)
  }
  for (const group of scanGroups.values()) {
    const path = pathKey(group[0].meta?.path)
    const title = String(group[0].title ?? '')
    const candidates = Object.values(state.notes)
      .filter((note) => {
        if (note.type !== 'instructions' || note.meta?.manual === true || plannedNotes.has(note)) return false
        if (isAggregate(note)) return false
        if (pathKey(note.meta?.path) !== path || note.title !== title) return false
        if (sectionTagsConflict(note, group[0])) return false
        return noteAnchorMatches(note, group[0])
      })
      .sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
    if (candidates.length === 0) continue
    // 一对一没有歧义时交给主循环：那里还要处理墓碑挪位、改名和整节开关，
    // 预配对先锁死会让旧墓碑复活路径失效。
    if (group.length === 1 && candidates.length === 1) continue
    group.sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
    // 原文组数量不等也要先配：1 张 A 配 2 张改写时，先锁住一张，另一张
    // 留给后面的改写正文兜底；不能因为数量不等就整组放弃、让 B 先抢。
    const pairs = Math.min(group.length, candidates.length)
    for (let index = 0; index < pairs; index += 1) {
      planned.set(group[index], candidates[index])
      plannedNotes.add(candidates[index])
    }
  }
  // 第三遍：原文已经组完之后，才允许「改写后的正文」兜底认领。先做原文组
  // 可以保证磁盘前插同文小节时，原节仍拿回自己的改写；只在外层原文已经
  // 不存在时才把改写落到新正文上，避免原节被当成新节重发。
  const hasUnplannedOriginal = (note, entry) => list.some((other) => (
    other !== null && typeof other === 'object'
    && other !== entry
    && other.type === 'instructions'
    && !planned.has(other)
    && pathKey(other.meta?.path) === pathKey(note.meta?.path)
    && String(other.title ?? '') === String(note.title ?? '')
    && entryMatches(other, noteAnchor(note))
  ))
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions' || planned.has(entry)) continue
    const path = pathKey(entry.meta?.path)
    const title = String(entry.title ?? '')
    const candidates = Object.values(state.notes).filter((note) => (
      note.type === 'instructions'
      && note.meta?.manual !== true
      && !plannedNotes.has(note)
      && !isAggregate(note)
      && note.deleted !== true
      && pathKey(note.meta?.path) === path
      && note.title === title
      && note.body !== note.original
      && !sectionTagsConflict(note, entry)
      && entryAnchors(entry).includes(sectionText(note.body))
      && !hasUnplannedOriginal(note, entry)
    ))
    if (candidates.length === 1) {
      planned.set(entry, candidates[0])
      plannedNotes.add(candidates[0])
    }
  }
  // 预配对已经认领的键集合：后面的项换键时不能把别的项刚认领的键从 seen
  // 里撤掉，否则仍在磁盘上的便签会被当成缺失。
  const plannedKeys = new Set()
  for (const note of planned.values()) plannedKeys.add(note.key)

  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    let key = String(entry.key ?? '')
    if (key === '' || !SOURCE_TYPES.includes(entry.type)) continue
    const body = String(entry.body ?? '')
    if (seen.has(key) && !planned.has(entry)) {
      // 同一 key 落到两节且正文不同（典型是前面插入了同名标题）：不能把后一节
      // 当成重复丢掉，否则项目页会少一张便签，原节也无法独立停用。
      const owner = state.notes[key]
      const sameBody = owner !== undefined && sectionText(owner.body) === sectionText(body)
      // 预配对已经把这张便签分给前面某个独立小节时，后一节即使正文相同也不能
      // 当成重复丢掉；它是一个新的独立小节，必须有自己的键和开关。
      const ownerClaimed = owner !== undefined && plannedNotes.has(owner)
      if (entry.type === 'instructions' && owner !== undefined && owner.deleted !== true && (!sameBody || ownerClaimed)) {
        let alt = `${key}~dup`
        while (state.notes[alt] !== undefined || seen.has(alt)) alt += '_'
        key = alt
      } else {
        duplicates.push({ key, duplicateOf: key, reason: 'key' })
        continue
      }
    }
    seen.add(key)
    if (body.trim() === '') continue

    const plannedNote = planned.get(entry)
    let existing = plannedNote !== undefined ? plannedNote : state.notes[key]
    if (plannedNote === undefined && plannedNotes.has(existing)) existing = undefined
    if (plannedNote !== undefined) {
      // 预配对可能把这一项认到另一个键上（同文段落前移/后移）。此时最初
      // 按 key 加进 seen 的那个键并没有被本项认领，必须撤掉，否则它下面
      // 真正的旧便签会被当成“已出现”而漏标缺失。
      if (key !== plannedNote.key && !plannedKeys.has(key)) seen.delete(key)
      key = plannedNote.key
      seen.add(key)
    }
    // 旧版整篇快照和真正的 `# All` 小节会撞同一个 `#0:all` 键。先把整篇快照
    // 挪出键位并留在本轮「未认领」里，让新小节正常建卡；合并末尾再按整篇
    // 规则把标签、开关或改写转给真正的第一节。不能在这里标 seen，否则末尾
    // 的迁移逻辑会把它当成新小节跳过。
    if (plannedNote === undefined && existing !== undefined && isAggregate(existing) && !isAggregate(entry)) {
      let target = `${key}~aggregate`
      while (state.notes[target] !== undefined) target += '_'
      state.notes[target] = existing
      delete state.notes[key]
      existing.key = target
      existing = undefined
    }
    // 当前便签的原文仍能对上后面某个未处理小节时，这一项不能拿它兜底：
    // 磁盘变成 B、B、A 时，后面的 A 小节还没轮到，不能先把两张改写卡都
    // 让 B 用掉。先挪开，等原文项自己来认领。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions'
      && String(existing.title ?? '') === String(entry.title ?? '')
      && !noteAnchorMatches(existing, entry) && hasUnplannedOriginal(existing, entry)) {
      let target = `${key}~legacy`
      while (state.notes[target] !== undefined || seen.has(target)) target += '_'
      state.notes[target] = existing
      delete state.notes[key]
      existing.key = target
      existing = undefined
    }
    // 标题不同却撞上同一个 key：最常见的是 slug 不区分大小写，文件前面插入了
    // `# OLD`，原来 `# Old` 的小节后移。旧便签属于旧节，不能直接拿来当新节的状态，
    // 否则新节被隐藏、旧节又会以未删除状态复活。先把它挪到旧节的新 key。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions'
      && String(existing.title ?? '') !== String(entry.title ?? '')) {
      const oldTitle = String(existing.title ?? '')
      const path = pathKey(entry.meta?.path)
      const twin = list.find((item) => (
        item !== null && typeof item === 'object'
        && item !== entry
        && item.type === 'instructions'
        && pathKey(item.meta?.path) === path
        && String(item.title ?? '') === oldTitle
      ))
      let target = twin !== undefined ? String(twin.key ?? '') : `${key}~legacy`
      let reusesTwin = twin !== undefined && target !== key && target !== '' && !seen.has(target) && state.notes[target] === undefined
      if (!reusesTwin) {
        target = `${key}~legacy`
        while (state.notes[target] !== undefined || seen.has(target)) target += '_'
      }
      state.notes[target] = existing
      delete state.notes[key]
      existing.key = target
      existing.meta = { ...existing.meta, index: twin?.meta?.index ?? existing.meta?.index }
      // 有对应扫描项时让那一项自己把 target 标记为 seen；没有对应项才在这里标记。
      if (!reusesTwin) seen.add(target)
      existing = undefined
    }
    // 同一个键落到「另一节」的同文段落上（两节各有一个 repeat，前节被删后
    // 后节的节号前移）：节指纹对不上时不能直接接手这张便签，否则前节的开关
    // 会套到后节。先挪到旁边，后面按原文/节指纹认领它真正属于的小节。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions'
      && sectionTagsConflict(existing, entry)) {
      let target = `${key}~legacy`
      while (state.notes[target] !== undefined || seen.has(target)) target += '_'
      state.notes[target] = existing
      delete state.notes[key]
      existing.key = target
      existing = undefined
    }
    let forceCreate = false
    // 文件前面插入别的标题后，同一个 key 可能落到另一节同名小节上。
    // 如果这张便签的旧原文还能在本次扫描里找到对应小节，说明它属于后面
    // 那一节，不是当前这一节：先把它挪到旁边，让当前节新建，后面按原文认领。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions' && existing.meta?.manual !== true
      && existing.original !== body && existing.body !== body) {
      const path = pathKey(entry.meta?.path)
      // 删除过的便签按墓碑原文认亲，不按后来可能被改过的 body。
      const anchor = existing.deleted
        ? (existing.gravestoneText || existing.original)
        : existing.original
      const twinEntry = list.find((item) => (
        item !== null && typeof item === 'object'
        && item !== entry
        && item.type === 'instructions'
        && pathKey(item.meta?.path) === path
        && String(item.title ?? '') === String(existing.title ?? '')
        && entryMatches(item, sectionText(anchor))
      ))
      if (twinEntry !== undefined) {
        let target = `${key}~legacy`
        while (state.notes[target] !== undefined) target += '_'
        state.notes[target] = existing
        delete state.notes[key]
        existing.key = target
        existing = undefined
        // 当前节若能在库里找到唯一原文一致的那张，就认领它；否则新建。
        const same = Object.values(state.notes).filter((note) => (
          note.type === 'instructions'
          && note.meta?.manual !== true
          && !isAggregate(note)
          && pathKey(note.meta?.path) === path
          && note.title === String(entry.title ?? '')
          && !seen.has(note.key)
          && !plannedNotes.has(note)
          && !hasUnplannedOriginal(note, entry)
        ))
        const byText = same.filter((note) => noteMatches(note, entry))
        if (byText.length === 1) {
          existing = byText[0]
          key = existing.key
          seen.add(key)
        } else {
          forceCreate = true
        }
      }
    }
    // 外部在文件前面插入标题会让后面所有小节的 index 后移，key 也跟着变。
    // 只看 key 会为旧节新建一张「未删除」的便签，把用户刚删掉的节又放回来。
    // 同一路径 + 同一标题的旧便签视为同一个小节，沿用它的删除/改写状态。
    if (existing === undefined && forceCreate === false && entry.type === 'instructions') {
      const path = pathKey(entry.meta?.path)
      const title = String(entry.title ?? '')
      const same = Object.values(state.notes).filter((note) => (
        note.type === 'instructions'
        && note.meta?.manual !== true
        && !isAggregate(note)
        && !sectionTagsConflict(note, entry)
        && pathKey(note.meta?.path) === path
        && note.title === title
        // 同一文件可以有两节同名标题：已经被这一轮前面的扫描项认领的便签
        // 不能再借给下一节，否则两节共用一张便签和同一个删除墓碑。
        && !seen.has(note.key)
        && !plannedNotes.has(note)
        // 旧墓碑只能按「同一段原文」认领。只按标题认领会把用户新加的同名节
        // 当成墓碑复活，项目页就少了一张能独立编辑/停用的便签。
        && (!note.deleted || sectionText(note.original) === sectionText(body)
          || sectionText(note.body) === sectionText(body)
          || sectionText(note.gravestoneText) === sectionText(body))
        && !hasUnplannedOriginal(note, entry)
      ))
      if (same.length > 0) {
        // 同名小节先按原文认领：外部在前面插入别的标题后序号会整体后移，
        // 只按 index 会把第一节的墓碑套到第二节上。原文唯一时才用它，避免
        // 两节正文完全相同时张冠李戴。
        const byText = same.filter((note) => noteMatches(note, entry))
        // 没有唯一原文时再按原来 index 对得上的那张；标题唯一时就是它。
        existing = byText.length === 1
          ? byText[0]
          : (same.find((note) => note.meta?.index === entry.meta?.index) ?? same[0])
        key = existing.key
        seen.add(key)
      }
    }
    // 外部在文件前面插入别的标题后，同一个 key 可能落到另一节同名小节上
    // （例如第二张便签原本占着 #1，插入后 #1 变成第一节）。key 相同但原文
    // 对不上时，先在库里找原文一致的那张，别把两节的状态串了。
    // 但当前便签自己就对上这一节时必须留下：`seen` 里已经有本项的 key，
    // 若把它一并排除，会把后面同文的另一节便签抢过来，反而串位。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions' && existing.meta?.manual !== true
      && !noteMatches(existing, entry)) {
      const path = pathKey(entry.meta?.path)
      const sameText = Object.values(state.notes).filter((note) => (
        note.type === 'instructions'
        && note.meta?.manual !== true
        && !isAggregate(note)
        && !sectionTagsConflict(note, entry)
        && pathKey(note.meta?.path) === path
        && note.title === String(entry.title ?? '')
        && (noteMatches(note, entry))
        && !seen.has(note.key)
        && !plannedNotes.has(note)
        && !hasUnplannedOriginal(note, entry)
      ))
      if (sameText.length === 1 && sameText[0] !== existing) {
        existing = sameText[0]
        key = existing.key
        seen.add(key)
      }
    }
    if (existing !== undefined) {
      // 升级前整节便签的原文就是整节正文；第一次拆段时把整节开关记下来，
      // 后续同节段落新建时一起关掉。普通段落便签（split 且非 wholeSection）
      // 的开关只管自己，不能外溢到整节。
      const wholeGrade = existing.meta?.wholeSection === true
        || (existing.meta?.split !== true && !hasParagraphSibling(existing))
      if (entry.meta?.sectionStart === true && existing.deleted !== true && wholeGrade) {
        const off = existing.defaultEnabled === false || existing.enabled === false
          || Object.values(existing.enabledByMode ?? {}).includes(false)
        if (off) {
          sectionOff.set(sectionKeyOf(entry), {
            defaultEnabled: existing.defaultEnabled,
            enabled: existing.enabled,
            enabledByMode: { ...(existing.enabledByMode ?? {}) },
          })
        }
      }
      const oldOriginal = existing.original
      const wasEdited = existing.body !== oldOriginal
      let changed = false
      // 「改前原文」只记第一次看到的那一份：重扫会把 original 换成改写后的磁盘
      // 正文；没有独立 baseline 时 reset 就退化成「把当前正文再写一遍」——实测
      // 症状就是 reset 报 changed:false、文件不动。
      if (existing.meta?.manual !== true
        && (typeof existing.meta?.baseOriginal !== 'string' || existing.meta.baseOriginal === '')
        && oldOriginal !== '') {
        existing.meta = { ...(existing.meta ?? {}), baseOriginal: oldOriginal }
        changed = true
      }
      if (existing.original !== body) {
        existing.original = body
        changed = true
      }
      // 用户没改过，就跟着来源更新；改过就保住用户的版本。
      if (!wasEdited && existing.body !== body) {
        existing.body = body
        changed = true
      }
      existing.edited = existing.body !== existing.original
      if (existing.title !== String(entry.title ?? '')) {
        existing.title = String(entry.title ?? '')
        changed = true
      }
      const origin = normalizeOrigin(entry.origin)
      if (existing.origin.kind !== origin.kind || existing.origin.name !== origin.name || existing.origin.detail !== origin.detail) {
        existing.origin = origin
        changed = true
      }
      // 基线只认第一次归属（或旧库迁移结果），之后不再跟着 `origin` 走：
      // 否则一次误扫就能把「内核」改成「插件」，锁也跟着丢。
      if (existing.baseOrigin === undefined) {
        existing.baseOrigin = origin
        changed = true
      }
      const meta = normalizeMeta(entry.meta)
      // 手动为未来工具写的说明：工具出现后保留 manual 标记，恢复原文时才知道
      // 要回到宿主说明，而不是当成一条普通扫描便签。
      if (existing.meta?.manual === true) meta.manual = true
      if (typeof existing.meta?.modeId === 'string' && existing.meta.modeId !== '') meta.modeId = existing.meta.modeId
      // 标签名与拼接顺序是用户在便签库里改的，不属于磁盘扫描结果；重扫必须保留，
      // 否则外部改一下 AGENTS.md 就会把改名/换位全部抹掉。
      if (typeof existing.meta?.label === 'string' && existing.meta.label !== '') meta.label = existing.meta.label
      if (Number.isFinite(existing.meta?.tagOrder)) meta.tagOrder = existing.meta.tagOrder
      if (existing.meta?.archived === true) meta.archived = true
      if (existing.meta?.archived === true) meta.archived = true
      // baseOriginal 与 stash 是**插件侧**状态，扫描结果里没有它们（entry.meta
      // 来自磁盘）。不在这里搬过来，每次重扫都会把「改前原文」和「关闭时暂存的
      // 字节」一起抹掉——reset 变成空操作、重开也放不回原段（实测症状）。
      if (typeof existing.meta?.baseOriginal === 'string' && existing.meta.baseOriginal !== ''
        && (typeof meta.baseOriginal !== 'string' || meta.baseOriginal === '')) {
        meta.baseOriginal = existing.meta.baseOriginal
      }
      if (Array.isArray(existing.meta?.stash) && existing.meta.stash.length > 0
        && !Array.isArray(meta.stash)) {
        meta.stash = existing.meta.stash
      }
      if (existing.meta?.owned === true) meta.owned = true
      if (JSON.stringify(existing.meta) !== JSON.stringify(meta)) {
        existing.meta = meta
        changed = true
      }
      if (existing.missing) {
        existing.missing = false
        changed = true
      }
      // 扫描出的原生 AGENTS.md 便签不再允许删除。旧版本已经写下的墓碑在这里
      // 直接复活：用户升级后不需要重扫或手改 sources.json，也不会再看到「删光
      // 便签后发送页变空」。旧版删除同时会把开关关掉，这里一并恢复，否则墓碑
      // 清了、正文却仍被开关挡在外面。自定义的手动便签保留删除能力。
      if (existing.deleted && existing.type === 'instructions' && existing.meta?.manual !== true) {
        existing.deleted = false
        delete existing.gravestoneText
        existing.enabled = true
        existing.defaultEnabled = true
        existing.enabledByMode = {}
        // 旧版删除前可能还改过正文、标签名或顺序。复活的是「磁盘上的这一节」，
        // 不是删除前的旧改写：正文以本次扫描为准，标签名与顺序一并清掉。
        existing.body = body
        existing.original = body
        existing.edited = false
        delete existing.meta.label
        delete existing.meta.tagOrder
        changed = true
      }
      if (existing.deleted) {
        hidden.push(key)
      } else if (changed) {
        existing.updatedAt = now
        updated.push(key)
      } else {
        unchanged.push(key)
      }
      // 被删的插件便签也更新基线：将来恢复时看到的是当前来源，而不是旧版本。
      if (existing.deleted && changed) existing.updatedAt = now
      assigned.set(entry, key)
      continue
    }

    // 每个文件各自保留自己的便签：即使两个 AGENTS.md 里有一段完全相同的
    // 规则，也要能在项目页分别开关、改名、换位。宿主渲染时的候选组去重由
    // machine.renderInstructionText 负责，不在这里提前吞掉第二张卡。

    // 预配对已经占住某个旧键时，新插入的同名异文节不能直接覆盖那张便签；
    // 先给它找一个空闲键，停用状态和旧节都留在原位。
    if (state.notes[key] !== undefined) {
      let alt = `${key}~new`
      while (state.notes[alt] !== undefined || seen.has(alt)) alt += '_'
      key = alt
      seen.add(key)
    }
    state.notes[key] = makeNote({
      key,
      type: entry.type,
      title: entry.title,
      body,
      original: body,
      origin: normalizeOrigin(entry.origin),
      enabled: entry.enabled !== false,
      order: entry.order,
      meta: entry.meta,
    }, now)
    const inheritedOff = sectionOff.get(sectionKeyOf(entry))
    if (inheritedOff !== undefined) {
      state.notes[key].defaultEnabled = inheritedOff.defaultEnabled === true
      state.notes[key].enabled = inheritedOff.enabled !== false
      state.notes[key].enabledByMode = { ...inheritedOff.enabledByMode }
    }
    created.push(key)
    assigned.set(entry, key)
  }

  // 文件从「没有标题的整篇」变成「有标题的小节」时，旧的 #0:all 是整篇快照：
  // 新小节已经覆盖同一份文本，它却永远不会再匹配任何 part，继续留在库里只会
  // 在项目页多出一条既不能注入、又像是仍在生效的旧标签。把用户改过的 label /
  // tagOrder 交给第一节，然后丢掉这份过期快照。
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions' || note.deleted || note.meta?.manual === true) continue
    if (seen.has(note.key)) continue
    const path = pathKey(note.meta?.path)
    if (!isAggregate(note)) {
      // 反方向：文件又被改回「没有标题的整篇」，旧的各小节已经不在扫描项里；
      // 新生成的 #0:all 才是当前全文，留着旧小节只会在项目页显示“当前未出现”。
      if (aggregateTargets.has(path)) delete state.notes[note.key]
      continue
    }
    const targetEntry = sectionedPaths.get(path)
    if (targetEntry === undefined) continue
    // 改写过整篇时不能只把 label 交给第一节再把正文扔掉：转成一张关闭的
    // 手动便签留在面板里，用户还能找回改写并自行删除，注入不会重复。
    if (note.body !== note.original) {
      note.meta = { ...note.meta, manual: true, archived: false }
      note.defaultEnabled = false
      note.enabled = false
      note.enabledByMode = {}
      note.missing = false
      continue
    }
    const target = state.notes[String(assigned.get(targetEntry) ?? targetEntry.key ?? '')]
    if (target !== undefined && target.deleted !== true) {
      if (typeof note.meta?.label === 'string' && note.meta.label !== '' && note.meta.label !== '全文'
        && (typeof target.meta?.label !== 'string' || target.meta.label === '' || target.meta.label === target.title)) {
        target.meta = { ...target.meta, label: note.meta.label }
      }
      if (Number.isFinite(note.meta?.tagOrder) && !Number.isFinite(target.meta?.tagOrder)) {
        target.meta = { ...target.meta, tagOrder: note.meta.tagOrder }
      }
      // 开关也要跟着整篇快照走：旧版只有一张「全文」，用户关掉它之后升级，
      // 第一节不能又默认打开。
      if (note.defaultEnabled === false) target.defaultEnabled = false
      if (note.enabled === false) target.enabled = false
      if (note.enabledByMode !== null && typeof note.enabledByMode === 'object') {
        target.enabledByMode = { ...(target.enabledByMode ?? {}), ...note.enabledByMode }
      }
    }
    delete state.notes[note.key]
  }

  // 本次没出现的来源：保留，标记缺失。手工创建的自定义段不参与删除判定。
  // 某一类根本没有扫（例如新会话还没有装配快照）时不标记，避免把整类误判成消失。
  const scannedPaths = Array.isArray(paths) ? new Set(paths.map((path) => pathKey(path))) : null
  for (const note of Object.values(state.notes)) {
    if (families[note.type] === false) continue
    // 指令文件按「本轮实际扫到的路径」判定缺失：扫 B 工作区不能把 A 工作区
    // 里仍然存在的磁盘小节标成消失。
    if (note.type === 'instructions' && scannedPaths !== null && !scannedPaths.has(pathKey(note.meta.path))) continue
    if (seen.has(note.key) || note.deleted || note.meta.manual === true) continue
    if (!note.missing) {
      note.missing = true
      missing.push(note.key)
    }
  }

  // 原位改文：旧便签没匹配上、被标缺失，但同一路径/标题/序号上新建了一张。
  // 这其实是同一节改了正文，停用状态应跟过去，不能把新正文当成默认启用。
  for (const createdKey of created) {
    const note = state.notes[createdKey]
    if (note === undefined || note.deleted === true) continue
    if (note.defaultEnabled === false || note.enabled === false) continue
    const orphan = Object.values(state.notes).find((other) => (
      other !== note
      && other.type === 'instructions'
      && other.missing === true
      && other.deleted !== true
      && pathKey(other.meta?.path) === pathKey(note.meta?.path)
      && String(other.title ?? '') === String(note.title ?? '')
      && Number(other.meta?.index) === Number(note.meta?.index)
      && (String(other.meta?.sectionTitle ?? '') === String(note.meta?.sectionTitle ?? '')
        || !other.meta?.sectionTitle || !note.meta?.sectionTitle)
      && (other.defaultEnabled === false || other.enabled === false
        || Object.values(other.enabledByMode ?? {}).includes(false))
    ))
    if (orphan !== undefined) {
      // defaultEnabled 管没写预设时的默认，enabled 管当前预设，enabledByMode
      // 管其它预设；三者都要跟过去，只抄 enabled 在预演里仍会被判启用。
      note.defaultEnabled = orphan.defaultEnabled !== false
      note.enabled = orphan.enabled
      note.enabledByMode = { ...(orphan.enabledByMode ?? {}) }
      note.missing = false
    }
  }

  // 同一段正文换了键（典型：删掉中间一节之后，后面的段落从小节 N 挪到 N-1，
  // 段落键从 -s1 变成 -s0）：旧键会被标缺失，新键是同一段正文。不收拾的话列表里
  // 会同时出现两行 "A"——一行真实、一行 missing（实测症状）。
  //
  // 只清理「纯扫描残留」：没有暂存、不是手动、用户也没给它改过名或排过序。
  // 有这些痕迹说明那张便签承载了用户状态，不能悄悄丢掉。
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions' || note.missing !== true || note.deleted === true) continue
    if (note.meta?.manual === true) continue
    if (Array.isArray(note.meta?.stash) && note.meta.stash.length > 0) continue
    if (typeof note.meta?.label === 'string' && note.meta.label !== '') continue
    if (Number.isFinite(note.meta?.tagOrder)) continue
    // 用户关掉过的卡也要留住墓碑：它的停用状态属于那张便签，不能因为正文相同就
    // 被当成扫描残留合并掉（否则「删前一节」会把停用状态粘到后一节的同文段落上）。
    if (note.defaultEnabled === false || note.enabled === false
      || Object.values(note.enabledByMode ?? {}).includes(false)) continue
    const live = Object.values(state.notes).find((other) => (
      other !== note
      && other.type === 'instructions'
      && other.missing !== true
      && other.deleted !== true
      && pathKey(other.meta?.path) === pathKey(note.meta?.path)
      && sectionText(other.body) === sectionText(note.body)
    ))
    if (live === undefined) continue
    // 旧键上的「改前原文」跟着正文一起搬过去，否则 reset 会丢基线。
    if (typeof note.meta?.baseOriginal === 'string' && note.meta.baseOriginal !== ''
      && (typeof live.meta?.baseOriginal !== 'string' || live.meta.baseOriginal === '')) {
      live.meta = { ...(live.meta ?? {}), baseOriginal: note.meta.baseOriginal }
    }
    delete state.notes[note.key]
  }

  // 顺序：先按本次扫描的顺序，缺失的排在同一类型末尾。
  for (const type of SOURCE_TYPES) {
    const ordered = []
    for (const entry of list) {
      if (entry?.type === type && state.notes[entry.key] !== undefined && !ordered.includes(entry.key)) ordered.push(entry.key)
    }
    const rest = Object.values(state.notes)
      .filter((note) => note.type === type && !ordered.includes(note.key))
      .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title))
    for (const note of rest) ordered.push(note.key)
    ordered.forEach((key, index) => {
      const note = state.notes[key]
      if (note !== undefined) note.order = index
    })
  }

  state.updatedAt = created.length > 0 || updated.length > 0 || missing.length > 0 ? now : state.updatedAt
  state.lastScan = {
    at: now,
    scanned: scanned !== null && typeof scanned === 'object' ? scanned : {},
    summary: {
      created: created.length,
      updated: updated.length,
      unchanged: unchanged.length,
      hidden: hidden.length,
      duplicates: duplicates.length,
      missing: missing.length,
    },
    duplicateKeys: duplicates.slice(0, 50).map((row) => row.key),
  }
  return { state, summary: state.lastScan.summary, created, updated, hidden, duplicates, missing }
}

/**
 * 来源的来历：只有内核 / 插件 / 自定义三种。
 *
 * @param {object} raw - 原始来源。
 * @returns {{kind:string, name:string, detail:string}} 规整后的来源。
 */
function normalizeOrigin(raw) {
  const kind = raw?.kind === 'plugin' || raw?.kind === 'custom' ? raw.kind : 'kernel'
  const fallback = kind === 'kernel' ? '内核' : kind === 'custom' ? '自定义' : '插件'
  return {
    kind,
    name: String(raw?.name ?? fallback) || fallback,
    detail: String(raw?.detail ?? ''),
  }
}

/**
 * 把内存里的来源状态整理成面板行。
 *
 * 只带预览和统计，不带全文；正文按需用 {@link sourceNoteOf} 取。这样来源库
 * 有几十张便签时，面板一次快照也不会把几十万字节推过去。
 *
 * @param {object} state - 来源库状态。
 * @param {object} [context]
 * @param {object[]} [context.baseSections] - 最近一次装配的基线段。
 * @param {boolean} [context.baseKnown] - 是否真的拿到过装配结果；已确认的空基线也要标系统段缺失。
 * @param {object[]} [context.tools] - 当前作用域的工具表。
 * @param {string[]|null} [context.paths] - 当前工作区会读到的指令文件路径；null 表示不过滤。
 * @param {string} [context.selfName] - 本插件名；系统段被改写时旗标显示成它。
 * @returns {{notes:object[], counts:object}} 面板数据。
 */
export function listSourceNotes(state, { baseSections = [], baseKnown = (Array.isArray(baseSections) && baseSections.length > 0), tools = [], toolsKnown = false, paths = null, modeId = '', selfName = '本插件' } = {}) {
  const sectionNames = new Set((Array.isArray(baseSections) ? baseSections : []).map((entry) => entry?.name).filter(Boolean))
  const toolNames = new Set((Array.isArray(tools) ? tools : []).map((entry) => entry?.name).filter(Boolean))
  const pathSet = Array.isArray(paths) ? new Set(paths.map(pathKey)) : null
  const rows = []
  const counts = {
    all: 0, kernel: 0, plugin: 0, custom: 0,
    system: 0, instructions: 0, tool: 0,
    edited: 0, disabled: 0, deleted: 0, missing: 0, unused: 0,
    present: 0,
  }

  for (const note of Object.values(state.notes)) {
    // 已删除的便签不再出现在列表、计数和任何面板里；扫描便签的内部墓碑只
    // 用来阻止它重新生成，用户看到的就是“已经彻底删掉”。
    if (note.deleted) continue
    if (note.type === 'instructions' && pathSet !== null) {
      if (!pathSet.has(pathKey(note.meta.path))) continue
    }
    const present = note.type === 'system'
      ? sectionNames.has(note.meta.section)
      : note.type === 'tool'
        ? toolNames.has(note.title)
        : true
    const manual = note.meta.manual === true
    const missing = note.type === 'system' && baseKnown
      // 系统段是否缺失必须按「当前会话的已知基线」覆盖共享扫描记录：另一个
      // 会话空基线扫描写下的 missing 不能带到仍有该段的会话里。
      ? (!present && !manual)
      : note.missing
        // 工具表已经读到时，手动为某个还没出现的工具写的说明先标「等待出现」；
        // 工具一出现，merge 会把 missing 清掉并接管原说明。
        || (note.type === 'tool' && (toolsKnown || tools.length > 0) && !present)
    const enabled = enabledIn(note, modeId)
    const edited = note.edited || note.body !== note.original
    const baseOrigin = normalizeOrigin(note.baseOrigin ?? note.origin)
    // 系统段被改写后，正文实际由本插件在内存里提供，旗标显示插件名；还原后
    // 自动回到 baseOrigin。锁定与可删除性只看 baseOrigin，避免「改写一下就能删」。
    const shownOrigin = note.type === 'system' && edited
      ? { kind: 'plugin', name: String(selfName || '本插件'), detail: baseOrigin.detail }
      : baseOrigin
    const used = enabled && !note.deleted && !missing && note.body.trim() !== ''
    const row = {
      key: note.key,
      type: note.type,
      typeLabel: SOURCE_TYPE_LABELS[note.type],
      title: note.title,
      label: note.meta.label ?? note.title,
      preview: previewOf(note.body),
      body: note.body,
      bytes: Buffer.byteLength(note.body, 'utf8'),
      chars: note.body.length,
      original: note.original,
      edited,
      enabled,
      used,
      defaultEnabled: typeof note.defaultEnabled === 'boolean' ? note.defaultEnabled : note.enabled !== false,
      enabledByMode: { ...(note.enabledByMode ?? {}) },
      deleted: note.deleted,
      missing,
      present,
      complete: note.meta.complete === true,
      manual,
      order: note.order,
      tagOrder: Number.isFinite(note.meta.tagOrder) ? Number(note.meta.tagOrder) : null,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      origin: shownOrigin,
      baseOrigin,
      locked: baseOrigin.kind === 'kernel',
      // 扫描出的 AGENTS.md 小节是磁盘正文的投影（原生便签），没有「删除」这个
      // 动作：删掉一节就等于把磁盘上的正文从发送文本里抹掉。自定义追加的指令
      // 便签仍可删。
      native: note.type === 'instructions' && !manual,
      // 系统提示词 / 工具声明只保留开关：没有可编辑正文，也没有可恢复的改写。
      deletable: baseOrigin.kind !== 'kernel' && !note.meta.archived
        && note.type !== 'system' && note.type !== 'tool'
        // 原生扫描卡不可删（删除等于抹掉磁盘正文）；用户自己新建的卡（owned）
        // 与旧的手动卡可以删——删除会真的把那一节从文件里切掉。
        && (note.type !== 'instructions' || manual || note.meta.owned === true),
      editable: note.meta.complete !== true && !note.deleted && note.type !== 'system' && note.type !== 'tool',
      resettable: note.type !== 'system' && note.type !== 'tool' && note.meta.complete !== true && !note.deleted,
      paramsBytes: note.meta.paramsBytes ?? 0,
      path: note.meta.path ?? '',
      display: note.meta.display ?? '',
      scope: note.meta.scope ?? '',
      section: note.meta.section ?? '',
      // 关闭时暂存的原样字节：面板据此显示「已禁用，可恢复」。没有这个字段，
      // UI 只能看到一个 enabled:false 的空壳，也拿不到重开时要交回的字节。
      stashed: Array.isArray(note.meta.stash) && note.meta.stash.length > 0,
      canRestore: Array.isArray(note.meta.stash) && note.meta.stash.length > 0,
      // 改前原文：重置要回到这一份，而不是被重扫覆盖后的正文。
      baseOriginal: typeof note.meta.baseOriginal === 'string' && note.meta.baseOriginal !== ''
        ? note.meta.baseOriginal
        : note.original,
      fileRevision: String(note.meta.fileRevision ?? ''),
    }
    rows.push(row)
    counts.all += 1
    counts[shownOrigin.kind] += 1
    counts[note.type] += 1
    if (row.edited) counts.edited += 1
    if (!enabled) counts.disabled += 1
    if (!used) counts.unused += 1
    if (note.deleted) counts.deleted += 1
    if (missing) counts.missing += 1
    if (present) counts.present += 1
  }

  rows.sort((left, right) => {
    const type = (TYPE_ORDER[left.type] ?? 9) - (TYPE_ORDER[right.type] ?? 9)
    if (type !== 0) return type
    if (left.type === 'instructions') {
      const path = String(left.path).localeCompare(String(right.path))
      if (path !== 0) return path
      const leftTag = Number.isFinite(left.tagOrder) ? left.tagOrder : Number.MAX_SAFE_INTEGER
      const rightTag = Number.isFinite(right.tagOrder) ? right.tagOrder : Number.MAX_SAFE_INTEGER
      if (leftTag !== rightTag) return leftTag - rightTag
    }
    return left.order - right.order || left.title.localeCompare(right.title)
  })
  return { notes: rows, counts }
}

/**
 * 列表里一行正文的预览。
 *
 * @param {string} body - 正文。
 * @returns {string} 压平后的预览。
 */
function previewOf(body) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim()
  return text.length > 120 ? text.slice(0, 120) + '…' : text
}

/**
 * 取单张便签（带全文）。
 *
 * @param {object} state - 来源库。
 * @param {string} key - 键。
 * @returns {object|null} 便签。
 */
export function sourceNoteOf(state, key) {
  const note = state.notes[String(key ?? '')]
  return note === undefined ? null : note
}

/**
 * 系统提示词的临时替代。
 *
 * 规则与宿主一致：
 * - 关闭的段直接从 sections 里拿掉；
 * - 改写的段在内存里换正文，`interpolate` 关掉——用户写的是最终文本；
 * - complete 段不动（宿主在瀑布之后会恢复它，改了也不会发出去）。
 *
 * @param {object} assembly - `next()` 的返回值。
 * @param {object} state - 来源库。
 * @param {object} [options]
 * @param {boolean} [options.own] - 是否本插件自己的子会话。
 * @returns {object} 处理后的装配结果。
 */
export function applySourceAssembly(assembly, state, options = {}) {
  if (options.own === true) return assembly
  if (assembly === null || assembly === undefined || !Array.isArray(assembly.sections)) return assembly
  if (assembly.sections.some((section) => section?.complete === true)) return assembly
  const modeId = String(options.modeId ?? '')

  const bySection = new Map()
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'system' || note.deleted) continue
    if (note.meta.complete === true) continue
    bySection.set(note.meta.section, note)
  }

  const sections = []
  for (const section of assembly.sections) {
    const note = bySection.get(section?.name)
    if (note === undefined) {
      sections.push(section)
      continue
    }
    if (!enabledIn(note, modeId)) continue
    // 系统段只保留“开/关”：旧版手写改写留在库里做记录，但不再进入装配。
    // 工具声明同理只允许禁用（见 tool-override）；两者都不该再出现“界面说
    // 已停用、实际还在注入”的分叉。
    sections.push(section)
  }

  return { ...assembly, sections }
}

/**
 * 按便签重排工作区指令文件。
 *
 * 没有便签的文件原样返回；有便签的文件按小节顺序拼回去。只要有一节被改写，
 * 拼接就改成「每节 trim 后空两行」，避免用户删掉结尾换行时把两节粘成一段。
 * 全部删除的文件返回空正文，宿主会跳过它。
 *
 * @param {object[]} files - {@link listInstructionFiles} 的 files。
 * @param {object} state - 来源库。
 * @returns {object[]} 替换正文后的 files。
 */
export function assembleInstructionFiles(files, state, modeId = '') {
  const byPath = new Map()
  const notes = state !== null && typeof state === 'object' && state.notes !== null && typeof state.notes === 'object' ? state.notes : {}
  for (const note of Object.values(notes)) {
    if (note.type !== 'instructions') continue
    const key = pathKey(note.meta.path)
    if (!byPath.has(key)) byPath.set(key, [])
    byPath.get(key).push(note)
  }
  return (Array.isArray(files) ? files : []).map((file) => {
    if (file === null || typeof file !== 'object') return file
    // 已经按便签拼过一次的文件不能再拼第二次：第二次的节序号已经被重排，
    // 同名同文的停用便签会重新认领唯一剩下的那一节，把正文整段藏掉。
    if (file.assembled === true) return file
    const notes = byPath.get(pathKey(file.path))
    if (notes === undefined || notes.length === 0) return file
    // 底稿必须是「当前磁盘正文」，不能拿扫描时的便签正文拼：外部编辑器改过
    // AGENTS.md 之后，没被便签覆盖的小节也应该显示新内容。便签只决定四件事：
    // 这一节是否删除、是否关闭、正文是否换掉、标签名与拼接顺序。
    // 用户改写过整节时，这一节保持整张便签，不按段落拆：否则改写会被硬塞进
    // 第一段，后面的段落又按磁盘正文再发一遍。
    const keepSections = keepSectionsOf(notes)
    const parts = splitInstructionText(file.text, { keepSections })
    // 纯空白文件切不出小节，但库里可能还留着它的历史便签。没有手动便签时
    // 直接原样返回，绝不能把文件正文拼成空串；宿主发送层本来就会跳过空白
    // 文件，保底仍满足「逐字节还原」。
    const hasManualContent = notes.some((note) => (
      note.meta.manual === true
      && note.deleted !== true
      && enabledIn(note, modeId)
      && note.body.trim() !== ''
    ))
    if (parts.length === 0 && !hasManualContent) {
      return { ...file, assembled: true }
    }
    const chunks = []
    let edited = false
    const entries = []    // 同名小节各用各的便签：一张便签只许匹配一节，否则删掉其中一节会把
    // 另一节一起藏掉。先给所有小节做唯一原文匹配，再对剩下的小节按序号兜底；
    // 逐节贪心会把新插入的同名节按序号抢走旧便签，旧节反而被排到后面。
    const claimed = new Set()
    const partTextSet = new Set(parts.map((part) => sectionText(part.body)))
    // 改写过的便签优先认「原来的位置」：原文 A 被改成 B 后，如果磁盘上又新增
    // 了一段同标题的 B，不能把改写绑到新 B 上、把原来的 A 按磁盘再发一遍。
    // 只有原文已经不在当前文件里时，才退回按改写后的正文认领。
    const anchorOf = (note) => {
      const base = sectionText(note.deleted ? (note.gravestoneText || note.original) : note.original)
      if (partTextSet.has(base)) return base
      return sectionText(note.deleted ? (note.gravestoneText || note.original) : note.body)
    }
    // 两节各有一段 repeat 时，只按正文会把前一节的停用便签套到后一节。
    // 两边都有节指纹时必须同节才允许配对；旧便签没有指纹时保持原行为。
    const sameSection = (note, part) => {
      const left = typeof note.meta?.sectionTag === 'string' ? note.meta.sectionTag : ''
      const right = typeof part.sectionTag === 'string' ? part.sectionTag : ''
      if (left === '' || right === '' || left === right) return true
      const parentLeft = typeof note.meta?.sectionTitle === 'string' ? note.meta.sectionTitle : ''
      const parentRight = typeof part.sectionTitle === 'string' ? part.sectionTitle : ''
      if (parentLeft !== '' && parentRight !== '' && parentLeft !== parentRight) return false
      const parent = parentLeft || parentRight
      // 装配与扫描共用同一条重绑规则：父节标题唯一时，正文变了也是同一节。
      // 同名节数按 section 去重，同一节的多个段落只算一节。
      const parents = new Set(parts.filter((entry) => entry.sectionTitle === parent).map((entry) => entry.section))
      if (parent !== '' && parents.size <= 1) return true
      return false
    }
    // 旧版整节便签没有 sectionTag：用户关掉整节后磁盘又被拆成多段时，
    // 装配这一侧也要把整节都藏掉，不能只认领第一段、尾段照常发出。
    const wholeOffSections = new Set()
    for (const note of notes) {
      if (note.meta?.manual === true || note.deleted === true || enabledIn(note, modeId)) continue
      if (note.meta?.split === true || typeof note.meta?.sectionTag === 'string') continue
      const tag = String(note.key ?? '').split('#').pop() ?? ''
      const colon = tag.indexOf(':')
      const keyIndex = colon > 0 ? Number(tag.slice(0, colon)) : NaN
      const index = Number.isFinite(Number(note.meta?.index)) ? Number(note.meta.index) : keyIndex
      if (!Number.isFinite(index)) continue
      const part = parts.find((entry) => entry.sectionStart === true && sectionText(entry.body) === sectionText(note.original))
        ?? parts.find((entry) => entry.sectionStart === true && entry.title === note.title && entry.section === index)
        ?? parts.find((entry) => entry.sectionStart === true && entry.title === note.title)
      if (part === undefined) continue
      // 旧库已经拆段的第一段会带 `-s<节号>` 兄弟，不能再当整节隐藏。
      const hasSibling = notes.some((other) => (
        other !== note
        && other.type === 'instructions'
        && pathKey(other.meta?.path) === pathKey(note.meta?.path)
        && Number(other.meta?.index) > Number(note.meta?.index)
        && String(other.key ?? '').includes('-s' + part.section)
      ))
      if (!hasSibling) wholeOffSections.add(part.section)
    }
    const partRows = parts.map((part) => {
      const partText = sectionText(part.body)
      const matches = (note) => anchorOf(note) === partText
      return { part, partText, matches, note: undefined }
    })
    // 同名同文组（例如模板里两节完全一样）先按组内相对顺序配对，停用项也参与。
    // 只按绝对序号兜底时，前面插入两个异名节会让旧节序号整体后移，停用便签
    // 认不到自己的位置，最后把停用正文当成「新节」又发出去。
    const titleGroups = new Map()
    for (const row of partRows) {
      const key = row.part.title + '\u0000' + String(row.part.sectionTag ?? '') + '\u0000' + row.partText
      if (!titleGroups.has(key)) titleGroups.set(key, [])
      titleGroups.get(key).push(row)
    }
    for (const [, group] of titleGroups) {
      if (group.length < 2) continue
      const groupNotes = notes
        .filter((note) => {
          if (note.title !== group[0].part.title || note.meta.manual === true || claimed.has(note)) return false
          return sameSection(note, group[0].part) && anchorOf(note) === group[0].partText
        })
        .sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
      if (groupNotes.length === 0) continue
      const pairs = Math.min(group.length, groupNotes.length)
      for (let index = 0; index < pairs; index += 1) {
        group[index].note = groupNotes[index]
        claimed.add(groupNotes[index])
      }
    }
    for (const row of partRows) {
      if (row.note !== undefined) continue
      const candidates = notes.filter((note) => (
        note.title === row.part.title
        && note.meta.manual !== true
        && !claimed.has(note)
        && sameSection(note, row.part)
        && (!note.deleted || row.matches(note))
      ))
      const byText = candidates.filter(row.matches)
      // 两节标题与正文都完全相同时，原文无法唯一认领；先按原序号消歧，
      // 让停用的第一节仍对应第一节，不能把两节都留给后面的启用兜底。
      const exact = byText.filter((note) => note.meta.index === row.part.index)
      const match = byText.length === 1 ? byText[0] : exact.length === 1 ? exact[0] : undefined
      if (match !== undefined) {
        row.note = match
        claimed.add(match)
      }
    }
    for (const row of partRows) {
      if (row.note !== undefined) continue
      const candidates = notes.filter((note) => (
        note.title === row.part.title
        && note.meta.manual !== true
        && !claimed.has(note)
        && sameSection(note, row.part)
        && (!note.deleted || row.matches(note))
        // 序号兜底只给还在生效的便签：停用旧节后在同名前插入新节，新节没有
        // 自己的便签，不能顶用旧停用便签的序号而被一起藏掉。
        && (note.deleted === true || enabledIn(note, modeId))
      ))
      const note = candidates.find((entry) => entry.meta.index === row.part.index) ?? candidates[0]
      if (note !== undefined) {
        row.note = note
        claimed.add(note)
      }
    }
    for (const row of partRows) {
      const note = row.note
      const legacyDeleted = note !== undefined && note.deleted === true && note.meta?.manual !== true
      entries.push({
        part: row.part,
        note,
        legacyDeleted,
        // 没设 tagOrder 的节按磁盘顺序排在已排序标签之后，避免和 1..n 抢位。
        // 旧墓碑的改名/排序不算数，按磁盘顺序来。
        order: !legacyDeleted && Number.isFinite(note?.meta?.tagOrder) ? Number(note.meta.tagOrder) : 1000 + row.part.index,
      })
    }
    const manual = notes
      .filter((note) => note.meta.manual === true)
      .map((note, index) => ({
        manual: true,
        note,
        order: Number.isFinite(note.meta.tagOrder) ? Number(note.meta.tagOrder) : 2000 + index,
      }))
    const blocks = [
      ...entries.map((entry) => ({ ...entry, manual: false })),
      ...manual,
    ].sort((left, right) => left.order - right.order
      || (left.part?.index ?? 0) - (right.part?.index ?? 0))
    // 只换位（tagOrder 改变）时，原文切片不能直接按新顺序首尾相接：最后一节
    // 可能没有末尾换行，搬到前面就会和下一节标题粘成一行。只要实际顺序变了，
    // 就走下面的归一化重拼路径，由空行分隔每个小节。
    const diskOrder = entries.map((entry) => entry.part.index).join(',')
    const renderOrder = blocks.filter((block) => block.manual !== true).map((block) => block.part?.index).join(',')
    if (diskOrder !== renderOrder) edited = true
    for (const block of blocks) {
      const note = block.note
      if (block.manual !== true && block.part !== undefined && wholeOffSections.has(block.part.section)) {
        edited = true
        continue
      }
      if (note === undefined) {
        chunks.push({ text: block.part.body, noteKey: '' })
        continue
      }
      // 扫描出的原生便签不可删除；历史版本留下的墓碑按「仍生效」处理。
      // 只有手动追加的自定义便签才允许通过删除来退出拼接。旧版删除还会把开关
      // 一起关掉，所以墓碑必须连开关一起忽略，否则升级后仍会渲染成空串。
      const legacyDeleted = note.deleted === true && note.meta?.manual !== true
      const removable = note.deleted === true && note.meta?.manual === true
      if (removable || (!legacyDeleted && (note.missing || !enabledIn(note, modeId)))) {
        edited = true
        continue
      }
      if (block.manual === true) {
        if (note.body.trim() === '') continue
        // 手动指令便签的标题只用于面板识别，注入只发正文：标题不是提示词的一部分。
        // 扫描出的 AGENTS.md 小节不在此列，它们的 meta.label 是用户对真实小节标题的
        // 改写，仍由下面的 retitleInstruction 覆盖正文标题。
        chunks.push({ text: note.body, noteKey: note.key })
        edited = true
        continue
      }
      const body = legacyDeleted
        ? block.part.body
        : note.body !== note.original ? note.body : block.part.body
      const label = legacyDeleted ? '' : String(note.meta.label ?? '').trim()
      // 无标题的段落小节没有标题可换；标签名只作为面板识别，不再凭空补一个
      // Markdown 标题，否则「按段落拆」会把段落改成带标题的小节。
      const text = block.part.heading === false || label === '' || label === note.title
        ? body
        : retitleInstruction(body, label)
      chunks.push({ text, noteKey: note.key })
      if (!legacyDeleted && (note.body !== note.original || text !== body)) edited = true
    }
    let text = ''
    const segments = []
    if (edited) {
      const kept = chunks
        .map((chunk) => ({ text: chunk.text.trimEnd(), noteKey: chunk.noteKey }))
        .filter((chunk) => chunk.text !== '')
      text = kept.map((chunk) => chunk.text).join('\n\n') + (chunks.length > 0 ? '\n' : '')
      let offset = 0
      for (const chunk of kept) {
        if (offset > 0) offset += 2
        if (chunk.noteKey !== '') segments.push({ noteKey: chunk.noteKey, text: chunk.text, start: offset, end: offset + chunk.text.length })
        offset += chunk.text.length
      }
    } else {
      text = chunks.map((chunk) => chunk.text).join('')
      let offset = 0
      for (const chunk of chunks) {
        if (chunk.noteKey !== '') segments.push({ noteKey: chunk.noteKey, text: chunk.text, start: offset, end: offset + chunk.text.length })
        offset += chunk.text.length
      }
    }
    return {
      ...file,
      assembled: true,
      // 只要插件追加了内容，这条文件就要进入渲染；否则 renderInstructionText
      // 会把「磁盘上不存在」的候选整个跳过。
      exists: file.exists === true || edited === true,
      text,
      chars: text.length,
      bytes: Buffer.byteLength(text, 'utf8'),
      // 每段正文在 text 里的位置；renderInstructionText 再把它平移进整条消息。
      segments,
      sourceNoteEdited: notes.some((note) => note.body !== note.original || note.meta.label !== undefined),
      sourceNoteCount: notes.length,
    }
  })
}

/**
 * 把一节正文的标题换成标签名；正文没有标题时补一个二级标题。
 *
 * 只动第一行标题，保留标题级别与小节正文；用于“标签改名”不改磁盘的语义。
 *
 * @param {string} body - 小节正文。
 * @param {string} label - 标签名。
 * @returns {string} 换标题后的正文。
 */
function retitleInstruction(body, label) {
  const text = String(body ?? '')
  const match = /^(#{1,6})[ \t]+.*$/m.exec(text)
  if (match === null) return '## ' + label + '\n\n' + text
  return text.slice(0, match.index) + match[1] + ' ' + label + text.slice(match.index + match[0].length)
}

/**
 * 某一组指令文件是否被便签改过。
 *
 * 「改过」包括改写、关闭、删除；只是扫描出来但原样保留不算——那种情况下
 * 宿主的原始消息已经正确，不需要替换。
 *
 * @param {object[]} files - 指令文件。
 * @param {object} state - 来源库。
 * @returns {boolean} 是否存在覆盖。
 */
export function hasInstructionOverrides(files, state, modeId = '') {
  const paths = new Set((Array.isArray(files) ? files : []).map((file) => pathKey(file?.path)))
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions') continue
    if (!paths.has(pathKey(note.meta.path))) continue
    // 手动指令块是「有正文才存在」的追加段：关闭它不表示要删掉磁盘上的任何
    // 小节，因此不能按普通便签的「关闭 = 覆盖」处理。
    if (note.meta.manual === true) {
      if (!note.deleted && enabledIn(note, modeId) && note.body.trim() !== '') return true
      continue
    }
    // 扫描出的原生便签不可删除；历史墓碑不构成「覆盖」，否则磁盘明明有正文，
    // 面板却按空串替换，最终发出去的 AGENTS.md 就消失了。旧版删除同时关掉的
    // 开关也一并忽略，直到 merge 把它正式复活。
    const legacyDeleted = note.deleted === true && note.meta?.manual !== true
    if (legacyDeleted) continue
    if (!enabledIn(note, modeId) || note.body !== note.original) return true
    // 改名与换位不改正文，但会改变注入的标题与顺序；不把它们算成覆盖，
    // assembleInstructionFiles 就不会被调用，界面上的改名看起来像没生效。
    const label = String(note.meta.label ?? '').trim()
    if (label !== '' && label !== note.title) return true
    if (Number.isFinite(note.meta.tagOrder)) return true
  }
  return false
}

/**
 * 渲染便签改写后的工作区指令消息。
 *
 * @param {object[]} files - 指令文件。
 * @param {object} state - 来源库。
 * @returns {{text:string, files:object[], bytes:number, overridden:boolean}} 渲染结果。
 */
export function renderSourceInstructions(files, state, modeId = '') {
  const assembled = assembleInstructionFiles(files, state, modeId)
  const rendered = renderInstructionText(assembled)
  // 面板上已经不存在「运行期临时替代」：磁盘是唯一真相，用户编辑走写回文件。
  // 这里保留字段是为了让调用方不必改形状，但它恒为 false——历史会话日志里那
  // 些 note-instructions 消息只是旧记录，不再代表当前生效状态。
  return { ...rendered, overridden: false }
}

/**
 * 渲染「磁盘上的工作区指令」，并给每一节标出可定位区间。
 *
 * 与 {@link renderSourceInstructions} 的区别只有一个：正文**完全来自文件**，
 * 库里的便签不参与改写、也不参与开关。便签现在只提供两件事——这一节在面板上
 * 叫什么名字、以及它在正文里的位置（发送页要逐节高亮）。
 *
 * 区间是拿便签记的**原始正文**去文件里定位的：改写过的便签正文已经不是磁盘
 * 上的那段文字，用它会找不到任何一节。
 *
 * @param {object[]} files - {@link listInstructionFiles} 的 files。
 * @param {object} state - 来源库（只用来找区间，不改正文）。
 * @param {string} [modeId] - 预设（保留参数位，正文与预设无关）。
 * @returns {object} 渲染结果，形状与 {@link renderSourceInstructions} 一致。
 */
export function renderDiskInstructions(files, state, modeId = '') {
  const notes = state !== null && typeof state === 'object' && state.notes !== null && typeof state.notes === 'object' ? state.notes : {}
  const byPath = new Map()
  for (const note of Object.values(notes)) {
    if (note === null || typeof note !== 'object' || note.type !== 'instructions') continue
    if (note.deleted === true) continue
    const key = pathKey(note.meta?.path)
    if (!byPath.has(key)) byPath.set(key, [])
    byPath.get(key).push(note)
  }
  const marked = (Array.isArray(files) ? files : []).map((file) => {
    if (file === null || typeof file !== 'object' || typeof file.text !== 'string') return file
    const list = byPath.get(pathKey(file.path))
    if (list === undefined || list.length === 0) return file
    const text = file.text
    const segments = []
    let cursor = 0
    // 按便签在文件里的先后顺序定位，保证相同前缀不会被认到前一段。
    const ordered = list.slice().sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
    for (const note of ordered) {
      const anchor = sectionText(note.original)
      if (anchor === '') continue
      const at = findAnchor(text, anchor, cursor)
      if (at === null) continue
      segments.push({ noteKey: note.key, start: at.start, end: at.end })
      cursor = at.end
    }
    return segments.length === 0 ? file : { ...file, segments }
  })
  const rendered = renderInstructionText(marked)
  return { ...rendered, overridden: false }
}

/**
 * 在正文里按「归一化后相等」找一段原文的位置。
 *
 * 便签记的是归一化过的正文（CRLF 已折叠、首尾已 trim），而磁盘上可能是 CRLF
 * 加首尾空白，直接用 indexOf 会找不到。这里逐字符推进比较，找到第一段与锚点
 * 归一化后相等的区间。
 *
 * @param {string} text - 文件正文。
 * @param {string} anchor - 已归一化的锚点正文。
 * @param {number} from - 起点。
 * @returns {{start:number,end:number}|null} 原始区间；找不到为 null。
 */
function findAnchor(text, anchor, from = 0) {
  const normalizedAnchor = sectionText(anchor)
  if (normalizedAnchor === '') return null
  // 常见情形：磁盘正文就是原文（含 CRLF 时归一化后仍相等）。先用滑动窗口试长度
  // 附近的几个候选，避免 O(n²) 的全量比较。
  const lineBreaks = normalizedAnchor.split('\n').length - 1
  for (let start = Math.max(0, from); start < text.length; start += 1) {
    // 候选长度：锚点长度（LF）与它加上被折叠掉的 CR 数量。
    for (const extra of [0, lineBreaks, lineBreaks * 2]) {
      const end = start + normalizedAnchor.length + extra
      if (end > text.length) continue
      if (sectionText(text.slice(start, end)) !== normalizedAnchor) continue
      // 区间要连上原文里这一节自己的行尾：宿主注入的片段带结尾换行，发送页
      // 高亮时少一个换行看起来就像少了一行。只吃空白，绝不越过下一节。
      let tail = end
      while (tail < text.length && /\s/.test(text[tail])) tail += 1
      return { start, end: tail }
    }
  }
  return null
}

/**
 * 从装配结果里记下基线段。
 *
 * 基线一定要在机器改写之前采：来源便签的「原文」必须是宿主真正提供的那份，
 * 而不是用户此前改过的版本。只存内存，不写盘。
 *
 * @param {object} assembly - 装配结果。
 * @returns {object[]} 基线段列表。
 */
export function captureBaseSections(assembly) {
  if (assembly === null || assembly === undefined || !Array.isArray(assembly.sections)) return []
  return assembly.sections
    .filter((section) => section !== null && typeof section === 'object' && typeof section.text === 'string')
    .map((section, index) => ({
      name: String(section.name ?? ''),
      text: section.text,
      order: Number.isFinite(section.order) ? Number(section.order) : index,
      complete: section.complete === true,
    }))
    .filter((section) => section.name !== '')
}

/**
 * 来源库的读写入口。
 *
 * @param {object} input
 * @param {string} input.file - sources.json 的路径。
 * @param {(message:string)=>void} [input.log] - 日志。
 * @returns {object} store。
 */
export function createSourceStore({ file, log = () => {} }) {
  let state = emptySourceState()
  let baseSections = []
  let baseAt = 0
  /** sessionId → 最近一次该会话的宿主基线；跨会话扫来源时不能互相覆盖。 */
  const baseBySession = new Map()

  /**
   * 从磁盘读。文件不存在或坏掉都从空库开始：来源便签是「可重建的视图」，
   * 不能因为它损坏而让整个插件起不来。
   *
   * @returns {Promise<{existed:boolean, notes:number}>} 读取结果。
   */
  const load = async () => {
    const raw = await readSideFile(file)
    state = normalizeSourceState(raw)
    // 2.4 及更早版本把手建便签删成 deleted=true，面板里会留一张“已移除、可恢复”
    // 的卡。删除已经改成彻底删除，这里把旧残留一次性清掉；扫描便签的墓碑保留，
    // 否则 AGENTS.md 的小节会在下次扫描时重新冒出来。
    let purged = 0
    for (const [key, note] of Object.entries(state.notes)) {
      if (note.deleted === true && note.meta?.manual === true) {
        delete state.notes[key]
        purged += 1
      }
    }
    if (purged > 0) {
      state.updatedAt = Date.now()
      try {
        await persist()
      } catch {
        // 迁移写盘失败不能拖垮插件启动：内存里已经清掉，下次启动再试。
      }
    }
    return { existed: raw !== null, notes: Object.keys(state.notes).length }
  }

  /** 写回磁盘。 */
  const persist = async () => {
    try {
      await writeSideFile(file, state)
    } catch (error) {
      // 写失败必须让调用方知道：路由已经改了内存，若这里吞掉，接口会回 ok，
      // 用户以为保存成功，重启后却发现改动没了。
      log('来源便签写入失败：' + (error?.message ?? String(error)))
      throw error
    }
  }

  /** 事务前的状态副本；来源库是纯 JSON，深拷贝足够。 */
  const cloneState = () => JSON.parse(JSON.stringify(state))
  /** 写操作串行队列：两个并发保存不能各自基于同一份旧状态回滚。 */
  let queue = Promise.resolve()
  /** 提交计数：同一毫秒里连写两次，光看 updatedAt 会以为没变。 */
  let commits = 0

  /**
   * 先写后发布：任何写盘失败都把内存回滚到操作前。
   *
   * 否则第一次失败会留下「内存里已经改了、磁盘还是旧的」，用户原样重试时
   * `changed` 为 false 直接返回 200，等于假保存。
   *
   * @param {Function} run - 执行修改并 persist 的函数。
   * @returns {Promise<*>} run 的返回值。
   */
  const transact = (run) => {
    const job = queue.then(async () => {
      const before = cloneState()
      try {
        const result = await run()
        // 只有真的改了状态才推进提交号：扫描没发现变化时不能让面板以为
        // 来源换了版本、跟着重取快照。
        if (before.updatedAt !== state.updatedAt || JSON.stringify(before.notes) !== JSON.stringify(state.notes)) commits += 1
        return result
      } catch (error) {
        state = before
        throw error
      }
    })
    queue = job.catch(() => {})
    return job
  }

  /**
   * 合并一次扫描并落盘。
   *
   * @param {object[]} discovered - 来源。
   * @param {object} [scanned] - 扫描范围。
   * @param {object} [families] - 本次真正扫到的类型。
   * @returns {Promise<object>} 合并摘要。
   */
  const merge = async (discovered, scanned = {}, families = {}, options = {}) => transact(async () => {
    const result = mergeSourceNotes(state, discovered, { ...options, scanned, families })
    await persist()
    return result.summary
  })

  /**
   * 记下基线段。
   *
   * @param {object} assembly - 装配结果。
   * @returns {object[]} 本次原始段；空装配返回 []，调用方不能拿旧基线冒充。
   */
  const capture = (assembly, sessionId = '') => {
    const next = captureBaseSections(assembly)
    if (next.length === 0) return next
    baseSections = next
    baseAt = Date.now()
    const id = String(sessionId ?? '')
    if (id !== '') baseBySession.set(id, next)
    return next
  }

  /**
   * 某个会话最近一次基线；没有就用最近一次任意会话的。
   *
   * @param {string} [sessionId] - 会话标识。
   * @returns {object[]} 基线段。
   */
  const sections = (sessionId = '') => {
    const id = String(sessionId ?? '')
    const list = id !== '' && baseBySession.has(id) ? baseBySession.get(id) : baseSections
    return list.map((section) => ({ ...section }))
  }

  /**
   * 把之前 capture 的原始段恢复成基线。
   *
   * 预演缓存命中时用：缓存里的 full 是 applySourceAssembly 之后的最终文本，
   * 拿它当基线会把用户关掉的段当成宿主没提供。这里存/取的都是 capture 那一刻
   * 的原始段。
   *
   * @param {object[]} list - capture 时保存的原始段。
   * @param {string} [sessionId] - 会话标识。
   * @returns {void}
   */
  const restoreBase = (list, sessionId = '') => {
    if (!Array.isArray(list)) return
    const next = list.map((section) => ({ ...section }))
    baseSections = next
    baseAt = Date.now()
    const id = String(sessionId ?? '')
    if (id !== '') baseBySession.set(id, next)
  }

  /**
   * 面板列表。
   *
   * @param {object} [context] - 见 {@link listSourceNotes}。
   * @returns {object} 列表与统计。
   */
  const list = (context = {}) => listSourceNotes(state, context)

  /** 单张。 */
  const get = (key) => sourceNoteOf(state, key)

  /**
   * 改正文或开关。
   *
   * 开关按预设走：带 modeId 就只改那个预设，不带才是旧版的全局开关。正文是
   * 共享的，所有预设看到同一份改写。
   *
   * @param {string} key - 键。
   * @param {object} patch - { body?, enabled? }。
   * @param {string} [modeId] - 预设 id。
   * @returns {Promise<object>} 更新后的便签。
   */
  /** 手动工具便签的归属预设；老数据没有 modeId 时退化为唯一的覆盖键。 */
  const manualToolOwner = (note) => {
    if (note?.type !== 'tool' || note.meta?.manual !== true) return ''
    return typeof note.meta.modeId === 'string' ? note.meta.modeId : ''
  }

  const update = async (key, patch = {}, modeId = '') => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    if (note.deleted) throw new Error('这张来源便签已被移除，先恢复再编辑')
    if (note.meta.complete === true) throw new Error('完整段（complete）由宿主恢复，不能在这里改写')
    // 系统提示词与工具声明只保留开关：正文改写已退役，避免改到宿主骨架或
    // 注册一个没有 handler 的工具影子。
    if ((note.type === 'system' || note.type === 'tool') && patch.body !== undefined && String(patch.body) !== note.body) {
      throw new Error('系统提示词与工具声明已改为只读；只能启用或禁用')
    }
    const toolOwner = manualToolOwner(note)
    if (note.type === 'tool' && note.meta.manual === true && patch.body !== undefined
      && (toolOwner === '' ? modeId !== '' : modeId !== toolOwner)) {
      throw new Error('这张工具便签属于另一个预设，或归属不明；可以在这里开关，但不能改写它的正文')
    }
    let changed = false
    if (patch.body !== undefined) {
      const body = String(patch.body)
      if (body.trim() === '') throw new Error('正文不能为空；要停用请用开关')
      if (body.length > MAX_BODY_CHARS) throw new Error('正文超过 ' + MAX_BODY_CHARS + ' 字符上限')
      if (note.type === 'tool' && body.trim() === '') throw new Error('工具说明不能为空')
      if (note.body !== body) {
        note.body = body
        changed = true
      }
    }
    if (patch.enabled !== undefined) {
      if (setEnabled(note, patch.enabled === true, modeId)) changed = true
    }
    if (!changed) return note
    note.edited = note.body !== note.original
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 开关。
   *
   * @param {string} key - 键。
   * @param {boolean} enabled - 是否启用。
   * @param {string} [modeId] - 预设 id。
   * @returns {Promise<object>} 便签。
   */
  const toggle = (key, enabled, modeId = '') => update(key, { enabled }, modeId)

  /**
   * 记下工作区指令卡的开关状态与暂存内容。
   *
   * 与 {@link update} 分开是因为这里要写的是 `meta.stash`（原样字节），而 update
   * 只管正文与布尔开关。暂存内容必须持久化：重扫、切预设、重启之后「重开」还要
   * 能把原段放回原位，否则用户关掉一节就永久丢了。
   *
   * @param {string} key - 键。
   * @param {object} patch - { enabled?: boolean, stash?: object[] }。
   * @returns {Promise<object>} 便签。
   */
  const setInstructionState = async (key, patch = {}) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    if (note.type !== 'instructions') throw new Error('只有工作区指令便签有开关暂存')
    let changed = false
    if (patch.enabled !== undefined) {
      // 走 setEnabled：v2 起真正的开关按预设存在 enabledByMode 里。只改 note.enabled
      // 会被 enabledByMode[modeId] 覆盖，面板上就永远显示 enabled:true（实测症状）。
      if (setEnabled(note, patch.enabled === true, patch.modeId ?? '')) changed = true
    }
    if (patch.stash !== undefined) {
      // 空数组表示「暂存已经用掉」：重开之后不能再放一次，否则会插成两份。
      const list = Array.isArray(patch.stash) ? patch.stash : []
      const encoded = JSON.stringify(list)
      if (JSON.stringify(note.meta?.stash ?? []) !== encoded) {
        note.meta = { ...(note.meta ?? {}), stash: list }
        changed = true
      }
    }
    if (!changed) return note
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 把某张卡的「改前原文」设成指定正文。
   *
   * 重置之后调用：新的基线就是刚写回去的那一份，再点一次重置应当是无操作。
   *
   * @param {string} key - 键。
   * @param {string} text - 新的改前原文。
   * @returns {Promise<object>} 便签。
   */
  /**
   * 把某张卡标成「本插件新建」。
   *
   * 新建的卡在磁盘上真实存在，扫描后是原生卡；但用户既然是自己建的，就应该能再
   * 删掉它。删除会真的把那一节从文件里切掉，只影响这一节。
   *
   * @param {string} key - 键。
   * @returns {Promise<object>} 便签。
   */
  const markOwned = async (key) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    if (note.meta?.owned === true) return note
    note.meta = { ...(note.meta ?? {}), owned: true }
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  const seedBaseOriginal = async (key, text) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    if (note.type !== 'instructions') return note
    const next = String(text ?? '')
    if (note.meta?.baseOriginal === next) return note
    note.meta = { ...(note.meta ?? {}), baseOriginal: next }
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 手工系统段之间换位。
   *
   * 宿主段的 order 由宿主决定，插件只在装配后追加自定义段；这里只重排
   * `meta.manual === true` 的那些段，绝不改内核/插件段的顺序。序号从 10200
   * 起连续分配，既保持「都排在宿主段之后」，又让刷新后顺序稳定。
   *
   * @param {string} key - 被移动的段。
   * @param {string} targetKey - 目标段。
   * @param {'before'|'after'} side - 放在目标前还是后。
   * @returns {Promise<object[]>} 重排后的手工段。
   */
  const moveManual = async (key, targetKey, side) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    const target = state.notes[String(targetKey ?? '')]
    if (note === undefined || target === undefined) throw new Error('没有这张来源便签')
    if (note.type !== 'system' || note.meta.manual !== true) throw new Error('只有手动新建的系统段可以换位')
    if (target.type !== 'system' || target.meta.manual !== true) throw new Error('只能放到另一张手动新建的系统段旁边')
    if (note.key === target.key) throw new Error('不能放到自己旁边')
    if (note.deleted || target.deleted) throw new Error('已移除的来源便签不能换位')
    const list = Object.values(state.notes)
      .filter((entry) => entry.type === 'system' && entry.meta.manual === true && !entry.deleted)
      .sort((left, right) => (Number(left.meta.order ?? left.order) || 0) - (Number(right.meta.order ?? right.order) || 0)
        || left.title.localeCompare(right.title))
    const from = list.indexOf(note)
    if (from < 0) throw new Error('源便签不在可换位的列表里')
    list.splice(from, 1)
    let at = list.indexOf(target)
    if (at < 0) throw new Error('目标段不在可换位的列表里')
    if (side === 'after') at += 1
    list.splice(at, 0, note)
    const now = Date.now()
    list.forEach((entry, index) => {
      entry.meta.order = 10200 + index
      entry.order = entry.meta.order
      entry.updatedAt = now
    })
    state.updatedAt = now
    await persist()
    return list
  })

  /**
   * 给 AGENTS.md 标签改名。
   *
   * 只改插件这一侧的标签名与注入标题，不改磁盘文件；来源键仍按原小节标题
   * 匹配，所以重新扫描不会把改名丢掉，也不会生成第二张。
   *
   * @param {string} key - 标签键。
   * @param {string} label - 新名字。
   * @returns {Promise<object>} 标签。
   */
  const renameInstruction = async (key, label) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张指令标签：' + String(key))
    if (note.type !== 'instructions') throw new Error('只有 AGENTS.md 标签可以改名')
    const name = String(label ?? '').trim()
    if (name === '') throw new Error('标签名不能为空')
    if (name.length > 80) throw new Error('标签名最多 80 字')
    if (note.meta.label === name) return note
    note.meta = { ...note.meta, label: name }
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 在同一个 AGENTS.md 里给标签换位。
   *
   * 位置写在 `meta.tagOrder`，从 1 连续编号；磁盘小节、手动标签一起排。
   * 只改插件内的拼接顺序，不改磁盘文件。
   *
   * @param {string} key - 被移动的标签。
   * @param {string} targetKey - 目标标签。
   * @param {'before'|'after'} side - 放在目标前还是后。
   * @returns {Promise<object[]>} 重排后的标签。
   */
  const moveInstruction = async (key, targetKey, side) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    const target = state.notes[String(targetKey ?? '')]
    if (note === undefined || target === undefined) throw new Error('没有这张指令标签')
    if (note.type !== 'instructions' || target.type !== 'instructions') throw new Error('只有 AGENTS.md 标签可以换位')
    if (note.key === target.key) throw new Error('不能放到自己旁边')
    if (note.deleted || target.deleted) throw new Error('已移除的标签不能换位')
    const path = pathKey(note.meta.path)
    if (path !== pathKey(target.meta.path)) throw new Error('只能在同一份 AGENTS.md 内换位')
    const list = Object.values(state.notes)
      .filter((entry) => entry.type === 'instructions' && !entry.deleted && pathKey(entry.meta.path) === path)
      .sort((left, right) => (Number(left.meta.tagOrder ?? left.order) || 0) - (Number(right.meta.tagOrder ?? right.order) || 0)
        || String(left.title).localeCompare(String(right.title)))
    const from = list.indexOf(note)
    if (from < 0) throw new Error('标签不在可换位的列表里')
    list.splice(from, 1)
    let at = list.indexOf(target)
    if (at < 0) throw new Error('目标标签不在可换位的列表里')
    if (side === 'after') at += 1
    list.splice(at, 0, note)
    const now = Date.now()
    list.forEach((entry, index) => {
      entry.meta = { ...entry.meta, tagOrder: index + 1 }
      entry.updatedAt = now
    })
    state.updatedAt = now
    await persist()
    return list
  })

  /**
   * 恢复原文。
   *
   * @param {string} key - 键。
   * @param {string} [modeId] - 预设 id。
   * @returns {Promise<object>} 便签。
   */
  const reset = async (key, modeId = '') => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    // 扫描便签的墓碑还在，但旧面板迟到的「恢复原文」不能把它清掉，否则
    // 已经删除的小节会在下一次装配里重新注入。
    if (note.deleted) throw new Error('这张便签已彻底删除，不能恢复原文；需要这一节请重新扫描来源文件')
    if (note.type === 'system' || note.type === 'tool') {
      throw new Error('系统提示词与工具声明已改为只读；没有可恢复的改写')
    }
    const owner = manualToolOwner(note)
    if (note.type === 'tool' && note.meta.manual === true && (owner === '' || modeId !== owner)) {
      // 归属不明（老数据有多个覆盖键）时也不能清空共享正文；只撤销当前预设
      // 自己的开关覆盖，正文留给能确认归属的那一边。
      if (note.enabledByMode !== null && typeof note.enabledByMode === 'object'
        && Object.prototype.hasOwnProperty.call(note.enabledByMode, modeId)) {
        delete note.enabledByMode[modeId]
      }
      note.updatedAt = Date.now()
      state.updatedAt = note.updatedAt
      await persist()
      return note
    }
    note.body = note.original
    // 手动系统段是「有文本才存在」的段：恢复原文等于清空并关闭。
    // 手动工具说明如果宿主还没提供原说明，也清空并关闭；已经出现过的工具
    // 则回到宿主当前的说明。手动指令块没有「原文」，同样清空并关闭。
    if ((note.type === 'system' && note.meta.manual === true) || (note.meta.manual === true && note.original === '')) {
      note.body = ''
      setEnabled(note, false, modeId)
    } else {
      setEnabled(note, true, modeId)
    }
    note.deleted = false
    note.edited = false
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 移除一张来源便签。
   *
   * 手动建的便签（系统段、AGENTS.md 标签、工具说明）直接从库里删掉，不再留
   * 「已移除 / 恢复」的副本；扫描出来的 AGENTS.md 小节则只留一个内部的删除
   * 标记，扫描时不会再生成第二张，也不会再进注入。这个标记不会出现在列表、
   * 计数或面板里，用户看到的就是“删掉了”。
   *
   * @param {string} key - 键。
   * @returns {Promise<object>} 便签（已删除的返回最后一份快照）。
   */
  const remove = async (key, modeId = '') => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    const toolOwner = manualToolOwner(note)
    if (note.type === 'tool' && note.meta.manual === true
      && (toolOwner === '' ? modeId !== '' : modeId !== toolOwner)) {
      throw new Error('这张工具便签属于另一个预设，或归属不明，不能在当前预设里移除')
    }
    const baseOrigin = note.baseOrigin ?? note.origin
    if (baseOrigin.kind === 'kernel') {
      throw new Error('内核级便签不可删除；只能禁用，内核文件不会被改动')
    }
    if (note.type === 'system' || note.type === 'tool') {
      if (note.meta?.manual !== true) throw new Error('系统提示词与工具声明不能从库里删除；只能禁用')
      delete state.notes[String(key ?? '')]
      state.updatedAt = Date.now()
      await persist()
      return { ...note, deleted: true }
    }
    if (note.type === 'instructions' && note.meta?.manual !== true) {
      // 扫描出的原点便签是磁盘正文的投影，不是可以「删掉一截」的独立数据。
      // 删除会让整个小节从注入文本里消失，所以只允许关闭或改写；要停止整份
      // AGENTS.md 请直接改文件。
      throw new Error('AGENTS.md 原生便签不可删除；要停止这一节请用开关，要恢复正文请点「恢复原文」')
    }
    if (note.type === 'instructions' && note.meta?.manual === true) {
      // 手建标签不来自扫描，没有“重生”问题，直接删干净。
      delete state.notes[String(key ?? '')]
      state.updatedAt = Date.now()
      await persist()
      return { ...note, deleted: true }
    }
    note.deleted = true
    // 墓碑记住「删除那一刻的磁盘原文」：之后即使这张便签的 body 被改过，
    // 也只能按这段原文认出原来那一节，不会把新插入的同名节当成它。
    note.gravestoneText = note.original
    note.defaultEnabled = false
    note.enabled = false
    note.enabledByMode = {}
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 恢复已移除的来源便签（已退役）。
   *
   * 删除现在是彻底的：手建便签已经不在库里，扫描便签的标记也不对外暴露。
   * 保留这个入口只为给旧客户端一个明确答复，不再真的恢复任何东西。
   */
  const restore = async () => {
    throw new Error('删除是彻底的，不能恢复；需要这一节请重新扫描来源文件，或新建一张标签')
  }

  /**
   * 新建一张来源便签。
   *
   * - system：不属于宿主任何一段，装配时追加；默认只在创建它的预设里开启。
   * - instructions：挂在某个 AGENTS.md 路径下，装配时作为独立一节追加。
   * - tool：为一个工具写说明；工具还没出现时标「等待出现」，出现后自动接管。
   *
   * @param {object} input - { type, title, body, modeId, path, display, scope, toolName }。
   * @returns {Promise<object>} 新便签。
   */
  const create = async ({
    type = 'system', title, body, modeId = '',
    path = '', display = '', scope = '', toolName = '',
  } = {}) => transact(async () => {
    const name = String(title ?? '').trim()
    const text = String(body ?? '').trim()
    const kind = type === 'instructions' || type === 'tool' ? type : 'system'
    // 新增系统段 / 工具声明已退役，只允许新增 AGENTS.md 标签。
    if (kind !== 'instructions') {
      throw new Error('系统提示词与工具声明已改为只读；只能启用或禁用')
    }
    if (text === '') throw new Error('正文不能为空')
    if (text.length > MAX_BODY_CHARS) throw new Error('正文超过 ' + MAX_BODY_CHARS + ' 字符上限')
    const now = Date.now()
    let note
    if (kind === 'system') {
      if (name === '') throw new Error('标题不能为空')
      if (name.length > 60) throw new Error('标题最多 60 字')
      const used = new Set(Object.values(state.notes).map((entry) => entry.meta.section))
      let id = ''
      do {
        id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      } while (used.has('dsh-note-it:custom:' + id))
      const order = 10200 + Object.keys(state.notes).length
      note = makeNote({
        key: 'sys:custom:' + id,
        type: 'system',
        title: name,
        body: text,
        original: '',
        origin: { kind: 'custom', name: '自定义', detail: '用户新建的系统段' },
        defaultEnabled: false,
        enabledByMode: { [String(modeId ?? '')]: true },
        order,
        meta: { section: 'dsh-note-it:custom:' + id, manual: true, order },
      }, now)
    } else if (kind === 'instructions') {
      const target = String(path ?? '').trim()
      if (target === '') throw new Error('缺少目标 AGENTS.md 路径')
      if (name === '') throw new Error('标题不能为空')
      if (name.length > 60) throw new Error('标题最多 60 字')
      let id = ''
      do {
        id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      } while (state.notes['ins:manual:' + id] !== undefined)
      note = makeNote({
        key: 'ins:manual:' + id,
        type: 'instructions',
        title: name,
        body: text,
        original: '',
        origin: { kind: 'custom', name: '自定义', detail: '用户新建的项目指令块' },
        defaultEnabled: false,
        enabledByMode: { [String(modeId ?? '')]: true },
        order: 10400 + Object.keys(state.notes).length,
        meta: { path: target, display: String(display ?? ''), scope: String(scope ?? 'project'), manual: true },
      }, now)
    } else {
      const tool = String(toolName ?? '').trim()
      if (tool === '') throw new Error('缺少工具名')
      if (state.notes['tool:' + tool] !== undefined) throw new Error('工具「' + tool + '」已经有便签了，直接改写那一张')
      note = makeNote({
        key: 'tool:' + tool,
        type: 'tool',
        title: tool,
        body: text,
        original: '',
        origin: { kind: 'custom', name: '自定义', detail: '用户新建的工具声明' },
        defaultEnabled: false,
        enabledByMode: { [String(modeId ?? '')]: true },
        order: 10500 + Object.keys(state.notes).length,
        meta: { manual: true, modeId: String(modeId ?? '') },
      }, now)
    }
    note.edited = true
    state.notes[note.key] = note
    state.updatedAt = now
    await persist()
    return note
  })

  /**
   * 工具声明的覆盖表。
   *
   * @returns {{disabled:Set<string>, edited:Map<string,string>}} 覆盖。
   */
  const toolOverrides = (modeId = '') => {
    const disabled = new Set()
    const edited = new Map()
    const id = String(modeId ?? '')
    for (const note of Object.values(state.notes)) {
      if (note.type !== 'tool' || note.deleted) continue
      // 手动为未来工具写的说明只属于写到的那一个预设；别的预设没有配置过，
      // 不能把「默认关闭」解释成「显式禁用」，否则工具一出现就被别的预设拉黑。
      if (note.meta.manual === true
        && (note.enabledByMode === null || typeof note.enabledByMode !== 'object'
          || !Object.prototype.hasOwnProperty.call(note.enabledByMode, id))) continue
      if (!enabledIn(note, modeId)) disabled.add(note.title)
      else if (note.body !== note.original) edited.set(note.title, note.body)
    }
    return { disabled, edited }
  }

  /**
   * 把旧的人设页改写接进来。
   *
   * 以前部署人设与「人设补充」存在 machine-prompt.json 里；现在它们是来源便签
   * 的一部分。首次加载时继承过来，用户不必重写一遍。
   *
   * @param {object} machineState - machine.state()。
   * @returns {Promise<boolean>} 是否改了状态。
   */
  const importMachine = async (machineState) => transact(async () => {
    if (machineState === null || typeof machineState !== 'object') return false
    let changed = false
    for (const [section, entry] of Object.entries(machineState.sections ?? {})) {
      if (entry === null || typeof entry !== 'object' || typeof entry.text !== 'string') continue
      if (entry.text.trim() === '' || entry.enabled !== true) continue
      const key = noteKey('system', section)
      let note = state.notes[key]
      if (note === undefined) {
        note = makeNote({
          key,
          type: 'system',
          title: section,
          body: entry.text,
          original: typeof entry.base === 'string' && entry.base !== '' ? entry.base : entry.text,
          origin: { kind: 'kernel', name: '内核', detail: 'machine-prompt 继承' },
          meta: { section, machineImported: true },
        }, Date.now())
        state.notes[key] = note
        changed = true
      } else {
        // 旧人设文件只负责「第一次搬进来」。一旦这张便签存在，它的正文、开关、
        // 删除标记都归用户所有；重启再导入会把「恢复原文」又变回旧人设，
        // 或把用户刚清空的内容写回来。
        note.edited = note.body !== note.original
      }
      note.edited = note.body !== note.original
    }
    const extra = machineState.extra
    if (extra !== null && typeof extra === 'object' && extra.enabled === true && typeof extra.text === 'string' && extra.text.trim() !== '') {
      const key = 'sys:custom:machine-prompt'
      let note = state.notes[key]
      if (note === undefined) {
        note = makeNote({
          key,
          type: 'system',
          title: '人设补充提示词',
          body: extra.text,
          original: '',
          origin: { kind: 'custom', name: '自定义', detail: 'machine-prompt 继承' },
          meta: { section: 'dsh-note-it:machine-prompt', manual: true, order: 10200 },
        }, Date.now())
        state.notes[key] = note
        changed = true
      }
      // 已经存在就一律不动：用户可能改过正文、关掉或删除它；每次启动再导入会
      // 把新版本覆盖回旧 machine-prompt 的内容。旧文件只负责「第一次搬进来」。
      if (note !== undefined) note.edited = note.body !== note.original
    }
    if (changed) {
      state.updatedAt = Date.now()
      await persist()
    }
    return changed
  })

  /**
   * 让某个工具便签的改名同步回旧的人设页。
   *
   * 这是兼容层：人设页与来源页编辑的是同一段，任何一个入口改了，另一个入口
   * 下次打开都该看到同一份。
   *
   * @param {string} key - 来源便签键。
   * @returns {{section:string, text:string}|null} 需要同步的人设段。
   */
  const machineSectionOf = (key) => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) return null
    if (note.meta.section === 'deployment:persona-prefix' || note.meta.section === 'deployment:persona-suffix') {
      return { section: note.meta.section, text: note.body }
    }
    if (note.key === 'sys:custom:machine-prompt') return { section: 'extra', text: note.body }
    return null
  }

  return {
    file,
    load,
    persist,
    merge,
    capture,
    sections,
    restoreBase,
    baseAt: () => baseAt,
    list,
    get,
    create,
    update,
    toggle,
    setInstructionState,
    seedBaseOriginal,
    markOwned,
    moveManual,
    renameInstruction,
    moveInstruction,
    reset,
    remove,
    restore,
    toolOverrides,
    importMachine,
    machineSectionOf,
    /** 面板拿它判断来源页要不要重取；提交号保证同一毫秒的两次写入也不同。 */
    revision: () => String(state.updatedAt) + ':' + String(commits),
    /** 热路径用：不复制，调用方只读。 */
    raw: () => state,
    /** 测试与诊断用。 */
    state: () => JSON.parse(JSON.stringify(state)),
  }
}
