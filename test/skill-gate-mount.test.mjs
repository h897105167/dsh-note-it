/**
 * 启动补挂：插件加载前就存在的 agent 不会再收到 agent/created，必须由
 * mountSkillGates 逐个补挂；否则技能开关对这些会话永远不生效。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { mountSkillGates } from '../index.mjs'

test('mountSkillGates refreshes every existing agent exactly once', async () => {
  const calls = []
  const first = { id: 's1' }
  const second = { id: 's2' }
  const ctx = {
    agents: {
      // 宿主可能把 agent 包在 handle 里，也可能直接给裸 agent；两种都要认。
      list: () => [{ agent: first }, second, first],
    },
  }
  await mountSkillGates(ctx, { refresh: async (agent) => { calls.push(agent.id) } }, () => {})
  assert.deepEqual(calls.sort(), ['s1', 's2'])
})

test('one failing agent does not stop the rest from being mounted', async () => {
  const calls = []
  const bad = { id: 'bad' }
  const good = { id: 'good' }
  const ctx = { agents: { list: () => [bad, good] } }
  const errors = []
  await mountSkillGates(ctx, {
    refresh: async (agent) => {
      calls.push(agent.id)
      if (agent.id === 'bad') throw new Error('boom')
    },
  }, (message) => { errors.push(message) })
  assert.deepEqual(calls.sort(), ['bad', 'good'])
  assert.equal(errors.length, 1)
  assert.match(errors[0], /补挂失败/)
})

test('a host without an agents service is a no-op, not a crash', async () => {
  await mountSkillGates({}, { refresh: async () => { throw new Error('must not run') } }, () => {})
  await mountSkillGates({ agents: { list: () => null } }, { refresh: async () => {} }, () => {})
})