import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as lib from './library.mjs';
import { ROOT } from './tools.mjs';

const PORT = +(process.env.PORT || 4173);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4',
};

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

/** Range 요청 지원 파일 전송 — 영상 탐색에 필수 */
function sendFile(req, res, file, cache = 'no-cache') {
  let st;
  try { st = fs.statSync(file); } catch { return json(res, 404, { error: '없는 파일' }); }
  if (!st.isFile()) return json(res, 404, { error: '없는 파일' });
  const headers = {
    'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    'accept-ranges': 'bytes', 'cache-control': cache, 'last-modified': st.mtime.toUTCString(),
  };
  if (!req.headers.range && req.headers['if-modified-since'] === headers['last-modified']) { res.writeHead(304, headers); return res.end(); }
  let start = 0, end = st.size - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else start = Math.max(0, st.size - +m[2]);
    if (start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    code = 206;
    headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['content-length'] = end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  const s = fs.createReadStream(file, { start, end });
  s.on('error', () => res.destroy());
  res.on('close', () => s.destroy());
  s.pipe(res);
}

/** base 폴더 밖으로 나가는 경로를 막는다 */
function within(base, rel) {
  const p = path.resolve(base, '.' + path.posix.normalize('/' + rel));
  return p === base || p.startsWith(base + path.sep) ? p : null;
}

async function body(req, limit = 2e6) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('요청이 너무 큽니다.'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function handle(req, res) {
  // 이 PC 의 브라우저에서 연 우리 페이지만 허용한다 (다른 웹사이트가 localhost 로 요청을 보내는 것을 차단)
  const host = req.headers.host ?? '';
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return json(res, 403, { error: 'forbidden' });
  const write = req.method !== 'GET' && req.method !== 'HEAD';
  if (write && req.headers.origin && req.headers.origin !== `http://${host}`) return json(res, 403, { error: 'forbidden' });

  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);
  const seg = p.split('/').filter(Boolean);

  if (seg[0] === 'api') {
    if (seg[1] === 'songs' && seg.length === 2) {
      if (req.method === 'GET') return json(res, 200, lib.listSongs());
      if (req.method === 'POST') {
        const id = lib.parseVideoId((await body(req)).url);
        if (!id) return json(res, 400, { error: '유튜브 영상 주소가 아닙니다.' });
        return json(res, 202, { id, job: lib.enqueue(id) });
      }
    }
    if (seg[1] === 'songs' && seg.length >= 3) {
      const id = seg[2], action = seg[3];
      if (!action && req.method === 'GET') { const s = lib.getSong(id); return s ? json(res, 200, s) : json(res, 404, { error: '없는 곡' }); }
      if (!action && req.method === 'DELETE') { lib.deleteSong(id); return json(res, 200, {}); }
      // sendBeacon 은 POST 만 보낼 수 있어서 둘 다 받는다
      if (action === 'state' && write) return json(res, lib.saveState(id, await body(req)) ? 200 : 404, {});
      if (action === 'analyze' && req.method === 'POST') return json(res, 202, { id, job: lib.enqueue(id, { reanalyze: true }) });
      if (action === 'dismiss' && req.method === 'POST') { lib.dismissJob(id); return json(res, 200, {}); }
    }
    if (seg[1] === 'update-ytdlp' && req.method === 'POST') return json(res, 200, { message: await lib.updateYtDlp() });
    return json(res, 404, { error: 'not found' });
  }
  if (write) return json(res, 405, { error: 'method not allowed' });

  if (seg[0] === 'media' && seg.length >= 3) {
    const f = within(lib.songDir(seg[1]), seg.slice(2).join('/'));
    return f ? sendFile(req, res, f) : json(res, 404, {});
  }
  if (seg[0] === 'shared') return sendFile(req, res, within(path.join(ROOT, 'shared'), seg.slice(1).join('/')) ?? '');
  return sendFile(req, res, within(path.join(ROOT, 'web'), p === '/' ? 'index.html' : p) ?? '');
}

const onRequest = (req, res) => {
  handle(req, res).catch((e) => { if (!res.headersSent) json(res, 500, { error: String(e?.message ?? e) }); else res.destroy(); });
};
const server = http.createServer(onRequest);

const openBrowser = () => {
  if (!process.argv.includes('--open')) return;
  const url = `http://localhost:${PORT}`;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
};
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  // 이미 켜져 있으면 브라우저만 연다
  console.log(`이미 실행 중입니다 → http://localhost:${PORT}`);
  openBrowser();
  setTimeout(() => process.exit(0), 500);
});
server.listen(PORT, '127.0.0.1', () => {
  // 브라우저가 localhost 를 IPv6 로 먼저 시도해도 기다리지 않게 양쪽에서 받는다 (IPv6 가 꺼진 PC 면 무시)
  http.createServer(onRequest).on('error', () => {}).listen(PORT, '::1');
  console.log(`yt-tab-player → http://localhost:${PORT}  (끄려면 Ctrl+C)`);
  openBrowser();
});
