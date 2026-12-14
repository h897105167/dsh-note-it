/**
 * 真实宿主包的回归：用 @deepseek-ai/cordis + dsh-skill + dsh-scope 跑门控。
 *
 * 假注册表能把合并规则写得很像，但分层、scope 链、按名加载都是宿主实现的；
 * 这些用例只在找到本机 DSH 安装时运行，找不到就整组 skip（CI 上没有宿主也
 * 不算失败）。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { createSkillGate } from '../lib/skill-gate.mjs'

const bases = [
  process.env.DSH_HOST_MODULES,
  join(process.env.APPDATA ?? '', 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'),
  'D:/Apps/DSH-Standalone/app/node_modules/@deepseek-ai',
  process.env.DSH_CORDIS_PATH === undefined ? undefined : dirname(process.env.DSH_CORDIS_PATH),
].filter((value) => typeof value === 'string' && value !== '')

const base = bases.find((value) => ['cordis', 'dsh-skill', 'dsh-scope']
  .every((name) => existsSync(join(value, name, 'lib', 'index.js'))))

const skip = base === undefined ? '本机没有 DSH 宿主包' : false
const load = (name) => import(pathToFileURL(join(base, name, 'lib', 'index.js')).href)

const OUTER = [
  { name: 'alpha', description: 'outer alpha', source: 'user-profile', provider: 'filesystem', rank: 600, locator: { name: 'alpha' }, invocation: { modelInvocable: true, userInvocable: true } },
  { name: 'beta', description: 'outer beta', source: 'user-profile', provider: 'filesystem', rank: 600, locator: { name: 'beta' }, invocation: { modelInvocable: true, userInvocable: true } },
]

/** 装好真实注册表、一个外层 provider 和一个 agent scope。 */
async function realHost() {
  const { Context } = await load('cordis')
  const { default: SkillRegistry } = await load('dsh-skill')
  const { createScope } = await load('dsh-scope')

  const ctx = new Context()
  await ctx.plugin(SkillRegistry)
  ctx.skills.registerProvider(() => ({
    name: 'filesystem',
    list: async () => OUTER,
    get: async (candidate) => ({ ...candidate, content: 'body of ' + candidate.name }),
  }))

  const agent = { id: 'agent-1', session: { id: 'agent-1' } }
  agent.ctx = createScope(ctx, agent).ctx
  const makeGate = (table) => createSkillGate(ctx, {
    modeFor: async () => ({ state: {}, mode: { id: 'm', skills: table }, project: undefined }),
    workspaceOf: () => 'D:/ws',
    log: () => {},
    isOwn: () => false,
  })
  return { ctx, agent, makeGate }
}

const names = (snapshot) => snapshot.skills.map((row) => `${row.name}:${row.provider}`).sort()

test('real host: an agent that existed before the gate gets its catalog fixed on install', { skip }, async () => {
  const { ctx, agent, makeGate } = await realHost()
  // 插件加载前：agent 已经在，目录里所有技能都可见。
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:filesystem', 'beta:filesystem'])

  const gate = makeGate({ alpha: true })
  await gate.refresh(agent)
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:filesystem', 'beta:dsh-note-it-gate'])
  assert.equal((await ctx.skills.get('alpha', { cwd: 'D:/ws', scope: agent }))?.content, 'body of alpha')
  assert.equal(await ctx.skills.get('beta', { cwd: 'D:/ws', scope: agent }), undefined)
})

test('real host: toggling a switch changes the next snapshot and by-name load', { skip }, async () => {
  const { ctx, agent, makeGate } = await realHost()
  const table = { alpha: true, beta: true }
  const gate = makeGate(table)
  await gate.refresh(agent)
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:filesystem', 'beta:filesystem'])

  delete table.beta
  await gate.resample()
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:filesystem', 'beta:dsh-note-it-gate'])
  assert.equal(await ctx.skills.get('beta', { cwd: 'D:/ws', scope: agent }), undefined)

  delete table.alpha
  await gate.resample()
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:dsh-note-it-gate', 'beta:dsh-note-it-gate'])
})

test('real host: an enabled skill mounted in the agent scope still loads from its own provider', { skip }, async () => {
  const { ctx, agent, makeGate } = await realHost()
  await agent.ctx.plugin({
    name: 'agent-scope-skills',
    inject: ['skills'],
    apply: (scoped) => {
      scoped.skills.registerProvider(() => ({
        name: 'agent-skills',
        list: async () => [{
          name: 'scoped', description: 'mounted in the agent scope', source: 'preset', provider: 'agent-skills', rank: 600,
          locator: { name: 'scoped' }, invocation: { modelInvocable: true, userInvocable: true },
        }],
        get: async (candidate) => ({ ...candidate, content: 'scoped body' }),
      }))
    },
  })

  const gate = makeGate({ scoped: true })
  await gate.refresh(agent)
  // 旧门控会为启用项也产一条门控候选，按名加载只能不带 scope 去问全局，
  // 于是这条挂在本 agent 作用域里的技能加载不到。
  const loaded = await ctx.skills.get('scoped', { cwd: 'D:/ws', scope: agent })
  assert.equal(loaded?.content, 'scoped body')
  assert.equal(loaded?.provider, 'agent-skills')
})

test('real host: dispose restores the outer catalog', { skip }, async () => {
  const { ctx, agent, makeGate } = await realHost()
  const gate = makeGate({})
  await gate.refresh(agent)
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:dsh-note-it-gate', 'beta:dsh-note-it-gate'])
  gate.dispose()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(names(await ctx.skills.snapshot({ cwd: 'D:/ws', scope: agent })), ['alpha:filesystem', 'beta:filesystem'])
})

test('real host: a gate created before the skills service catches up with queued agents', { skip }, async () => {
  const { Context } = await load('cordis')
  const { createScope } = await load('dsh-scope')
  const ctx = new Context()
  const agent = { id: 'late-1', session: { id: 'late-1' } }
  agent.ctx = createScope(ctx, agent).ctx

  // 技能服务还没提供时就建门控：不能永久退化成空实现。
  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state: {}, mode: { id: 'm', skills: {} }, project: undefined }),
    workspaceOf: () => 'D:/ws',
    log: () => {},
    isOwn: () => false,
  })
  gate.refresh(agent)

  const providers = []
  await ctx.plugin({
    name: 'late-skills',
    apply: (scoped) => {
      scoped.provide('skills', {
        registerProvider(create) { providers.push(create); return () => {} },
        async list(view) {
          let rows = view?.scope === undefined ? [] : [{
            name: 'alpha', description: 'late alpha', provider: 'filesystem', rank: 600,
            invocation: { modelInvocable: true, userInvocable: true },
          }]
          for (const create of providers) {
            const output = await create({ signal: undefined }).list(view)
            const provided = Array.isArray(output) ? output : output.candidates
            const byName = new Map(provided.map((row) => [row.name, row]))
            rows = rows.map((row) => (byName.has(row.name) ? { ...row, ...byName.get(row.name) } : row))
          }
          return rows
        },
        async get(name, options) {
          const rows = await this.list(options)
          const row = rows.find((item) => item.name === name)
          return row?.invocation?.modelInvocable === false ? undefined : { name, content: 'late body' }
        },
      })
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  const rows = await ctx.skills.list({ cwd: 'D:/ws', scope: agent })
  assert.equal(rows[0]?.provider, 'dsh-note-it-gate', 'queued agent must be gated once the service appears')
  assert.equal(rows[0]?.invocation.modelInvocable, false)
  gate.dispose()
})