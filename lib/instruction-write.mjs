/**
 * 把面板上的编辑写回目标指令文件（AGENTS.md / CLAUDE.md 等同族文件）。
 *
 * 这一层负责的是「安全边界」，不是文本手术——字节级的切分与拼接在
 * `instruction-edit.mjs` 里，这里只决定「能不能写、写到哪、写完怎么记账」。
 *
 * 五条硬约束：
 *
 * 1. **只允许本工作区校验过的候选**：落点必须出现在 `listInstructionFiles()`
 *    给出的候选里，并且真实路径仍在项目根 / 工作区之内。路径来自请求体，
 *    不能信；这里每次都重新解析、重新校验。
 * 2. **拒绝符号链接**：候选文件和它的父目录都不能是符号链接 / 目录联接，否则
 *    `AGENTS.md -> ../secret` 会变成一条能改别人文件的通道。
 * 3. **外改冲突要报**：写入前比对文件内容哈希与便签记住的版本，不一致就抛
 *    `code: 'conflict'`，让面板提示刷新，绝不覆盖别人的改动。
 * 4. **失败不落地**：先写同目录临时文件再 rename；rename 失败就删临时文件并
 *    原样抛错，目标文件保持写入前的字节。
 * 5. **多预设共享**：来源库是全局的，同一份 AGENTS.md 会被所有预设看到。
 *    写回只改磁盘文件，因此影响所有预设——返回值里要如实说明这一点。
 *
 * @module dsh-note-it/instruction-write
 */

import { lstat, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, relative, resolve, sep } from 'node:path'

import {
  cutRange, detectStyle, findParagraph, findParagraphRange, findSection, insertSection, removeParagraph, removeSection,
  replaceParagraph, replaceSection, reorderParagraphs, reorderSections, retitleSection,
} from './instruction-edit.mjs'
import { stashParagraphs, unstashParagraphs } from './instruction-stash.mjs'
import { MAX_INSTRUCTION_BYTES, readInstructionFile, writeInstructionFile } from './machine.mjs'
import { pathKey, sectionText } from './sources.mjs'

/** 写回动作。 */
export const WRITE_ACTIONS = Object.freeze(['create', 'replace', 'remove', 'retitle', 'reorder', 'rename-file', 'toggle'])

/**
 * 冲突错误：文件在面板读到之后被外部改过。
 *
 * @param {string} message - 说明。
 * @returns {Error} 带 `code: 'conflict'` 的错误。
 */
function conflictError(message) {
  return Object.assign(new Error(message), { code: 'conflict', status: 409 })
}

/**
 * 拒绝写入（越界、符号链接、不可写落点）。
 *
 * @param {string} message - 说明。
 * @returns {Error} 带 `status: 403` 的错误。
 */
function denyError(message) {
  return Object.assign(new Error(message), { status: 403 })
}

/**
 * 相对路径是否落在父目录之内（含父目录本身）。
 *
 * @param {string} parent - 父目录绝对路径。
 * @param {string} child - 子路径绝对路径。
 * @returns {boolean} 是否在内。
 */
function isInside(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel))
}

/**
 * 路径链上是否有符号链接 / 目录联接。
 *
 * @param {string} target - 绝对路径。
 * @returns {Promise<boolean>} 是否含链接。
 */
