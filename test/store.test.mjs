import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNote, emptyState, resolveMode, SCHEMA_VERSION } from '../lib/model.mjs'
import {
  ConflictError, CorruptError, acquireLock, loadState, mutateState, readSideFile, revisionOf, statePath, upgradeState, writeSideFile,
} from '../lib/store.mjs'
import {
  FILES, PathEscapeError, ProjectConflictError, containedPath, emptyConfig, inspectProject, isInside,
  preserveCorrupt, projectDir, projectFilePath, removeProject, validateConfig,
  writeProjectFile,
} from '../lib/project.mjs'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'plame-store-'))
}

test('a missing store loads as a fresh state with one mode', async () => {
  const dir = await tempDir()
  try {
    const loaded = await loadState(statePath(dir), { now: 42 })
    assert.equal(loaded.existed, false)
    assert.equal(loaded.state.modes.length, 1)
    assert.equal(loaded.state.modes[0].name, '初始模式')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a corrupt store is preserved instead of overwritten', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await writeFile(path, '{ not json', 'utf8')
    await assert.rejects(() => loadState(path, { now: 99 }), CorruptError)
    const names = await readdir(dir)
    assert.ok(names.some((name) => name.includes('corrupt-99')), names.join(','))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale revision is refused rather than overwriting another writer', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const first = await mutateState(path, (state) => { createNote(state, { title: 'A', body: 'a' }) })
    const staleRevision = first.revision
    await mutateState(path, (state) => { createNote(state, { title: 'B', body: 'b' }) })
    await assert.rejects(
      () => mutateState(path, (state) => { createNote(state, { title: 'C', body: 'c' }) }, { expectedRevision: staleRevision }),
      ConflictError,
    )
    const reloaded = await loadState(path)
    assert.equal(reloaded.state.notes.length, 2, '另一个写入者没有被丢掉')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent mutations serialize and all land', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await mutateState(path, () => {})
    const jobs = []
    for (let i = 0; i < 8; i += 1) {
      jobs.push(mutateState(path, (state) => { createNote(state, { title: 'n' + i, body: 'b' + i }) }))
    }
    await Promise.all(jobs)
    assert.equal((await loadState(path)).state.notes.length, 8)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a seeded first write keeps the ids the caller already published', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const primed = await loadState(path)
    const primedId = primed.state.modes[0].id
    await mutateState(path, () => {}, { seed: primed.state })
    assert.equal((await loadState(path)).state.modes[0].id, primedId)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the revision token changes with the content', () => {
  assert.equal(revisionOf('abc'), revisionOf('abc'))
  assert.notEqual(revisionOf('abc'), revisionOf('abd'))
})

test('side files tolerate absence and garbage', async () => {
  const dir = await tempDir()
  try {
    const path = join(dir, 'side.json')
    assert.equal(await readSideFile(path), null)
    await writeFile(path, 'not json', 'utf8')
    assert.equal(await readSideFile(path), null)
    await writeSideFile(path, { ok: true })
    assert.deepEqual(await readSideFile(path), { ok: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('isInside does not confuse a sibling directory for a child', () => {
  assert.equal(isInside('C:/work/project', 'C:/work/project/src/a.js'), true)
  assert.equal(isInside('C:/work/project', 'C:/work/project-two/a.js'), false)
})

test('a path escaping the workspace is refused', async () => {
  const root = await tempDir()
  try {
    await assert.rejects(() => containedPath(root, '../outside.txt'), PathEscapeError)
    assert.ok(isInside(root, await containedPath(root, join('.plame', 'config.json'))))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an absent project directory reports absent', async () => {
  const root = await tempDir()
  try {
    assert.equal((await inspectProject(root)).state, 'absent')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a complete project directory reports ok', async () => {
  const root = await tempDir()
  try {
    // v3 只剩 config.json；旧的 notes.json / index.json 不再参与校验。
    await writeProjectFile(root, FILES.config, emptyConfig())
    await writeFile(join(root, '.plame', 'notes.json'), '{legacy', 'utf8')
    await writeFile(join(root, '.plame', 'index.json'), '{legacy', 'utf8')
    const status = await inspectProject(root)
    assert.equal(status.state, 'ok', status.problems.join('|'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing file inside a project directory counts as damaged', async () => {
  const root = await tempDir()
  try {
    await mkdir(join(root, '.plame'), { recursive: true })
    // 只有空目录，没有 config.json。
    const status = await inspectProject(root)
    assert.equal(status.state, 'damaged')
    assert.ok(status.problems.some((line) => line.includes('缺少文件')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a wrong schema version is damaged, not silently ok', async () => {
  const root = await tempDir()
  try {
    await writeProjectFile(root, FILES.config, { ...emptyConfig(), schemaVersion: 99 })
    const status = await inspectProject(root)
    assert.equal(status.state, 'damaged')
    assert.ok(status.problems.some((line) => line.includes('schemaVersion')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a corrupt file keeps its original bytes on disk', async () => {
  const root = await tempDir()
  try {
    await mkdir(join(root, '.plame'), { recursive: true })
    await writeFile(join(root, '.plame', 'config.json'), '{broken', 'utf8')
    const status = await inspectProject(root)
    assert.equal(status.state, 'damaged')
    assert.equal(await readFile(join(root, '.plame', 'config.json'), 'utf8'), '{broken', '原件未被改写')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserveCorrupt keeps a copy and moves the bad file aside', async () => {
  const root = await tempDir()
  try {
    await mkdir(join(root, '.plame'), { recursive: true })
    await writeFile(join(root, '.plame', 'config.json'), '{broken', 'utf8')
    const backup = await preserveCorrupt(root, 'config.json', 12345)
    assert.ok(backup !== null)
    assert.equal(await readFile(join(root, '.plame', backup), 'utf8'), '{broken')
    await assert.rejects(() => readFile(join(root, '.plame', 'config.json'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a symlinked project directory is refused for both read and write', async () => {
  const root = await tempDir()
  const outside = await tempDir()
  try {
    await writeFile(join(outside, 'keep.txt'), 'keep', 'utf8')
    await symlink(outside, join(root, '.plame'), 'junction').catch(() => null)
    const listed = await readdir(root)
    if (!listed.includes('.plame')) return
    await assert.rejects(() => projectDir(root), PathEscapeError, '写路径也要拒绝符号链接')
    await assert.rejects(() => writeProjectFile(root, FILES.config, emptyConfig()), PathEscapeError)
    await assert.rejects(() => removeProject(root), PathEscapeError)
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep', '目标没有被删')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('a project write with a stale revision is refused', async () => {
  const root = await tempDir()
  try {
    const revision = await writeProjectFile(root, FILES.config, emptyConfig())
    await writeProjectFile(root, FILES.config, { ...emptyConfig(), skillsOverride: true })
    await assert.rejects(
      () => writeProjectFile(root, FILES.config, { ...emptyConfig(), boundModeId: 'x' }, { expectedRevision: revision }),
      ProjectConflictError,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a short-name path is recognised as the same directory on Windows', async () => {
  // Windows can name one directory two ways: C:\Users\ADMINI~1\Temp\X and
  // C:\Users\Administrator\Temp\X. A literal comparison calls the second a path escape,
  // which is what made the containment assertion fail on machines whose temp root comes
  // back in short form. The check must accept both spellings and still refuse real escapes.
  const dir = await tempDir()
  try {
    const { realpath } = await import('node:fs/promises')
    const { dirname, basename, join: j } = await import('node:path')
    assert.equal(isInside(dir, j(dir, '.plame', 'notes.json')), true)
    // A sibling that only shares a prefix is not inside.
    assert.equal(isInside(dir, j(dir + '-sibling', 'x')), false)
    // .. cannot climb out.
    assert.equal(isInside(dir, j(dir, '..', 'escape')), false)
    // The realpath of the directory itself is always inside it.
    assert.equal(isInside(await realpath(dir), j(dir, 'a')), true)
    void dirname
    void basename
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('project file paths stay inside the workspace', async () => {
  const root = await tempDir()
  try {
    assert.ok(isInside(root, await projectFilePath(root, 'notes.json')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('config validation flags wrong types', () => {
  const { problems } = validateConfig({ schemaVersion: 1, boundModeId: 5, skillsOverride: 'yes', skills: 'nope' })
  assert.ok(problems.length >= 3)
})

test('a bound mode that no longer exists falls back at resolution', () => {
  const state = emptyState({ now: 1 })
  assert.equal(resolveMode(state, 'gone').id, state.defaultModeId)
})

test('a future schema is refused instead of being silently downgraded on write', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await mkdir(dir, { recursive: true })
    const future = JSON.stringify({ ...emptyState({ now: 1 }), schemaVersion: SCHEMA_VERSION + 1 }, null, 2)
    await writeFile(path, future, 'utf8')
    await assert.rejects(() => loadState(path), /更新版本的插件/)
    await assert.rejects(() => upgradeState(path), /更新版本的插件/)
    assert.equal(await readFile(path, 'utf8'), future, '未来版本的文件必须一个字节都不动')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an explicit non-numeric schema version is refused, not treated as legacy', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await mkdir(dir, { recursive: true })
    const weird = JSON.stringify({ ...emptyState({ now: 1 }), schemaVersion: '4' }, null, 2)
    await writeFile(path, weird, 'utf8')
    await assert.rejects(() => loadState(path), /schemaVersion 非法/)
    await assert.rejects(() => upgradeState(path), /schemaVersion 非法/)
    assert.equal(await readFile(path, 'utf8'), weird, '非法版本的文件不能被改写')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a v2 store is backed up before the locked schema upgrade', async () => {
  const dir = await tempDir()
  try {
    const legacy = { ...emptyState({ now: 1 }), schemaVersion: 2, legacyField: 'must survive in the backup' }
    const path = statePath(dir)
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(legacy, null, 2), 'utf8')

    const loaded = await upgradeState(path, { now: 12345 })
    assert.equal(loaded.upgradedFrom, 2)
    assert.equal(loaded.state.schemaVersion, SCHEMA_VERSION)
    assert.equal(loaded.state.legacyField, undefined, '归一化后的状态不再带未知字段')
    assert.equal(loaded.revision, revisionOf(await readFile(path, 'utf8')), 'revision 必须对应升级后的文件')

    const backup = await readFile(loaded.backupPath, 'utf8')
    assert.match(loaded.backupPath, /\.v2\.backup-12345$/)
    assert.match(backup, /must survive in the backup/, '备份保留原始字节')
    assert.equal(JSON.parse(backup).schemaVersion, 2)

    const again = await upgradeState(path, { now: 22222 })
    assert.equal(again.upgradedFrom, undefined, '已经是当前 schema，不再重复备份')
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.backup-')), ['memories.json.v2.backup-12345'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('a v3 store is backed up before migrating session targets to the workspace', async () => {
  const dir = await tempDir()
  try {
    const legacy = {
      ...emptyState({ now: 1 }),
      schemaVersion: 3,
      workspaces: {
        'C:/w': {
          projectEnabled: true,
          github: { repo: 'acme/widgets' },
          targets: {
            old: { repo: 'acme/widgets', numbers: [1], updatedAt: 10 },
            latest: { repo: 'acme/widgets', numbers: [2], updatedAt: 20 },
          },
        },
      },
    }
    const path = statePath(dir)
    await mkdir(dir, { recursive: true })
    await writeFile(path, JSON.stringify(legacy, null, 2), 'utf8')

    const loaded = await upgradeState(path, { now: 12345 })
    assert.equal(loaded.upgradedFrom, 3)
    assert.equal(loaded.state.schemaVersion, SCHEMA_VERSION)
    assert.deepEqual(loaded.state.workspaces['C:/w'].target, {
      repo: 'acme/widgets', numbers: [2], updatedAt: 20,
    })
    assert.match(loaded.backupPath, /\.v3\.backup-12345$/)
    const backup = await readFile(loaded.backupPath, 'utf8')
    assert.equal(JSON.parse(backup).schemaVersion, 3)
    assert.ok(backup.includes('"old"'), '备份保留会话字典原文')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('a lock left behind is not reclaimed automatically', async () => {
  const dir = await tempDir()
  const lock = join(dir, 'memories.json.lock')
  try {
    await writeFile(lock, 'dead-holder', 'utf8')
    await assert.rejects(
      () => acquireLock(lock, { timeoutMs: 80, staleMs: 1 }),
      /memory store is locked/,
    )
    assert.equal(await readFile(lock, 'utf8'), 'dead-holder', '回收窗口不原子，必须让调用方失败并保留原锁')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a lock holder only releases the lock it still owns', async () => {
  const dir = await tempDir()
  const lock = join(dir, 'memories.json.lock')
  try {
    const release = await acquireLock(lock, { timeoutMs: 100, staleMs: 60000 })
    await writeFile(lock, 'someone-else', 'utf8')
    await release()
    assert.equal(await readFile(lock, 'utf8'), 'someone-else', '不能删掉别人的锁')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
