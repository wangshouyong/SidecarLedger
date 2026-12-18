import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';

export const hash = value => createHash('sha256').update(value).digest('hex');

// Use the same case fold for relative evidence keys and resolved workspace roots.
export const canonicalPath = value => process.platform === 'win32' ? value.toLowerCase() : value;

// Lexical containment only. Callers resolve user paths against their own root.
// An empty relative path denotes the root and is valid only for a working directory.
export function workspaceRelative(root, absolute, allowRoot = false) {
  if (typeof absolute !== 'string' || !isAbsolute(absolute)) return;
  const local = relative(root, absolute);
  if ((!local && !allowRoot) || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) return;
  return local;
}
