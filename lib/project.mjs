/**
 * 工作区内的项目设置：根目录 `.plame/`。
 *
 * v3 起这里只剩「每项目技能覆盖」所需的一份配置。约束 / 目标便签、代码索引与
 * 轮末复盘都已移除；旧的 `notes.json`、`index.json` 不再读取，也不会被删除，
 * 继续留在磁盘上供用户自行取回。
 *
 * 写入仍然带版本校验与文件锁；损坏永不静默归一化，读不出来就如实报 damaged。
 *
 * @module dsh-note-it/project
 */

import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { acquireLock, revisionOf, writeAtomic } from './store.mjs'

/** 工作区根目录下必须叫这个名字。 */
export const PROJECT_DIR = '.plame'

/** 配置文件的 schema 版本。v3 没有改结构，旧文件仍可原样读取。 */
export const PROJECT_SCHEMA_VERSION = 1

/** 本模块写出的文件。 */
export const FILES = Object.freeze({ config: 'config.json' })

/** 路径逃出工作区时抛出。 */
export class PathEscapeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PathEscapeError'
  }
}

/** 项目文件带版本写入时的冲突错误。 */
export class ProjectConflictError extends Error {
  constructor(message, { file, expectedRevision, actualRevision }) {
    super(message)
    this.name = 'ProjectConflictError'
    this.file = file
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

/**
 * 判断 child 是否在 parent 内。
 *
 * 比较解析后的相对路径，所以 `/work/project-two` 不会被误判为 `/work/project` 的子目录。
 *
 * @param {string} parent - 父目录，绝对且已解析。
 * @param {string} child - 候选路径，绝对且已解析。
 * @returns {boolean} 是否在内。
 */
export function isInside(parent, child) {
  // Windows 磁盘路径大小写不敏感，比较前先归一化；短名（ADMINI~1）也展开成
  // 长名再比一次，避免同一个目录被判成「路径逃逸」。
  const normalize = (value) => {
    const resolved = resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const expandShortNames = (value) => {
    if (process.platform !== 'win32') return value
    let current = resolve(value)
    const tail = []
    while (true) {
      try {
        const real = realpathSync.native(current)
        return tail.length === 0 ? real : join(real, ...tail.reverse())
      } catch {
        const parent = dirname(current)
        if (parent === current) return resolve(value)
        tail.push(basename(current))
        current = parent
      }
    }
  }

  const contains = (from, to) => {
    const rel = relative(from, to)
    if (rel === '') return true
    if (isAbsolute(rel)) return false
    return rel !== '..' && !rel.startsWith('..' + sep)
  }

  const from = normalize(parent)
  const to = normalize(child)
  if (contains(from, to)) return true
  const fromLong = normalize(expandShortNames(parent))
  const toLong = normalize(expandShortNames(child))
  return contains(fromLong, toLong)
}

/**
 * 解析符号链接；目标不存在时退回字面路径。
 *
 * @param {string} path - 候选路径。
 * @returns {Promise<string>} 绝对路径。
 */
async function safeRealpath(path) {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

/**
 * 把工作区内的相对路径解析成绝对路径，并拒绝任何逃逸。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} relativePath - 相对路径。
 * @returns {Promise<string>} 被包含的绝对路径。
 */
export async function containedPath(workspaceRoot, relativePath) {
  const root = await safeRealpath(workspaceRoot)
  const target = resolve(root, relativePath)
  if (!isInside(root, target)) {
    throw new PathEscapeError('path escapes the workspace: ' + relativePath)
  }
  const existing = await safeRealpath(target)
  if (!isInside(root, existing)) {
    throw new PathEscapeError('path resolves outside the workspace: ' + relativePath)
  }
  return existing
}

/**
 * 解析 `.plame/` 目录，同时拒绝它本身是符号链接。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {object} [options]
 * @param {boolean} [options.create] - 不存在时是否创建。
 * @returns {Promise<string>} `.plame/` 的绝对路径。
 */
export async function projectDir(workspaceRoot, { create = false } = {}) {
  const root = await safeRealpath(workspaceRoot)
  const dir = join(root, PROJECT_DIR)
  if (!isInside(root, dir)) throw new PathEscapeError('project directory escapes the workspace')

  let info
  try {
    info = await lstat(dir)
  } catch {
    if (!create) return dir
    await mkdir(dir, { recursive: true })
    return dir
  }
  if (info.isSymbolicLink()) {
    throw new PathEscapeError('refusing to use a symlinked ' + PROJECT_DIR)
  }
  if (!info.isDirectory()) {
    throw new PathEscapeError(PROJECT_DIR + ' is not a directory')
  }
  return dir
}

/**
 * 读一个文件；不存在返回 null，但权限错误照实抛出。
 *
 * @param {string} path - 文件路径。
 * @returns {Promise<string|null>} 内容或 null。
 */
async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT') return null
    throw new Error('cannot read ' + path + ': ' + (code || String(error)))
  }
}

/**
 * 校验配置文档。
 *
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {{ value: object, problems: string[] }} 归一化结果与问题。
 */
export function validateConfig(raw) {
  const problems = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { value: emptyConfig(), problems: ['config.json 不是对象'] }
  }
  if (raw.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    problems.push('config.json schemaVersion 是 ' + String(raw.schemaVersion) + '，期望 ' + PROJECT_SCHEMA_VERSION)
  }
  if (raw.boundModeId !== undefined && typeof raw.boundModeId !== 'string') {
    problems.push('config.json boundModeId 类型错误')
  }
  if (raw.skillsOverride !== undefined && typeof raw.skillsOverride !== 'boolean') {
    problems.push('config.json skillsOverride 类型错误')
  }
  if (raw.skills !== undefined && !Array.isArray(raw.skills)) {
    problems.push('config.json skills 不是数组')
  }
  return { value: emptyConfig(raw), problems }
}

/**
 * 一个空的（或补齐后的）项目配置。
 *
 * @param {object} [input] - 已有内容。
 * @returns {object} 完整配置。
 */
export function emptyConfig(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    boundModeId: typeof source.boundModeId === 'string' ? source.boundModeId : '',
    skillsOverride: source.skillsOverride === true,
    skills: Array.isArray(source.skills) ? source.skills.filter((s) => typeof s === 'string') : [],
  }
}

