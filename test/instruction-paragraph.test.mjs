/**
 * 段落卡级编辑：只改/只删目标卡，且关闭-重开逐字节可逆。
 *
 * 文件形状（用户复现的原文，带 BOM 与 CRLF）：
 *
 *   \uFEFF# Alpha
 *   
 *   One  
 *   
 *   
 *   ## Beta
 *   
 *   Two
 *   
 *   - A
 *   - B
 *
 * 切分规则（与扫描、注入一致）：标题行与它下面的第一段属于**同一张卡**。
 * 所以卡片是：[# Alpha + One]、[## Beta + Two]、[- A / - B]。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  findParagraph, findParagraphRange, listParagraphs,
  cutRange, removeParagraph, replaceParagraph,
} from '../lib/instruction-edit.mjs'
import { stashParagraphs, unstashParagraphs } from '../lib/instruction-stash.mjs'

const BOM = '\uFEFF'
const TEXT = BOM + '# Alpha\r\n\r\nOne  \r\n\r\n\r\n## Beta\r\n\r\nTwo\r\n\r\n- A\r\n- B\r\n'
/** [# Alpha + One] 这张卡。 */
const ALPHA = { original: '# Alpha\n\nOne', index: 0, title: 'Alpha' }
/** [## Beta + Two] 这张卡。 */
const BETA = { original: '## Beta\n\nTwo', index: 1, title: 'Beta' }
/** [- A / - B] 这张卡。 */
const LIST = { original: '- A\n- B', index: 2, title: 'A' }

function assertStyle(text) {
  assert.equal(text.charCodeAt(0), 0xFEFF, 'BOM 还在')
  assert.equal(text.includes('\r\n'), true, 'CRLF 还在')
  assert.equal(/[^\r]\n/.test(text.replace(/\r\n/g, '')), false, '没有产生裸 LF')
}

test('改 Beta 只动 Beta：Alpha、列表、BOM、CRLF 全保留', () => {
  const out = replaceParagraph(TEXT, BETA, '## Beta\n\nEdited')
  assert.equal(out.changed, true)
  assertStyle(out.text)
  assert.ok(out.text.includes('## Beta'))
  assert.ok(out.text.includes('Edited'))
  assert.equal(out.text.includes('Two'), false, '旧正文被替换')
  assert.ok(out.text.includes('# Alpha'), '前面一节保留')
  assert.ok(out.text.includes('One'), '前一节正文保留')
  assert.ok(out.text.includes('- A') && out.text.includes('- B'), '后面的列表保留')
})

test('删 Beta 不带走列表，也不改动前面', () => {
  const out = removeParagraph(TEXT, BETA)
  assert.equal(out.changed, true)
  assertStyle(out.text)
  assert.equal(out.text.includes('## Beta'), false)
  assert.ok(out.text.includes('# Alpha') && out.text.includes('One'))
  assert.ok(out.text.includes('- A') && out.text.includes('- B'))
})

test('关闭 / 重开逐字节可逆，重复重开幂等', () => {
  const off = stashParagraphs(TEXT, [BETA], { remove: removeParagraph })
  assert.equal(off.changed, true)
  assert.equal(off.stash.length, 1)
  assert.equal(off.text.includes('## Beta'), false, '关闭后文件里没有这一节')
  assert.ok(off.text.includes('# Alpha') && off.text.includes('- A'))
  const on = unstashParagraphs(off.text, off.stash)
  assert.equal(on.changed, true)
  assert.equal(on.text, TEXT, '重开后与关掉之前逐字节相同')
  const again = unstashParagraphs(on.text, off.stash)
  assert.equal(again.changed, false)
  assert.equal(again.text, on.text, '重复重开不插第二份')
})

test('关闭时不留注释墓碑，也不会把正文塞进注释', () => {
  const off = stashParagraphs(TEXT, [BETA], { remove: removeParagraph })
  assert.equal(off.text.includes('<!--'), false)
  assert.equal(off.text.includes('Two'), false)
})

test('cutRange 精确切掉一段并把 BOM 留在文件里', () => {
  const range = findParagraphRange(TEXT, ALPHA)
  assert.ok(range !== null)
  const cut = cutRange(TEXT, range)
  assert.equal(cut.changed, true)
  assert.equal(cut.text.charCodeAt(0), 0xFEFF, 'BOM 留在文件里')
  assert.equal(cut.removed.charCodeAt(0), 0x23, '暂存里不带 BOM')
  assert.equal(cut.text.includes('One'), false)
  assert.ok(cut.text.includes('## Beta'))
})

test('锚点匹配不到时原样返回，不猜也不整节重写', () => {
  const out = replaceParagraph(TEXT, { original: '不存在的段落', index: 9, title: '无' }, 'X')
  assert.equal(out.changed, false)
  assert.equal(out.text, TEXT)
})

test('卡片列表与原文一一对应，区间不重叠', () => {
  const cards = listParagraphs(TEXT)
  assert.equal(cards.length, 3)
  for (let index = 1; index < cards.length; index += 1) {
    assert.ok(cards[index].start >= cards[index - 1].end, '区间不重叠')
  }
  for (const card of cards) {
    assert.equal(TEXT.slice(card.start, card.end), card.body)
  }
  assert.equal(findParagraph(TEXT, BETA) !== null, true)
})

test('locateSpan 不在词中间截断', () => {
  const text = '# A\n\nFirstChanged\n\nSecond\n'
  const hit = findParagraphRange(text, { original: 'First', index: 1, title: 'First' })
  assert.equal(hit, null, '"First" 是 "FirstChanged" 的前缀，不能切一半')
})

test('纯 LF 文件同样只动目标卡', () => {
  const lf = '# Alpha\n\nOne\n\n## Beta\n\nTwo\n\n- A\n- B\n'
  const out = replaceParagraph(lf, BETA, '## Beta\n\nEdited')
  assert.equal(out.changed, true)
  assert.ok(out.text.includes('## Beta') && out.text.includes('Edited'))
  assert.ok(out.text.includes('# Alpha') && out.text.includes('One'))
  assert.ok(out.text.includes('- A') && out.text.includes('- B'))
})
