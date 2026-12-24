// 합성한 타브 영상(프레임 배열)으로 "페이지 → 커서 → 마디" 인식 전체를 확인한다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BarTracker, buildBars, fitGrid, trust } from '../shared/grid.js';
import { PageReader, paceByPages } from '../shared/pages.js';

const W = 640, H = 120, FPS = 30, TOP = 40, GAP = 12, BARS = [20, 170, 320, 470, 620];

/** 4줄 타브 한 화면. page 마다 음표 위치가 다르다. */
function draw({ page = 0, cursor = null, box = null, dark = false, cursorRgb = [60, 60, 230] }) {
  const data = new Uint8Array(W * H * 4).fill(255);
  const px = (x, y, rgb) => { const i = (y * W + x) * 4; rgb.forEach((v, c) => { data[i + c] = v; }); };
  const fill = (x0, x1, y0, y1, rgb) => { for (let y = y0; y <= y1; y++) for (let x = Math.max(0, Math.round(x0)); x <= Math.min(W - 1, Math.round(x1)); x++) px(x, y, rgb); };
  fill(0, W - 1, 0, H - 1, [246, 246, 246]);
  if (box) fill(box[0], box[1], TOP - 10, TOP + 3 * GAP + 20, [250, 245, 170]);
  for (let s = 0; s < 4; s++) fill(4, W - 5, TOP + s * GAP, TOP + s * GAP, [110, 110, 110]);
  for (const b of BARS) fill(b, b + 1, TOP, TOP + 3 * GAP, [40, 40, 40]);
  for (let b = 0; b < 4; b++) {
    for (let k = 0; k < 6; k++) {
      const x = BARS[b] + 16 + k * 22 + ((page * 7 + b * 3 + k * page) % 5) * 3, s = (page + b + k) % 4;
      fill(x - 3, x + 3, TOP + s * GAP - 4, TOP + s * GAP + 4, [30, 30, 30]);
      fill(x, x, TOP + 3 * GAP + 8, TOP + 3 * GAP + 24, [30, 30, 30]);
    }
  }
  if (cursor !== null) fill(cursor - 1, cursor + 1, TOP - 12, TOP + 3 * GAP + 14, cursorRgb);
  if (dark) for (let i = 0; i < data.length; i++) if (i % 4 < 3) data[i] = 255 - data[i];
  return { data, width: W, height: H };
}

/** 마디 길이 D 초, total 마디짜리 곡을 그려 가며 인식기에 통과시킨다 */
function play(D, total, style) {
  const out = [], reader = new PageReader((r) => out.push(...r));
  for (let n = 0; n < total * D * FPS; n++) {
    const t = n / FPS, bar = Math.floor(t / D), f = t / D - bar, L = BARS[bar % 4], R = BARS[(bar % 4) + 1];
    reader.push(n, t, draw({ page: Math.floor(bar / 4), ...style({ x: L + (R - L) * f, L, R, f }) }));
  }
  reader.flush();
  return out;
}

function grid(records, duration) {
  const tracker = new BarTracker();
  for (const r of records) tracker.push({ t: r.t, bars: r.bars, cursor: r.c, width: W, page: r.page });
  const segs = fitGrid(tracker.events);
  return { segs, sure: trust(segs), bars: buildBars(segs, tracker.cover, duration) };
}

function check(D, total, style) {
  const { segs, sure, bars } = grid(play(D, total, style), total * D);
  assert.equal(segs.length, 1);
  assert.ok(Math.abs(segs[0].D - D) < 0.005, `마디 길이 ${segs[0].D} ≠ ${D}`);
  assert.ok(sure > 0.8, `신뢰도 ${sure}`);
  assert.equal(bars.length, total);
  bars.forEach((b, i) => assert.ok(Math.abs(b.t0 - i * D) < 0.06, `${i + 1}번째 마디 ${b.t0} ≠ ${i * D}`));
}

test('커서 선이 지나가는 영상', () => check(1.4, 16, ({ x }) => ({ cursor: x })));
test('어두운 배경', () => check(1.4, 16, ({ x }) => ({ cursor: x, dark: true })));
test('회색 커서 + 하이라이트 상자', () => check(1.7, 16, ({ x, L, R }) => ({ cursor: x, box: [L, R], cursorRgb: [150, 170, 175] })));
test('하이라이트 상자만 있는 영상', () => check(1.7, 16, ({ L, R }) => ({ box: [L, R] })));
test('음표마다 건너뛰는 커서', () => check(1.6, 16, ({ L, R, f }) => ({ cursor: L + 8 + ((R - L) * Math.floor(f * 8)) / 8 })));

test('줄이 아주 옅은 6줄 기타 악보: 줄마다 쌓인 코드를 마디선으로 착각하지 않는다', () => {
  const D = 1.6, total = 16, gap = 10, top = 30, out = [], reader = new PageReader((r) => out.push(...r), true);
  for (let n = 0; n < total * D * FPS; n++) {
    const t = n / FPS, bar = Math.floor(t / D), page = Math.floor(bar / 4), data = new Uint8Array(W * H * 4).fill(255);
    const fill = (x0, x1, y0, y1, rgb) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) data.set(rgb, (y * W + x) * 4); };
    fill(0, W - 1, 0, H - 1, [252, 252, 252]);
    fill(BARS[bar % 4], BARS[(bar % 4) + 1], top - 12, H - 8, [252, 238, 238]); // 현재 마디를 칠하는 옅은 분홍 상자
    for (let s = 0; s < 6; s++) fill(4, W - 5, top + s * gap, top + s * gap, [238, 238, 238]);
    for (const b of BARS) fill(b, b, top, top + 5 * gap, [236, 232, 232]);
    for (let b = 0; b < 4; b++) for (let k = 0; k < 5; k++) {
      const x = BARS[b] + 18 + k * 25 + ((page * 7 + b * 3 + k * page) % 5) * 3;
      for (let s = 0; s < 6; s++) { fill(x - 2, x - 2, top + s * gap - 4, top + s * gap + 4, [40, 40, 40]); fill(x - 1, x + 2, top + s * gap - 1, top + s * gap + 1, [40, 40, 40]); }
    }
    reader.push(n, t, { data, width: W, height: H });
  }
  reader.flush();
  assert.equal(out.find((r) => r.c !== null).lines, 6);
  const { segs, sure, bars } = grid(out, total * D);
  assert.equal(segs.length, 1);
  assert.ok(Math.abs(segs[0].D - D) < 0.005, `마디 길이 ${segs[0].D}`);
  assert.ok(sure > 0.8, `신뢰도 ${sure}`);
  assert.equal(bars.length, total);
});

test('커서가 없으면 페이지 넘김으로 추정한다', () => {
  const records = play(1.5, 32, () => ({}));
  assert.ok(records.every((r) => r.c === null));
  const { segs } = grid(paceByPages(records.filter((r) => r.rows), W), 48);
  assert.ok(Math.abs(segs[0].D - 1.5) < 0.01, `마디 길이 ${segs[0].D}`);
});

test('악보가 없는 화면에서는 아무것도 만들지 않는다', () => {
  const out = [], reader = new PageReader((r) => out.push(...r));
  for (let n = 0; n < 60; n++) reader.push(n, n / FPS, { data: Uint8Array.from({ length: W * H * 4 }, (_, i) => (i * 37 + n * 11) % 251), width: W, height: H });
  reader.flush();
  assert.equal(out.length, 60);
  assert.ok(out.every((r) => r.c === null));
});
