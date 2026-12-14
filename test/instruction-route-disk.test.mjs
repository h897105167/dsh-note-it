/**
 * AGENTS 写盘：用真实 /note-it/sources 路由验证列表字段与磁盘。
 *
 * 这一组针对上一轮「单测假通过」的问题：只测 lib 层看不出列表字段缺失、
 * 开关被 enabledByMode 覆盖、重扫抹掉暂存。这里每一步都走路由，并同时断言
 * 「磁盘」与「列表」。
 *
 * 复现原文（BOM + CRLF + 连续空行）：
 *   uFEFF# Alpha CRLF One  CRLF CRLF CRLF ## Beta CRLF Two CRLF - A - B
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// 先在临时 home 里跑，绝不碰真实 ~/.dsh 与 ~/.agents。
const savedHome = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }
const HOME = await mkdtemp(join(tmpdir(), 'pm-route-home-'))
process.env.DSH_HOME = join(HOME, 'dsh')
process.env.DSH_AGENTS_HOME = join(HOME, 'agents')
await mkdir(process.env.DSH_HOME, { recursive: true })
await mkdir(process.env.DSH_AGENTS_HOME, { recursive: true })

// 动态导入：静态 import 会被提升到 env 赋值之前，隔离就白做了。
const spec = await import('../index.mjs')

const TEXT = '\ufeff# Alpha\r\n\r\nOne  \r\n\r\n\r\n## Beta\r\n\r\nTwo\r\n\r\n- A\r\n- B\r\n'
const liveHosts = new Set()

test.after(async () => {
  if (savedHome.dsh === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome.dsh
  if (savedHome.agents === undefined) delete process.env.DSH_AGENTS_HOME
  else process.env.DSH_AGENTS_HOME = savedHome.agents
  await rm(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

test.afterEach(async () => {
  await Promise.all([...liveHosts].map((stop) => stop()))
})

async function startHost({ dataDir: fixedDataDir = '', cwd = '' } = {}) {
  const workspace = cwd !== '' ? cwd : await mkdtemp(join(tmpdir(), 'pm-route-ws-'))
  await mkdir(join(workspace, '.git'), { recursive: true })
  const routes = new Map()
  const disposers = new Set()
  const own = (dispose) => {
    if (typeof dispose !== 'function') return () => {}
    const release = () => { if (disposers.delete(release)) return dispose() }
    disposers.add(release)
    return release
  }
  const agent = { session: { id: 's1', meta: { cwd: workspace }, snapshotEvents: () => [] }, ctx: { tools: null } }
  const services = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { list: () => [agent], get: () => agent },
    tools: { register() { return () => {} }, restrict() { return () => {} }, getAll() { return [] } },
  }
  agent.ctx.tools = services.tools
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: services.agents,
    tools: services.tools,
    get(name) { return services[name] },
    effect(fn) { return own(fn()) },
    on() { return () => {} },
    emit() {},
    inject(names, callback) {
      if (!names.every((name) => services[name] !== undefined)) return () => {}
      const child = Object.create(ctx)
      for (const name of names) child[name] = services[name]
      return own(callback(child))
    },
  }
  Object.assign(ctx, services)
  // 同一个 dataDir 才能模拟「重启」：插件状态（sources.json）存在那里。
  const dataDir = fixedDataDir !== '' ? fixedDataDir : join(HOME, 'pm-' + Math.random().toString(36).slice(2, 8))
  await spec.apply(ctx, { dataDir, autoGenerate: false, persistLedger: false })
  const stop = async () => {
    if (!liveHosts.delete(stop)) return
    for (const release of [...disposers].reverse()) await release()
    // 复用工作目录时不要删它（重启测试要靠它保持同一路径）。
    if (cwd === '') await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  liveHosts.add(stop)
  return {
    workspace,
    dataDir,
    agentsFile: join(workspace, 'AGENTS.md'),
    call(path, body) {
      const route = routes.get(path)
      assert.ok(route, path + ' 已注册')
      return new Promise((resolvePromise) => {
        const chunks = [Buffer.from(JSON.stringify(body))]
        const req = { method: 'POST', url: path, [Symbol.asyncIterator]: () => chunks[Symbol.iterator]() }
        const res = { statusCode: 200, setHeader() {}, end(text) { resolvePromise({ status: res.statusCode, json: JSON.parse(text) }) } }
        route.handler(req, res).catch((error) => resolvePromise({ status: error?.status ?? 500, json: { error: error?.message } }))
      })
    },
    stop,
  }
}

/** 只保留临时项目 AGENTS.md 的指令行。 */
function projectRows(payload, agents) {
  const wanted = resolve(agents).toLowerCase()
  return (payload?.notes ?? []).filter((note) => note.type === 'instructions'
    && resolve(String(note.path ?? '')).toLowerCase() === wanted)
}

