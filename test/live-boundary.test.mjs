/**
 * 「上次实发」的边界：不能死截 request/header.seq。
 *
 * 宿主只在「本次进程第一条 / header 变了 / 新开 series」时才写 request/header，
 * 所以一次会话里常常只有一条。用它的 seq 当边界会把后续轮整段丢掉。
 *
 * 用户实测的日志形状：
 *
 *   user1  header  assistant1  user2  assistant2  user3
 *
 * 上一次实发 = user1 + assistant1 + user2（不含 assistant2，它是回复；不含 user3，
 * 它还没发出去）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { liveBoundary, liveWindow } from '../lib/request-info.mjs'

/** 造一条事件。 */
function event(seq, type, data = {}) {
  return { seq, type, data }
}

const EVENTS = [
  event(1, 'user/message', { message: { content: 'user1' } }),
  event(2, 'request/header', { header: { config: { provider: 'p', model: 'm' } } }),
  event(3, 'assistant/message', { message: { content: 'assistant1' } }),
  event(4, 'user/message', { message: { content: 'user2' } }),
  event(5, 'assistant/message', { message: { content: 'assistant2' } }),
  event(6, 'user/message', { message: { content: 'user3' } }),
]

test('边界取最后一条 assistant/message，不是 request/header', () => {
  const boundary = liveBoundary(EVENTS)
  assert.equal(boundary.kind, 'assistant')
  assert.equal(boundary.seq, 5, '最后一条 assistant 的 seq')
})

test('上次实发包含 user2 与 assistant1，不含 assistant2 与未发的 user3', () => {
  const { events } = liveWindow(EVENTS)
  const types = events.map((entry) => entry.type)
  // 边界那条 assistant/message 本身是回复，不属于请求内容。
  assert.deepEqual(types, ['user/message', 'request/header', 'assistant/message', 'user/message'])
  const seqs = events.map((entry) => entry.seq)
  assert.deepEqual(seqs, [1, 2, 3, 4])
  assert.equal(events.some((entry) => entry.seq === 5), false, 'assistant2 不在请求里')
  assert.equal(events.some((entry) => entry.seq === 6), false, 'user3 还没发出去')
})

test('只有一条 header 时也能覆盖到后面几轮', () => {
  // 这正是按 header 截断会出错的地方：header 只有 seq 2 一条。
  const headers = EVENTS.filter((entry) => entry.type === 'request/header')
  assert.equal(headers.length, 1)
  const { events } = liveWindow(EVENTS)
  assert.ok(events.length > headers.length + 1, '边界必须覆盖 header 之后的轮次')
})

test('同一请求里的 system/message 与 tool/result 都在窗口内', () => {
  const events = [
    event(1, 'system/message', { message: { content: 'AGENTS.md' } }),
    event(2, 'user/message', { message: { content: 'do it' } }),
    event(3, 'assistant/message', { message: { content: 'calling tool' } }),
    event(4, 'tool/result', { message: { content: 'result' } }),
    event(5, 'assistant/message', { message: { content: 'final' } }),
  ]
  const { events: window } = liveWindow(events)
  const types = window.map((entry) => entry.type)
  assert.deepEqual(types, ['system/message', 'user/message', 'assistant/message', 'tool/result'])
  assert.equal(window.some((entry) => entry.type === 'tool/result'), true, 'tool/result 属于请求内容')
})

test('还没有 assistant 回复时边界为 0，调用方据此报「还没有完成过一次请求」', () => {
  const pending = [event(1, 'user/message', {}), event(2, 'request/header', {})]
  const boundary = liveBoundary(pending)
  assert.equal(boundary.seq, 0)
  assert.equal(boundary.kind, 'none')
  const { events } = liveWindow(pending)
  assert.deepEqual(events, [], '不能把当前草稿当成实发')
})

test('空日志与非法输入不炸', () => {
  assert.deepEqual(liveBoundary([]), { seq: 0, kind: 'none' })
  assert.deepEqual(liveBoundary(null), { seq: 0, kind: 'none' })
  assert.deepEqual(liveWindow(undefined).events, [])
})
