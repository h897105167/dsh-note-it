/**
 * Directory names the workspace scanner never descends into.
 *
 * Project memory used to collect and index source files; that feature was
 * removed in favour of GitHub issue targets. Only the exclusion list is still
 * shared by the workspace scan in `index.mjs`, so the collection, secret
 * sniffing, symbol indexing and prompt-bundling code is gone with it.
 *
 * @module dsh-note-it/code
 */

/** Directory names never descended into while scanning a workspace. */
export const EXCLUDED_DIRS = Object.freeze([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode',
  '.plame',
])