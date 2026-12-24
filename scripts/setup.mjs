// yt-dlp 와 ffmpeg 를 tools/ 폴더에만 내려받는다. (시스템에 설치하지 않음, 체크섬 검증)
// 이미 PATH 에 있으면 그것을 쓰므로 건너뛴다.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTool, TOOLS_DIR } from '../server/tools.mjs';

async function download(url, sha256) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  const total = +res.headers.get('content-length') || 0;
  const chunks = [];
  let got = 0, shown = -1;
  for await (const c of res.body) {
    chunks.push(c); got += c.length;
    const pct = total ? Math.floor((got / total) * 20) * 5 : -1;
    if (pct !== shown) { shown = pct; process.stdout.write(`\r  ${(got / 1e6).toFixed(0)}MB${total ? ` / ${(total / 1e6).toFixed(0)}MB` : ''}   `); }
  }
  process.stdout.write('\n');
  const buf = Buffer.concat(chunks);
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== sha256.toLowerCase()) throw new Error(`체크섬 불일치: ${url}`);
  return buf;
}
const text = async (url) => {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
  return r.text();
};

export async function setup() {
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  const win = process.platform === 'win32';

  if (!findTool('yt-dlp')) {
    if (!win) throw new Error('yt-dlp 를 설치해 주세요. (예: brew install yt-dlp)');
    console.log('yt-dlp 내려받는 중…');
    const base = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/';
    const sums = await text(base + 'SHA2-256SUMS');
    const sha = sums.split('\n').map((l) => l.trim().split(/\s+/)).find(([, n]) => n === 'yt-dlp.exe')[0];
    fs.writeFileSync(path.join(TOOLS_DIR, 'yt-dlp.exe'), await download(base + 'yt-dlp.exe', sha));
  }
  if (!findTool('ffmpeg')) {
    if (!win) throw new Error('ffmpeg 를 설치해 주세요. (예: brew install ffmpeg)');
    console.log('ffmpeg 내려받는 중…');
    const url = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip';
    const zip = path.join(TOOLS_DIR, 'ffmpeg.zip'), tmp = path.join(TOOLS_DIR, 'ffmpeg-unzip');
    fs.writeFileSync(zip, await download(url, (await text(url + '.sha256')).trim().split(/\s+/)[0]));
    fs.mkdirSync(tmp, { recursive: true });
    // Windows 내장 bsdtar 는 zip 도 푼다. (Git Bash 의 GNU tar 와 헷갈리지 않게 절대 경로)
    execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', tmp]);
    const root = path.join(tmp, fs.readdirSync(tmp)[0], 'bin');
    fs.copyFileSync(path.join(root, 'ffmpeg.exe'), path.join(TOOLS_DIR, 'ffmpeg.exe'));
    fs.rmSync(zip); fs.rmSync(tmp, { recursive: true });
  }
  console.log('준비 완료:', findTool('yt-dlp'), '/', findTool('ffmpeg'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await setup();
