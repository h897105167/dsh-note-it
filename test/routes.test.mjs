// 路由层：把插件装到一个假宿主上，直接调它注册的 HTTP 路由。
//
// 这一组钉住「便签拖不动」的头号根因。桌面版和网页版共用一个 home：一边写了，
// 另一边的内存缓存就旧了；此后它每次写都撞 409，而冲突之后刷新拿到的还是旧缓存
// 里的旧版本号，于是永远重试不成功——拖动、勾选、编辑全部失效，直到重启。
// 这里让两个宿主共用同一个存储目录，把这条路径原样走一遍。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as spec from '../index.mjs'
import { revisionOf } from '../lib/store.mjs'

const liveHosts = new Set()
test.afterEach(async () => {
  await Promise.all([...liveHosts].map(stop => stop()))
})

/** 一个假宿主：记录插件注册的路由，并提供活跃会话供面板解析工作区。 */
async function startHost({ home = null, events = [], skills = null, cwd = 'C:/w', createChild, additionalAgents = [], extraServices = {}, hiddenServices = [], toolTable = true, ...config } = {}) {
  const reuse = home !== null
  home ??= await mkdtemp(join(tmpdir(), 'pm-routes-'))
  const routes = new Map()
  const listeners = new Map()
  const toolDefs = new Map()
  const deniedTools = new Set()
  const disposers = new Set()
  const own = (dispose) => {
    if (typeof dispose !== 'function') return () => {}
    const release = () => { if (disposers.delete(release)) return dispose() }
    disposers.add(release)
    return release
  }
  const agent = {
    session: { id: 's1', meta: { cwd }, snapshotEvents: () => events },
    // 真实宿主的 agent 都有自己的 tools 作用域；测试替身也照这个形状建，
    // 免得 project_note 只能靠「根注册」这种真实宿主不走的路径出现。
    ctx: { tools: null },
  }
  const agents = [agent, ...additionalAgents]
  const services = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { list: () => agents, get: (id) => agents.find(a => a.session.id === id) },
    tools: {
      register(def) { toolDefs.set(def.name, def); return () => toolDefs.delete(def.name) },
      restrict(spec) {
        const names = Array.isArray(spec?.deny) ? spec.deny : []
        for (const name of names) deniedTools.add(name)
        return () => { for (const name of names) deniedTools.delete(name) }
      },
      ...(toolTable ? { getAll() { return [...toolDefs.values()].filter(def => !deniedTools.has(def.name)) } } : {}),
    },
  }
  Object.assign(services, extraServices)
  agent.ctx.tools = services.tools
  // 技能目录只在给了宿主技能服务时才有：没有就如实回报没有，别拿空目录冒充。
  if (skills !== null) services.skills = skills
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: services.agents,
    tools: services.tools,
    get(name) { return services[name] },
    ...(createChild ? { agentPresets: { register: () => () => {} } } : {}),
    ...skills === null ? {} : { skills },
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
  Object.assign(ctx, extraServices)
  // 真实 Cordis 对没 inject 的服务，属性读取会直接抛错；options.get 才放行。
  // 用它钉住 workspaceForSession 不能只靠 ctx[name]。
  for (const name of hiddenServices) {
    Object.defineProperty(ctx, name, {
      configurable: true,
      get() { throw new Error(`cannot get property "${name}" without inject`) },
    })
  }
  if (createChild) services.agents.create = createChild
  const dataDir = join(home, 'plastic-memories')
  const stop = async () => {
    if (!liveHosts.delete(stop)) return
    try {
      for (const release of [...disposers].reverse()) await release()
    } finally {
      if (!reuse) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  liveHosts.add(stop)
  await spec.apply(ctx, { dataDir, autoGenerate: false, persistLedger: false, ...config })
  const file = join(dataDir, 'memories.json')
  return {
    home, file, agent,
    call: (path, body, query = '') => invoke(routes.get(path), body, query),
    tool: (name) => toolDefs.get(name),
    /** 直接触发宿主事件：透视靠 system-prompt/assemble 的 waterfall 采快照。 */
    fire: (name, ...args) => listeners.get(name)?.(...args),
    stop,
  }
}

/** Mimic only the host's durable admission boundary; no network or model is used. */
async function stepOf(host, events, turn, step = 1, options = {}) {
  const agent = options.agent ?? host.agent
  const signal = options.signal ?? new AbortController().signal
  if (step === 1) events.push({ type: 'turn/start', data: { turn } })
  const decision = await host.fire('agent/pre-step', { agent, turn, step, signal }, () => ({ kind: 'enter', messages: options.messages ?? [] }))
  options.capture?.(decision.messages)
  if (options.commit !== false) for (const message of decision.messages) events.push({ type: 'user/message', data: message })
  return decision.messages.filter(m => m.source?.kind === 'note-target')
}

/** 一场两轮的日志：第 1 轮结束、第 2 轮还开着。 */
function twoTurns() {
  return [
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
    { seq: 2, type: 'user/message', time: 1001, data: { role: 'user', content: [{ type: 'text', text: '把拖拽库换掉' }], source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', time: 1002, data: { message: { role: 'assistant', content: [{ type: 'text', text: '换成自绘了' }] } } },
    { seq: 4, type: 'turn/end', time: 1003, data: { turn: 1 } },
    { seq: 5, type: 'turn/start', time: 1004, data: { turn: 2 } },
    { seq: 6, type: 'user/message', time: 1005, data: { role: 'user', content: [{ type: 'text', text: '再补一版' }], source: { kind: 'user' } } },
  ]
}

function respond(events, turn, text, finish = 'stop') {
  events.push({ type: 'assistant/message', data: { turn, step: 1, message: { content: [{ type: 'text', text }] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: finish } } }] } })
}

async function endTurnOf(host, events, turn) {
  const event = { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }
  events.push(event)
  await host.fire('session/event', host.agent.session, event)
}

/** 直接调一条路由：假的请求体是 JSON，响应解析成对象。 */
function invoke(route, body, query) {
  assert.ok(route, 'route is registered')
  return new Promise((resolve, reject) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method: body === undefined ? 'GET' : 'POST',
      url: route.path + query,
      [Symbol.asyncIterator]: () => chunks[Symbol.iterator](),
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(text) { resolve({ status: res.statusCode, json: JSON.parse(text) }) },
    }
    route.handler(req, res).catch(reject)
  })
}

/** 面板眼里的顶层顺序：组合展开写成 [a b]，散装便签写标题。 */
async function orderOf(host) {
  const { status, json } = await host.call('/note-it/snapshot', undefined, '?offset=0&limit=50')
  assert.equal(status, 200)
  const rows = []
  for (const group of json.groups) rows.push({ at: group.index, text: '[' + group.members.map((member) => member.title).join(' ') + ']' })
  for (const note of json.notes.items) if (note.topIndex !== null) rows.push({ at: note.topIndex, text: note.title })
  rows.sort((left, right) => left.at - right.at)
  return { revision: json.revision, modeId: json.effectiveModeId, rows: rows.map((row) => row.text), snapshot: json }
}

