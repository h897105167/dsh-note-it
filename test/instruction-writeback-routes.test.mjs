/**
 * 指令写回的路由行为：面板编辑直接落盘，预演与实发不混。
 *
 * 这一组钉住本轮修复的两个主需求：
 * 1. 插件不再在 pre-step 改写/追加 note-instructions；编辑直接写回 AGENTS.md。
 * 2. 预演装配补齐宿主契约（toolStep / modelSelection / assembleContextFor）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// 动态导入：静态 import 会被提升到 env 赋值之前，隔离就白做了。
const spec = await import('../index.mjs')

// ── 安全边界：这个文件会写指令文件，必须先把两个 home 指到临时目录 ──────────
//
// 宿主的候选清单里永远包含 `$DSH_HOME/AGENTS.md` 与 `$DSH_AGENTS_HOME/AGENTS.md`。
// 不隔离环境变量时它们指向用户真实的 ~/.dsh 与 ~/.agents：一次「取第一条指令便签
// 然后改写」就会覆盖真实全局文件。所以这里在**导入任何业务模块之前**把两个变量
// 钉死到临时目录，并在全部用例结束后还原。
const savedHome = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }
const sandboxHome = await mkdtemp(join(tmpdir(), 'pm-instr-home-'))
process.env.DSH_HOME = join(sandboxHome, 'dsh')
process.env.DSH_AGENTS_HOME = join(sandboxHome, 'agents')
await mkdir(process.env.DSH_HOME, { recursive: true })
await mkdir(process.env.DSH_AGENTS_HOME, { recursive: true })

/** 真实 home 的绝对路径；任何写操作都不许落到这里。 */
const REAL_DSH = resolve(savedHome.dsh ?? join(process.env.USERPROFILE ?? '', '.dsh'))

test.after(async () => {
  if (savedHome.dsh === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome.dsh
  if (savedHome.agents === undefined) delete process.env.DSH_AGENTS_HOME
  else process.env.DSH_AGENTS_HOME = savedHome.agents
  await rm(sandboxHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const liveHosts = new Set()
test.afterEach(async () => {
  await Promise.all([...liveHosts].map((stop) => stop()))
})

/**
 * 从来源列表里挑出**临时项目**的 AGENTS.md 那一节。
 *
 * 不能再用 `notes.find(kind === 'instructions')`：候选顺序里两个全局文件排在
 * 项目文件前面，取第一条等于拿真实 ~/.dsh/AGENTS.md 做写回目标。
 *
 * @param {object} payload - /note-it/sources 的响应。
 * @param {string} path - 目标文件绝对路径。
 * @returns {object} 便签。
 */
function projectRow(payload, path) {
  const wanted = resolve(path).toLowerCase()
  const row = (payload?.notes ?? []).find((note) => note.type === 'instructions'
    && resolve(String(note.path ?? note.meta?.path ?? '')).toLowerCase() === wanted)
  assert.ok(row !== undefined, '临时项目的 AGENTS.md 应该有对应便签')
  assert.equal(resolve(String(row.path ?? row.meta?.path ?? '')).toLowerCase().startsWith(REAL_DSH.toLowerCase()), false,
    '写回目标绝不能是真实 home 下的文件')
  return row
}

async function startHost({ home = null, cwd = '', assemble = null, extraServices = {} } = {}) {
  const reuse = home !== null
  home ??= await mkdtemp(join(tmpdir(), 'pm-instr-'))
  const workspace = cwd === '' ? await mkdtemp(join(tmpdir(), 'pm-instr-ws-')) : cwd
  await mkdir(join(workspace, '.git'), { recursive: true })
  const routes = new Map()
  const listeners = new Map()
  const disposers = new Set()
  const own = (dispose) => {
    if (typeof dispose !== 'function') return () => {}
    const release = () => { if (disposers.delete(release)) return dispose() }
    disposers.add(release)
    return release
  }
  const agent = {
    session: { id: 's1', meta: { cwd: workspace }, snapshotEvents: () => [] },
    ctx: { tools: null },
  }
  const agents = [agent]
  const services = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { list: () => agents, get: (id) => agents.find((entry) => entry.session.id === id) },
    tools: { register() { return () => {} }, restrict() { return () => {} }, getAll() { return [] } },
    // 预演要用的装配器：记录收到的上下文，按宿主契约渲染 tools:sdk 那两段。
    ...assemble === null ? {} : { systemPrompt: { assemble } },
  }
  Object.assign(services, extraServices)
  agent.ctx.tools = services.tools
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: services.agents,
    tools: services.tools,
    get(name) { return services[name] },
    effect(fn) { return own(fn()) },
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name) },
    emit() {},
    inject(names, callback) {
      if (!names.every((name) => services[name] !== undefined)) return () => {}
      const child = Object.create(ctx)
      for (const name of names) child[name] = services[name]
      return own(callback(child))
    },
  }
  Object.assign(ctx, services)
  const dataDir = join(home, 'plastic-memories')
  const stop = async () => {
    if (!liveHosts.delete(stop)) return
    try {
      for (const release of [...disposers].reverse()) await release()
    } finally {
      if (!reuse) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      if (cwd === '') await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  liveHosts.add(stop)
  await spec.apply(ctx, { dataDir, autoGenerate: false, persistLedger: false })
  return { home, workspace, agent, call: (path, body) => invoke(routes.get(path), body), fire: (name, ...args) => listeners.get(name)?.(...args), stop }
}

/** 与真实宿主一致：走 HTTP 处理函数的入参，而不是直接调内部实现。 */
function invoke(route, body) {
  assert.ok(route, 'route is registered')
  return new Promise((resolve) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method: body === undefined ? 'GET' : 'POST',
      url: route.path,
      [Symbol.asyncIterator]: () => chunks[Symbol.iterator](),
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(text) { resolve({ status: res.statusCode, json: JSON.parse(text) }) },
    }
    route.handler(req, res).catch((error) => {
      resolve({ status: error?.status ?? 500, json: { error: error?.message ?? String(error) } })
    })
  })
}

