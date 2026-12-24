import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOOLS_DIR = path.join(ROOT, 'tools');
export const LIBRARY_DIR = process.env.BTV_LIBRARY || path.join(ROOT, 'library');

/** tools/ → PATH 순서로 실행 파일을 찾는다. */
export function findTool(name) {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of [TOOLS_DIR, ...(process.env.PATH ?? '').split(path.delimiter)]) {
    if (!dir) continue;
    const p = path.join(dir, file);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