/** 某个具体 AGENTS.md 的指令行（含项目子目录）。 */
function rowsAt(payload, file) {
  const wanted = resolve(file).toLowerCase()
  return (payload?.notes ?? []).filter((note) => note.type === 'instructions'
    && resolve(String(note.path ?? '')).toLowerCase() === wanted)
}

test('scan → update → scan → toggle off → scan：列表显示 disabled + stashed', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const first = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    assert.equal(first.status, 200, JSON.stringify(first.json))
    const beta = projectRows(first.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    assert.ok(beta !== undefined, '找到 Beta 卡')
    assert.equal(beta.stashed, false)
    assert.equal(beta.enabled, true)

    const updated = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: beta.key, body: '## Beta\n\nEdited',
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.json))
    assert.equal(updated.json.written?.changed, true)
    const afterUpdate = await readFile(host.agentsFile, 'utf8')
    assert.ok(afterUpdate.includes('Edited'), '磁盘上真的改了')
    assert.ok(afterUpdate.includes('# Alpha'), 'Alpha 保留')
    assert.ok(afterUpdate.includes('- A'), '列表保留')

    const second = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const afterScan = projectRows(second.json, host.agentsFile).find((note) => note.key === beta.key)
    assert.ok(afterScan !== undefined, '重扫后同一张卡还在')
    assert.equal(afterScan.enabled, true)
    assert.equal(afterScan.body.includes('Edited'), true, '重扫不能把改写冲掉')

    const off = await host.call('/note-it/sources', { action: 'toggle', session: 's1', key: beta.key, enabled: false })
    assert.equal(off.status, 200, JSON.stringify(off.json))
    assert.equal(off.json.written?.changed, true)
    const afterOff = await readFile(host.agentsFile, 'utf8')
    assert.equal(afterOff.includes('## Beta'), false, '关闭后磁盘上没有这一节')
    assert.ok(afterOff.includes('# Alpha') && afterOff.includes('- A'), '邻居保留')
    assert.equal(afterOff.includes('<!--'), false, '不写注释墓碑')

    const third = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    assert.equal(third.status, 200)
    const betaAfterOff = projectRows(third.json, host.agentsFile).find((note) => note.key === beta.key)
    assert.ok(betaAfterOff !== undefined, '关闭的卡仍要出现在列表里')
    assert.equal(betaAfterOff.enabled, false, '重扫后仍然是 disabled')
    assert.equal(betaAfterOff.stashed, true, '重扫后 stash 还在')
    assert.equal(betaAfterOff.canRestore, true, 'UI 拿到恢复能力')
  } finally {
    await host.stop()
  }
})

test('toggle off → on 逐字节还原；重复关闭不删旁边的卡', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    const baseline = await readFile(host.agentsFile, 'utf8')

    const off = await host.call('/note-it/sources', { action: 'toggle', session: 's1', key: beta.key, enabled: false })
    assert.equal(off.status, 200, JSON.stringify(off.json))
    const offText = await readFile(host.agentsFile, 'utf8')

    const offAgain = await host.call('/note-it/sources', { action: 'toggle', session: 's1', key: beta.key, enabled: false })
    assert.equal(offAgain.status, 200, JSON.stringify(offAgain.json))
    const offTwice = await readFile(host.agentsFile, 'utf8')
    assert.equal(offTwice, offText, '重复关闭是幂等的')
    assert.ok(offTwice.includes('- A') && offTwice.includes('- B'), '旁边的卡没被删')

    const on = await host.call('/note-it/sources', { action: 'toggle', session: 's1', key: beta.key, enabled: true })
    assert.equal(on.status, 200, JSON.stringify(on.json))
    const onText = await readFile(host.agentsFile, 'utf8')
    assert.equal(onText, baseline, '重开后与关掉之前逐字节相同')
  } finally {
    await host.stop()
  }
})

