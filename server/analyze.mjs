/**
 * 영상 한 곡을 통째로 분석한다. (별도 프로세스로 실행: node server/analyze.mjs <곡 폴더>)
 *
 *  1) 줄인 화면으로 전체를 디코드 → 커서/마디선 추적 → 마디 그리드
 *  2) 마디마다 원본 해상도 프레임 2장을 뽑아 커서를 지운 악보 이미지로 합성
 *  3) 파형
 *
 * 결과: <곡 폴더>/analysis.json, <곡 폴더>/tiles/<n>.png
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findStaff } from '../shared/detect.js';
import { BarTracker, buildBars, fitGrid, median, trust } from '../shared/grid.js';
import { PageReader, paceByPages } from '../shared/pages.js';
import { alignSegments, onsets } from './align.mjs';
import { encodePng } from './png.mjs';
import { findTool } from './tools.mjs';

export const ANALYSIS_VERSION = 1;
const MIN_TRUST = 0.45; // 이보다 불확실하면 마디를 만들지 않고 수동 맞춤으로 넘긴다
const W = 960; // 가는 커서가 뭉개지지 않으면서 충분히 빠른 폭

function probe(file) {
  const { stderr } = spawnSync(findTool('ffmpeg'), ['-hide_banner', '-i', file], { encoding: 'utf8' });
  const dur = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
  const v = stderr.split('\n').find((l) => l.includes('Video:')) ?? '';
  const size = /, (\d{2,5})x(\d{2,5})/.exec(v);
  if (!dur || !size) throw new Error('영상 정보를 읽을 수 없습니다.');
  return {
    duration: +dur[1] * 3600 + +dur[2] * 60 + +dur[3],
    width: +size[1], height: +size[2],
    fps: +(/([\d.]+) fps/.exec(v)?.[1] ?? 30),
  };
}

/** ffmpeg 의 rawvideo 출력을 프레임 단위로 넘긴다. */
async function eachFrame(args, size, onFrame) {
  const p = spawn(findTool('ffmpeg'), ['-v', 'error', ...args, '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((res, rej) => { p.on('error', rej); p.on('close', res); });
  const buf = Buffer.allocUnsafe(size);
  let off = 0, n = 0;
  for await (const c of p.stdout) {
    for (let i = 0; i < c.length;) {
      const m = Math.min(size - off, c.length - i);
      c.copy(buf, off, i, i + m);
      off += m; i += m;
      if (off === size) { onFrame(buf, n++); off = 0; }
    }
  }
  const code = await done;
  if (code) throw new Error(`ffmpeg 실패(${code}): ${err.trim().split('\n').pop()}`);
  return n;
}

/** 키프레임만 훑어 악보가 화면의 어느 높이에 있는지 미리 찾는다 → 본 분석은 그 부분만 크게 읽는다 */
async function locate(file, info) {
  const w = 640, h = Math.round((w * info.height) / info.width / 2) * 2;
  const area = () => ({ y0: Infinity, y1: -Infinity, seen: 0 }), plain = area(), pale = area();
  await eachFrame(['-skip_frame', 'nokey', '-i', file, '-an', '-vf', `scale=${w}:${h}:flags=area`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba'], w * h * 4, (buf) => {
    const img = { data: buf, width: w, height: h };
    let s = findStaff(img), a = plain;
    if (!s) { s = findStaff(img, true); a = pale; }
    if (!s) return;
    a.seen++;
    a.y0 = Math.min(a.y0, s.band.y0, s.staves[0].top - 12);
    a.y1 = Math.max(a.y1, s.band.y1, s.staves[s.staves.length - 1].bottom + 24);
  });
  // 줄이 아주 옅은 악보인가: 보통 기준으로는 거의 안 보이고, 옅은 줄 기준으로는 꾸준히 보일 때만 그렇다고 본다
  const faint = pale.seen >= 3 && pale.seen > plain.seen * 4, a = faint ? pale : plain;
  return a.seen < 3 ? null : { y0: Math.max(0, a.y0 / h - 0.02), y1: Math.min(1, a.y1 / h + 0.02), faint };
}

/** 1단계: 전체 프레임에서 커서와 마디선을 읽는다. 좌표는 폭 W 로 줄인 화면 기준. */
async function track(file, info, fps, progress) {
  const seen = [], quiet = [];
  const H = Math.round((W * info.height) / info.width / 2) * 2;
  const area = await locate(file, info);
  if (!area) return { tracker: new BarTracker(), frames: [], guess: false };
  const oy = Math.floor((area.y0 * H) / 2) * 2, ch = Math.min(H - oy, Math.ceil(((area.y1 - area.y0) * H) / 2) * 2);
  const reader = new PageReader((records) => { for (const r of records) { seen.push(r); if (r.rows) quiet.push(r); } }, area.faint);
  await eachFrame(
    ['-i', file, '-an', '-vf', `fps=${fps},scale=${W}:${H}:flags=area,crop=${W}:${ch}:0:${oy}`, '-f', 'rawvideo', '-pix_fmt', 'rgba'],
    W * ch * 4,
    (buf, n) => {
      reader.push(n, n / fps, { data: buf, width: W, height: ch });
      if (n % 60 === 0) progress(Math.min(1, n / fps / info.duration));
    },
  );
  reader.flush();

  const withCursor = seen.filter((r) => r.c !== null).length;
  const paced = withCursor < quiet.length * 0.2 ? paceByPages(quiet, W) : [];
  const tracker = new BarTracker(), frames = [];
  for (const r of paced.length ? paced : seen) {
    const o = tracker.push({ t: r.t, bars: r.bars, cursor: r.c, width: W, page: r.page });
    if (r.c !== null) frames.push({ n: r.n, t: r.t, c: r.c, L: o.L, R: o.R, y0: r.y0 + oy, y1: r.y1 + oy, x0: r.x0, x1: r.x1, page: r.page ?? null, notes: r.notes, gap: r.gap, lines: r.lines, invert: r.invert, box: r.box, after: r.bars.filter((b) => b > r.c).length });
  }
  return { tracker, frames, guess: paced.length > 0 };
}

/** 악보 띠의 범위는 프레임마다 조금씩 흔들린다. 가장 흔한 범위와 비슷하거나 그 안에 들어 있으면(오선보를 놓친 경우) 그 값으로 통일한다. */
function steadyBand(frames) {
  const count = new Map();
  for (const f of frames) { const k = `${f.y0} ${f.y1}`; count.set(k, (count.get(k) ?? 0) + 1); }
  const top = [...count].sort((a, b) => b[1] - a[1])[0];
  if (!top || top[1] < frames.length * 0.25) return;
  const [y0, y1] = top[0].split(' ').map(Number);
  for (const f of frames) {
    const near = Math.abs(f.y0 - y0) < f.gap * 2.5 && Math.abs(f.y1 - y1) < f.gap * 2.5;
    if (near || (f.y0 >= y0 - 2 && f.y1 <= y1 + 2)) { f.y0 = y0; f.y1 = y1; }
  }
}

/**
 * 마디마다 악보 이미지를 어느 프레임에서 가져올지 정한다.
 *  - 같은 페이지에서 커서가 "다른" 마디에 있을 때의 프레임이 있으면 그 한 장이면 된다. (커서도 하이라이트도 없는 깨끗한 악보)
 *  - 없으면 커서가 왼쪽/오른쪽에 있는 두 프레임을 골라 반씩 합친다.
 */
/**
 * 음표 기둥을 마디선으로 잘못 읽으면 그 마디의 악보가 중간에서 잘린다. 박자를 이미 알고 있으므로,
 * 제때 지나간 선들 사이에 있어야 할 선의 수를 센다. 그보다 많으면 박에서 먼 것부터 가짜로 보고 지우고,
 * 모자라면 놓친 것이므로 마디가 바뀌는 순간 커서가 있던 자리에서 나눈다.
 */
export function repairBars(bars, frames) {
  const phase = (t) => { // 마디 경계를 정수로 하는 연속 좌표
    let k = bars.findLastIndex((b) => b.t0 <= t);
    if (k < 0) k = 0;
    return k + (t - bars[k].t0) / (bars[k].t1 - bars[k].t0);
  };
  const pages = new Map(); // 화면 → { from, to, hits: [{ x, u }] }
  frames.forEach((f, i) => {
    if (f.page === null || f.box) return;
    let g = pages.get(f.page);
    if (!g) pages.set(f.page, (g = { from: f.t, hits: [] }));
    g.to = f.t;
    const p = frames[i - 1], a = frames[i - 6], b = frames[i + 6];
    if (!p || p.page !== f.page || p.R === null || f.L === null || Math.abs(p.R - f.L) > 2 || f.t - p.t > 0.3) return;
    // 멈춰 선 커서가 선 위에서 떨리는 것은 지나간 것이 아니다
    if (a?.page === f.page && b?.page === f.page && b.c - a.c < 3) return;
    g.hits.push({ x: f.L, u: phase(f.t) });
  });
  // 진짜 마디선을 지나는 시점은 늘 첫 박 직전의 비슷한 자리다
  const hits = [...pages.values()].flatMap((g) => g.hits), sum = (fn) => hits.reduce((s, h) => s + fn(2 * Math.PI * h.u), 0);
  const usual = Math.atan2(sum(Math.sin), sum(Math.cos)) / (2 * Math.PI);
  const off = (h) => { const d = h.u - usual; return Math.abs(d - Math.round(d)); };
  const fake = new Map(); // 화면 → 지울 x 들
  const missed = []; // 선을 지나지 않고 넘어간 마디 경계 번호
  for (const [page, g] of pages) {
    let from = phase(g.from) - usual, odd = [];
    const close = (to, good) => {
      const due = []; // 양끝 사이에 있어야 할 마디 경계들
      for (let k = Math.floor(from + 0.2) + 1; k <= (good ? Math.round(to) - 1 : Math.floor(to)); k++) due.push(k);
      odd.sort((p, q) => off(p) - off(q));
      const extra = odd.splice(due.length);
      if (extra.length) fake.set(page, [...(fake.get(page) ?? []), ...extra.map((h) => h.x)]);
      for (const h of odd) due.sort((p, q) => Math.abs(q + usual - h.u) - Math.abs(p + usual - h.u)).pop();
      missed.push(...due);
      odd = [];
      from = Math.round(to);
    };
    for (const h of g.hits) if (off(h) > 0.2) odd.push(h); else close(h.u - usual, true);
    close(phase(g.to) - usual, false);
  }
  return splitMissed(bars, dropFake(frames, fake), missed.sort((p, q) => p - q), usual);
}

function dropFake(frames, fake) {
  if (!fake.size) return frames;
  const isFake = (page, x) => fake.get(page).some((v) => Math.abs(v - x) <= 2);
  const real = new Map([...fake.keys()].map((page) => [page, []]));
  for (const f of frames) if (fake.has(f.page)) for (const x of [f.L, f.R]) if (x !== null && !isFake(f.page, x)) real.get(f.page).push(x);
  return frames.map((f) => {
    if (!fake.has(f.page) || f.box) return f;
    const xs = real.get(f.page), L = Math.max(...xs.filter((x) => x < f.L)), R = Math.min(...xs.filter((x) => x > f.R));
    return {
      ...f,
      L: f.L === null || !isFake(f.page, f.L) ? f.L : Number.isFinite(L) ? L : null,
      R: f.R === null || !isFake(f.page, f.R) ? f.R : Number.isFinite(R) ? R : null,
    };
  });
}

function splitMissed(bars, frames, missed, usual) {
  const cuts = new Map(); // 화면 → 새로 그을 x 들
  let i = 0;
  for (const k of missed) {
    if (k < 1 || k >= bars.length) continue;
    const t = bars[k].t0 + usual * (bars[k].t1 - bars[k].t0);
    while (i < frames.length && frames[i].t < t) i++;
    const f = frames[i], near = frames.slice(Math.max(0, i - 6), i + 7);
    if (!f || f.page === null || f.box || near.length < 13 || near.some((g) => g.page !== f.page || g.L !== f.L || g.R !== f.R)) continue;
    const steps = near.slice(1).map((g, j) => g.c - near[j].c), big = steps.indexOf(Math.max(...steps));
    let x = f.c;
    if (steps.filter((v) => v > 0.5).length < 4) {
      // 음에서 음으로 뛰는 커서: 이 무렵 뛰어간 음이 새 마디의 첫 음이고, 선은 그 바로 앞에 있다
      const hop = steps.map((v, j) => [v, j]).filter(([v]) => v > 8).sort((p, q) => Math.abs(p[1] - 5) - Math.abs(q[1] - 5))[0];
      if (!hop) continue; // 멈춰 있는 커서로는 자리를 알 수 없다
      x = near[hop[1] + 1].c - Math.min(14, hop[0] * 0.4);
    } else if (steps[big] > 8 && steps.every((v, j) => j === big || v < steps[big] / 2.5)) {
      x = near[big].c + 1; // 마디선 언저리를 훌쩍 건너뛰는 커서: 선은 뛰기 직전 자리에 있다
    }
    if (x - (f.L ?? f.x0) < 25 || (f.R ?? f.x1) - x < 25) continue;
    cuts.set(f.page, [...(cuts.get(f.page) ?? []), x]);
  }
  return !cuts.size ? frames : frames.map((f) => {
    if (!cuts.has(f.page) || f.box) return f;
    let { L, R } = f;
    for (const x of cuts.get(f.page)) if (x > (L ?? f.x0) && x < (R ?? f.x1)) { if (f.c < x) R = x; else L = x; }
    return { ...f, L, R };
  });
}

export function planTiles(bars, frames) {
  if (!bars.length) return []; // 마디를 못 찾은 영상 → 직접 맞추기로 넘어간다
  frames = repairBars(bars, frames);
  const plans = [];
  const byPage = new Map(); // 화면 번호 → 커서가 어느 마디 한가운데쯤 있는 프레임들
  for (const f of frames) {
    if (f.page === null) continue;
    const id = f.page.split('/')[0], phi = (f.c - (f.L ?? f.x0)) / ((f.R ?? f.x1) - (f.L ?? f.x0));
    if (!byPage.has(id)) byPage.set(id, []);
    if (f.box || (phi > 0.2 && phi < 0.8)) byPage.get(id).push(f);
  }
  let i = 0;
  bars.forEach((bar, idx) => {
    while (i < frames.length && frames[i].t < bar.t0 - 0.001) i++;
    const inside = [];
    for (let j = i; j < frames.length && frames[j].t < bar.t1; j++) if (frames[j].R !== null || frames[j].L !== null) inside.push(frames[j]);
    if (inside.length < 3) return;
    // 마디 도중에 화면이 넘어가는 영상이 있다 → 마디가 온전히 보이는 쪽을 쓴다
    const near = (a, b) => (a === null || b === null ? a === b : Math.abs(a - b) < 2);
    const groups = [];
    for (const f of inside) {
      const g = groups.find(([q]) => q.page === f.page && near(f.L, q.L) && near(f.R, q.R));
      if (g) g.push(f); else groups.push([f]);
    }
    const score = (g) => g.length * (g[0].L !== null && g[0].R !== null ? 1 : 0.15) * (g[0].page !== null ? 1 : 0.4);
    const same = groups.sort((p, q) => score(q) - score(p))[0], mid = same[same.length >> 1];
    const L = mid.L ?? mid.x0, R = mid.R ?? mid.x1;
    if (same.length < 3 || R - L < 18) return;
    // 커서 이동 곡선: 마디 안의 시간(0~1) → 이미지 안의 가로 위치(0~1)
    const curve = [];
    for (let k = 0; k <= 8; k++) {
      const t = bar.t0 + ((bar.t1 - bar.t0) * k) / 8;
      let a = same[0], b = same[same.length - 1];
      for (const f of same) { if (f.t <= t) a = f; else { b = f; break; } }
      const x = b.t > a.t ? a.c + ((b.c - a.c) * Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t)))) : a.c;
      curve.push(+Math.min(1, Math.max(0, (x - L) / (R - L))).toFixed(3));
    }
    const away = mid.page === null ? [] : byPage.get(mid.page.split('/')[0]).filter((f) => f.page !== mid.page || f.c < L - 12 || f.c > R + 12);
    // 바로 옆 마디의 하이라이트는 경계선에 살짝 번져 있으므로, 되도록 떨어진 마디에 있을 때를 고른다
    const far = (f) => Math.abs(f.t - mid.t) + (f.page === mid.page && (Math.abs((f.L ?? f.x0) - R) < 12 || Math.abs((f.R ?? f.x1) - L) < 12) ? 1000 : 0);
    const free = away.sort((p, q) => far(p) - far(q))[0];
    plans.push({ idx, a: free ?? same[0], b: free ?? same[same.length - 1], open: mid.L === null || mid.R === null, L, R, y0: mid.y0, y1: mid.y1, invert: mid.invert, curve: mid.box ? null : curve, after: mid.after });
  });
  // 마디선을 놓쳐 여러 마디가 한 장으로 잡힌 것은 틀린 악보이므로 쓰지 않는다
  const usual = median(plans.map((p) => p.R - p.L)), good = plans.filter((p) => !(p.open && p.R - p.L > usual * 3));
  plans.splice(0, plans.length, ...good);
  // 페이지를 통째로 넘기는 영상이면 페이지의 첫 마디를 표시해 둔다 → 악보 보기의 줄바꿈 단위.
  // (조금씩 밀리며 넘어가는 영상은 새 화면이 중간 마디부터 시작하므로 해당 없음)
  const flips = plans.filter((p, i) => i && p.L < plans[i - 1].L - W * 0.1);
  const clean = flips.filter((p) => p.L < W * 0.2);
  if (flips.length && clean.length >= flips.length * 0.8) for (const p of [plans[0], ...clean]) p.page = true;
  return plans;
}

