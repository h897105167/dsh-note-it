/**
 * 工作区指令：磁盘是唯一真相，旧历史只读。
 *
 * 历史背景：本插件曾经在 `agent/pre-step` 里把宿主注入的 AGENTS.md 消息换成
 * 「按便签重装」的版本，并补一条 `note-instructions` 消息声明替代。那套做法带来
 * 三个真问题：
 *
 * 1. 宿主的 `dsh-agent-instructions` 已经提供了工作区指令基线；插件再注入一条
 *    替代消息，等于同一份内容在上下文里出现两次（这也是用户在真实会话里看到的
 *    「两条重复注入」）。
 * 2. 运行期替换不落盘：用户在面板上改的是内存，磁盘文件没变，下次换个入口看
 *    又是旧正文，而且卸载插件后改动凭空消失。
 * 3. 替代/恢复消息一旦写进会话日志就永久留在历史里，模型按最新一条走，撤销时
 *    还得再补一条恢复消息去追——越追越乱。
 *
 * 现在的规则很简单：
 *
 * - 插件**不再**改写、追加或恢复任何指令消息；`agent/pre-step` 里没有这一步。
 * - 用户在系统 / 项目面板上编辑时，直接写回目标 AGENTS.md（含 CLAUDE.md 等同族
 *   文件），只动被编辑的那一节，其余字节原样保留。
 * - 会话日志里已经存在的旧 `note-instructions` 消息只作为**历史记录**展示，
 *   永远不参与「当前生效」的判断。
 *
 * 这个模块因此只剩两件事：渲染当前生效正文（给面板推演用），以及识别历史里
 * 那些旧消息，好让报文页能把它们标成「历史替代，已废弃」而不是当成现在的内容。
 *
 * @module dsh-note-it/instruction-override
 */

import { renderDiskInstructions } from './sources.mjs'

/** 改名前的来源名；旧会话日志里的替代正文仍带着它们。 */
export const LEGACY_INSTRUCTION_KINDS = new Set(['note-instructions', 'plastic-memory-instructions', 'notion-instructions'])

/** 旧版替代消息的正文特征。只用于识别历史，不用来生成新消息。 */
const LEGACY_MARKERS = [
  'reassembled from Note-It note cards as a temporary replacement',
  'reassembled from Notion-It note cards as a temporary replacement',
  'reassembled from Plastic Memories note cards as a temporary replacement',
  'Note-It note overrides were withdrawn',
  'disabled every section of the workspace instructions',
]

/**
 * 一条消息里第一块文本的正文。
 *
 * @param {object} message - 宿主消息。
 * @returns {string} 正文。
 */
export function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (typeof block === 'string') return block
    if (block !== null && typeof block === 'object' && typeof block.text === 'string') return block.text
  }
  return ''
}

/**
 * 这条消息是不是旧版插件写下的指令替代 / 恢复消息。
 *
 * 认三种证据：来源名（含两个旧名）、正文里的旧版前言、以及恢复消息的固定措辞。
 * 三者任一命中即算——升级前落盘的日志里字段并不齐全。
 *
 * @param {object} message - 宿主消息。
 * @returns {boolean} 是否旧版替代消息。
 */
export function isLegacyInstructionMessage(message) {
  if (message === null || typeof message !== 'object') return false
  const kind = message?.source?.kind
  if (typeof kind === 'string' && LEGACY_INSTRUCTION_KINDS.has(kind)) return true
  const text = messageText(message)
  if (text === '') return false
  return LEGACY_MARKERS.some((marker) => text.includes(marker))
}

/**
 * 从一段消息列表里挑出旧版替代消息的下标。
 *
 * @param {object[]} messages - 消息列表。
 * @returns {number[]} 下标。
 */
export function legacyInstructionIndexes(messages) {
  const out = []
  const list = Array.isArray(messages) ? messages : []
  for (let index = 0; index < list.length; index += 1) {
    if (isLegacyInstructionMessage(list[index])) out.push(index)
  }
  return out
}

/**
 * 创建「工作区指令」的只读视图。
 *
 * 不再有 `rewrite()`：插件不参与 pre-step 的消息改写。对外只保留面板需要的
 * 「当前生效正文」查询，形状与旧版 `effective()` 一致，调用方无需改。
 *
 * @param {object} input
 * @param {object} input.store - 来源库。
 * @param {(message:string)=>void} [input.log] - 日志。
 * @returns {object} 视图。
 */
export function createInstructionOverride({ store, log = () => {} } = {}) {
  /**
   * 当前生效的工作区指令正文（按磁盘 + 当前预设）。
   *
   * @param {object[]} files - 指令文件。
   * @param {string} [modeId] - 当前预设。
   * @returns {object} 生效正文与全部候选。
   */
  const effective = (files, modeId = '') => {
    try {
      // 直接渲染磁盘：宿主注入的就是这些文件，插件不再按库里的便签改写它们。
      // 库里那张便签现在只是「这一节叫什么」的记录，只用来给正文标区间。
      const rendered = renderDiskInstructions(files, store.state(), modeId)
      return {
        text: rendered.text,
        files: Array.isArray(rendered.files) ? rendered.files : [],
        candidates: Array.isArray(rendered.candidates) ? rendered.candidates : [],
        spans: Array.isArray(rendered.spans) ? rendered.spans : [],
        bytes: Number(rendered.bytes) || 0,
        overridden: false,
      }
    } catch (error) {
      // 渲染失败不是「结果为空」：调用方（报文推演）要能区分未知状态，
      // 否则会把空串当成当前有效指令，压掉历史里还能兜底的旧正文。
      return {
        text: '',
        files: [],
        candidates: [],
        bytes: 0,
        overridden: false,
        failed: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * 兼容旧调用点：以前用来让下一次 pre-step 重发一版。现在没有这一步了。
   *
   * @returns {void}
   */
  const invalidate = () => {
    // 保留空实现而不是删掉调用点：写回磁盘之后不需要通知任何人，下一次装配
    // 本来就会读新文件。日志只在真的有人误以为要重发时提示一次。
    log('工作区指令已改为直接写回磁盘，不再需要重发替代消息')
  }

  return {
    effective,
    invalidate,
    /** 兼容旧测试与诊断：没有替代正文了。 */
    lastDigest: () => null,
  }
}
