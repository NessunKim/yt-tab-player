/** library/<영상 ID>/ 폴더 하나가 곡 하나. 다운로드·분석 작업과 연습 기록을 관리한다. */
import { fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIBRARY_DIR, TOOLS_DIR, findTool } from './tools.mjs';

const ID = /^[\w-]{11}$/;
const ANALYZE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'analyze.mjs');

/** @type {Map<string, {id:string, stage:string, pct:number, error?:string, title?:string}>} */
const jobs = new Map();

export function parseVideoId(input) {
  const s = String(input ?? '').trim();
  if (ID.test(s)) return s;
  try {
    const u = new URL(/^https?:/.test(s) ? s : `https://${s}`);
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    else if (host === 'youtube.com') id = u.searchParams.get('v') ?? /^\/(?:shorts|embed|live)\/([\w-]+)/.exec(u.pathname)?.[1];
    return id && ID.test(id) ? id : null;
  } catch { return null; }
}

export const songDir = (id) => {
  if (!ID.test(id)) throw new Error('잘못된 영상 ID');
  return path.join(LIBRARY_DIR, id);
};
const readJson = (file, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
/** 쓰다가 꺼져도 기존 파일이 깨지지 않게 임시 파일에 쓰고 바꿔 끼운다 */
const writeJson = (file, data) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
  fs.renameSync(`${file}.tmp`, file);
};

export function listSongs() {
  fs.mkdirSync(LIBRARY_DIR, { recursive: true });
  const songs = [];
  for (const id of fs.readdirSync(LIBRARY_DIR)) {
    if (!ID.test(id)) continue;
    const meta = readJson(path.join(songDir(id), 'meta.json'));
    if (!meta) continue;
    const st = readJson(path.join(songDir(id), 'state.json'), {});
    songs.push({ ...meta, practiceSec: st.practiceSec ?? 0, practicedAt: st.practicedAt ?? null, rate: st.rate ?? 1 });
  }
  songs.sort((a, b) => (b.practicedAt ?? b.addedAt) - (a.practicedAt ?? a.addedAt));
  return { songs, jobs: [...jobs.values()] };
}

export function getSong(id) {
  const dir = songDir(id);
  const meta = readJson(path.join(dir, 'meta.json'));
  if (!meta) return null;
  return { meta, analysis: readJson(path.join(dir, 'analysis.json')), state: readJson(path.join(dir, 'state.json'), {}), job: jobs.get(id) ?? null };
}

export function saveState(id, state) {
  if (!fs.existsSync(path.join(songDir(id), 'meta.json'))) return false;
  writeJson(path.join(songDir(id), 'state.json'), state);
  return true;
}

export function deleteSong(id) {
  if (jobs.get(id) && !jobs.get(id).error) throw new Error('작업 중인 곡은 지울 수 없습니다.');
  jobs.delete(id);
  fs.rmSync(songDir(id), { recursive: true, force: true });
}

/** 마지막 줄의 ERROR 를 사람이 읽을 수 있는 말로 */
function explain(stderr) {
  const line = stderr.split('\n').filter((l) => l.includes('ERROR')).pop() ?? stderr.trim().split('\n').pop() ?? '';
  const msg = line.replace(/^ERROR:\s*(\[[^\]]+\]\s*[\w-]*:?\s*)?/, '');
  if (/not a bot|Sign in to confirm/i.test(line)) return '유튜브가 자동 다운로드를 잠시 막았습니다. 조금 뒤에 다시 시도해 주세요.';
  if (/Private video|members-only|unavailable/i.test(line)) return `볼 수 없는 영상입니다: ${msg}`;
  if (/HTTP Error 403|Signature|nsig|player/i.test(line)) return `yt-dlp 가 오래됐을 수 있습니다. "yt-dlp 업데이트"를 눌러 보세요. (${msg})`;
  return msg || '알 수 없는 오류';
}

function run(cmd, args, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let err = '', rest = '';
    p.stdout.setEncoding('utf8').on('data', (d) => {
      const lines = (rest + d).split(/\r?\n|\r/);
      rest = lines.pop();
      lines.forEach((l) => onLine?.(l));
    });
    p.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code ? reject(new Error(explain(err))) : resolve()));
  });
}

