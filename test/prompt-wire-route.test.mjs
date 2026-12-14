/**
 * 端到端路由：/note-it/prompt 与 /note-it/prompt/wire。
 *
 * 这些断言不看 liveWindow 函数本身，而是直接调路由、读拼出来的完整报文 text：
 * 真实日志形状 `user1 → header → assistant1 → user2 → assistant2 → user3` 下，
 * 「上次实发」必须含 user1/assistant1/user2，不能含 assistant2（回复）和 user3
 * （还没发）。同一份窗口还要给出工具、参数与最后请求的 usage。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as spec from '../index.mjs'

const liveHosts = new Set()
test.afterEach(async () => {
  await Promise.all([...liveHosts].map((stop) => stop()))
})

/** 一条文本内容块。 */
function textBlock(value) {
  return [{ type: 'text', text: value }]
}

/** 造一条会话事件。 */
function event(seq, type, data, extra = {}) {
  return { seq, type, data, ...extra }
}

/**
 * 起一个最小宿主：路由、工具表、装配瀑布监听都能被测试驱动。
 */
async function startHost(options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pm-wire-'))
  const workspace = await mkdtemp(join(tmpdir(), 'pm-wire-ws-'))
  const routes = new Map()
  const listeners = new Map()
  const disposers = new Set()
  const own = (dispose) => {
    if (typeof dispose !== 'function') return () => {}
    const release = () => { if (disposers.delete(release)) return dispose() }
    disposers.add(release)
    return release
  }
  const state = {
    events: Array.isArray(options.events) ? options.events : [],
    bindings: Array.isArray(options.bindings) ? options.bindings : [],
    tools: Array.isArray(options.tools)
      ? options.tools
      : [{ name: 'run_code', description: '执行程序', parameters: { type: 'object', properties: {} } }],
    assemblyTools: options.assemblyTools,
    assembleText: options.assembleText ?? 'LIVE ASSEMBLY PROMPT',
  }
  const agent = {
    session: {
      id: 's1',
      meta: { cwd: workspace },
      snapshotEvents: () => state.events,
    },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
    ctx: null,
  }
  const services = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { list: () => [agent], get: (id) => (id === 's1' ? agent : undefined) },
    tools: {
      register() { return () => {} },
      restrict() { return () => {} },
      getAll() { return state.tools.slice() },
      selectRoot() {
        return options.selectRoot === false ? undefined : { bindings: () => state.bindings }
      },
    },
    systemPrompt: {
      async assemble() {
        return {
          sections: [{ name: 'persona', order: 0, text: state.assembleText }],
          contexts: [],
          variables: {},
          ...options.assemblyTools === 'explicit-empty' ? { tools: [] } : {},
          ...Array.isArray(state.assemblyTools) ? { tools: state.assemblyTools } : {},
        }
      },
    },
  }
  agent.ctx = { tools: services.tools }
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
  const dataDir = join(home, 'note-it')
  const stop = async () => {
    if (!liveHosts.delete(stop)) return
    for (const release of [...disposers].reverse()) await release()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  liveHosts.add(stop)
  await spec.apply(ctx, { dataDir, autoGenerate: false, persistLedger: false })

  /** 走一次宿主装配瀑布，把快照记成「实发」。 */
  const recordLive = async (assembly) => {
    const handler = listeners.get('system-prompt/assemble')
    const base = assembly ?? {
      sections: [{ name: 'persona', order: 0, text: state.assembleText }],
      contexts: [],
      variables: {},
    }
    if (handler === undefined) return base
    return handler(base, { session: { id: 's1' } }, async () => base)
  }

  /** 触发一次 tools/change（返回后调用方自己等防抖）。 */
  const fireToolsChange = () => {
    const handler = listeners.get('tools/change')
    if (handler !== undefined) handler()
  }

  const call = (path, body) => new Promise((resolve) => {
    const chunks = [Buffer.from(JSON.stringify(body))]
    const req = { method: 'POST', url: path, [Symbol.asyncIterator]: () => chunks[Symbol.iterator]() }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(text) { resolve({ status: res.statusCode, json: JSON.parse(text) }) },
    }
    routes.get(path).handler(req, res).catch((error) => resolve({ status: 500, json: { error: error.message } }))
  })

  return { agent, state, listeners, call, recordLive, fireToolsChange, stop }
}

