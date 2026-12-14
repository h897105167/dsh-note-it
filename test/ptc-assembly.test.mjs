/**
 * native ⇄ PTC 切换与大声明回归。
 *
 * 两条真实故障：
 * 1. 预演没传 ToolStep，PTC 的 tools:ptc-only / tools:sdk 两段是空的，面板把
 *    「这一轮没有工具说明」当成事实显示。
 * 2. 切完模式后两秒内命中旧缓存，面板继续显示上一套工具与旧 SDK 声明。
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

async function startHost({ assemble }) {
  const home = await mkdtemp(join(tmpdir(), 'pm-ptc-'))
  const workspace = await mkdtemp(join(tmpdir(), 'pm-ptc-ws-'))
  const routes = new Map()
  const listeners = new Map()
  const disposers = new Set()
  const own = (dispose) => {
    if (typeof dispose !== 'function') return () => {}
    const release = () => { if (disposers.delete(release)) return dispose() }
    disposers.add(release)
    return release
  }
  const tools = []
  const agent = {
    session: { id: 's1', meta: { cwd: workspace }, snapshotEvents: () => [] },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
    ctx: null,
  }
  const services = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { list: () => [agent], get: (id) => (id === 's1' ? agent : undefined) },
    tools: { register(def) { tools.push(def); return () => {} }, restrict() { return () => {} }, getAll: () => tools.slice() },
    systemPrompt: { assemble },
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
  const dataDir = join(home, 'plastic-memories')
  const stop = async () => {
    if (!liveHosts.delete(stop)) return
    for (const release of [...disposers].reverse()) await release()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  liveHosts.add(stop)
  await spec.apply(ctx, { dataDir, autoGenerate: false, persistLedger: false })
  const call = (path, body) => new Promise((resolve) => {
    const chunks = [Buffer.from(JSON.stringify(body))]
    const req = { method: 'POST', url: path, [Symbol.asyncIterator]: () => chunks[Symbol.iterator]() }
    const res = { statusCode: 200, setHeader() {}, end(text) { resolve({ status: res.statusCode, json: JSON.parse(text) }) } }
    routes.get(path).handler(req, res).catch((error) => resolve({ status: 500, json: { error: error.message } }))
  })
  return { tools, agent, call, stop }
}

test('PTC 模式下预演渲染出 tools:sdk，native 模式下同一段为空', async () => {
  // 与宿主 dsh-tool-registry-ptc 的行为一致：只有声明了 run_code 的步骤才渲染 SDK 段。
  const assemble = async (context) => {
    const declarations = context.toolStep === undefined ? [] : context.toolStep.declarations
    const ptc = declarations.some((entry) => entry.name === 'run_code')
    return {
      sections: [
        { name: 'tools:ptc-only', order: 800, text: ptc ? 'run_code is the only tool' : '' },
        { name: 'tools:sdk', order: 5000, text: ptc ? 'declare const tools: { /* 大声明 */ }' : '' },
        { name: 'deployment:persona', order: 0, text: '你是助手。' },
      ],
      contexts: [],
      variables: {},
    }
  }
  const host = await startHost({ assemble })
  try {
    // native：只有 bash
    host.tools.push({ name: 'bash', description: 'x', parameters: {}, execute: async () => ({}) })
    const native = await host.call('/note-it/prompt', { session: 's1' })
    assert.equal(native.status, 200, JSON.stringify(native.json))
    const nativeSdk = native.json.sections.find((section) => section.name === 'tools:sdk')
    assert.equal(nativeSdk === undefined || nativeSdk.preview === '', true, 'native 下 SDK 段是空的')
    // 切到 PTC：工具表换成 run_code
    host.tools.length = 0
    host.tools.push({ name: 'run_code', description: 'y', parameters: {}, execute: async () => ({}) })
    const ptc = await host.call('/note-it/prompt', { session: 's1', revision: 'r2' })
    assert.equal(ptc.status, 200, JSON.stringify(ptc.json))
    const sdk = ptc.json.sections.find((section) => section.name === 'tools:sdk')
    assert.ok(sdk !== undefined && sdk.preview !== '', 'PTC 下 SDK 段必须有内容')
    assert.ok(sdk.bytes > 0)
  } finally {
    await host.stop()
  }
})

test('切换工具表后不会被两秒缓存钉在旧声明上', async () => {
  const assemble = async (context) => {
    const names = (context.toolStep === undefined ? [] : context.toolStep.declarations).map((entry) => entry.name).join(',')
    return { sections: [{ name: 'tools:sdk', order: 5000, text: names }], contexts: [], variables: {} }
  }
  const host = await startHost({ assemble })
  try {
    host.tools.push({ name: 'bash', description: 'x', parameters: {}, execute: async () => ({}) })
    const first = await host.call('/note-it/prompt', { session: 's1' })
    assert.ok(first.json.sections[0].preview.includes('bash'))
    // 同一个 revision、同一个会话，只换工具表：指纹必须跟着变。
    host.tools.length = 0
    host.tools.push({ name: 'run_code', description: 'y', parameters: {}, execute: async () => ({}) })
    const second = await host.call('/note-it/prompt', { session: 's1' })
    assert.ok(second.json.sections[0].preview.includes('run_code'), '不能被旧缓存钉住')
    assert.equal(second.json.sections[0].preview.includes('bash'), false)
  } finally {
    await host.stop()
  }
})