async function download(id, job) {
  const tmp = path.join(LIBRARY_DIR, `.tmp-${id}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    let file = 0;
    await run(findTool('yt-dlp'), [
      '--no-playlist', '--newline', '--encoding', 'utf-8', '--no-mtime',
      '--js-runtimes', `node:${process.execPath}`,
      '--ffmpeg-location', findTool('ffmpeg'),
      // 브라우저가 하드웨어로 디코드하는 H.264 를 우선한다
      '-f', 'bv*[vcodec^=avc1][height<=1080]+ba[ext=m4a]/b[vcodec^=avc1][height<=1080]/bv*[height<=1080]+ba/b',
      '--merge-output-format', 'mp4', '--remux-video', 'mp4',
      '--write-info-json', '--write-thumbnail', '--convert-thumbnails', 'jpg',
      '--progress-template', 'download:BTV %(progress._percent_str)s',
      '-o', path.join(tmp, 'video.%(ext)s'),
      `https://www.youtube.com/watch?v=${id}`,
    ], (l) => {
      if (l.includes('Destination:')) file++;
      const m = /^BTV\s+([\d.]+)%/.exec(l);
      // 영상 파일이 대부분을 차지하고, 두 번째 파일은 작은 오디오다
      if (m) job.pct = file <= 1 ? (+m[1] / 100) * 0.9 : 0.9 + (+m[1] / 100) * 0.1;
    });
    const info = readJson(path.join(tmp, 'video.info.json'), {});
    const dir = songDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(path.join(tmp, 'video.mp4'), path.join(dir, 'video.mp4'));
    const thumb = path.join(tmp, 'video.jpg');
    if (fs.existsSync(thumb)) fs.renameSync(thumb, path.join(dir, 'thumb.jpg'));
    const meta = { id, title: info.title ?? id, channel: info.channel ?? info.uploader ?? '', duration: info.duration ?? 0, addedAt: Date.now() };
    writeJson(path.join(dir, 'meta.json'), meta);
    job.title = meta.title;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function analyzeInChild(id, job) {
  return new Promise((resolve, reject) => {
    const p = fork(ANALYZE, [songDir(id)], { silent: true });
    let err = '', result = null;
    p.stderr.on('data', (d) => { err += d; });
    p.on('message', (m) => {
      if (m.error) err = m.error;
      else if (m.done) result = m;
      else { job.stage = m.stage; job.pct = m.pct; }
    });
    p.on('error', reject);
    p.on('close', () => (result ? resolve(result) : reject(new Error(`분석 실패: ${err.trim().split('\n').pop()}`))));
  });
}

let queue = Promise.resolve();

/** 다운로드(필요하면)와 분석을 한 곡씩 차례로 실행한다. */
export function enqueue(id, { reanalyze = false } = {}) {
  const cur = jobs.get(id);
  if (cur && !cur.error) return cur;
  const dir = songDir(id);
  const has = fs.existsSync(path.join(dir, 'video.mp4')) && fs.existsSync(path.join(dir, 'meta.json'));
  if (has && !reanalyze && fs.existsSync(path.join(dir, 'analysis.json'))) return null;
  const job = { id, stage: '대기 중', pct: 0, title: readJson(path.join(dir, 'meta.json'))?.title };
  jobs.set(id, job);
  queue = queue.then(async () => {
    try {
      if (!findTool('yt-dlp') || !findTool('ffmpeg')) {
        job.stage = 'yt-dlp·ffmpeg 준비 중 (처음 한 번)';
        const { setup } = await import('../scripts/setup.mjs');
        await setup();
      }
      if (!has) { job.stage = '영상 받는 중'; await download(id, job); }
      job.stage = '마디 인식'; job.pct = 0;
      await analyzeInChild(id, job);
      jobs.delete(id);
    } catch (e) {
      job.error = String(e?.message ?? e);
    }
  });
  return job;
}

export function dismissJob(id) { if (jobs.get(id)?.error) jobs.delete(id); }

export async function updateYtDlp() {
  const tool = findTool('yt-dlp');
  if (!tool?.startsWith(TOOLS_DIR)) throw new Error('시스템에 설치된 yt-dlp 를 쓰고 있습니다. 직접 업데이트해 주세요.');
  let out = '';
  await run(tool, ['-U'], (l) => { out = l; });
  return out;
}
