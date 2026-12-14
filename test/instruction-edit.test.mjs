// 指令文件外科手术：逐字节保真、BOM / CRLF、小节锚定与增删改序。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  detectStyle,
  findSection,
  insertSection,
  listSections,
  removeSection,
  reorderSections,
  replaceSection,
  retitleSection,
  sectionText,
} from '../lib/instruction-edit.mjs'
import { splitInstructionText } from '../lib/sources.mjs'

const plainText = ['# 规则', '', '总则。', '', '## 构建', '', '构建正文。', '', '## 测试', '', '测试正文。', ''].join('\n')
const crlfText = plainText.split('\n').join('\r\n')
const bomText = '\uFEFF' + crlfText
const twoBlankText = '# A\n\n甲\n\n\n## B\n\n乙\n'
const eofNoNewline = '# A\n\n甲'
const fenceText = '# A\n\n```js\n# 不是标题\n```\n\n## B\n\n乙\n'
const leadText = '\n\n# A\n\n甲\n'
const prefaceText = '前言一句。\n\n# A\n\n甲\n'
const noHeadingText = '第一段。\n\n第二段。\n'

const samples = [
  plainText, crlfText, bomText, twoBlankText, eofNoNewline,
  fenceText, leadText, prefaceText, noHeadingText,
]

function sectionOf(text, title) {
  return listSections(text).find((section) => section.title === title)
}

function anchorOf(text, title) {
  const section = sectionOf(text, title)
  assert.ok(section !== undefined, `找不到小节：${title}`)
  return section
}

test('detectStyle 探测 BOM 与首个换行序列', () => {
  assert.deepEqual(detectStyle(''), { bom: false, eol: '\n' })
  assert.deepEqual(detectStyle('# A\n\n甲'), { bom: false, eol: '\n' })
  assert.deepEqual(detectStyle('\uFEFF# A\r\n\r\n甲\r\n'), { bom: true, eol: '\r\n' })
  assert.deepEqual(detectStyle('# A\r\n\r\n## B\n\n乙\n'), { bom: false, eol: '\r\n' })
})

test('sectionText 与 splitInstructionText 的归一化语义一致', () => {
  assert.equal(sectionText('# A\r\n\r\n甲\r\n'), '# A\n\n甲')
  const sections = listSections(crlfText)
  assert.equal(sectionText(sections[1].original), '## 构建\n\n构建正文。')
  for (const section of sections) {
    const part = splitInstructionText(crlfText).find((item) => item.section === section.index)
    assert.equal(sectionText(part.sectionBody), sectionText(section.original))
  }
})

test('listSections 区间拼回去与原文逐字节一致（BOM / 前言空白留在区间外）', () => {
  for (const text of samples) {
    const sections = listSections(text)
    assert.ok(sections.length > 0, text)
    let joined = text.slice(0, sections[0].start)
    for (const section of sections) joined += text.slice(section.start, section.end)
    assert.equal(joined, text)
    assert.equal(sections.at(-1).end, text.length)
  }
})

test('BOM 文件改一节后首字符仍是 U+FEFF', () => {
  const anchor = anchorOf(bomText, '构建')
  const out = replaceSection(bomText, anchor, '## 构建\r\n\r\n新构建正文。')
  assert.equal(out.changed, true)
  assert.equal(out.text[0], '\uFEFF')
  assert.ok(out.text.includes('## 构建\r\n\r\n新构建正文。\r\n\r\n'))
  assert.equal(out.text.slice(0, anchor.start), bomText.slice(0, anchor.start))
})

test('CRLF 文件改一节后全文没有裸 \\n', () => {
  const out = replaceSection(crlfText, anchorOf(crlfText, '构建'), '## 构建\n\n新正文。')
  assert.equal(out.changed, true)
  assert.equal(out.text.split('\r\n').join('').includes('\n'), false)
})

test('改一节后其它小节的字节完全不变', () => {
  const sections = listSections(crlfText)
  const target = sections[1]
  const out = replaceSection(crlfText, target, '## 构建\r\n\r\n换掉了。')
  assert.equal(out.text.slice(0, target.start), crlfText.slice(0, target.start))
  assert.ok(out.text.endsWith(crlfText.slice(target.end)))
})

test('相邻两段之间原有 2 个空行，改前一段后仍是 2 个空行', () => {
  const text = '# A\n\n甲\n\n\n## B\n\n乙\n'
  const out = replaceSection(text, anchorOf(text, 'A'), '# A\n\n新甲。')
  assert.equal(out.text, '# A\n\n新甲。\n\n\n## B\n\n乙\n')
})

