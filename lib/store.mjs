/**
 * Durable store for the global memory library.
 *
 * The file is ordinary JSON with a schema version, written through a temporary
 * file and a rename so a crash mid-write cannot leave half a document. Two
 * writers are serialized by a lock file, and every write re-reads the file first
 * so an edit made elsewhere (another window, an external editor) is detected and
 * reported instead of being overwritten.
 *
 * @module dsh-note-it/store
 */

import { mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { SCHEMA_VERSION, emptyState, normalizeState } from './model.mjs'

/**
 * Error raised when the in-memory state is older than the file on disk.
 *
 * It carries the loaded state so the caller can show a conflict instead of
 * losing the other writer's work, and the revision so the panel can retry.
 */
export class ConflictError extends Error {
  constructor(message, { expectedRevision, actualRevision, current }) {
    super(message)
    this.name = 'ConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
    this.current = current
  }
}

/**
 * Error raised when the file exists but cannot be understood.
 *
 * A corrupt file is never silently replaced: the raw bytes are preserved beside
 * it so the user can recover anything the repair pass dropped.
 */
export class CorruptError extends Error {
  constructor(message, { path, preservedTo, raw }) {
    super(message)
    this.name = 'CorruptError'
    this.path = path
    this.preservedTo = preservedTo
    this.raw = raw
  }
}

/**
 * Ensure a directory exists.
 *
 * @param {string} path - directory path.
 * @returns {Promise<void>}
 */
async function ensureDir(path) {
  await mkdir(path, { recursive: true })
}

/**
 * Write a file atomically: temp file in the same directory, then rename.
 *
 * The rename is the commit point, so a reader never observes a partial document
 * even if the process dies mid-write. The temp name carries the pid so two
 * writers cannot collide on it.
 *
 * @param {string} path - destination.
 * @param {string} text - content.
 * @returns {Promise<void>}
 */
export async function writeAtomic(path, text) {
  await ensureDir(dirname(path))
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, text, 'utf8')
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

/**
 * Read a file, returning null when it does not exist.
 *
 * @param {string} path - file path.
 * @returns {Promise<string|null>} the content or null.
 */
async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * 文件的「指纹」：inode、大小、修改时间、状态变更时间。
 *
 * 判断「磁盘上还是不是缓存读的那一份」用不着把文件再读一遍。原子写是先写临时
 * 文件再改名，替换之后 inode 就变了；原地编辑则 mtime / ctime 必变。四样任一
 * 不同就是另一份文件。文件不存在时返回 null。
 *
 * @param {string} path - 文件路径。
 * @returns {Promise<string|null>} 指纹；文件不存在时为 null。
 */
export async function fileStamp(path) {
  try {
    const info = await stat(path, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * 读取并校验 schemaVersion。
 *
 * 缺省视为 0（无版本的旧档）；显式写了一个字符串、负数或小数时不能
 * 当成旧档去迁移——那会把「未来格式」或损坏文件降级改写。只接受非负整数。
 *
 * @param {object} parsed - 解析后的 JSON。
 * @returns {number} schema 版本。
 */
function schemaVersionOf(parsed) {
  const raw = parsed?.schemaVersion
  if (raw === undefined) return 0
  if (!Number.isInteger(raw) || raw < 0) {
    throw new Error('便签存储的 schemaVersion 非法（' + JSON.stringify(raw) + '），当前文件未被修改')
  }
  return raw
}

/**
 * 同一个文件句柄读出正文与指纹。
 *
 * 先 readFile 再 stat(path) 会在两次调用之间被替换文件：旧正文配上新指纹，
 * 缓存就会把旧配置当成最新状态一直用下去。这里 stat 与 read 都走同一个
 * 打开的文件，指纹和正文必然来自同一份 inode。
 *
 * @param {string} path - 文件路径。
 * @returns {Promise<{ text: string, stamp: string }|null>} 文件不存在时 null。
 */
async function readWithStamp(path) {
  let handle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
  try {
    const info = await handle.stat({ bigint: true })
    const text = await handle.readFile('utf8')
    return { text, stamp: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Load and normalize the state file.
 *
 * A missing file yields a fresh state with the initial mode already created. A
 * file that is not valid JSON is preserved under a timestamped name and reported,
 * because the alternative - starting over on top of it - is how user data dies.
 *
 * @param {string} path - state file path.
 * @param {object} [options]
 * @param {number} [options.now] - timestamp for a fresh state.
 * @returns {Promise<{ state: object, revision: string, repairs: string[], existed: boolean, stamp: string|null }>}
 */
export async function loadState(path, { now = Date.now() } = {}) {
  const file = await readWithStamp(path)
  if (file === null) {
    return { state: emptyState({ now }), revision: '', repairs: [], existed: false, stamp: null }
  }
  const text = file.text
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    const preservedTo = `${path}.corrupt-${now}`
    await writeAtomic(preservedTo, text)
    throw new CorruptError('memory store is not valid JSON', { path, preservedTo, raw: text })
  }
  const version = schemaVersionOf(parsed)
  if (version > SCHEMA_VERSION) {
    // 未来版本的字段我们看不懂，归一化再写回就会把新字段静默删掉。
    // 宁可整库只读失败，也不能用旧插件覆盖新插件写下的存档。
    throw new Error('便签存储来自更新版本的插件（schema v' + version + '），请升级插件后再写入；当前文件未被修改')
  }
  const { state, repairs } = normalizeState(parsed, { now })
  // 指纹与正文来自同一个文件句柄：不会出现旧正文配新指纹的缓存。
  return { state, sourceVersion: version, revision: revisionOf(text), repairs, existed: true, stamp: file.stamp }
}

/**
 * 在锁内把旧 schema 升级到当前版本。
 *
 * 升级前把原文另存一份 `memories.json.v<旧版本>.backup-<时间戳>`：归一化会丢掉它不认识
 * 的字段，没有备份就等于把用户的旧数据静默改写。升级写盘成功后，返回的 revision
 * 与指纹都对应新文件，调用方可以直接拿这份缓存继续写，不会先撞一次冲突。
 *
 * @param {string} path - state file path.
 * @param {object} [options]
 * @param {number} [options.now] - timestamp for fresh state / backup name.
 * @returns {Promise<object>} same shape as {@link loadState} plus upgrade metadata.
 */
export async function upgradeState(path, { now = Date.now() } = {}) {
  await ensureDir(dirname(path))
  const lockPath = `${path}.lock`
  const release = await acquireLock(lockPath)
  try {
    const file = await readWithStamp(path)
    if (file === null) {
      return { state: emptyState({ now }), revision: '', repairs: [], existed: false, stamp: null }
    }
    const text = file.text
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      const preservedTo = `${path}.corrupt-${now}`
      await writeAtomic(preservedTo, text)
      throw new CorruptError('memory store is not valid JSON', { path, preservedTo, raw: text })
    }
    const from = schemaVersionOf(parsed)
    if (from > SCHEMA_VERSION) {
      throw new Error('便签存储来自更新版本的插件（schema v' + from + '），请升级插件后再写入；当前文件未被修改')
    }
    const { state, repairs } = normalizeState(parsed, { now })
    if (from === SCHEMA_VERSION) {
      return { state, sourceVersion: from, revision: revisionOf(text), repairs, existed: true, stamp: file.stamp }
    }
    const backupPath = `${path}.v${from || 1}.backup-${now}`
    await writeAtomic(backupPath, text)
    const upgraded = serializeState(state)
    await writeAtomic(path, upgraded)
    return {
      state,
      revision: revisionOf(upgraded),
      repairs,
      existed: true,
      stamp: await fileStamp(path),
      upgradedFrom: from,
      backupPath,
    }
  } finally {
    await release()
  }
}

/**
 * Derive a cheap change token from file content.
 *
 * A full content hash is unnecessary: the guard only has to notice that the file
 * changed between read and write, and equality of a short digest has the same
 * practical effect at a fraction of the cost on every save.
 *
 * @param {string} text - file content.
 * @returns {string} revision tag.
 */
/**
 * 把状态序列化成「落盘用的那一种」文本。
 *
 * 版本号必须由同一份序列化产生：如果写盘用 pretty+换行、比较时用紧凑 JSON，
 * 同一个状态就会算出两个不同版本，于是每次带版本的写入都被判成冲突。
 *
 * @param {object} state - 状态。
 * @returns {string} 与 {@link writeAtomic} 落盘内容完全一致的文本。
 */
export function serializeState(state) {
  return `${JSON.stringify(state, null, 2)}\n`
}

export function revisionOf(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

/**
 * Serialize one mutation of the state file.
 *
 * Everything happens inside a lock file so two concurrent panel actions cannot
 * interleave read-modify-write. The mutation receives the freshly loaded state
 * and its return value is passed back to the caller, which is how a note create
 * can hand the new record straight to the UI.
 *
 * @param {string} path - state file path.
 * @param {(state: object) => unknown} mutate - mutate in place, return a result.
 * @param {object} [options]
 * @param {string} [options.expectedRevision] - guard against a stale panel.
 * @param {object} [options.seed] - state to adopt when no file exists yet.
 * @param {number} [options.now] - timestamp.
 * @returns {Promise<{ result: unknown, state: object, revision: string, stamp: string|null }>}
 */
export async function mutateState(path, mutate, { expectedRevision, seed, now = Date.now() } = {}) {
  await ensureDir(dirname(path))
  const lockPath = `${path}.lock`
  const release = await acquireLock(lockPath)
  try {
    const loaded = await loadState(path, { now })
    // A caller that already holds a state (the plugin primes one at startup) hands
    // it in as `seed`. Without this, the first write would build a second state and
    // every id the caller had already published would stop existing.
    if (!loaded.existed && seed !== undefined) {
      loaded.state = seed
      loaded.revision = ''
    }
    if (expectedRevision !== undefined && loaded.existed && loaded.revision !== expectedRevision) {
      throw new ConflictError('memory store changed since it was read', {
        expectedRevision,
        actualRevision: loaded.revision,
        current: loaded.state,
      })
    }
    const result = mutate(loaded.state)
    const text = serializeState(loaded.state)
    await writeAtomic(path, text)
    // 指纹在锁内取：锁外此刻再有写入，拿到的就是别人的指纹，缓存会被当成新鲜的。
    return { result, state: loaded.state, revision: revisionOf(text), stamp: await fileStamp(path) }
  } finally {
    await release()
  }
}

/**
 * Take an exclusive lock, waiting briefly for a competing writer.
 *
 * A lock left behind by a dead process blocks writes instead of being reclaimed:
 * the filesystem offers no atomic compare-and-delete, and a racy reclaim can
 * delete a successor's fresh lock. The caller gets a clear error and the lock
 * file stays untouched for a human to inspect/remove.
 *
 * @param {string} lockPath - lock file path.
 * @param {object} [options]
 * @param {number} [options.timeoutMs] - total wait before giving up.
 * @param {number} [options.staleMs] - heartbeat interval hint; no automatic reclaim.
 * @returns {Promise<() => Promise<void>>} the release function.
 */
export async function acquireLock(lockPath, { timeoutMs = 2000, staleMs = 60000 } = {}) {
  const started = Date.now()
  const token = String(process.pid) + ':' + Math.random().toString(36).slice(2, 10)
  for (;;) {
    try {
      await writeFile(lockPath, token, { flag: 'wx' })
      // 续租：读改写都在锁内完成，正常只需几十毫秒。持锁期间定期刷新
      // mtime，仅用于诊断/观察；不再根据 mtime 自动回收锁。
      const beatMs = Math.max(1000, Math.min(5000, Math.floor(staleMs / 3)))
      const beat = setInterval(() => {
        void utimes(lockPath, new Date(), new Date()).catch(() => {})
      }, beatMs)
      if (typeof beat.unref === 'function') beat.unref()
      return async () => {
        clearInterval(beat)
        // 只释放自己拿到的锁：锁被别的进程接管后，原来的持有者不能
        // 在 finally 里把别人的新锁删掉。
        let holder = ''
        try { holder = await readFile(lockPath, 'utf8') } catch { return }
        if (holder !== token) return
        await rm(lockPath, { force: true })
      }
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
      // 不做自动 stale 回收：文件系统没有原子的 compare-and-delete，两个
      // 回收者可能先后读到旧 token、再由后到者删掉先到者刚建的新锁，最后
      // 两个写者同时进入临界区。锁只在一次 JSON 读改写期间持有，正常情况下
      // 几十毫秒就会释放；持续存在基本意味着持有进程已经崩溃。
      if (Date.now() - started > timeoutMs) {
        throw new Error(`memory store is locked: ${lockPath}（如确认没有其他实例在写，可手动删除该锁文件后重试）`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}

/**
 * Store a small side file such as the delivery ledger.
 *
 * @param {string} path - file path.
 * @param {unknown} value - JSON-serializable value.
 * @returns {Promise<void>}
 */
export async function writeSideFile(path, value) {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Read a side file, tolerating absence and corruption.
 *
 * The ledger and the generation queue are conveniences: losing one must never
 * stop the plugin from loading, so a bad file reads as empty rather than throwing.
 *
 * @param {string} path - file path.
 * @returns {Promise<unknown>} parsed value, or null.
 */
export async function readSideFile(path) {
  const text = await readIfExists(path)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Path of the state file inside a data directory.
 *
 * @param {string} dataDir - the plugin's data directory.
 * @returns {string} the state file path.
 */
export function statePath(dataDir) {
  return join(dataDir, 'memories.json')
}