/**
 * 현재 마디를 칠해 주는 하이라이트(노란 상자 등)의 색조만 걷어 낸다.
 * 밝기는 건드리지 않는다 — 회색 줄(현)이 배경으로 오인돼 지워지면 안 된다.
 */
export function removeHighlight(px, w, h, bg) {
  const bl = (bg[0] * 77 + bg[1] * 150 + bg[2] * 29) >> 8, bm = Math.max(...bg);
  let scale = [1, 1, 1];
  for (let y = 0; y < h; y++) {
    const ch = [[], [], []];
    for (let x = 0, i = y * w * 3; x < w; x += 2, i += 6) {
      const l = (px[i] * 77 + px[i + 1] * 150 + px[i + 2] * 29) >> 8;
      if (l > bl * 0.6) { ch[0].push(px[i]); ch[1].push(px[i + 1]); ch[2].push(px[i + 2]); }
    }
    if (ch[0].length > w * 0.1) {
      const v = ch.map(median), m = Math.max(...v);
      scale = v.map((c, k) => Math.min(2, Math.max(1, (m / Math.max(1, c)) * (bg[k] / bm))));
    }
    if (Math.max(...scale) < 1.04) continue;
    for (let x = 0, i = y * w * 3; x < w; x++, i += 3)
      for (let c = 0; c < 3; c++) {
        if (scale[c] < 1.03) continue;
        // 회색(음표·마디선)은 회색으로 돌아와야 하므로 나머지 두 채널 범위를 넘겨 올리지 않는다
        const o = px[i + c], p = px[i + ((c + 1) % 3)], q = px[i + ((c + 2) % 3)];
        px[i + c] = Math.max(o, Math.min(p, q), Math.min(o * scale[c], Math.max(p, q)));
      }
  }
}