/**
 * 读取并校验项目配置。
 *
 * 三态：absent（目录不存在）、ok（config 存在且通过校验）、damaged（存在但有问题）。
 * 旧版留下的 notes.json / index.json 不再参与校验，缺了、坏了都不影响这里。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @returns {Promise<object>} 状态记录，带 config 的 revision。
 */
export async function inspectProject(workspaceRoot) {
  let dir
  try {
    dir = await projectDir(workspaceRoot)
  } catch (error) {
    return { state: 'damaged', dir: join(workspaceRoot, PROJECT_DIR), files: {}, problems: [String(error.message || error)] }
  }

  let info
  try {
    info = await lstat(dir)
  } catch {
    return { state: 'absent', dir, files: {}, problems: [] }
  }
  if (info.isSymbolicLink()) {
    return { state: 'damaged', dir, files: {}, problems: ['项目目录是符号链接，已拒绝读取'] }
  }
  if (!info.isDirectory()) {
    return { state: 'damaged', dir, files: {}, problems: [PROJECT_DIR + ' 不是目录'] }
  }

  const problems = []
  const files = {}
  const missing = []
  const path = join(dir, FILES.config)
  const name = FILES.config
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      files.config = { present: true, broken: true }
      problems.push(name + ' 是符号链接，已拒绝读取')
    }
  } catch { /* 不存在留给 readTextIfExists 处理 */ }

  if (files.config === undefined) {
    let text
    try {
      text = await readTextIfExists(path)
    } catch (error) {
      files.config = { present: true, broken: true }
      problems.push(String(error.message || error))
    }
    if (text === null) {
      files.config = { present: false }
      missing.push(name)
    } else if (files.config === undefined) {
      const revision = revisionOf(text)
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        files.config = { present: true, broken: true, revision }
        problems.push(name + ' 不是合法 JSON')
      }
      if (files.config === undefined) {
        const checked = validateConfig(parsed)
        problems.push(...checked.problems)
        files.config = { present: true, value: checked.value, raw: parsed, revision, valid: checked.problems.length === 0 }
      }
    }
  }

  if (missing.length > 0 && problems.length === 0) {
    problems.push('缺少文件：' + missing.join('、'))
  }

  return {
    state: problems.length === 0 ? 'ok' : 'damaged',
    dir,
    files,
    missing,
    problems,
  }
}

/**
 * 一次写一个项目文件，带版本校验与文件锁。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @param {unknown} value - 要写入的文档。
 * @param {object} [options]
 * @param {string} [options.expectedRevision] - 期望的旧 revision；不符则抛冲突。
 * @returns {Promise<string>} 新 revision。
 */