test('删除中间一节：前后空行不超过 2 个，首尾字节不变', () => {
  const text = '# A\n\n甲\n\n\n## B\n\n乙\n\n\n## C\n\n丙\n'
  const out = removeSection(text, anchorOf(text, 'B'))
  assert.equal(out.changed, true)
  assert.equal(out.text, '# A\n\n甲\n\n\n## C\n\n丙\n')
  assert.equal(out.text.match(/\n{4,}/g), null)
  assert.ok(out.text.startsWith('# A\n\n甲\n'))
  assert.ok(out.text.endsWith('## C\n\n丙\n'))
})

test('删除后删除点两侧换行过多时压到 3 个换行', () => {
  const wide = '# A\n\n甲\n\n\n\n## B\n\n乙\n## C\n\n丙\n'
  const out = removeSection(wide, anchorOf(wide, 'B'))
  assert.equal(out.text, '# A\n\n甲\n\n\n## C\n\n丙\n')
})

test('删除末节与首节都不动区间外的字节', () => {
  const text = '# A\n\n甲\n\n## B\n\n乙\n'
  assert.equal(removeSection(text, anchorOf(text, 'B')).text, '# A\n\n甲\n\n')
  const bomOut = removeSection(bomText, listSections(bomText)[1])
  assert.equal(bomOut.text[0], '\uFEFF')
  assert.ok(bomOut.text.endsWith('## 测试\r\n\r\n测试正文。\r\n'))
})

test('末尾无换行的文件插入后仍无多余尾换行', () => {
  const out = insertSection(eofNoNewline, '## B\n\n乙')
  assert.equal(out.text, '# A\n\n甲\n\n## B\n\n乙')
  assert.equal(out.text.endsWith('\n'), false)
})

test('插入到带尾换行的文件：分隔 1 个空行并保留尾换行', () => {
  assert.equal(insertSection('# A\n\n甲\n', '## B\n\n乙').text, '# A\n\n甲\n\n## B\n\n乙\n')
  assert.equal(insertSection('# A\r\n\r\n甲\r\n', '## B\n\n乙').text, '# A\r\n\r\n甲\r\n\r\n## B\r\n\r\n乙\r\n')
})

test('空文件 / 空串插入', () => {
  assert.equal(insertSection('', '# A\n\n甲').text, '# A\n\n甲')
  assert.equal(insertSection('\n', '# A\n\n甲').text, '# A\n\n甲\n')
  assert.equal(insertSection('\r\n\r\n', '# A\n\n甲').text, '# A\r\n\r\n甲\r\n')
  assert.equal(insertSection('   ', '## A\n\n甲').text, '## A\n\n甲')
})

test('插入到指定小节之前', () => {
  const text = '# A\n\n甲\n\n## B\n\n乙\n'
  assert.equal(
    insertSection(text, '## 新\n\n新正文。', { at: 1 }).text,
    '# A\n\n甲\n\n## 新\n\n新正文。\n\n## B\n\n乙\n',
  )
  assert.equal(
    insertSection(text, '## 新\n\n新', { at: 0 }).text,
    '## 新\n\n新\n\n# A\n\n甲\n\n## B\n\n乙\n',
  )
  assert.equal(insertSection(text, '## 新\n\n新', { at: 'end' }).text, text + '\n## 新\n\n新\n')
})

test('BOM 文件在开头插入后 BOM 仍在首字符', () => {
  const bomPlain = '\uFEFF# A\n\n甲\n'
  const out = insertSection(bomPlain, '## 新\n\n新', { at: 0 })
  assert.equal(out.text[0], '\uFEFF')
  assert.equal(out.text, '\uFEFF## 新\n\n新\n\n# A\n\n甲\n')
})

test('改名只改标题行，正文与行尾不变', () => {
  const text = '# 旧标题\n\n正文。\n\n## B\n\n乙\n'
  const out = retitleSection(text, anchorOf(text, '旧标题'), '新标题')
  assert.equal(out.changed, true)
  assert.equal(out.text, '# 新标题\n\n正文。\n\n## B\n\n乙\n')
  assert.equal(out.text.slice('# 新标题'.length), text.slice('# 旧标题'.length))
  const crlf = '### 旧标题\r\n\r\n正文。\r\n'
  assert.equal(retitleSection(crlf, anchorOf(crlf, '旧标题'), '新标题').text, '### 新标题\r\n\r\n正文。\r\n')
})

test('无标题小节改名时补 ## 标题行', () => {
  const out = retitleSection(prefaceText, anchorOf(prefaceText, '（前言）'), '前言标题')
  assert.equal(out.text, '## 前言标题\n\n前言一句。\n\n# A\n\n甲\n')
  const noHeading = retitleSection(noHeadingText, anchorOf(noHeadingText, '（前言）'), '总标题')
  assert.equal(noHeading.text, '## 总标题\n\n第一段。\n\n第二段。\n')
})