function backgroundColor(buf, w, h) {
  const count = new Map();
  for (let i = 0; i < w * h * 3; i += 3 * 7) {
    const k = ((buf[i] >> 2) << 12) | ((buf[i + 1] >> 2) << 6) | (buf[i + 2] >> 2);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  const k = [...count].sort((a, b) => b[1] - a[1])[0][0];
  return [((k >> 12) & 63) * 4 + 2, ((k >> 6) & 63) * 4 + 2, (k & 63) * 4 + 2];
}

/** 프레임 번호 목록 → select 수식. ffmpeg 는 깊이 100 이 넘는 수식을 거부하므로 균형 트리로 묶는다. */
function selectExpr(list) {
  if (list.length === 1) return `eq(n\\,${list[0]})`;
  const m = list.length >> 1;
  return `(${selectExpr(list.slice(0, m))}+${selectExpr(list.slice(m))})`;
}

/** 2단계: 마디별 악보 이미지 */
async function makeTiles(file, info, fps, plans, dir, progress) {
  fs.rmSync(dir, { recursive: true, force: true });
  if (!plans.length) return { tiles: [], crop: null };
  fs.mkdirSync(dir, { recursive: true });
  const S = info.width / W;
  const y0 = Math.floor(Math.min(...plans.map((p) => p.y0)) * S), y1 = Math.min(info.height, Math.ceil(Math.max(...plans.map((p) => p.y1)) * S));
  const fw = info.width, fh = y1 - y0;

  const need = new Map(); // 프레임 번호 → 이 프레임이 필요한 마디들
  for (const p of plans) for (const f of new Set([p.a.n, p.b.n])) need.set(f, [...(need.get(f) ?? []), p]);
  const order = [...need.keys()].sort((a, b) => a - b);
  const parts = new Map();
  const out = [];

  await eachFrame(
    ['-i', file, '-an', '-vf', `fps=${fps},select='${selectExpr(order)}',format=rgb24,crop=${fw}:${fh}:0:${y0}:exact=1`,
      '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24'],
    fw * fh * 3,
    (buf, i) => {
      for (const p of need.get(order[i]) ?? []) {
        const x0 = Math.max(0, Math.round(p.L * S - 2)), x1 = Math.min(fw, Math.round(p.R * S - 2));
        const top = Math.max(0, Math.round(p.y0 * S) - y0), bot = Math.min(fh, Math.round(p.y1 * S) - y0);
        const w = x1 - x0, h = bot - top;
        const cut = Math.round(((p.a.c + p.b.c) / 2) * S) - x0;
        let t = parts.get(p);
        if (!t) parts.set(p, (t = { px: Buffer.alloc(w * h * 3), w, h, bg: backgroundColor(buf, fw, fh) }));
        // a(커서가 왼쪽) 프레임에서는 오른쪽을, b(커서가 오른쪽) 프레임에서는 왼쪽을 가져온다
        const single = p.a.n === p.b.n;
        const from = single || order[i] === p.b.n ? 0 : cut, to = single || order[i] === p.a.n ? w : cut;
        for (let y = 0; y < h; y++) {
          const s = ((y + top) * fw + x0) * 3;
          buf.copy(t.px, (y * w + from) * 3, s + from * 3, s + to * 3);
        }
        if (order[i] === p.b.n) { out.push({ p, ...t }); parts.delete(p); }
      }
      if (i % 10 === 0) progress(i / order.length);
    },
  );

  // 위아래 빈 여백을 곡 전체 기준으로 똑같이 잘라 낸다
  const hMax = Math.max(...out.map((t) => t.h));
  const ink = new Float32Array(hMax);
  for (const t of out) {
    if (!t.p.invert) removeHighlight(t.px, t.w, t.h, t.bg);
    for (let y = 0; y < t.h; y++) {
      let c = 0;
      for (let x = 0, i = y * t.w * 3; x < t.w; x++, i += 3) {
        const d = Math.abs(t.px[i] - t.bg[0]) + Math.abs(t.px[i + 1] - t.bg[1]) + Math.abs(t.px[i + 2] - t.bg[2]);
        if (d < 24) { t.px[i] = t.bg[0]; t.px[i + 1] = t.bg[1]; t.px[i + 2] = t.bg[2]; } // 압축 노이즈 제거
        else if (d > 120) c++;
      }
      // 띠의 테두리처럼 가로로 꽉 찬 줄은 내용이 아니다 (가장자리 근처일 때만)
      const edge = y < t.h * 0.06 || y > t.h * 0.94;
      if (c && !(edge && c > t.w * 0.8)) ink[y] += 1;
    }
  }
  const has = (y) => ink[y] >= Math.max(1, out.length * 0.01);
  let a = 0, b = hMax - 1;
  while (a < b && !has(a)) a++;
  while (b > a && !has(b)) b--;
  const pad = Math.round(hMax * 0.025);
  a = Math.max(0, a - pad); b = Math.min(hMax - 1, b + pad);

  const tiles = [];
  for (const t of out) {
    const hh = Math.min(t.h, b + 1) - a;
    if (hh < 10) continue;
    fs.writeFileSync(path.join(dir, `${t.p.idx}.png`), encodePng(t.px.subarray(a * t.w * 3, (a + hh) * t.w * 3), t.w, hh));
    tiles.push({ i: t.p.idx, w: t.w, h: hh, curve: t.p.curve, after: t.p.after, ...(t.p.page && { page: true }) });
  }
  tiles.sort((p, q) => p.i - q.i);
  const multi = new Set(plans.map((p) => p.y0)).size > 1 && Math.max(...plans.map((p) => p.y0)) - Math.min(...plans.map((p) => p.y0)) > 20;
  const crop = multi ? { y0: y0 / info.height, y1: y1 / info.height } : { y0: (y0 + a) / info.height, y1: (y0 + b + 1) / info.height };
  const bg = out[0].bg;
  return { tiles, crop, invert: plans[0].invert, paper: `rgb(${bg.join(',')})` };
}

/** 소리 → 화면에 그릴 파형과, 박을 맞출 때 쓸 소리의 시작점들 */
async function listen(file, duration) {
  const rate = 8000, block = 400, n = 1600, parts = [], peaks = new Float32Array(n);
  await eachFrame(['-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le'], block * 2, (b) => parts.push(Buffer.from(b)));
  const raw = Buffer.concat(parts), x = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
  for (let i = 0; i < x.length; i++) {
    const k = Math.min(n - 1, Math.floor((i / rate / duration) * n)), v = Math.abs(x[i]);
    if (v > peaks[k]) peaks[k] = v;
  }
  const max = peaks.reduce((a, b) => Math.max(a, b), 1);
  return { wave: Array.from(peaks, (v) => +(v / max).toFixed(2)), env: onsets(x, rate) };
}

export async function analyze(songDir, onProgress = () => {}) {
  const file = path.join(songDir, 'video.mp4');
  const info = probe(file);
  const fps = Math.min(30, info.fps);
  const { tracker, frames, guess } = await track(file, info, fps, (p) => onProgress('마디 인식', p * 0.55));
  const found = fitGrid(tracker.events), sure = trust(found);
  const { wave, env } = await listen(file, info.duration);
  const { segs: segments, info: phase } = alignSegments(sure >= MIN_TRUST ? found : [], frames, env);
  const bars = buildBars(segments, tracker.cover, info.duration);
  steadyBand(frames);
  const plans = planTiles(bars, frames);
  const sheet = await makeTiles(file, info, fps, plans, path.join(songDir, 'tiles'), (p) => onProgress('악보 추출', 0.55 + p * 0.35));
  onProgress('마무리', 0.92);
  const result = {
    version: ANALYSIS_VERSION,
    ...info,
    bars: bars.map((b) => [+b.t0.toFixed(4), +b.t1.toFixed(4)]),
    segments: segments.map((s) => ({ from: +s.a.toFixed(3), to: +(s.a + s.K * s.D).toFixed(3), bar: +s.D.toFixed(5), seen: s.n })),
    trust: sure,
    phase,
    ...(guess && { guess: true }), // 커서 없이 페이지 넘김으로 추정한 결과
    ...sheet,
    gap: +(((median(frames.map((f) => f.gap)) || 0) * info.width) / W).toFixed(2), // 줄(현) 간격, 원본 픽셀
    strings: median(frames.map((f) => f.lines)) || undefined, // 타브의 줄 수 (6이면 기타로 본다)
    stamp: Date.now(),
    wave,
  };
  fs.writeFileSync(path.join(songDir, 'analysis.json'), JSON.stringify(result));
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const send = (m) => (process.send ? process.send(m) : console.log(JSON.stringify(m)));
  try {
    const r = await analyze(path.resolve(process.argv[2]), (stage, pct) => send({ stage, pct }));
    send({ done: true, bars: r.bars.length, tiles: r.tiles.length });
    if (process.send) process.disconnect();
  } catch (e) {
    send({ error: String(e?.message ?? e) });
    process.exitCode = 1;
    if (process.send) process.disconnect();
  }
}