async function chainHasLink(target) {
  let current = resolve(target)
  while (true) {
    try {
      if ((await lstat(current)).isSymbolicLink()) return true
    } catch { /* 不存在的尾段没有链接 */ }
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

/**
 * 校验一个落点是否可写。
 *
 * @param {object} input
 * @param {string} input.workspace - 会话工作区。
 * @param {string} input.path - 目标文件。
 * @param {object[]} input.candidates - `listInstructionFiles()` 的候选。
 * @param {string} [input.projectRoot] - 项目根。
 * @returns {Promise<object>} 校验过的候选。
 */
export async function checkTarget({ workspace, path, candidates, projectRoot = '' }) {
  const target = resolve(String(path ?? ''))
  if (String(workspace ?? '') === '') throw denyError('缺少工作区，无法确定能写哪些指令文件')
  const list = Array.isArray(candidates) ? candidates : []
  // 只认宿主真的会读取的那批候选：路径必须原样出现在清单里，不做前缀或后缀匹配。
  const hit = list.find((file) => file !== null && typeof file === 'object' && pathKey(file.path) === pathKey(target))
  if (hit === undefined) throw denyError('这个路径不是当前工作区会读取的指令文件，拒绝写入')
  // 符号链接可能指向工作区外；候选和它的父目录都按真实文件处理。
  if (await chainHasLink(target)) throw denyError('目标路径包含符号链接 / 目录联接，拒绝写入')
  const root = String(projectRoot ?? '') !== '' ? resolve(String(projectRoot)) : ''
  if (root !== '') {
    try {
      const realRoot = await realpath(root)
      // 只对项目内的候选校验真实父目录：全局 home 里的那两个候选本来就在项目外。
      if (isInside(root, target)) {
        const parent = await realpath(dirname(target)).catch(() => dirname(target))
        if (!isInside(realRoot, parent)) throw denyError('目标文件的真实父目录在项目之外，拒绝写入')
      }
    } catch (error) {
      if (error?.status === 403) throw error
      /* 项目根解析失败时保守放行到候选校验，不额外放宽边界 */
    }
  }
  return hit
}

/**
 * 便签锚点：用哪一节的原文去定位。
 *
 * 改写过的便签必须按**原始正文**定位——按改写后的正文找，磁盘上根本没有那一段。
 *
 * @param {object} note - 来源便签。
 * @returns {{original:string, index:number, title:string}} 锚点。
 */
export function anchorOfNote(note) {
  const original = note?.deleted === true
    ? String(note?.gravestoneText ?? note?.original ?? '')
    : String(note?.original ?? note?.body ?? '')
  return {
    original,
    index: Number.isFinite(Number(note?.meta?.index)) ? Number(note.meta.index) : -1,
    title: String(note?.title ?? ''),
  }
}

/**
 * 按动作算出新的文件正文。
 *
 * 纯函数：只做文本变换，不读磁盘。所有动作都建立在 `instruction-edit.mjs` 的
 * 字节保真实现之上——没被编辑的字节一律不动。
 *
 * @param {object} input
 * @param {string} input.action - 动作。
 * @param {string} input.text - 当前正文。
 * @param {object} [input.note] - 目标便签（replace / remove / retitle 用）。
 * @param {string} [input.body] - 新正文（replace / create 用）。
 * @param {string} [input.title] - 新标题（retitle / create 用）。
 * @param {object[]} [input.order] - 期望顺序的锚点数组（reorder 用）。
 * @param {string} [input.at] - 插入位置（create 用，小节序号或 'end'）。
 * @returns {{text:string, changed:boolean, reason?:string}} 结果。
 */
export function applyWrite({ action, text, note, body = '', title = '', order = [], at = 'end', byIndex = false }) {
  const source = String(text ?? '')
  const anchor = { ...anchorOfNote(note), ...(byIndex === true || note?.meta?.byIndex === true ? { byIndex: true } : {}) }
  // 便签是按**段落卡**拆的（sources.mjs 把每个小节再按空行拆开）。用户看到并
  // 编辑的是卡，所以改 / 删也必须落在卡上：按整节替换会把同一节里其余的卡一起
  // 吃掉（例如「# A / First / Second」里只改 First，Second 必须留下）。
  //
  // 但不能只看便签标记：老库里可能整节存成一张卡，而当前磁盘已被拆成多段；反之
  // 亦然。所以按**锚点实际能落到哪一级**决定，而不是按历史标记猜：
  //   锚点能唯一定位到一张卡 → 卡级（只动这张卡）
  //   否则                   → 节级（整节替换 / 删除）
  // 这样「只改 First」永远是卡级，而「改整节」仍然整节生效。
  // byIndex 是「按第几张卡」定位（重置用），一定走卡级。
  const cardScoped = anchor.byIndex === true || findParagraph(source, anchor) !== null
  // 不依赖「定位到某张卡」的动作先处理掉。
  if (action === 'create') {
    return insertSection(source, String(body ?? ''), { at })
  }
  if (action === 'reorder') {
    const byParagraph = reorderParagraphs(source, Array.isArray(order) ? order : [])
    if (byParagraph.changed === true) return byParagraph
    return reorderSections(source, Array.isArray(order) ? order : [])
  }
  if (action === 'disable') {
    // 已经关闭过就不要再来一次：这张卡已经不在文件里，再按序号定位会落到**下一张
    // 卡**上，把旁边的内容删掉（实测症状：连点两次关闭，下面的列表项消失）。
    if (Array.isArray(note?.meta?.stash) && note.meta.stash.length > 0) {
      return { text: source, changed: false, reason: 'already-disabled', stash: note.meta.stash }
    }
    // 关闭：把这张卡整段移出文件，原样字节记进 stash。
    //
    // 顺序：先按内容定位（锚点记的原文或改写后的正文），再按卡序号定位。
    // 两种都要「正文对得上」才写——对不上说明磁盘被外部改过，宁可不写也不能
    // 删错卡（实测症状：连点两次关闭，下一次落到旁边的列表项上）。
    const wanted = sectionText(note?.body ?? '')
    let range = null
    const byContent = findParagraphRange(source, anchor)
    if (byContent !== null && (wanted === '' || sectionText(byContent.original) === wanted)) {
      range = byContent
    } else {
      const hit = findParagraph(source, { ...anchor, byIndex: true })
      if (hit !== null && (wanted === '' || sectionText(hit.body) === wanted)) range = hit
    }
    if (range === null) return { text: source, changed: false, reason: 'anchor-mismatch' }
    const cut = cutRange(source, range)
    if (cut.changed !== true) return { text: source, changed: false, reason: 'anchor-mismatch' }
    // 暂存里要记字节偏移与前缀，重开时才能原样插回原位。
    return {
      text: cut.text,
      changed: true,
      stash: [{
        body: cut.removed,
        index: range.index,
        section: range.section,
        title: range.title,
        at: range.index,
        offset: cut.offset,
        prefix: source.slice(0, cut.offset),
      }],
    }
  }
  if (action === 'enable') {
    // 重开：把 stash 里的原样字节放回原位。
    const stash = Array.isArray(note?.meta?.stash) ? note.meta.stash : []
    const outcome = unstashParagraphs(source, stash)
    return { ...outcome, stash: [] }
  }
  // **拒绝整节兜底**：过去卡定位不到会退到「整节替换 / 整节删除」，一旦锚点被
  // 外部改动搞错，同节里其它卡会被一起改掉或删掉。现在定位不到就明确拒绝，
  // 一个字节都不写。
  if (cardScoped !== true) {
    return { text: source, changed: false, reason: 'anchor-not-found' }
  }
  if (action === 'replace') {
    return replaceParagraph(source, anchor, String(body ?? ''))
  }
  if (action === 'remove') {
    return removeParagraph(source, anchor)
  }
  if (action === 'retitle') {
    return retitleSection(source, anchor, String(title ?? ''))
  }
  return { text: source, changed: false, reason: '未知的写回动作：' + String(action) }
}

/**
 * 执行一次写回。
 *
 * 顺序刻意固定：校验落点 → 读磁盘 → 版本比对 → 文本变换 → 原子写 → 回读确认。
 * 任何一步失败都不会留下半截文件，也不会把内存状态改成「已保存」。
 *
 * @param {object} input
 * @param {string} input.workspace - 会话工作区。
 * @param {string} input.path - 目标文件。
 * @param {object[]} input.candidates - 候选清单。
 * @param {string} [input.projectRoot] - 项目根。
 * @param {string} input.action - 动作。
 * @param {object} [input.note] - 目标便签。
 * @param {string} [input.body] - 新正文。
 * @param {string} [input.title] - 新标题。
 * @param {object[]} [input.order] - 顺序锚点。
 * @param {string} [input.at] - 插入位置。
 * @param {string} [input.expectedRevision] - 面板读到的版本；给了就必须一致。
 * @returns {Promise<object>} { path, action, changed, before, after, revision, bytes, style }。
 */
export async function writeInstructionEdit(input) {
  const target = await checkTarget(input)
  const path = resolve(String(input.path ?? ''))
  const current = await readInstructionFile(path)
  // 被截断过的文件绝不能写：读回来的只是前 1 MiB，任何「改一节」都会把后面
  // 截掉的部分永久丢掉。这不是保守，是数据安全底线。
  if (current.truncated === true) {
    throw Object.assign(
      new Error('文件超过 ' + Math.round(MAX_INSTRUCTION_BYTES / 1024) + ' KB，只读到了前一段；拒绝写入以免截断后半部分'),
      { status: 413, code: 'too-large' },
    )
  }
  const expected = input.expectedRevision === undefined || input.expectedRevision === null ? '' : String(input.expectedRevision)
  // 版本对不上就是外部改过：报冲突而不是覆盖。没有版本号（老客户端）时退到
  // 便签自己记的 fileRevision，仍然比「盲写」安全。
  const known = expected !== '' ? expected : String(input.note?.meta?.fileRevision ?? '')
  // 文件在面板读到之后被删掉同样是外部改动：current.revision 此时是 'missing'，
  // 不能因为 exists:false 就跳过比对，否则一次保存会把删掉的文件又建回来。
  if (known !== '' && known !== current.revision) {
    throw conflictError('文件已被外部修改，请先刷新再保存（期望 ' + known.slice(0, 8) + '，实际 ' + String(current.revision).slice(0, 8) + '）')
  }
  const outcome = applyWrite({
    action: String(input.action ?? ''),
    text: current.text,
    note: input.note,
    body: input.body,
    title: input.title,
    order: input.order,
    at: input.at,
  })
  if (outcome.changed !== true) {
    return {
      path,
      action: String(input.action ?? ''),
      changed: false,
      reason: outcome.reason ?? '',
      before: current.revision,
      after: current.revision,
      revision: current.revision,
      bytes: Buffer.byteLength(current.text, 'utf8'),
      style: detectStyle(current.text),
    }
  }
  const next = String(outcome.text ?? '')
  // 走 machine 的写入器：它自己会再校验一次落点白名单、截断与字节上限，并在
  // rename 失败时保持磁盘原样；这里传 expectedRevision 做最后一道并发检查。
  // 文件不存在时传 'missing'，让「读到之后被删掉 / 又被建出来」也能被比对出来。
  const saved = await writeInstructionFile({
    workspace: String(input.workspace ?? ''),
    path,
    text: next,
    expectedRevision: current.revision,
  })
  return {
    path,
    action: String(input.action ?? ''),
    changed: true,
    before: current.revision,
    after: saved.revision,
    revision: saved.revision,
    bytes: saved.bytes,
    chars: saved.chars,
    style: detectStyle(next),
    // 关闭时带出暂存内容（调用方要持久化），重开时它是空数组（表示已用掉）。
    ...Array.isArray(outcome.stash) ? { stash: outcome.stash } : {},
  }
}

/**
 * 一次写回之后，用磁盘上的新正文重新定位「这张便签现在对应哪一节」。
 *
 * 改名 / 换位 / 插入都会让节序号整体移动，扫描时不能只按旧 index 找。这里
 * 按新正文里的小节顺序给出匹配结果，供调用方更新便签的 meta。
 *
 * @param {string} text - 新正文。
 * @param {object} note - 目标便签。
 * @param {string} [expectedBody] - 期望的正文（replace / create 后是新正文）。
 * @returns {{found:boolean, index:number, title:string}} 定位结果。
 */
export function locateAfterWrite(text, note, expectedBody = '') {
  const body = expectedBody !== '' ? expectedBody : String(note?.body ?? '')
  const hit = findSection(text, { original: body, index: -1, title: String(note?.title ?? '') })
  if (hit === null) return { found: false, index: -1, title: '' }
  return { found: true, index: hit.index, title: hit.title }
}

/** 便于诊断：一段正文的稳定哈希。 */
export function hashOf(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex')
}

/** 便于测试与面板显示：两张正文是否逐字节相同。 */
export function sameBytes(left, right) {
  return String(left ?? '') === String(right ?? '')
}

/** 便于测试：归一化后的正文比较（忽略首尾空白与 CRLF）。 */
export function sameSection(left, right) {
  return sectionText(left) === sectionText(right)
}