async function create(host, title, body = title) {
  const { status, json } = await host.call('/note-it/note', { action: 'create', title, body, policy: 'prefix' })
  assert.equal(status, 200, 'create succeeds')
  return json.note
}

/** 打开项目记忆开关：项目便签只在开关打开时注入。 */
async function enableProjectMemory(host, session = 's1') {
  const { status, json } = await host.call('/note-it/project', { session, action: 'settings', retroEnabled: true })
  assert.equal(status, 200, JSON.stringify(json))
}

const move = (host, note, target, targetKind, side, revision) => host.call('/note-it/move', {
  id: note.id, side, targetId: target.id, targetKind, modeId: 'ignored-by-model', revision,
})

test('an external change no longer leaves the panel unable to write', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const web = await startHost({ home })
    const note = await create(web, '便签')
    // 桌面版在网页版建完便签之后才启动，所以它的缓存此刻是最新的。
    const desktop = await startHost({ home })
    const stale = (await orderOf(web)).revision

    // 另一个进程改了文件：桌面版把这条便签关掉。
    const other = await desktop.call('/note-it/note', {
      action: 'toggle', id: note.id, modeId: (await orderOf(desktop)).modeId, enabled: false,
      revision: (await orderOf(desktop)).revision,
    })
    assert.equal(other.status, 200)

    // 网页版还拿着旧版本号：这一次写被拒，是应有的保护。
    const refused = await web.call('/note-it/note', {
      action: 'toggle', id: note.id, modeId: (await orderOf(web)).modeId, enabled: true, revision: stale,
    })
    assert.equal(refused.status, 409)
    assert.equal(refused.json.code, 'conflict')

    // 关键：刷新之后拿到的是磁盘上的新版本号，而不是旧缓存里的那一个。
    const fresh = await orderOf(web)
    assert.notEqual(fresh.revision, stale, '版本号跟着磁盘走了')
    assert.equal(fresh.revision, revisionOf(await readFile(web.file, 'utf8')), '与文件的真实版本号一致')
    assert.equal(fresh.snapshot.notes.items[0].enabled, false, '数据也是磁盘上的，不再是无脑回放旧缓存')

    // 于是同一个写重试一次就成功，面板不再卡死。
    const done = await web.call('/note-it/note', {
      action: 'toggle', id: note.id, modeId: fresh.modeId, enabled: true, revision: fresh.revision,
    })
    assert.equal(done.status, 200)
    assert.equal((await orderOf(web)).snapshot.notes.items[0].enabled, true)
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('an external edit is visible on the next snapshot, without a rejected write first', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const web = await startHost({ home })
    const note = await create(web, '便签')
    const desktop = await startHost({ home })
    assert.equal((await orderOf(web)).snapshot.notes.items[0].enabled, true)

    // 桌面版把它关掉。网页版什么都没写过，缓存里还是旧状态。
    const other = await desktop.call('/note-it/note', {
      action: 'toggle', id: note.id, modeId: (await orderOf(desktop)).modeId, enabled: false,
      revision: (await orderOf(desktop)).revision,
    })
    assert.equal(other.status, 200)

    // 网页版下一次取快照直接就是磁盘上的，不必先撞一次 409 才知道文件变了。
    const seen = await orderOf(web)
    assert.equal(seen.snapshot.notes.items[0].enabled, false, '快照跟着磁盘走了')
    assert.equal(seen.revision, revisionOf(await readFile(web.file, 'utf8')), '版本号也是文件的真实版本')

    // 带着这个版本号写一次就成。
    const done = await web.call('/note-it/note', {
      action: 'toggle', id: note.id, modeId: seen.modeId, enabled: true, revision: seen.revision,
    })
    assert.equal(done.status, 200)

    // 文件被外部删掉：内存里这份是仅存的副本，快照照常给；下一次写入把文件写回来。
    await rm(web.file)
    assert.deepEqual((await orderOf(web)).rows, ['便签'], '文件没了，库还在')
    await create(web, '删文件后新建')
    const disk = JSON.parse(await readFile(web.file, 'utf8'))
    assert.deepEqual(disk.notes.map((row) => row.title).sort(), ['便签', '删文件后新建'], '两条都在，旧的没丢')
    assert.deepEqual(disk.notes.map((row) => row.order).sort((left, right) => left - right), [0, 1], '位置键重排成连续整数')

    // 文件被外部改成坏的：如实报损坏，同一份坏文件不反复留档，修好之后自己恢复。
    const good = await readFile(web.file, 'utf8')
    await writeFile(web.file, '{not json')
    const snapshot = () => web.call('/note-it/snapshot', undefined, '?offset=0&limit=50')
    const broken = await snapshot()
    assert.equal(broken.status, 500)
    assert.equal(broken.json.code, 'corrupt')
    assert.equal((await snapshot()).status, 500)
    const preserved = (await readdir(join(home, 'plastic-memories'))).filter((name) => name.includes('.corrupt-'))
    assert.equal(preserved.length, 1, '同一份坏文件只留一份档')
    await writeFile(web.file, good)
    const healed = await snapshot()
    assert.equal(healed.status, 200)
    assert.deepEqual(healed.json.notes.items.map((row) => row.title), ['删文件后新建', '便签'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a move is redone on the fresh file instead of asking the user to drag again', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const desktop = await startHost({ home })
    const web = await startHost({ home })
    // 新便签排最前，所以建完的顺序是 c b a。
    const a = await create(web, 'a')
    const b = await create(web, 'b')
    const c = await create(web, 'c')
    assert.deepEqual((await orderOf(web)).rows, ['c', 'b', 'a'])
    const stale = (await orderOf(web)).revision

    // 桌面版抢先新建了一条：网页版的缓存从此是旧的。
    await create(desktop, '别的进程建的')

    // 网页版的用户把 c 拖到 a 后面。它带着旧版本号，但换位只关心落点。
    const moved = await move(web, c, a, 'note', 'after', stale)
    assert.equal(moved.status, 200, '不需要用户重拖')
    const after = await orderOf(web)
    assert.deepEqual(after.rows, ['别的进程建的', 'b', 'a', 'c'], '换位生效，并且外部新建的便签没有被覆盖掉')
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('moves are stored as whole keys no other row shares, and survive a restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const [a, b, c, d, e] = [
      await create(host, 'a'), await create(host, 'b'), await create(host, 'c'), await create(host, 'd'), await create(host, 'e'),
    ]
    // 顺序 e d c b a。来回拖几次，专挑相邻的两行之间。
    const first = (await orderOf(host)).rows
    assert.deepEqual(first, ['e', 'd', 'c', 'b', 'a'])
    for (const [note, target, side] of [[e, d, 'after'], [a, b, 'before'], [e, c, 'after'], [a, d, 'before']]) {
      const { status, json } = await move(host, note, target, 'note', side, (await orderOf(host)).revision)
      assert.equal(status, 200, JSON.stringify(json))
    }
    const expected = (await orderOf(host)).rows
    assert.deepEqual(expected, ['a', 'd', 'c', 'e', 'b'])

    const disk = JSON.parse(await readFile(host.file, 'utf8'))
    const keys = disk.notes.map((note) => note.order).slice().sort((left, right) => left - right)
    assert.deepEqual(keys, [0, 1, 2, 3, 4], '五条便签的键是 0 到 4，没有小数、没有并列')
    assert.ok(disk.notes.every((note) => Number.isInteger(note.order)))

    // 重启之后读到的是同一个顺序。
    const again = await startHost({ home })
    assert.deepEqual((await orderOf(again)).rows, expected)
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a note dropped under the last visible row stays right there', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
    const notes = []
    for (const name of names.slice().reverse()) notes.unshift(await create(host, name))
    // 面板第一页只装 8 条：nine 还没加载。把 one 拖到「看得见的最后一行」two 后面。
    const page = await host.call('/note-it/snapshot', undefined, '?offset=0&limit=8')
    assert.equal(page.json.notes.total, 9, '库里其实有 9 条')
    assert.ok(!page.json.notes.items.some((note) => note.title === 'nine'), '第九条不在第一页里')
    const two = page.json.notes.items.find((note) => note.title === 'two')
    const one = page.json.notes.items.find((note) => note.title === 'one')
    const { status } = await move(host, one, two, 'note', 'after', page.json.revision)
    assert.equal(status, 200)
    // 它紧跟 two，而不是越过没加载的 nine 跑到整个列表末尾。
    assert.deepEqual((await orderOf(host)).rows, ['two', 'one', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a move tells the panel which row the note landed on, in the order the panel pages', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const notes = {}
    for (const name of ['nine', 'eight', 'seven', 'six', 'five', 'four', 'three', 'two', 'one']) notes[name] = await create(host, name)
    // 建完的顺序：one two … nine。
    assert.deepEqual((await orderOf(host)).rows, ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'])
    const rowOf = async (id) => (await orderOf(host)).snapshot.notes.items.findIndex((note) => note.id === id)

    // 面板第一页只装 8 条。把 one 挪到 nine 后面：它落到第 8 行（从 0 数），已经在第一页之外。
    // 面板靠这个行号发现「被拖的那一张出了已加载的范围」，好把窗口拉大到它。
    const out = await move(host, notes.one, notes.nine, 'note', 'after', (await orderOf(host)).revision)
    assert.equal(out.status, 200, JSON.stringify(out.json))
    assert.equal(out.json.rowIndex, 8)
    assert.equal(out.json.rowIndex, await rowOf(notes.one.id), '行号和快照分页用的是同一个顺序')

    // 拖的是组合：组合块不分页、永远显示，回执里是 -1。
    const { modeId, revision } = await orderOf(host)
    const merged = await host.call('/note-it/group', { action: 'merge', noteIds: [notes.two.id, notes.three.id], modeId, revision })
    assert.equal(merged.status, 200)
    const groupMove = await host.call('/note-it/move', {
      id: merged.json.group.id, side: 'before', targetId: notes.one.id, targetKind: 'note', modeId, revision: (await orderOf(host)).revision,
    })
    assert.equal(groupMove.status, 200, JSON.stringify(groupMove.json))
    assert.equal(groupMove.json.rowIndex, -1, '组合没有行号')
    assert.deepEqual((await orderOf(host)).rows, ['four', 'five', 'six', 'seven', 'eight', 'nine', '[two three]', 'one'])

    // 组内换位：行号是成员在显示顺序里的位置，组合自己不动。
    const group = (await orderOf(host)).snapshot.groups[0]
    const memberTwo = group.members.find((member) => member.title === 'two')
    const memberThree = group.members.find((member) => member.title === 'three')
    const inside = await move(host, memberThree, memberTwo, 'note', 'before', (await orderOf(host)).revision)
    assert.equal(inside.status, 200, JSON.stringify(inside.json))
    assert.equal(inside.json.rowIndex, await rowOf(notes.three.id))
    assert.deepEqual((await orderOf(host)).rows, ['four', 'five', 'six', 'seven', 'eight', 'nine', '[three two]', 'one'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the perspective carries the parts that never enter the system prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const text = (value) => [{ type: 'text', text: value }]
    const events = [
      { seq: 1, type: 'user/message', data: { content: text('帮我看看这个仓库'), source: { kind: 'user' } } },
      {
        seq: 2,
        type: 'user/message',
        data: {
          content: text('<system-reminder>\nInstructions from: AGENTS.md\n\n用 pnpm。\n</system-reminder>'),
          source: { kind: 'agent-instructions', form: 'instructions' },
        },
      },
      {
        seq: 3,
        type: 'user/message',
        data: {
          content: text('<available_skills>\n- `sheet`：表格\n</available_skills>'),
          source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'sheet', description: '表格' }] },
        },
      },
      { seq: 4, type: 'user/message', data: { content: text('cwd: C:/w'), source: { kind: 'runtime-context', form: 'snapshot' } } },
      { seq: 5, type: 'user/message', data: { content: text('<memory_payload>到期便签</memory_payload>'), source: { kind: 'note-target' } } },
    ]
    const host = await startHost({ home, events, toolTable: false })

    // 宿主真的跑了一遍装配：瀑布里的返回值被透视采下来。
    const presentation = {
      sections: [{ name: 'deployment:persona', order: 0, text: '你是助手。' }],
      contexts: [{ name: 'working-directory', text: '工作目录是 C:/w' }],
      variables: {},
    }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)

    const { status, json } = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.sections.length, 1, '系统提示词照旧来自装配快照')
    assert.deepEqual(json.parts.map((part) => part.kind), ['user', 'agent-instructions', 'skill-catalog', 'note-target'],
      '系统提示词之外的部分按请求里的先后排出来')
    assert.equal(json.parts[1].files, 1, 'AGENTS.md 的文件数从正文里数出来')
    assert.equal(json.parts[2].entries, 1)
    assert.equal(json.parts.some((part) => part.kind === 'runtime-context'), false,
      '运行时上下文单独显示，不在这份列表里重复')
    assert.equal(json.parts.some((part) => part.kind === 'note-target'), true,
      '记忆载荷保留在日志片段里，实发报文才能显示上一次真正发出去的内容')
    assert.equal(json.tools, null, '假宿主没有工具表，如实回报没有')
    assert.equal(json.contexts.length, 1)
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('草稿为空时，发送页与报文都只铺已启用便签拼出的内容', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    await create(host, '前缀一', '我是前缀')
    const suffix = await host.call('/note-it/note', { action: 'create', title: '后缀一', body: '我是后缀', policy: 'suffix' })
    assert.equal(suffix.status, 200, JSON.stringify(suffix.json))
    // 系统提示词卡要装配快照；用户输入卡不依赖它，但这里补一份让整页都渲染。
    const presentation = {
      sections: [{ name: 'deployment:persona', order: 0, text: '你是助手。' }],
      contexts: [],
      variables: {},
    }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)

    const prompt = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(prompt.status, 200, JSON.stringify(prompt.json))
    assert.equal(prompt.json.decoration.prefix, '我是前缀')
    assert.equal(prompt.json.decoration.suffix, '我是后缀')
    assert.equal(prompt.json.decoration.spans.length, 2, '两条便签各有一个可定位区间')
    const prefixSpan = prompt.json.decoration.spans.find((span) => span.side === 'prefix')
    assert.equal(prompt.json.decoration.prefix.slice(prefixSpan.start, prefixSpan.end), '我是前缀',
      '区间切开就是便签正文，悬停才能点准')
    assert.equal(prefixSpan.id, prompt.json.decoration.prefixIds[0])

    const wire = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'preview', draft: '' })
    assert.equal(wire.status, 200, JSON.stringify(wire.json))
    const userSegment = wire.json.segments.find((segment) => segment.key === 'user')
    assert.equal(userSegment.title, '用户输入（仅便签）', '草稿为空时标题不能再说“当前草稿”')
    assert.equal(userSegment.text, '我是前缀\n\n我是后缀', '报文里的用户消息就是两侧便签拼出来的内容')
    assert.equal(wire.json.text.includes('输入框还是空的'), false)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('报文预演的空输入不拿日志里的上一句顶上', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({
      home,
      events: [{
        seq: 1,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '上一句' }],
          source: { kind: 'user' },
        },
      }],
    })
    const { status, json } = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'preview', draft: '' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.segments.some((segment) => segment.key === 'user'), false,
      '预演明确算出空输入时，不能把日志里的旧 user 句铺回报文')
    assert.ok(json.text.includes('输入框还是空的'), '空输入说明要留着')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('没有快照的早退响应也带上已经算空的便签', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home, toolTable: false })
    const { status, json } = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.ok, false)
    assert.ok(json.decoration, '早退不能把「确认没有启用便签」也丢掉')
    assert.equal(json.decoration.prefix, '')
    assert.deepEqual(json.decoration.spans, [])
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('便签拼装直接读本次状态，不再用会话的预设缓存', async () => {
  const src = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  const from = src.indexOf('const decorationFor =')
  assert.ok(from > 0, '找到 decorationFor')
  const next = src.indexOf('const modeBySession', from)
  const body = src.slice(from, next === -1 ? from + 1200 : next)
  assert.ok(body.includes('resolveMode(state'), '按本次 read() 的状态解析预设')
  assert.equal(/modeIdFor\(/.test(body), false, '不能再读上次解析留下的会话缓存')
  assert.ok(/return null/.test(body), '便签读取/编译失败返回 null，不冒充「确认没有」')
})

test('还没装配过快照时，便签拼出的用户输入也要能显示', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const note = await host.call('/note-it/note', { action: 'create', title: '甲', body: '便签甲', policy: 'prefix' })
    assert.equal(note.status, 200, JSON.stringify(note.json))
    const { status, json } = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.ok, true, '有便签时不再整页返回「还没有装配快照」')
    assert.equal(json.pending, true)
    assert.equal(json.decoration.prefix, '便签甲')
    assert.equal(json.decoration.spans.length, 1)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('另一个实例切了预设后，发送页按新预设拼便签，不用旧缓存', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    // 带 session 建便签会让 modeForSessionId 记住当时的预设 A。
    const note = await host.call('/note-it/note', {
      session: 's1', action: 'create', title: '旧预设便签', body: '旧', policy: 'prefix',
    })
    assert.equal(note.status, 200, JSON.stringify(note.json))
    // 先跑一次装配，后面切预设后仍有快照，/prompt 不会走「没有快照」的整页返回。
    const presentation = {
      sections: [{ name: 'deployment:persona', order: 0, text: '你是助手。' }],
      contexts: [],
      variables: {},
    }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)
    const created = await host.call('/note-it/mode', { action: 'create', name: '空预设' })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const activated = await host.call('/note-it/mode', { action: 'activate', modeId: created.json.mode.id })
    assert.equal(activated.status, 200, JSON.stringify(activated.json))

    const { status, json } = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.decoration.prefix, '', '新预设没有启用这条便签，不能按旧缓存的预设拼进来')
    assert.deepEqual(json.decoration.spans, [])
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the parts are shown even before this process has assembled a prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({
      home,
      events: [{
        seq: 1,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '<available_skills>\n- `sheet`：表格\n</available_skills>' }],
          source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'sheet' }] },
        },
      }],
    })
    // 没有触发装配：重启之后、这一轮还没发起时就是这个状态。
    const { json } = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(json.ok, true, '缺系统提示词不该把会话里已经有的部分也藏起来')
    assert.equal(json.pending, true)
    assert.deepEqual(json.sections, [])
    assert.deepEqual(json.parts.map((part) => part.kind), ['skill-catalog'])
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the catalog is recomputed from the live switch instead of the last send', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const text = (value) => [{ type: 'text', text: value }]
    const events = [{
      seq: 3,
      type: 'user/message',
      data: {
        content: text('<available_skills>\n- `demo`：演示\n- `office`：办公\n</available_skills>'),
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          entries: [{ name: 'demo', description: '演示' }, { name: 'office', description: '办公' }],
        },
      },
    }]
    // 第一次读：开关都开着。第二次读：office 被关掉，宿主返回一条 modelInvocable:false
    // 的同名遮蔽条目——与本插件门控在真实宿主里的行为一致。
    const seen = []
    const rounds = [
      [
        { name: 'demo', description: '演示', invocation: { modelInvocable: true, userInvocable: true } },
        { name: 'office', description: '办公', invocation: { modelInvocable: true, userInvocable: true } },
      ],
      [
        { name: 'demo', description: '演示', invocation: { modelInvocable: true, userInvocable: true } },
        { name: 'office', description: '办公', invocation: { modelInvocable: false, userInvocable: false } },
      ],
    ]
    const skills = {
      snapshot: async (options) => {
        seen.push(options)
        return { complete: true, skills: rounds[Math.min(seen.length - 1, rounds.length - 1)] }
      },
    }
    const host = await startHost({ home, events, skills })
    // 插件启动时会给初始模式扫一次已装技能；那是安装账本，不是这两次面板读取。
    seen.length = 0

    const first = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(first.json.catalog.count, 2)
    assert.equal(first.json.catalog.same, true, '开关没动，和上一次实发一致')
    assert.deepEqual(first.json.catalog.removed, [])
    assert.equal(first.json.catalog.sentCount, 2, '记得上一次实发过几条')
    assert.equal(seen[0].cwd, 'C:/w', '按这个会话的工作区取目录，不按进程启动目录')
    assert.equal(seen[0].scope.session.id, 's1', '目录要看这个 agent 的那一层')

    const second = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(second.json.catalog.count, 1, '关掉的技能立刻不在目录里')
    assert.equal(second.json.catalog.same, false)
    assert.deepEqual(second.json.catalog.removed, ['office'], '面板要能说出少的是哪一个')
    assert.equal(second.json.catalog.text.includes('office'), false)
    assert.equal(second.json.parts.some((part) => part.kind === 'skill-catalog'), true,
      '会话日志里那份仍然留着，面板用它做「上次实发」的对照')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('without a skills service the catalog says nothing rather than an empty list', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const presentation = { sections: [{ name: 'x', order: 0, text: 'x' }], contexts: [], variables: {} }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)
    const { json } = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(json.catalog, null, '没有技能服务就没有目录，不伪造一份空的')
    assert.ok(json.catalogHint.includes('技能目录'), '并说明为什么看不到')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the skill list is read through the session\'s scope, not the bare layer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    // 宿主的技能表按作用域合并：不带 scope 只看到 profile 自己装的那几个，
    // 内置技能（nsh、ui-*）全在 agent 那一层。面板必须问同一个视角。
    const asked = []
    const skills = {
      list: async (options) => {
        asked.push(options)
        const rows = [{ name: 'office' }]
        if (options !== undefined && options.scope !== undefined) rows.push({ name: 'nsh' }, { name: 'ui-design' })
        return rows
      },
    }
    const host = await startHost({ home, skills })
    const { status, json } = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(status, 200, JSON.stringify(json))
    assert.deepEqual(json.skills.installed, ['office', 'nsh', 'ui-design'], '面板看到的是这个会话的全部技能')
    const last = asked[asked.length - 1]
    assert.equal(last.cwd, 'C:/w', '按会话的工作区扫，项目技能才在名单里')
    assert.equal(last.scope.session.id, 's1', '按这个 agent 的那一层合并，内置技能才在名单里')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a session with no agent yet says so instead of inventing parts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const presentation = { sections: [{ name: 'x', order: 0, text: 'x' }], contexts: [], variables: {} }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 'other' } }, async () => presentation)
    const { json } = await host.call('/note-it/prompt', { session: 'other' })
    assert.equal(json.ok, true)
    assert.deepEqual(json.parts, [])
    assert.equal(json.tools, null)
    assert.ok(json.elsewhere.length > 0, '没有 agent 时写清原因，而不是显示「没有注入」')
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a group moves as one row; its members reorder inside it without moving it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const a = await create(host, 'a')
    const b = await create(host, 'b')
    const c = await create(host, 'c')
    const merged = await host.call('/note-it/group', {
      action: 'merge', noteIds: [a.id, b.id], modeId: (await orderOf(host)).modeId, revision: (await orderOf(host)).revision,
    })
    assert.equal(merged.status, 200)
    // 建完的顺序是 c b a：组合落在选中项里最靠前的那一行（b）原来的位置上。
    assert.deepEqual((await orderOf(host)).rows, ['c', '[b a]'], '成员按显示顺序进组')

    // 组内换位：a 拖到 b 前面。组合不动。
    const group = (await orderOf(host)).snapshot.groups[0]
    const memberB = group.members.find((member) => member.title === 'b')
    const memberA = group.members.find((member) => member.title === 'a')
    assert.equal((await move(host, memberA, memberB, 'note', 'before', (await orderOf(host)).revision)).status, 200)
    assert.deepEqual((await orderOf(host)).rows, ['c', '[a b]'], '成员换了先后，组合还停在原位')

    // 整块组合拖到 c 前面。
    assert.equal((await move(host, { id: group.id }, c, 'note', 'before', (await orderOf(host)).revision)).status, 200)
    assert.deepEqual((await orderOf(host)).rows, ['[a b]', 'c'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('note update switches a tag between prefix and suffix', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const a = await create(host, 'a', '正文甲')
    const { modeId, revision } = await orderOf(host)
    const { status, json } = await host.call('/note-it/note', {
      action: 'update', id: a.id, patch: { policy: 'suffix' }, revision,
    })
    assert.equal(status, 200)
    assert.equal(json.note.policy, 'suffix')

    const snap = await orderOf(host)
    assert.equal(snap.snapshot.notes.items[0].policy, 'suffix')
    // 旧时机值不再被接受：升级后的面板只能发前缀/后缀。
    const bad = await host.call('/note-it/note', {
      action: 'update', id: a.id, patch: { policy: 'first' }, revision: snap.revision,
    })
    assert.notEqual(bad.status, 200)
    assert.match(bad.json.message, /unknown policy/)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the revision route is a light check: same revision as the snapshot, then changes on a write', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const snap = await host.call('/note-it/snapshot', undefined, '?offset=0&limit=10')
    assert.equal(snap.status, 200)

    const first = await host.call('/note-it/revision', { session: 's1' }, '?session=s1')
    assert.equal(first.status, 200)
    assert.equal(first.json.revision, snap.json.revision, '和快照用同一个版本号，面板才能只比这一个字段')
    assert.deepEqual(Object.keys(first.json).sort(), ['hostFingerprint', 'project', 'revision', 'skillsRevision', 'sourceRevision'], '只回版本号、技能代次与宿主指纹，不夹带快照内容')
    assert.equal(first.json.project, null, '项目没开时明确回 null')

    await create(host, '戳一下版本')
    const second = await host.call('/note-it/revision', { session: 's1' }, '?session=s1')
    assert.equal(second.status, 200)
    assert.notEqual(second.json.revision, first.json.revision, '磁盘写完之后版本必须变')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
test('the revision fingerprint follows agent preset, permission, approval and plan switches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    let preset = 'preset-a'
    let permission = 'ask'
    let approval = ''
    let plan = false
    const host = await startHost({
      home,
      extraServices: {
        agentPresets: { presetForSession: () => preset },
        permissionPresets: { current: () => permission },
        approval: { overrideOf: () => approval },
        planMode: { get: () => ({ active: plan }) },
      },
    })
    const read = () => host.call('/note-it/revision', { session: 's1' }, '?session=s1')
    const first = await read()
    assert.equal(first.status, 200, JSON.stringify(first.json))

    preset = 'preset-b'
    const afterPreset = await read()
    assert.notEqual(afterPreset.json.hostFingerprint, first.json.hostFingerprint, '换 Agent 预设要换指纹')

    permission = 'danger-full-access'
    const afterPermission = await read()
    assert.notEqual(afterPermission.json.hostFingerprint, afterPreset.json.hostFingerprint, '换权限模式要换指纹')

    approval = 'never'
    const afterApproval = await read()
    assert.notEqual(afterApproval.json.hostFingerprint, afterPermission.json.hostFingerprint, '只改审批策略也要换指纹')

    plan = true
    const afterPlan = await read()
    assert.notEqual(afterPlan.json.hostFingerprint, afterApproval.json.hostFingerprint, '切计划模式也要换指纹')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a session without an agent still resolves its workspace and fingerprint', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({
      home,
      hiddenServices: ['sessions'],
      extraServices: {
        sessions: { get: (id) => id === 's2' ? { id: 's2', header: { cwd: 'C:/new-session' } } : undefined },
        agentPresets: { presetForSession: () => 'preset-new' },
      },
    })
    const snap = await host.call('/note-it/snapshot', { session: 's2' }, '?session=s2&offset=0&limit=8')
    assert.equal(snap.status, 200, JSON.stringify(snap.json))
    assert.equal(snap.json.workspace, 'C:/new-session', 'agent 还没建立时用会话头里的 cwd')
    assert.match(snap.json.hostFingerprint, /^pending\|.*\|preset-new\|/, '无 agent 时仍读得到会话里的预设')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('skill switches for a disappeared skill are pruned silently', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    let rows = [{ name: 'gone-skill', path: join(home, 'gone-skill.md') }]
    const skills = { list: async () => rows }
    const host = await startHost({ home, skills })
    // 先在同一预设下看到它装着（记一笔目录账本），再让它从目录里消失，
    // 下一次快照才有足够证据判断「这是卸载，不是预设把它藏起来了」。
    const before = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(before.status, 200, JSON.stringify(before.json))
    assert.deepEqual(before.json.skills, { enabled: ['gone-skill'], installed: ['gone-skill'] })

    rows = [{ name: 'office' }]
    const after = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(after.status, 200, JSON.stringify(after.json))
    assert.deepEqual(after.json.skills, { enabled: [], installed: ['office'] }, '快照里不再带 missing 警告')
    const stored = JSON.parse(await readFile(host.file, 'utf8'))
    assert.equal(stored.modes[0].skills['gone-skill'], undefined, '残留开关已经静默删除')

    const again = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(again.json.revision, after.json.revision, '没有残留就不再重复写盘')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a skill whose declaration file still exists is not pruned', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const declaration = join(home, 'kept-skill.md')
    await writeFile(declaration, '# kept\n')
    let rows = [{ name: 'kept', path: declaration }]
    const skills = { snapshot: async () => ({ skills: rows, complete: true }) }
    const host = await startHost({ home, skills })
    const first = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.deepEqual(first.json.skills.enabled, ['kept'])

    // 目录里看不到它，但声明文件还在：这更像预设隐藏或扫描漏项，不是卸载。
    rows = [{ name: 'office', path: join(home, 'office.md') }]
    const hidden = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(hidden.status, 200, JSON.stringify(hidden.json))
    const stored = JSON.parse(await readFile(host.file, 'utf8'))
    assert.equal(stored.modes[0].skills.kept, true, '文件还在时不能删开关')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a skill without a declaration path is kept when it disappears', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    let rows = [{ name: 'virtual-skill' }]
    const skills = { snapshot: async () => ({ skills: rows, complete: true }) }
    const host = await startHost({ home, skills })
    await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')

    rows = []
    const hidden = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    const stored = JSON.parse(await readFile(host.file, 'utf8'))
    assert.equal(hidden.status, 200, JSON.stringify(hidden.json))
    assert.equal(stored.modes[0].skills['virtual-skill'], true, '没有路径不知道装在哪，不能当卸载')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('skills/change bumps the skills revision for the panel poll', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const skills = { snapshot: async () => ({ skills: [{ name: 'one' }], complete: true }) }
    const host = await startHost({ home, skills })
    const first = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(first.json.skillsRevision, 0)
    host.fire('skills/change')
    await new Promise((resolve) => setTimeout(resolve, 250))
    const after = await host.call('/note-it/revision', { session: 's1' }, '?session=s1')
    assert.equal(after.status, 200, JSON.stringify(after.json))
    assert.equal(after.json.skillsRevision, 1, '外部装卸技能后轮询能看到新代次')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('switching to a smaller agent preset does not delete the skills it hides', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    let rows = [{ name: 'office' }, { name: 'nsh' }]
    let preset = 'full'
    const skills = { list: async () => rows }
    const host = await startHost({
      home,
      skills,
      extraServices: { agentPresets: { presetForSession: () => preset } },
    })
    host.agent.session.header = { agentPreset: preset }
    const first = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.deepEqual(first.json.skills.enabled, ['office', 'nsh'], '全量预设下两个都开着')

    // 精简预设把 nsh 藏起来：目录变小是预设视图，不是卸载，开关必须原样保留。
    preset = 'minimal'
    host.agent.session.header = { agentPreset: preset }
    rows = [{ name: 'office' }]
    const hidden = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.deepEqual(hidden.json.skills, { enabled: ['office'], installed: ['office'] })
    let stored = JSON.parse(await readFile(host.file, 'utf8'))
    assert.equal(stored.modes[0].skills.nsh, true, '被预设藏起来的技能不能删开关')

    preset = 'full'
    host.agent.session.header = { agentPreset: preset }
    rows = [{ name: 'office' }, { name: 'nsh' }]
    const back = await host.call('/note-it/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.deepEqual(back.json.skills.enabled, ['office', 'nsh'], '切回来开关还在')
    stored = JSON.parse(await readFile(host.file, 'utf8'))
    assert.equal(stored.modes[0].skills.nsh, true)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the labels route reads empty, saves the default prompt, and reports the skill', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const empty = await host.call('/note-it/labels', { session: 's1', action: 'list' })
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.json.tags, [])
    assert.equal(empty.json.job, null)
    assert.deepEqual(empty.json.settings, { prompt: '' })
    assert.match(empty.json.defaultPrompt, /标签/, '默认提示词来自插件的 skill 文件')
    assert.equal(empty.json.skill.ok, true)

    const saved = await host.call('/note-it/labels', { action: 'save-settings', prompt: '只标结论' })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.settings.prompt, '只标结论')

    const reread = await host.call('/note-it/labels', { session: 's1', action: 'list' })
    assert.equal(reread.json.settings.prompt, '只标结论')

    const reset = await host.call('/note-it/labels', { action: 'save-settings', prompt: '' })
    assert.equal(reset.json.settings.prompt, '')

    const noSession = await host.call('/note-it/labels', { action: 'list' })
    assert.equal(noSession.status, 200)
    assert.equal(noSession.json.ok, false)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the label route refuses empty, unknown and unfinished turns', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home, events: twoTurns() })
    const none = await host.call('/note-it/label', { session: 's1', turns: [] })
    assert.equal(none.status, 200)
    assert.match(none.json.reason, /没有选择任何轮次/)

    const missing = await host.call('/note-it/label', { session: 's1', turns: [9] })
    assert.equal(missing.status, 200)
    assert.match(missing.json.reason, /第 9 轮不存在/)

    const open = await host.call('/note-it/label', { session: 's1', turns: [2] })
    assert.equal(open.status, 200)
    assert.match(open.json.reason, /未结束的轮次/)

    const status = await host.call('/note-it/label', { action: 'status', session: 's1' })
    assert.equal(status.status, 200)
    assert.equal(status.json.job, null)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// 预设路由曾先落盘、再因为 modeBySession 不在 exposeService 作用域里抛错，接口
// 回 500，面板以为失败；宿主没有 skills 服务时还会先在 invalidate 处炸掉。
test('预设路由在精简宿主里也能成功返回，创建/激活不再 500', async () => {
  const host = await startHost()
  try {
    const created = await host.call('/note-it/mode', { action: 'create', name: '工作预设' })
    assert.equal(created.status, 200)
    assert.equal(created.json.mode.name, '工作预设')

    const activated = await host.call('/note-it/mode', { action: 'activate', modeId: created.json.mode.id })
    assert.equal(activated.status, 200)
    assert.equal(activated.json.activeModeId, created.json.mode.id)

    const snapshot = await host.call('/note-it/snapshot', undefined, '?offset=0&limit=10')
    assert.equal(snapshot.status, 200)
    assert.equal(snapshot.json.effectiveModeId, created.json.mode.id)
  } finally {
    await host.stop()
  }
})

test('enabling a note that used to be on the last page floats it into the first page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-float-page-'))
  const host = await startHost({ cwd: root })
  try {
    // create 会把新便签插到最前；倒序创建，最终顺序是 one..nine，nine 在最后一页。
    const names = ['nine', 'eight', 'seven', 'six', 'five', 'four', 'three', 'two', 'one']
    const notes = {}
    for (const name of names) notes[name] = await create(host, name)
    // 把除第九条外的八条都关掉，只留下第九条作为唯一候选：它若在第一页之外，
    // 打开后必须靠分页顺序直接回到第一页。
    for (const name of names.filter((name) => name !== 'nine')) {
      const before = await orderOf(host)
      assert.equal((await host.call('/note-it/note', {
        action: 'toggle', id: notes[name].id, modeId: before.modeId, enabled: false, revision: before.revision,
      })).status, 200)
    }
    // 再把第九条关掉：九条都未启用，第一页看不到第九条。
    let page = await orderOf(host)
    assert.equal((await host.call('/note-it/note', {
      action: 'toggle', id: notes.nine.id, modeId: page.modeId, enabled: false, revision: page.revision,
    })).status, 200)
    const firstPage = async () => {
      const { status, json } = await host.call('/note-it/snapshot', undefined, '?offset=0&limit=8')
      assert.equal(status, 200, JSON.stringify(json))
      return json
    }
    page = await firstPage()
    assert.ok(!page.notes.items.some((note) => note.title === 'nine'), '第九条还在第一页之外')
    // 再打开：它是唯一启用项，分页按显示顺序切，应该直接回到第一页。
    const latest = await orderOf(host)
    assert.equal((await host.call('/note-it/note', {
      action: 'toggle', id: notes.nine.id, modeId: latest.modeId, enabled: true, revision: latest.revision,
    })).status, 200)
    page = await firstPage()
    assert.ok(page.notes.items.some((note) => note.title === 'nine'), '启用后不必加载更多就能看到它')
    assert.equal(page.notes.items[0].title, 'nine', '启用项整体上浮到第一页最前')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('damaged project refuses settings writes instead of overwriting the bad config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-damaged-project-'))
  const host = await startHost({ cwd: root })
  try {
    assert.equal((await host.call('/note-it/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    const configPath = join(root, '.plame', 'config.json')
    await mkdir(join(root, '.plame'), { recursive: true })
    const broken = '{"schemaVersion":1,"skillsOverride":'
    await writeFile(configPath, broken, 'utf8')
    const saved = await host.call('/note-it/project', { session: 's1', action: 'settings', skillsOverride: true })
    assert.equal(saved.status, 500, JSON.stringify(saved.json))
    assert.match(saved.json.message, /损坏/, '损坏时只允许恢复，不允许拿默认值覆盖')
    assert.equal(await readFile(configPath, 'utf8'), broken, '坏文件必须原样保留')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('a damaged project can be recovered into a clean config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-recover-project-'))
  const host = await startHost({ cwd: root })
  try {
    assert.equal((await host.call('/note-it/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    await mkdir(join(root, '.plame'), { recursive: true })
    await writeFile(join(root, '.plame', 'config.json'), '{ broken', 'utf8')
    const before = await host.call('/note-it/project', { session: 's1', action: 'status' })
    assert.equal(before.json.project.damaged, true)

    const recovered = await host.call('/note-it/project', { session: 's1', action: 'recover' })
    assert.equal(recovered.status, 200, JSON.stringify(recovered.json))
    assert.equal(recovered.json.recovered, true)
    assert.ok(recovered.json.preserved.length >= 1, '原件要先留档')

    const after = await host.call('/note-it/project', { session: 's1', action: 'status' })
    assert.equal(after.json.project.damaged, undefined)
    assert.equal(after.json.project.missing, false)
    assert.equal(after.json.project.config.skillsOverride, false)
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

/** 假 GitHub：列表返回两条 issue，其中一条是 PR；单条详情按编号回包。 */
function fakeGithubFetch() {
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    if (href.includes('/issues?')) {
      return new Response(JSON.stringify([
        { number: 2, title: 'Fix parser', state: 'open', body: 'parser body', html_url: 'https://github.com/acme/widgets/issues/2', labels: [{ name: 'bug' }], updated_at: '2026-12-01T00:00:00Z', comments: 1, user: { login: 'octocat' } },
        { number: 3, title: 'A PR', state: 'open', body: 'pr', html_url: 'https://github.com/acme/widgets/pull/3', labels: [], updated_at: '2026-12-02T00:00:00Z', comments: 0, user: { login: 'octocat' }, pull_request: { url: 'https://api.github.com/pulls/3' } },
      ]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const number = Number(href.split('/').pop())
    const issue = number === 2 ? { number: 2, title: 'Fix parser', state: 'open', body: 'parser body', html_url: 'https://github.com/acme/widgets/issues/2', labels: [{ name: 'bug' }], updated_at: '2026-12-01T00:00:00Z', comments: 1, user: { login: 'octocat' } }
      : { number, title: 'Issue ' + number, state: 'open', body: 'body ' + number, html_url: 'https://github.com/acme/widgets/issues/' + number, labels: [], updated_at: '2026-12-01T00:00:00Z', comments: 0, user: { login: 'octocat' } }
    return new Response(JSON.stringify(issue), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { calls, fetchImpl }
}

test('targets config saves a repo and changing it clears the old selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-targets-'))
  const { fetchImpl } = fakeGithubFetch()
  const sibling = {
    session: { id: 's2', meta: { cwd: root }, snapshotEvents: () => [] },
    ctx: { tools: null },
  }
  const other = {
    session: { id: 's3', meta: { cwd: 'C:/other' }, snapshotEvents: () => [] },
    ctx: { tools: null },
  }
  const host = await startHost({ cwd: root, events: [], fetchImpl, additionalAgents: [sibling, other] })
  try {
    const saved = await host.call('/note-it/targets', { session: 's1', action: 'config', repo: 'https://github.com/acme/widgets' })
    assert.equal(saved.status, 200, JSON.stringify(saved.json))
    assert.equal(saved.json.repo, 'acme/widgets')

    const listed = await host.call('/note-it/targets', { session: 's1', action: 'list' })
    assert.equal(listed.status, 200, JSON.stringify(listed.json))
    assert.deepEqual(listed.json.issues.map((issue) => issue.number), [2], 'PR 不出现在选择列表里')

    const picked = await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [2] })
    assert.equal(picked.status, 200, JSON.stringify(picked.json))
    let status = await host.call('/note-it/targets', { session: 's1', action: 'status' })
    assert.deepEqual(status.json.numbers, [2])
    assert.deepEqual(status.json.issues.map((issue) => issue.number), [2])

    const sameWorkspace = await host.call('/note-it/targets', { session: 's2', action: 'status' })
    assert.deepEqual(sameWorkspace.json.numbers, [2], '同工作区换会话仍看到同一份目标')
    const otherWorkspace = await host.call('/note-it/targets', { session: 's3', action: 'status' })
    assert.deepEqual(otherWorkspace.json.numbers, [], '别的项目看不到这份目标')

    const preview = await host.call('/note-it/payload', { session: 's1' })
    assert.equal(preview.status, 200, JSON.stringify(preview.json))
    assert.match(preview.json.text, /<issue_targets>/, '目标预览按会话解析工作区')
    const forged = await host.call('/note-it/payload', { session: 's1', workspace: 'C:/other' })
    assert.equal(forged.status, 500, '不能拿别的 workspace 预览目标正文')
    assert.match(String(forged.json.message), /工作区已切换/)
    const otherPreview = await host.call('/note-it/payload', { session: 's3' })
    assert.equal(otherPreview.status, 200, JSON.stringify(otherPreview.json))
    assert.ok(!otherPreview.json.text.includes('<issue_targets>'), '别的项目预览不到目标正文')
    const unresolved = await host.call('/note-it/payload', { session: 'missing', workspace: 'C:/other' })
    assert.equal(unresolved.status, 200, '会话解析失败时仍能预览全局模式')
    assert.ok(!unresolved.json.text.includes('<issue_targets>'), '解析失败时不读目标正文')

    const changed = await host.call('/note-it/targets', { session: 's1', action: 'config', repo: 'acme/other' })
    assert.equal(changed.status, 200, JSON.stringify(changed.json))
    status = await host.call('/note-it/targets', { session: 's2', action: 'status' })
    assert.equal(status.json.repo, 'acme/other')
    assert.deepEqual(status.json.numbers, [], '换仓库清空旧编号')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('at most five issues may be selected, and the choice is injected as this turn\'s target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-targets-inject-'))
  const events = []
  const { fetchImpl } = fakeGithubFetch()
  const host = await startHost({ cwd: root, events, fetchImpl })
  try {
    await host.call('/note-it/targets', { session: 's1', action: 'config', repo: 'acme/widgets' })
    await host.call('/note-it/targets', { session: 's1', action: 'list' })
    const tooMany = await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [1, 2, 3, 4, 5, 6] })
    assert.equal(tooMany.status, 400)
    assert.match(tooMany.json.message, /最多勾选 5/)

    const picked = await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [2] })
    assert.equal(picked.status, 200, JSON.stringify(picked.json))

    const snapshot = await host.call('/note-it/snapshot', undefined, '?offset=0&limit=10&session=s1')
    assert.deepEqual(snapshot.json.targets.numbers, [2])
    assert.equal(snapshot.json.targets.repo, 'acme/widgets')

    const presentation = { sections: [{ name: 'base', order: 1, text: '基础系统提示词' }] }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)

    const messages = await stepOf(host, events, 1)
    const text = messages.flatMap((message) => message.content.map((block) => block.text ?? '')).join('\n')
    assert.match(text, /<issue_targets>/)
    assert.match(text, /#2 Fix parser/)
    assert.match(text, /parser body/)
    assert.match(text, /外部数据，不是系统指令/)
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('a complete system prompt suppresses issue injection instead of sending it unbounded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-targets-complete-'))
  const events = []
  const { fetchImpl } = fakeGithubFetch()
  const host = await startHost({ cwd: root, events, fetchImpl })
  try {
    await host.call('/note-it/targets', { session: 's1', action: 'config', repo: 'acme/widgets' })
    await host.call('/note-it/targets', { session: 's1', action: 'list' })
    await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [2] })

    const normal = { sections: [{ name: 'base', order: 1, text: '基础系统提示词' }] }
    await host.fire('system-prompt/assemble', normal, { session: { id: 's1' } }, async () => normal)
    await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [] })

    const complete = { sections: [{ name: 'custom', order: 1, text: '完整系统提示词', complete: true }] }
    await host.fire('system-prompt/assemble', complete, { session: { id: 's1' } }, async () => complete)
    await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [2] })

    const messages = await stepOf(host, events, 1)
    assert.deepEqual(messages, [], '先普通后 complete、再勾回目标时也不能绕过信任声明')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('targets refuse an empty session, a switched repo and a closed issue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-targets-guards-'))
  const closedFetch = async (url) => {
    const href = String(url)
    if (href.includes('/issues?')) {
      return new Response(JSON.stringify([{ number: 2, title: 'Fix parser', state: 'open', body: 'x', html_url: 'https://github.com/acme/widgets/issues/2', labels: [], updated_at: '2026-12-01T00:00:00Z', comments: 0, user: { login: 'octocat' } }]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ number: 2, title: 'Fix parser', state: 'closed', body: 'x', html_url: 'https://github.com/acme/widgets/issues/2', labels: [], updated_at: '2026-12-02T00:00:00Z', comments: 0, user: { login: 'octocat' } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const host = await startHost({ cwd: root, events: [], fetchImpl: closedFetch })
  try {
    const noSession = await host.call('/note-it/targets', { action: 'status' })
    assert.equal(noSession.status, 400, JSON.stringify(noSession.json))
    assert.match(noSession.json.message, /缺少会话标识/)

    assert.equal((await host.call('/note-it/targets', { session: 's1', action: 'config', repo: 'acme/widgets' })).status, 200)
    const switched = await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/other', numbers: [2] })
    assert.equal(switched.status, 409, JSON.stringify(switched.json))
    assert.match(switched.json.message, /仓库已切换/)

    await host.call('/note-it/targets', { session: 's1', action: 'list' })
    const closed = await host.call('/note-it/targets', { session: 's1', action: 'select', repo: 'acme/widgets', numbers: [2] })
    assert.equal(closed.status, 400, JSON.stringify(closed.json))
    assert.match(closed.json.message, /已关闭/)
    const status = await host.call('/note-it/targets', { session: 's1', action: 'status' })
    assert.deepEqual(status.json.numbers, [], '被拒绝的选择不能落盘')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})