export async function writeProjectFile(workspaceRoot, name, value, { expectedRevision } = {}) {
  const dir = await projectDir(workspaceRoot, { create: true })
  const path = await containedInside(dir, name)

  const release = await acquireLock(path + '.lock')
  try {
    const current = await readTextIfExists(path)
    if (expectedRevision !== undefined) {
      const actual = current === null ? '' : revisionOf(current)
      if (actual !== expectedRevision) {
        throw new ProjectConflictError('project file changed since it was read', {
          file: name,
          expectedRevision,
          actualRevision: actual,
        })
      }
    }
    const text = JSON.stringify(value, null, 2) + '\n'
    await writeAtomic(path, text)
    return revisionOf(text)
  } finally {
    await release()
  }
}

/**
 * 把一个文件名解析到给定目录内，并拒绝任何逃逸。
 *
 * @param {string} dir - 已确认的 `.plame/` 目录。
 * @param {string} name - 调用方给的文件名。
 * @returns {Promise<string>} 目录内的绝对路径。
 */
async function containedInside(dir, name) {
  const relativeName = String(name ?? '')
  if (relativeName === '' || isAbsolute(relativeName)) {
    throw new PathEscapeError('project file name must be a plain name: ' + relativeName)
  }
  const target = resolve(dir, relativeName)
  if (!isInside(dir, target)) {
    throw new PathEscapeError('project file escapes the project directory: ' + relativeName)
  }
  try {
    const info = await lstat(target)
    if (info.isSymbolicLink()) {
      throw new PathEscapeError('refusing to write through a symlink: ' + relativeName)
    }
  } catch (error) {
    if (error instanceof PathEscapeError) throw error
    // 文件不存在是正常情况。
  }
  return target
}

/**
 * 在锁内完成一次「读—改—写」。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @param {(current: string|null) => { value?: unknown, result?: unknown }} mutate - 锁内改写。
 * @param {object} [options]
 * @param {string} [options.expectedRevision] - 调用方基于的版本；不符则抛冲突。
 * @returns {Promise<{ result: unknown, revision: string }>} 结果与新版本。
 */
export async function mutateProjectFile(workspaceRoot, name, mutate, { expectedRevision } = {}) {
  const dir = await projectDir(workspaceRoot, { create: true })
  const path = await containedInside(dir, name)
  const release = await acquireLock(path + '.lock')
  try {
    const current = await readTextIfExists(path)
    const actual = current === null ? '' : revisionOf(current)
    if (expectedRevision !== undefined && expectedRevision !== actual) {
      throw new ProjectConflictError('project file changed since it was read', {
        file: name,
        expectedRevision,
        actualRevision: actual,
      })
    }
    const outcome = mutate(current)
    if (outcome.value === undefined) {
      return { result: outcome.result, revision: actual }
    }
    const text = JSON.stringify(outcome.value, null, 2) + '\n'
    await writeAtomic(path, text)
    return { result: outcome.result, revision: revisionOf(text) }
  } finally {
    await release()
  }
}

/**
 * 把一个损坏文件挪到一边并保留原始字节。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @param {number} [now] - 时间戳。
 * @returns {Promise<string|null>} 备份文件名，或 null。
 */
export async function preserveCorrupt(workspaceRoot, name, now = Date.now()) {
  const dir = await projectDir(workspaceRoot)
  const path = join(dir, name)
  const text = await readTextIfExists(path)
  if (text === null) return null
  const backup = name + '.corrupt-' + now
  await writeAtomic(join(dir, backup), text)
  await rename(path, join(dir, backup + '.moved'))
  return backup
}

/**
 * 删除项目目录；符号链接一律拒绝。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @returns {Promise<boolean>} 是否删除了东西。
 */
export async function removeProject(workspaceRoot) {
  const root = await safeRealpath(workspaceRoot)
  const dir = join(root, PROJECT_DIR)
  let info
  try {
    info = await lstat(dir)
  } catch {
    return false
  }
  if (info.isSymbolicLink()) throw new PathEscapeError('refusing to delete a symlinked ' + PROJECT_DIR)
  await rm(dir, { recursive: true, force: true })
  return true
}

/**
 * 解析项目内的一个文件路径并确认包含性。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @returns {Promise<string>} 被包含的绝对路径。
 */
export async function projectFilePath(workspaceRoot, name) {
  return containedPath(workspaceRoot, join(PROJECT_DIR, name))
}

/**
 * 列出目录项。
 *
 * @param {string} dir - 目录。
 * @returns {Promise<string[]>} 排序后的名字。
 */
export async function listDir(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.map((entry) => entry.name).sort()
  } catch {
    return []
  }
}

/**
 * 判断路径是否存在。
 *
 * @param {string} path - 候选路径。
 * @returns {Promise<boolean>} 是否存在。
 */
export async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}