test('重排三节后顺序正确，且每节正文逐字节一致', () => {
  const text = '# A\n\n甲\n\n## B\n\n乙\n\n## C\n\n丙\n'
  const sections = listSections(text)
  const out = reorderSections(text, [sections[2], sections[0], sections[1]])
  assert.equal(out.changed, true)
  assert.equal(out.text, '## C\n\n丙\n\n# A\n\n甲\n\n## B\n\n乙\n')
  const after = listSections(out.text)
  assert.deepEqual(after.map((section) => section.title), ['C', 'A', 'B'])
  const originals = new Map(sections.map((section) => [section.title, section.original]))
  for (const section of after) {
    assert.equal(sectionText(section.original), sectionText(originals.get(section.title)))
    assert.equal(section.original.trim(), originals.get(section.title).trim())
  }
})

test('重排把前言挪离首位时拒绝执行', () => {
  const text = '前言一句。\n\n# A\n\n甲\n\n## B\n\n乙\n'
  const sections = listSections(text)
  const out = reorderSections(text, [sections[1], sections[0], sections[2]])
  assert.deepEqual(out, { text, changed: false })
})

test('重排不合法时原样返回', () => {
  const text = '# A\n\n甲\n\n## B\n\n乙\n\n## C\n\n丙\n'
  const sections = listSections(text)
  const short = reorderSections(text, [sections[1]])
  assert.deepEqual(short, { text, changed: false })
  const repeated = reorderSections(text, [sections[0], sections[0], sections[1]])
  assert.deepEqual(repeated, { text, changed: false })
})

test('anchor 匹配不到时 changed:false 且正文原样返回', () => {
  const anchor = { original: '## 不存在\n\n没有这节。\n', index: 9, title: '不存在' }
  assert.equal(findSection(plainText, anchor), null)
  assert.equal(findSection(plainText, null), null)
  assert.deepEqual(replaceSection(plainText, anchor, '## X\n\nx'), { text: plainText, changed: false })
  assert.deepEqual(removeSection(plainText, anchor), { text: plainText, changed: false })
  assert.deepEqual(retitleSection(plainText, anchor, 'X'), { text: plainText, changed: false })
  assert.deepEqual(reorderSections(plainText, [anchor]), { text: plainText, changed: false })
})

test('代码围栏里的 # 行不被当成标题（沿用 splitInstructionText）', () => {
  const sections = listSections(fenceText)
  assert.deepEqual(sections.map((section) => section.title), ['A', 'B'])
  assert.deepEqual(splitInstructionText(fenceText).map((part) => part.title), ['A', 'B'])
  assert.ok(sections[0].original.includes('# 不是标题'))
  assert.equal(
    replaceSection(fenceText, sections[1], '## B\n\n新乙。').text,
    '# A\n\n```js\n# 不是标题\n```\n\n## B\n\n新乙。\n',
  )
})

test('每一节用原文回写都是 no-op（逐字节保真）', () => {
  for (const text of samples) {
    for (const section of listSections(text)) {
      assert.deepEqual(replaceSection(text, section, section.original), { text, changed: false })
    }
  }
})

test('插入后再用插入的内容锚定能定位到新小节', () => {
  const out = insertSection(plainText, '## 新增\n\n新增正文。', { at: 1 })
  assert.equal(out.changed, true)
  const hit = findSection(out.text, { original: '## 新增\n\n新增正文。\n\n', title: '新增' })
  assert.ok(hit !== null)
  assert.equal(out.text.slice(hit.start, hit.end), '## 新增\n\n新增正文。\n\n')
  assert.equal(listSections(out.text).length, 4)
})
test('便签锚点按段落原文 / 段落序号也能锚定整节', () => {
  const text = '# A\n\n甲一。\n\n甲二。\n\n## B\n\n乙\n'
  const parts = splitInstructionText(text)
  const paragraphNote = { original: parts[1].body, index: parts[1].index, title: parts[1].title }
  const hit = findSection(text, paragraphNote)
  assert.ok(hit !== null)
  assert.equal(hit.index, 0)
  assert.equal(text.slice(hit.start, hit.end), '# A\n\n甲一。\n\n甲二。\n\n')
  const indexOnly = findSection(text, { index: parts[1].index, title: parts[1].title })
  assert.equal(indexOnly?.index, 0)
  const out = replaceSection(text, paragraphNote, '# A\n\n新的甲一。\n\n新的甲二。')
  assert.equal(out.text, '# A\n\n新的甲一。\n\n新的甲二。\n\n## B\n\n乙\n')
})

test('insertSection 的 at 也接受数字字符串', () => {
  const text = '# A\n\n甲\n\n## B\n\n乙\n'
  assert.equal(
    insertSection(text, '## 新\n\n新', { at: '1' }).text,
    insertSection(text, '## 新\n\n新', { at: 1 }).text,
  )
  assert.equal(insertSection(text, '## 新\n\n新', { at: 'end' }).text, text + '\n## 新\n\n新\n')
  assert.equal(insertSection(text, '## 新\n\n新', { at: '' }).text, text + '\n## 新\n\n新\n')
})