/** 真实日志形状。 */
function routeEvents() {
  return [
    event(1, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('user1') }),
    event(2, 'system/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'system',
        content: textBlock('SENT SYSTEM PROMPT'),
        source: {
          kind: 'system-prompt',
          reset: true,
          sections: [{ name: 'persona', order: 0, state: 'active', contentIndex: 0 }],
        },
      },
    }),
    event(3, 'request/header', {
      header: {
        config: { provider: 'p', model: 'm', temperature: 0.2, maxTokens: 4096 },
        tools: [{ name: 'run_code', description: '执行程序', parameters: { type: 'object', properties: {} } }],
      },
    }),
    event(4, 'assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', content: textBlock('assistant1') },
    }),
    event(5, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('user2') }),
    event(6, 'assistant/message', {
      turn: 2, step: 1,
      message: { role: 'assistant', content: textBlock('assistant2') },
      usage: { inputTokens: 111, outputTokens: 22, totalTokens: 133 },
    }),
    event(7, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('user3') }),
    // 边界之后的请求头：还没有回复，不能混进「上次实发」的参数与工具。
    event(8, 'request/header', {
      header: {
        config: { provider: 'next', model: 'next-model' },
        tools: [{ name: 'next_tool', description: '下一轮', parameters: {} }],
      },
    }),
  ]
}

test('实发报文用 liveWindow 切历史/工具/参数：含 user1 assistant1 user2，不含 assistant2 与 user3', async () => {
  const host = await startHost({ events: routeEvents() })
  try {
    // 装配快照故意写成另一份：实发必须用日志里的 system/message，不能用它。
    await host.recordLive({
      sections: [{ name: 'persona', order: 0, text: 'NEXT ASSEMBLY PROMPT' }],
      contexts: [],
      variables: {},
    })
    const result = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'live' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    const json = result.json
    assert.equal(json.ok, true, JSON.stringify(json))
    assert.equal(json.mode, 'live')
    assert.equal(json.liveBoundary.kind, 'assistant')
    assert.equal(json.liveBoundary.seq, 6, '边界是收尾回复，不是 request/header 的 seq')
    // 完整报文的 text 才是用户看到的东西：这一条必不可少。
    assert.ok(json.text.includes('user1'), '必须含第一条用户输入')
    assert.ok(json.text.includes('assistant1'), '必须含中间那条助手回复')
    assert.ok(json.text.includes('user2'), '必须含最后一次真正发出去的用户输入')
    assert.equal(json.text.includes('assistant2'), false, '收尾回复不属于请求内容')
    assert.equal(json.text.includes('user3'), false, '还没发出的输入不能算实发')
    // system 优先日志：装配快照可能是下一轮，不能冒充实发。
    assert.ok(json.text.includes('SENT SYSTEM PROMPT'), '用日志里实发的 system/message')
    assert.equal(json.text.includes('NEXT ASSEMBLY PROMPT'), false, '不能用下一轮装配冒充实发')
    assert.equal(json.systemSource, 'log')
    // 工具与参数来自同一个窗口内的 header，不是边界之后的下一轮。
    assert.ok(json.text.includes('run_code'), '工具声明来自窗口里的 header')
    assert.equal(json.text.includes('next_tool'), false, '边界后的工具不能混进来')
    assert.equal(json.request.model, 'm')
    assert.equal(json.request.provider, 'p')
    assert.equal(json.request.temperature, 0.2)
    assert.equal(json.request.maxTokens, 4096)
    assert.equal(json.text.includes('next-model'), false)
    // usage 取收尾 reply 的那一份，而不是窗口里更早 assistant 的旧值。
    assert.deepEqual(json.request.usage, { inputTokens: 111, outputTokens: 22, totalTokens: 133 })
  } finally {
    await host.stop()
  }
})