test('pre-step 不再改写或追加指令消息', async () => {
  const host = await startHost()
  try {
    await writeFile(join(host.workspace, 'AGENTS.md'), '# 规则\n\n磁盘原文\n', 'utf8')
    const baseline = [{ role: 'user', content: [{ type: 'text', text: '宿主注入的基线' }], source: { kind: 'agent-instructions' } }]
    const decision = await host.fire('agent/pre-step', { agent: host.agent, turn: 1, step: 1, signal: new AbortController().signal },
      () => ({ kind: 'enter', messages: baseline }))
    assert.equal(decision.messages.length, 1, '没有新增消息')
    assert.equal(decision.messages[0], baseline[0], '基线消息原样通过，连 source 都不动')
  } finally {
    await host.stop()
  }
})

test('面板改写直接写回 AGENTS.md，库里不再留一份内存版本', async () => {
  const host = await startHost()
  try {
    const agents = join(host.workspace, 'AGENTS.md')
    await writeFile(agents, '# 规则\n\n原文\n', 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const row = projectRow(listed.json, agents)
    const saved = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: row.key, body: '# 规则\n\n改过的正文\n',
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    assert.equal(saved.json.written?.changed, true)
    assert.equal(saved.json.written?.shared, true, '写回影响所有预设，必须如实告知')
    const text = await readFile(agents, 'utf8')
    assert.ok(text.includes('改过的正文'), '磁盘上真的改了')
    assert.equal(text.includes('原文'), false)
  } finally {
    await host.stop()
  }
})

test('新建指令块写进文件，删除把它从文件里去掉', async () => {
  const host = await startHost()
  try {
    const agents = join(host.workspace, 'AGENTS.md')
    await writeFile(agents, '# 一\n\n甲。\n', 'utf8')
    const created = await host.call('/note-it/sources', {
      action: 'create', session: 's1', type: 'instructions',
      path: agents, title: '二', body: '乙。',
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    let text = await readFile(agents, 'utf8')
    assert.ok(text.includes('乙。'))
    // 新建后重扫：文件里出现新的一节，标题与正文来自两个独立字段。
    const rows = (created.json.notes ?? []).filter((note) => note.type === 'instructions')
      .filter((note) => resolve(String(note.path ?? note.meta?.path ?? '')).toLowerCase() === agents.toLowerCase())
    const row = rows.find((note) => String(note.body).includes('乙。'))
    assert.ok(row !== undefined, '新建的小节应该在列表里：' + JSON.stringify(rows.map((entry) => entry.body)))
    assert.ok(String(row.title).includes('二') || String(row.body).includes('## 二'), 'title 单独给了标题行：' + JSON.stringify({ title: row.title, body: row.body }))
    const removed = await host.call('/note-it/sources', { action: 'delete', session: 's1', key: row.key })
    assert.equal(removed.status, 200, JSON.stringify(removed.json))
    text = await readFile(agents, 'utf8')
    assert.equal(text.includes('乙。'), false, '磁盘上真的删掉了')
    assert.ok(text.includes('甲。'), '其它小节保留')
  } finally {
    await host.stop()
  }
})

test('关闭把段落移出文件，重开按原位放回（路由层，真的动磁盘）', async () => {
  const host = await startHost()
  try {
    const agents = join(host.workspace, 'AGENTS.md')
    const original = '# A\n\nFirst\n\nSecond\n\n# B\n'
    await writeFile(agents, original, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const first = (listed.json.notes ?? []).find((note) => note.type === 'instructions'
      && resolve(String(note.path ?? note.meta?.path ?? '')).toLowerCase() === agents.toLowerCase()
      && String(note.body).includes('First'))
    assert.ok(first !== undefined, '扫到了 First 这一张卡')
    const off = await host.call('/note-it/sources', {
      action: 'toggle', session: 's1', key: first.key, enabled: false,
    })
    assert.equal(off.status, 200, JSON.stringify(off.json))
    assert.equal(off.json.written?.changed, true)
    const offText = await readFile(agents, 'utf8')
    assert.equal(offText.includes('First'), false, '关闭后文件里不再有这段正文')
    assert.ok(offText.includes('Second'), '同节其它卡保留')
    assert.equal(offText.includes('<!--'), false, '不写注释墓碑')
    const row = (off.json.notes ?? []).find((note) => note.key === first.key)
    const on = await host.call('/note-it/sources', {
      action: 'toggle', session: 's1', key: first.key, enabled: true,
    })
    assert.equal(on.status, 200, JSON.stringify(on.json))
    assert.equal(await readFile(agents, 'utf8'), original, '重开后与关掉之前逐字节相同')
    assert.ok(row !== undefined)
  } finally {
    await host.stop()
  }
})

test('reset 把改前原文写回磁盘，不再 500', async () => {
  const host = await startHost()
  try {
    const agents = join(host.workspace, 'AGENTS.md')
    const original = '# A\n\nFirst\n\nSecond\n\n# B\n'
    await writeFile(agents, original, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const row = (listed.json.notes ?? []).find((note) => note.type === 'instructions'
      && resolve(String(note.path ?? note.meta?.path ?? '')).toLowerCase() === agents.toLowerCase()
      && String(note.body).includes('First'))
    assert.ok(row !== undefined)
    const saved = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: row.key, body: 'Changed',
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    assert.ok((await readFile(agents, 'utf8')).includes('Changed'))
    const back = await host.call('/note-it/sources', { action: 'reset', session: 's1', key: row.key })
    assert.equal(back.status, 200, JSON.stringify(back.json))
    assert.equal(back.json.written?.changed, true)
    assert.equal(await readFile(agents, 'utf8'), original, '重置后回到改前原文')
  } finally {
    await host.stop()
  }
})

test('列表带上 fileRevision，编辑带上版本（外部改过就报冲突）', async () => {
  const host = await startHost()
  try {
    const agents = join(host.workspace, 'AGENTS.md')
    await writeFile(agents, '# A\n\nFirst\n', 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const row = projectRow(listed.json, agents)
    assert.equal(typeof row.fileRevision, 'string')
    assert.equal(row.fileRevision.length > 0, true, '每一行都带文件版本')
    assert.equal(row.writable, true)
    // 外部改文件：版本变了，带着旧版本写回必须冲突。
    await writeFile(agents, '# A\n\nFirst\n\n# 外部\n\n别人加的\n', 'utf8')
    const stale = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: row.key, body: 'Mine', expectedRevision: row.fileRevision,
    })
    assert.equal(stale.status, 409, JSON.stringify(stale.json))
    const text = await readFile(agents, 'utf8')
    assert.ok(text.includes('别人加的'), '外部改动没有被覆盖')
  } finally {
    await host.stop()
  }
})

test('工具 schema 优先用 assembly.tools（run_code 名不变、绑定变了也能看出来）', async () => {
  const host = await startHost({
    assemble: async () => ({
      sections: [{ name: 'tools:sdk', order: 5000, text: 'declare const tools: {}' }],
      contexts: [],
      variables: {},
      // 装配结果里的声明：PTC 派生声明的绑定列表变了，名字仍是 run_code。
      tools: [{ name: 'run_code', description: 'bindings: alpha,beta', parameters: { type: 'object' } }],
    }),
  })
  try {
    // 实时工具表故意给一个不同的说明：装配结果必须优先。
    host.agent.ctx.tools.getAll = () => [{ name: 'run_code', description: 'bindings: stale', parameters: {} }]
    const out = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(out.status, 200, JSON.stringify(out.json))
    assert.ok(out.json.tools !== null, '工具卡用的是装配结果')
    assert.ok(JSON.stringify(out.json.tools).includes('alpha,beta'), '装配结果优先于实时表')
  } finally {
    await host.stop()
  }
})
test('预演装配补齐 toolStep / modelSelection / agent+session+scope', async () => {
  const seen = []
  const host = await startHost({
    assemble: async (context) => {
      seen.push(context)
      return { sections: [{ name: 'tools:sdk', order: 5000, text: context.toolStep === undefined ? '' : 'declare const tools: {}' }], contexts: [], variables: {} }
    },
    extraServices: {},
  })
  try {
    host.agent.model = { current: () => ({ provider: 'p', model: 'm' }) }
    const out = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(out.status, 200, JSON.stringify(out.json))
    assert.equal(seen.length > 0, true, '预演真的调了 assemble')
    const context = seen[seen.length - 1]
    assert.equal(context.agent, host.agent, '带 agent')
    assert.equal(context.scope, host.agent, '带 scope')
    assert.equal(context.session, host.agent.session, '带 session')
    assert.deepEqual(context.modelSelection, { provider: 'p', model: 'm' }, '带 modelSelection')
    assert.equal(context.toolStep !== undefined, true, '带 toolStep，PTC 的段才会渲染')
    assert.equal(Array.isArray(context.toolStep.declarations), true)
    assert.equal(out.json.sections.some((section) => section.name === 'tools:sdk' && section.text !== ''), true,
      'tools:sdk 不再为空')
  } finally {
    await host.stop()
  }
})

test('老版本 assemble 不认 toolStep 时逐级降级，不把预演判成失败', async () => {
  const seen = []
  const host = await startHost({
    assemble: async (context) => {
      seen.push(Object.keys(context).sort().join(','))
      if (context.toolStep !== undefined) throw new Error('unknown field toolStep')
      if (context.modelSelection !== undefined) throw new Error('unknown field modelSelection')
      return { sections: [{ name: 'x', order: 0, text: 'ok' }], contexts: [], variables: {} }
    },
  })
  try {
    host.agent.model = { current: () => ({ provider: 'p', model: 'm' }) }
    const out = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(out.status, 200, JSON.stringify(out.json))
    assert.equal(out.json.ok, true)
    assert.equal(out.json.sections.length, 1)
    assert.equal(seen.length >= 2, true, '至少降级过一次')
  } finally {
    await host.stop()
  }
})

test('段全文只在被点名的来源里找，实发不会串入更晚的预演', async () => {
  const host = await startHost({
    assemble: async () => ({ sections: [{ name: 's', order: 0, text: '预演版本' }], contexts: [], variables: {} }),
  })
  try {
    // 先记一份实发快照
    const live = { sections: [{ name: 's', order: 0, text: '实发版本' }], contexts: [], variables: {} }
    await host.fire('system-prompt/assemble', live, { session: { id: 's1' } }, async () => live)
    // 再跑一次预演（它会更新 previews，但不应影响 live）
    const preview = await host.call('/note-it/prompt/section', { session: 's1', name: 's', mode: 'preview' })
    assert.equal(preview.status, 200, JSON.stringify(preview.json))
    assert.equal(preview.json.text, '预演版本')
    const liveOut = await host.call('/note-it/prompt/section', { session: 's1', name: 's', mode: 'live' })
    assert.equal(liveOut.status, 200, JSON.stringify(liveOut.json))
    assert.equal(liveOut.json.text, '实发版本', '实发全文必须来自实发快照')
    assert.equal(liveOut.json.source, 'live')
  } finally {
    await host.stop()
  }
})
