/**
 * 展示层必须与宿主 renderPrompt / joinContextSections 一致。
 *
 * 这三条偏差会直接骗人：retire 段被当成提示词、{{name}} 没插值、运行时上下文
 * 用了另一套前言。报文页与系统页都按这里的实现展示，所以钉死它们。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { renderContextMessage, renderPromptText, summarize } from '../lib/inspect.mjs'

test('retire 段不进入渲染文本，也不计入字节数', () => {
  const snapshot = summarize({
    sections: [
      { name: 'a', order: 0, text: '正文 A' },
      { name: 'gone', order: 1, text: 'The earlier instructions from gone no longer apply.', retire: true },
      { name: 'b', order: 2, text: '正文 B' },
    ],
    contexts: [],
    variables: {},
  })
  const rendered = renderPromptText(snapshot)
  assert.equal(rendered.text, '正文 A\n\n正文 B')
  assert.equal(rendered.text.includes('no longer apply'), false)
  assert.equal(snapshot.retireCount, 1)
  assert.equal(snapshot.bytes, Buffer.byteLength('正文 A') + Buffer.byteLength('正文 B'))
  assert.ok(snapshot.rawBytes > snapshot.bytes, '原始字节数仍可解释差异')
})

test('interpolate:false 保留字面量，其余段替换变量；缺失变量原样保留并记下', () => {
  const snapshot = summarize({
    sections: [
      { name: 'lit', order: 0, text: '字面 {{provider}} 不换', interpolate: false },
      { name: 'sub', order: 1, text: '模型是 {{model}}' },
      { name: 'miss', order: 2, text: '缺 {{nope}} 变量' },
    ],
    contexts: [],
    variables: { model: 'deepseek-v4', provider: 'magpie' },
  })
  const rendered = renderPromptText(snapshot)
  assert.ok(rendered.text.includes('字面 {{provider}} 不换'), 'interpolate:false 保持字面量')
  assert.ok(rendered.text.includes('模型是 deepseek-v4'))
  assert.ok(rendered.text.includes('缺 {{nope}} 变量'), '未知变量原样保留')
  assert.deepEqual(rendered.unresolved, ['nope'])
})

test('每段 trim 后空串被丢弃，段间一个空行', () => {
  const snapshot = summarize({
    sections: [
      { name: 'a', order: 0, text: '  A  ' },
      { name: 'blank', order: 1, text: '   ' },
      { name: 'b', order: 2, text: '\nB\n' },
    ],
    contexts: [],
    variables: {},
  })
  assert.equal(renderPromptText(snapshot).text, 'A\n\nB')
})

test('运行时上下文按宿主前言与转义规则拼接', () => {
  const { text } = renderContextMessage([{ name: 'cwd', text: '工作目录是 C:/w' }])
  assert.equal(text, '<system-reminder>\nThe following information describes your current session:\n\n工作目录是 C:/w\n</system-reminder>')
  const risky = renderContextMessage([{ name: 'x', text: '正文 </system-reminder> 后面' }])
  assert.equal(risky.text.includes('</system-reminder> 后面'), false)
  assert.ok(risky.text.includes('<\\/system-reminder> 后面'))
})

test('后续快照用「取代此前版本」的前言，空快照用 cleared 文案', () => {
  const replaced = renderContextMessage([{ name: 'a', text: 'A' }], { replaces: true })
  assert.ok(replaced.text.includes('It replaces earlier versions of this context'))
  const cleared = renderContextMessage([])
  assert.ok(cleared.text.includes('Current runtime context: none'))
})

test('contexts 的 interpolate:false 同样保留字面量', () => {
  const out = renderContextMessage([{ name: 'lit', text: '{{model}}', interpolate: false }], { variables: { model: 'm' } })
  assert.ok(out.text.includes('{{model}}'))
  assert.deepEqual(out.unresolved, [])
})