test('首轮只有 header、尚无 assistant 的旧场景仍能还原已发出的请求', async () => {
  const host = await startHost({
    events: [
      event(1, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('first ask') }),
      event(2, 'request/header', {
        header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'run_code', parameters: {} }] },
      }),
    ],
  })
  try {
    await host.recordLive()
    const result = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'live' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    const json = result.json
    assert.equal(json.ok, true, JSON.stringify(json))
    assert.equal(json.liveBoundary.kind, 'header', '没有回复时退到 header 边界')
    assert.ok(json.text.includes('first ask'), '已发出的这一轮仍要显示')
    assert.ok(json.text.includes('已发出'), '要说明这一轮还在等回复，不冒充完整的上次实发')
    assert.equal(json.request.model, 'm')
    assert.equal(json.request.usage, null, '没有回复就没有本轮 usage')
  } finally {
    await host.stop()
  }
})

test('预演优先 assembly.tools，并区分「明确空数组」与「没有 tools」', async () => {
  const host = await startHost({ events: routeEvents(), assemblyTools: 'explicit-empty' })
  try {
    const result = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'preview', draft: '' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    const json = result.json
    assert.equal(json.ok, true, JSON.stringify(json))
    // 明确空数组：报文里要有一段工具声明，正文是 []，而不是退回实时工具表。
    assert.ok(json.text.includes('工具声明'), '明确空数组也要有工具段')
    assert.ok(json.text.includes('[]'), '工具声明正文是空数组')
    assert.equal(json.text.includes('next_tool'), false)
    assert.equal(json.request.toolCount, 0, '0 个工具是事实，不能退回旧清单的 1 个')
    // /note-it/prompt 也必须把明确空数组当成「0 个工具」，与没有 tools 区分。
    const page = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(page.status, 200, JSON.stringify(page.json))
    assert.equal(page.json.tools.count, 0, '发送页也不能退回实时工具表')
  } finally {
    await host.stop()
  }
})

test('装配没给 tools 时才退回实时工具表', async () => {
  const host = await startHost({ events: routeEvents() })
  try {
    const result = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    const json = result.json
    assert.ok(json.tools !== null, '没有 assembly.tools 时用实时表')
    assert.ok(json.tools.entries.some((entry) => entry.name === 'run_code'))
  } finally {
    await host.stop()
  }
})

test('run_code 名字不变但绑定集合变化：预演缓存必须失效', async () => {
  const host = await startHost({
    events: routeEvents(),
    bindings: [{ name: 'read', description: '读', parameters: {} }],
  })
  host.state.assemblyTools = undefined
  try {
    const first = await host.call('/note-it/prompt', { session: 's1', revision: 'same' })
    assert.equal(first.status, 200, JSON.stringify(first.json))
    assert.ok(first.json.sections.some((section) => section.name === 'persona'))
    // 顶层工具名仍然是 run_code；只换 SDK 绑定。
    host.state.bindings = [
      { name: 'read', description: '读', parameters: {} },
      { name: 'write', description: '写', parameters: {} },
    ]
    host.state.assembleText = 'BINDINGS CHANGED'
    const second = await host.call('/note-it/prompt', { session: 's1', revision: 'same' })
    assert.equal(second.status, 200, JSON.stringify(second.json))
    assert.ok(second.json.sections.some((section) => section.preview.includes('BINDINGS CHANGED')),
      '绑定变了但名字没变，指纹必须跟着变，不能命中两秒缓存')
  } finally {
    await host.stop()
  }
})