test('reset 还原后逐字节等于原文', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    assert.ok(beta !== undefined)
    const changed = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: beta.key, body: '## Beta\n\nEdited',
    })
    assert.equal(changed.status, 200)
    const afterReset = await host.call('/note-it/sources', { action: 'reset', session: 's1', key: beta.key })
    assert.equal(afterReset.status, 200, JSON.stringify(afterReset.json))
    assert.equal(afterReset.json.written?.changed, true, 'reset 必须真的写盘')
    assert.equal(await readFile(host.agentsFile, 'utf8'), TEXT, '逐字节回到原文')
  } finally {
    await host.stop()
  }
})

test('新建的卡可删除，删除后其它卡保留', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const created = await host.call('/note-it/sources', {
      action: 'create', session: 's1', type: 'instructions',
      path: host.agentsFile, title: 'Gamma', body: 'Third',
    })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const rows = projectRows(created.json, host.agentsFile)
    const gamma = rows.find((note) => String(note.title).includes('Gamma'))
    assert.ok(gamma !== undefined, '新建的卡出现在列表里：' + JSON.stringify(rows.map((n) => n.title)))
    assert.equal(gamma.deletable, true, '新建的卡必须可删除')
    assert.equal((await readFile(host.agentsFile, 'utf8')).includes('Gamma'), true)

    const removed = await host.call('/note-it/sources', { action: 'delete', session: 's1', key: gamma.key })
    assert.equal(removed.status, 200, JSON.stringify(removed.json))
    const afterDelete = await readFile(host.agentsFile, 'utf8')
    assert.equal(afterDelete.includes('Gamma'), false, '磁盘上删掉了')
    assert.ok(afterDelete.includes('# Alpha'), '其它卡保留')
    assert.ok(afterDelete.includes('## Beta'), '其它卡保留')
  } finally {
    await host.stop()
  }
})

test('列表每一行都带 fileRevision，外部改过报 409', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    assert.equal(typeof beta.fileRevision, 'string')
    assert.equal(beta.fileRevision.length > 0, true, '列表给出版本号')
    await writeFile(host.agentsFile, TEXT + '\r\n## 外部\r\n\r\n别人加的\r\n', 'utf8')
    const stale = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: beta.key, body: '## Beta\n\nMine', expectedRevision: beta.fileRevision,
    })
    assert.equal(stale.status, 409, JSON.stringify(stale.json))
    assert.ok((await readFile(host.agentsFile, 'utf8')).includes('别人加的'), '外部改动没被覆盖')
  } finally {
    await host.stop()
  }
})

test('标题下多卡：改名只改标题行，正文与相邻卡不动', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    const renamed = await host.call('/note-it/sources', {
      action: 'rename-instruction', session: 's1', key: beta.key, label: 'BetaRenamed',
    })
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json))
    const text = await readFile(host.agentsFile, 'utf8')
    assert.ok(text.includes('BetaRenamed'), '标题改了')
    assert.ok(text.includes('Two'), '正文不动')
    assert.ok(text.includes('One') && text.includes('- A'), '相邻卡不动')
    assert.equal(text.charCodeAt(0), 0xFEFF, 'BOM 还在')
  } finally {
    await host.stop()
  }
})

test('锚点失配时明确拒绝，不动旁边的卡', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    await writeFile(host.agentsFile, '\ufeff# Alpha\r\n\r\nOne  \r\n\r\n\r\n- A\r\n- B\r\n', 'utf8')
    const refused = await host.call('/note-it/sources', { action: 'toggle', session: 's1', key: beta.key, enabled: false })
    const after = await readFile(host.agentsFile, 'utf8')
    assert.ok(after.includes('- A') && after.includes('- B'), '列表卡不能被误删')
    assert.equal(refused.json.written?.changed === true, false, '没有真的改动：' + JSON.stringify(refused.json.written))
  } finally {
    await host.stop()
  }
})

