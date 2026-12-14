/**
 * 写回磁盘：安全边界与并发检查。
 *
 * 只测纯逻辑 + 真实临时目录，不碰用户实际的 AGENTS.md。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 这个文件会写指令文件：先把两个 home 指到临时目录，再导入业务模块。
// 宿主的候选清单里永远包含 $DSH_HOME/AGENTS.md 与 $DSH_AGENTS_HOME/AGENTS.md，
// 不隔离就会写到用户真实的 ~/.dsh / ~/.agents。
const savedHome = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }
const sandboxHome = await mkdtemp(join(tmpdir(), 'pm-write-home-'))
process.env.DSH_HOME = join(sandboxHome, 'dsh')
process.env.DSH_AGENTS_HOME = join(sandboxHome, 'agents')
await mkdir(process.env.DSH_HOME, { recursive: true })
await mkdir(process.env.DSH_AGENTS_HOME, { recursive: true })

test.after(async () => {
  if (savedHome.dsh === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome.dsh
  if (savedHome.agents === undefined) delete process.env.DSH_AGENTS_HOME
  else process.env.DSH_AGENTS_HOME = savedHome.agents
  await rm(sandboxHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

// 动态导入：静态 import 会被提升到 env 赋值之前，隔离就白做了。
const { applyWrite, anchorOfNote, checkTarget, writeInstructionEdit } = await import('../lib/instruction-write.mjs')
const { listInstructionFiles } = await import('../lib/machine.mjs')
const { pathKey } = await import('../lib/sources.mjs')

async function box() {
  const dir = await mkdtemp(join(tmpdir(), 'pm-write-'))
  // 一个最小项目：.git 让 findProjectRoot 认这里是项目根。
  await mkdir(join(dir, '.git'), { recursive: true })
  return dir
}

function candidateOf(listing, path) {
  return listing.files.find((file) => pathKey(file.path) === pathKey(path)) ?? null
}

test('写回只接受本工作区候选清单里的路径', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    await writeFile(agents, '# 规则\n\n原文\n', 'utf8')
    const listing = await listInstructionFiles(dir)
    await assert.rejects(
      checkTarget({ workspace: dir, path: join(dir, 'evil.md'), candidates: listing.files, projectRoot: listing.projectRoot }),
      (error) => error.status === 403,
    )
    const ok = await checkTarget({ workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot })
    assert.equal(pathKey(ok.path), pathKey(agents))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('符号链接的 AGENTS.md 被拒绝写入', async () => {
  const dir = await box()
  try {
    const outside = await mkdtemp(join(tmpdir(), 'pm-write-out-'))
    try {
      const secret = join(outside, 'secret.md')
      await writeFile(secret, '# 秘密\n', 'utf8')
      const link = join(dir, 'AGENTS.md')
      try {
        await symlink(secret, link, 'file')
      } catch {
        return // 没有创建符号链接的权限时跳过这一条（Windows 未开开发者模式）
      }
      const listing = await listInstructionFiles(dir)
      // 候选清单本身也会跳过符号链接；这里直接构造一个候选来验证 checkTarget 的第二道防线。
      const fake = { ...listing, files: [...listing.files, { path: link, exists: true }] }
      await assert.rejects(
        checkTarget({ workspace: dir, path: link, candidates: fake.files, projectRoot: fake.projectRoot }),
        (error) => error.status === 403,
      )
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('外部改过文件时写回报冲突，不覆盖别人的改动', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    await writeFile(agents, '# 规则\n\n原文\n', 'utf8')
    const listing = await listInstructionFiles(dir)
    const candidates = listing.files
    const before = (await readFile(agents, 'utf8'))
    // 模拟「面板读到之后，外部编辑器又改了一次」。
    await writeFile(agents, before + '\n# 外部新增\n\n别人的改动\n', 'utf8')
    await assert.rejects(
      writeInstructionEdit({
        workspace: dir, path: agents, candidates, projectRoot: listing.projectRoot,
        action: 'replace',
        note: { original: '# 规则\n\n原文\n', meta: { index: 0 }, title: '规则' },
        body: '# 规则\n\n新正文\n',
        expectedRevision: 'deadbeef',
      }),
      (error) => error.code === 'conflict',
    )
    const after = await readFile(agents, 'utf8')
    assert.ok(after.includes('别人的改动'), '外部改动没有被覆盖')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('改写一节保留 BOM、CRLF 与其它字节', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    const original = '\uFEFF# 一\r\n\r\n甲。\r\n\r\n# 二\r\n\r\n乙。\r\n'
    await writeFile(agents, original, 'utf8')
    const listing = await listInstructionFiles(dir)
    const saved = await writeInstructionEdit({
      workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot,
      action: 'replace',
      note: { original: '# 一\n\n甲。\n', meta: { index: 0 }, title: '一' },
      body: '# 一\n\n甲改。\n',
    })
    assert.equal(saved.changed, true)
    const text = await readFile(agents, 'utf8')
    assert.equal(text[0], '\uFEFF', 'BOM 还在')
    assert.equal(text.includes('\r\n'), true, 'CRLF 还在')
    assert.equal(/[^\r]\n/.test(text.replace(/\r\n/g, '')), false, '没有产生裸 LF')
    assert.ok(text.includes('甲改。'))
    assert.ok(text.includes('乙。'), '另一节逐字节保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('新建一节真的写进文件，且能按新正文定位', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    await writeFile(agents, '# 一\n\n甲。\n', 'utf8')
    const listing = await listInstructionFiles(dir)
    const saved = await writeInstructionEdit({
      workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot,
      action: 'create', body: '# 二\n\n乙。\n', at: 'end',
    })
    assert.equal(saved.changed, true)
    const text = await readFile(agents, 'utf8')
    assert.ok(text.includes('# 二'))
    assert.ok(text.includes('甲。'), '原有内容保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('删除一节后相邻空行不超过两行，其余字节不变', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    await writeFile(agents, '# 一\n\n甲。\n\n# 二\n\n乙。\n\n# 三\n\n丙。\n', 'utf8')
    const listing = await listInstructionFiles(dir)
    await writeInstructionEdit({
      workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot,
      action: 'remove',
      note: { original: '# 二\n\n乙。\n', meta: { index: 1 }, title: '二' },
    })
    const text = await readFile(agents, 'utf8')
    assert.equal(text.includes('乙。'), false)
    assert.ok(text.includes('甲。') && text.includes('丙。'))
    assert.equal(/\n{4,}/.test(text), false, '相邻空行不超过两行')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('applyWrite 是纯函数：锚点对不上就原样返回', () => {
  const text = '# 一\n\n甲。\n'
  const out = applyWrite({ action: 'replace', text, note: { original: '# 不存在\n\n无。\n', meta: { index: 9 }, title: '无' }, body: 'x' })
  assert.equal(out.changed, false)
  assert.equal(out.text, text)
})

test('anchorOfNote 用原文而不是改写后的正文定位', () => {
  const note = { original: '# 原文\n', body: '# 改写\n', meta: { index: 2 }, title: '标题' }
  assert.deepEqual(anchorOfNote(note), { original: '# 原文\n', index: 2, title: '标题' })
  const tomb = { original: '# 原文\n', gravestoneText: '# 墓碑\n', deleted: true, meta: { index: 0 }, title: '' }
  assert.equal(anchorOfNote(tomb).original, '# 墓碑\n')
})
