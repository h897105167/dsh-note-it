/**
 * 开关 / 重置 / 白名单 / 大文件：写回磁盘的可逆与安全边界。
 *
 * 全部在临时目录里跑；DSH_HOME 与 DSH_AGENTS_HOME 在导入业务模块之前就指到临时
 * 目录，绝不碰用户真实的 ~/.dsh / ~/.agents。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// ── 隔离 home（必须在导入插件之前）──────────────────────────────────────────
const savedHome = { dsh: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }
const sandboxHome = await mkdtemp(join(tmpdir(), 'pm-state-home-'))
process.env.DSH_HOME = join(sandboxHome, 'dsh')
process.env.DSH_AGENTS_HOME = join(sandboxHome, 'agents')
await mkdir(process.env.DSH_HOME, { recursive: true })
await mkdir(process.env.DSH_AGENTS_HOME, { recursive: true })

const { writeInstructionEdit, checkTarget, applyWrite } = await import('../lib/instruction-write.mjs')
const { listInstructionFiles, MAX_INSTRUCTION_BYTES } = await import('../lib/machine.mjs')
const { pathKey } = await import('../lib/sources.mjs')

test.after(async () => {
  if (savedHome.dsh === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome.dsh
  if (savedHome.agents === undefined) delete process.env.DSH_AGENTS_HOME
  else process.env.DSH_AGENTS_HOME = savedHome.agents
  await rm(sandboxHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function box() {
  const dir = await mkdtemp(join(tmpdir(), 'pm-state-'))
  await mkdir(join(dir, '.git'), { recursive: true })
  return dir
}

const BOM = '\uFEFF'
// 真实卡片形状：标题行与它下面的第一段是同一张卡，所以「Second」这样的
// 独立段落卡才是 index 1。
const TEXT = BOM + '# A\r\n\r\nFirst\r\n\r\nSecond\r\n\r\n# B\r\n\r\nOther\r\n'
/**
 * [Second] 这张独立段落卡：标题 A 与 First 同卡（index 0），Second 是 index 1。
 * 用它测「关闭 / 重开 / 重置」最容易看出有没有动到旁边的卡。
 */
const SECOND = { original: 'Second', body: 'Second\r\n\r\n', meta: { index: 1 }, title: 'Second' }

test('关闭把段落移出文件并原样暂存，重开按原位放回', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    await writeFile(agents, TEXT, 'utf8')
    const listing = await listInstructionFiles(dir)
    const base = { workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot }
    // disable 现在要求「序号处的卡正文 == 便签正文」，否则拒绝（避免删错卡）。
    const note = SECOND
    const off = await writeInstructionEdit({ ...base, action: 'disable', note })
    assert.equal(off.changed, true)
    assert.equal(off.stash.length, 1, '原样字节进了暂存')
    const offText = await readFile(agents, 'utf8')
    assert.equal(offText.includes('Second'), false, '关闭后文件里不再有这段正文')
    assert.ok(offText.includes('# A') && offText.includes('First'), '标题卡与首段保留')
    assert.ok(offText.includes('# B') && offText.includes('Other'))
    // 绝不把禁用正文以注释塞进文件。
    assert.equal(offText.includes('<!--'), false, '不写注释墓碑')
    const on = await writeInstructionEdit({ ...base, action: 'enable', note: { ...note, meta: { index: 1, stash: off.stash } } })
    assert.equal(on.changed, true)
    const onText = await readFile(agents, 'utf8')
    assert.equal(onText, TEXT, '重开后与关掉之前逐字节相同')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('重置把改前原文写回磁盘', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    await writeFile(agents, TEXT, 'utf8')
    const listing = await listInstructionFiles(dir)
    const base = { workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot }
    const note = SECOND
    await writeInstructionEdit({ ...base, action: 'replace', note, body: 'Changed' })
    assert.ok((await readFile(agents, 'utf8')).includes('Changed'))
    // 重置必须按「第几张卡」定位：原文已经不在文件里了，按内容找不到目标。
    const back = await writeInstructionEdit({ ...base, action: 'replace', note: { ...note, meta: { index: 1, byIndex: true } }, body: note.body })
    assert.equal(back.changed, true)
    assert.equal(await readFile(agents, 'utf8'), TEXT, '重置后回到改前原文')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('超过 1 MiB 被截断的文件拒绝写入', async () => {
  const dir = await box()
  try {
    const agents = join(dir, 'AGENTS.md')
    // 造一个超过上限的文件：后面填满内容，截断的部分绝不能因为一次编辑而丢失。
    await writeFile(agents, '# A\n\n' + 'x'.repeat(MAX_INSTRUCTION_BYTES + 1024), 'utf8')
    const listing = await listInstructionFiles(dir)
    const before = (await stat(agents)).size
    await assert.rejects(
      writeInstructionEdit({
        workspace: dir, path: agents, candidates: listing.files, projectRoot: listing.projectRoot,
        action: 'replace', note: { original: '# A', meta: { index: 0 }, title: 'A' }, body: '# A2',
      }),
      (error) => error.code === 'too-large' && error.status === 413,
    )
    assert.equal((await stat(agents)).size, before, '文件一个字节都没动')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('子目录里真实存在的 AGENTS.md 可以写（不再被二次校验拒绝 500）', async () => {
  const dir = await box()
  try {
    const sub = join(dir, 'packages', 'app')
    await mkdir(sub, { recursive: true })
    const agents = join(sub, 'AGENTS.md')
    await writeFile(agents, '# 子目录\n\n规则。\n', 'utf8')
    // 工作目录就在子目录里：这是宿主真实会读的候选。
    const listing = await listInstructionFiles(sub)
    const hit = listing.files.find((file) => pathKey(file.path) === pathKey(agents))
    assert.ok(hit !== undefined, '子目录 AGENTS.md 出现在候选里')
    const saved = await writeInstructionEdit({
      workspace: sub, path: agents, candidates: listing.files, projectRoot: listing.projectRoot,
      action: 'replace', note: { original: '# 子目录\n\n规则。\n', meta: { index: 0 }, title: '子目录' }, body: '# 子目录\n\n改过。\n',
    })
    assert.equal(saved.changed, true)
    assert.ok((await readFile(agents, 'utf8')).includes('改过。'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('指向项目外的符号链接仍被拒绝', async () => {
  const dir = await box()
  const outside = await mkdtemp(join(tmpdir(), 'pm-state-out-'))
  try {
    const secret = join(outside, 'secret.md')
    await writeFile(secret, '# 秘密\n', 'utf8')
    const link = join(dir, 'AGENTS.md')
    try {
      await symlink(secret, link, 'file')
    } catch {
      return // 没有创建符号链接的权限时跳过
    }
    const listing = await listInstructionFiles(dir)
    const fake = [...listing.files, { path: link, exists: true }]
    await assert.rejects(
      checkTarget({ workspace: dir, path: link, candidates: fake, projectRoot: listing.projectRoot }),
      (error) => error.status === 403,
    )
    assert.equal(await readFile(secret, 'utf8'), '# 秘密\n', '目标文件没被动过')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('applyWrite 的 disable/enable 也走暂存，不写注释墓碑', () => {
  const note = { original: 'First', meta: { index: 1 }, title: 'First' }
  const off = applyWrite({ action: 'disable', text: TEXT, note })
  assert.equal(off.changed, true)
  assert.equal(off.text.includes('<!--'), false)
  assert.equal(off.text.includes('First'), false)
  const on = applyWrite({ action: 'enable', text: off.text, note: { ...note, meta: { index: 1, stash: off.stash } } })
  assert.equal(on.text, TEXT)
})
