/**
 * 开关与重置在磁盘上的可逆语义。
 *
 * 用户点「关闭」时，插件必须真的把这段从 AGENTS.md 里移出去——否则模型照旧读
 * 到它，开关就是假的。但移出去必须可逆：原段要逐字节暂存，重开时放回**原来的
 * 位置**，而不是追加到末尾。
 *
 * 三条硬约束：
 *
 * 1. **暂存原样字节**，不是归一化正文。BOM、CRLF、结尾空行都要原封不动，
 *    重开后文件与关掉之前逐字节相同。
 * 2. **不写注释墓碑**。曾经考虑过把禁用的正文以 HTML 注释塞进文件，那是错的：
 *    正文仍然在提示词里（模型读得到注释），而且用户打开文件会看到一堆垃圾。
 * 3. **只由显式操作触发**。看面板、切预设、重扫都不许改盘——只有用户点开关或
 *    重置才写。这条靠「谁调用」保证，本模块不订阅任何事件。
 *
 * 暂存记录存在插件自己的数据目录（`sources.json` 的 note.meta.stash），不写进
 * 目标文件，因此重扫 / 重启都能恢复，也不会因为文件里多了标记而重复。
 *
 * @module dsh-note-it/instruction-stash
 */

import { extractParagraphs, restoreParagraph } from './instruction-edit.mjs'

/**
 * 把一组卡从正文里移出，并返回暂存记录。
 *
 * @param {string} text - 当前文件正文。
 * @param {Array<object>} anchors - 要移出的卡。
 * @param {object} [options]
 * @param {(text:string, anchor:object)=>{text:string,changed:boolean}} [options.remove] - 删除函数。
 * @returns {{text:string, changed:boolean, stash:object[]}} 结果与暂存。
 */
export function stashParagraphs(text, anchors, { remove } = {}) {
  const source = String(text ?? '')
  const list = Array.isArray(anchors) ? anchors : []
  if (list.length === 0 || typeof remove !== 'function') {
    return { text: source, changed: false, stash: [] }
  }
  // 先按原样取字节：删除之后再取就找不到了。
  const stash = extractParagraphs(source, list).map((entry) => ({
    body: entry.body,
    index: entry.index,
    section: entry.section,
    title: entry.title,
    // 放回位置用：字节偏移是首选（删卡不会改变它），卡序号是退路。
    at: entry.index,
    offset: Number.isFinite(entry.offset) ? entry.offset : -1,
    // 切掉时它前面的那段字节：放回前用来确认文件没有被外部改过。
    prefix: typeof entry.offset === 'number' && entry.offset >= 0 ? source.slice(0, entry.offset) : '',
  }))
  let current = source
  let changed = false
  // 从后往前删：前面的卡序号不会因为后面的删除而移位。
  for (const anchor of [...list].reverse()) {
    const outcome = remove(current, anchor)
    if (outcome.changed === true) {
      current = outcome.text
      changed = true
    }
  }
  return { text: current, changed, stash }
}

/**
 * 把暂存记录放回正文。
 *
 * 按 `at` 升序放回：先放回靠前的卡，后面的 `at` 才不会因为前面的插入而偏。
 *
 * @param {string} text - 当前文件正文。
 * @param {object[]} stash - 暂存记录。
 * @returns {{text:string, changed:boolean}} 结果。
 */
export function unstashParagraphs(text, stash) {
  const source = String(text ?? '')
  const list = Array.isArray(stash) ? stash.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.body === 'string') : []
  if (list.length === 0) return { text: source, changed: false }
  const ordered = [...list].sort((left, right) => (Number(left.at) || 0) - (Number(right.at) || 0))
  let current = source
  let changed = false
  for (const entry of ordered) {
    // 已经放回去过（同一段原文在文件里）就不重复插：重扫 / 重启后重复点开不能
    // 把同一段插成两份。
    if (hasParagraph(current, entry.body)) continue
    const outcome = restoreParagraph(current, entry.body, {
      at: entry.at,
      offset: entry.offset,
      prefix: entry.prefix,
    })
    if (outcome.changed === true) {
      current = outcome.text
      changed = true
    }
  }
  return { text: current, changed }
}

/**
 * 暂存记录里是否已经有这段原文（用于幂等判断）。
 *
 * @param {string} text - 文件正文。
 * @param {string} body - 暂存的原样字节。
 * @returns {boolean} 是否已存在。
 */
export function hasParagraph(text, body) {
  const chunk = String(body ?? '')
  if (chunk.trim() === '') return false
  return String(text ?? '').includes(chunk)
}