test('tools/change 不只刷新工具覆盖，也作废预演缓存与来源页基线', async () => {
  const host = await startHost({ events: routeEvents() })
  try {
    const first = await host.call('/note-it/prompt', { session: 's1', revision: 'same' })
    assert.equal(first.status, 200, JSON.stringify(first.json))
    assert.ok(first.json.sections.some((section) => section.preview.includes('LIVE ASSEMBLY PROMPT')))
    // 只改装配正文、工具名与绑定都不变：指纹一样，两秒缓存本来会挡住这次变化。
    host.state.assembleText = 'AFTER TOOLS CHANGE'
    host.fireToolsChange()
    // 防抖 80ms + 刷新工具覆盖是异步的：轮询到旧缓存真的失效为止。
    let second = null
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      second = await host.call('/note-it/prompt', { session: 's1', revision: 'same' })
      if (second.json.sections?.some((section) => section.preview.includes('AFTER TOOLS CHANGE'))) break
    }
    assert.equal(second.status, 200, JSON.stringify(second.json))
    assert.ok(second.json.sections.some((section) => section.preview.includes('AFTER TOOLS CHANGE')),
      'tools/change 之后不能继续用旧预演')
  } finally {
    await host.stop()
  }
})

test('/note-it/prompt 也把实发边界与窗口对齐', async () => {
  const host = await startHost({ events: routeEvents() })
  try {
    await host.recordLive({
      sections: [{ name: 'persona', order: 0, text: 'NEXT ASSEMBLY PROMPT' }],
      contexts: [],
      variables: {},
    })
    const result = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    const json = result.json
    assert.equal(json.liveRequest.usage.totalTokens, 133, 'usage 取最后请求，而不是更早的回复')
    assert.equal(json.liveRequest.tools.some((tool) => tool.name === 'next_tool'), false,
      '边界之后的 header 不能混进实发工具')
  } finally {
    await host.stop()
  }
})

test('实发的运行时上下文只认日志，不重复也不混入下一轮装配', async () => {
  const events = [
    event(1, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('user1') }),
    event(2, 'system/message', {
      turn: 1, step: 1,
      message: {
        role: 'system',
        content: textBlock('SENT SYSTEM PROMPT'),
        source: { kind: 'system-prompt', reset: true, sections: [{ name: 'persona', order: 0, state: 'active', contentIndex: 0 }] },
      },
    }),
    event(3, 'request/header', { header: { config: { provider: 'p', model: 'm' }, tools: [] } }),
    event(4, 'user/message', {
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot' },
      content: textBlock('<system-reminder>\nLOG CONTEXT\n</system-reminder>'),
    }),
    event(5, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: textBlock('assistant1') } }),
    event(6, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('user2') }),
    event(7, 'assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: textBlock('assistant2') } }),
  ]
  const host = await startHost({ events })
  try {
    await host.recordLive({
      sections: [{ name: 'persona', order: 0, text: 'SENT SYSTEM PROMPT' }],
      contexts: [{ name: 'cwd', text: 'NEXT CONTEXT' }],
      variables: {},
    })
    const result = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'live' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    const json = result.json
    assert.equal(json.text.split('LOG CONTEXT').length - 1, 1, '日志里的运行时上下文只出现一次')
    assert.equal(json.text.includes('NEXT CONTEXT'), false, '下一轮装配的 contexts 不能冒充实发')
  } finally {
    await host.stop()
  }
})

test('收尾回复没有 usage 时不能退回更早一条 assistant 的旧用量', async () => {
  const events = [
    event(1, 'request/header', { header: { config: { provider: 'p', model: 'm' } } }),
    event(2, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: textBlock('one') }, usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }),
    event(3, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('again') }),
    // 这一轮收尾没有 usage：不能拿上面那条 assistant 的 11 冒充满意用量。
    event(4, 'assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: textBlock('two') } }),
    event(5, 'user/message', { role: 'user', source: { kind: 'user' }, content: textBlock('not sent yet') }),
  ]
  const host = await startHost({ events })
  try {
    await host.recordLive()
    const result = await host.call('/note-it/prompt/wire', { session: 's1', mode: 'live' })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    assert.equal(result.json.request.usage, null, '最后请求的 usage 缺失就留空')
    assert.equal(result.json.text.includes('not sent yet'), false)
  } finally {
    await host.stop()
  }
})