test('重启（新宿主、同一 dataDir）后关闭状态与 stash 都还在，能恢复', async () => {
  const first = await startHost()
  const dataDir = first.dataDir
  try {
    await writeFile(first.agentsFile, TEXT, 'utf8')
    const listed = await first.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, first.agentsFile).find((note) => String(note.title).includes('Beta'))
    const baseline = await readFile(first.agentsFile, 'utf8')
    const off = await first.call('/note-it/sources', { action: 'toggle', session: 's1', key: beta.key, enabled: false })
    assert.equal(off.status, 200, JSON.stringify(off.json))
    const offText = await readFile(first.agentsFile, 'utf8')
    assert.equal(offText.includes('## Beta'), false)
    await first.stop()

    // 用同一个 home 再起一个宿主：状态从 sources.json 读回。
    // 同一个工作目录：便签按路径归属，换目录就不是「重启」而是「换项目」。
    const second = await startHost({ dataDir, cwd: first.workspace })
    try {
      await writeFile(second.agentsFile, offText, 'utf8')
      const relisted = await second.call('/note-it/sources', { action: 'scan', session: 's1' })
      assert.equal(relisted.status, 200)
      const rows = projectRows(relisted.json, second.agentsFile)
      const disabled = rows.find((note) => note.title === 'Beta' || String(note.body).includes('## Beta'))
      assert.ok(disabled !== undefined, '重启后关闭的卡仍在列表里：' + JSON.stringify(rows.map((n) => n.title)))
      assert.equal(disabled.enabled, false, '重启后仍是关闭')
      assert.equal(disabled.stashed, true, '重启后 stash 没有丢')
      const on = await second.call('/note-it/sources', { action: 'toggle', session: 's1', key: disabled.key, enabled: true })
      assert.equal(on.status, 200, JSON.stringify(on.json))
      assert.equal(await readFile(second.agentsFile, 'utf8'), baseline, '重启后仍能按原位恢复')
    } finally {
      await second.stop()
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('项目根子目录的 AGENTS.md：列表带内容版本，能按版本保存', async () => {
  const host = await startHost()
  try {
    const sub = join(host.workspace, 'packages', 'app')
    await mkdir(sub, { recursive: true })
    const subFile = join(sub, 'AGENTS.md')
    await writeFile(subFile, '# Sub\r\n\r\nLocal only\r\n', 'utf8')

    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    const rows = rowsAt(listed.json, subFile)
    assert.ok(rows.length > 0, '子目录 AGENTS.md 出现在列表里：'
      + JSON.stringify((listed.json.notes ?? []).map((note) => note.path)))
    const row = rows[0]
    assert.match(row.fileRevision, /^[0-9a-f]{40}$/, '子目录行必须带内容版本：' + JSON.stringify(row.fileRevision))
    assert.equal(row.inInstructionChain, false, '子目录不在当前工作目录的注入链里')

    const updated = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: row.key, body: '# Sub\r\n\r\nEdited locally\r\n',
      expectedRevision: row.fileRevision,
    })
    assert.equal(updated.status, 200, JSON.stringify(updated.json))
    assert.equal(updated.json.written?.changed, true)
    const disk = await readFile(subFile, 'utf8')
    assert.ok(disk.includes('Edited locally'), '真的写进了子目录文件')
    assert.ok(disk.includes('# Sub'), '标题保留')
  } finally {
    await host.stop()
  }
})

test('同标题改写后 edited 为 true，reset 后恢复 false', async () => {
  const host = await startHost()
  try {
    await writeFile(host.agentsFile, TEXT, 'utf8')
    const listed = await host.call('/note-it/sources', { action: 'scan', session: 's1' })
    const beta = projectRows(listed.json, host.agentsFile).find((note) => String(note.title).includes('Beta'))
    assert.ok(beta !== undefined)
    assert.equal(beta.edited, false, '没改过的卡不是已改写')

    const changed = await host.call('/note-it/sources', {
      action: 'update', session: 's1', key: beta.key, body: '## Beta\n\nEdited',
    })
    assert.equal(changed.status, 200, JSON.stringify(changed.json))
    const afterUpdate = projectRows(changed.json, host.agentsFile).find((note) => note.key === beta.key)
    assert.ok(afterUpdate !== undefined)
    assert.equal(afterUpdate.body.includes('Edited'), true)
    assert.equal(afterUpdate.edited, true, '同标题改写后仍要标成已改写')

    const afterReset = await host.call('/note-it/sources', { action: 'reset', session: 's1', key: beta.key })
    assert.equal(afterReset.status, 200, JSON.stringify(afterReset.json))
    assert.equal(afterReset.json.written?.changed, true)
    const restored = projectRows(afterReset.json, host.agentsFile).find((note) => note.key === beta.key)
    assert.ok(restored !== undefined)
    assert.equal(restored.body.includes('Two'), true, '正文回到改前原文')
    assert.equal(restored.edited, false, 'reset 之后恢复按钮必须消失')
  } finally {
    await host.stop()
  }
})
