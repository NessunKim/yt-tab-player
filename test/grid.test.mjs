import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planTiles, repairBars } from '../server/analyze.mjs';
import { alignSegments, onsets } from '../server/align.mjs';
import { Grid, barAt, buildBars, fitGrid, manualBars, tapTempo, trust } from '../shared/grid.js';

const near = (a, b, e = 0.01) => assert.ok(Math.abs(a - b) < e, `${a} ≠ ${b}`);
const events = (from, D, n, skip = []) => Array.from({ length: n }, (_, k) => ({ t: from + k * D, f: 0 })).filter((_, k) => !skip.includes(k));

test('빠진 이벤트가 있어도 마디 길이를 맞힌다', () => {
  const segs = fitGrid(events(3, 1.43, 40, [4, 5, 12, 20, 21, 33]));
  assert.equal(segs.length, 1);
  near(segs[0].D, 1.43);
  assert.equal(segs[0].K, 39);
});

test('엉뚱한 이벤트가 섞여도 흔들리지 않는다', () => {
  const segs = fitGrid([...events(3, 1.43, 40), { t: 9.4, f: 0 }, { t: 30.2, f: 0 }]);
  assert.equal(segs.length, 1);
  near(segs[0].D, 1.43);
});

test('우연히 등간격인 짧은 구간은 버리고, 진짜 템포 변화는 남긴다', () => {
  assert.equal(fitGrid([...events(0, 0.6, 4), ...events(10, 1.7, 30)]).length, 1);
  const two = fitGrid([...events(0, 2, 20), ...events(40, 1.5, 20)]);
  assert.equal(two.length, 2);
  near(two[0].D, 2);
  near(two[1].D, 1.5);
});

test('신뢰도: 근거가 적으면 낮다', () => {
  assert.equal(trust(fitGrid(events(0, 2, 4))), 0);
  assert.ok(trust(fitGrid(events(0, 2, 30))) > 0.95);
  assert.ok(trust([{ a: 0, D: 0.6, K: 100, n: 20 }]) < 0.45);
});

test('커서가 없던 구간(인트로 영상)에는 마디를 만들지 않는다', () => {
  const cover = Array.from({ length: 40 }, (_, s) => (s < 10 ? 1 : 2));
  const bars = buildBars(fitGrid(events(12, 2, 14)), cover, 40);
  near(bars[0].t0, 10);
  assert.equal(bars.length, 15);
});

test('직접 맞추기: 첫 박 하나는 위상을, 둘째부터는 템포 오차를 바로잡는다', () => {
  const one = manualBars({ bpm: 120, beats: 4, pins: [5] }, 60);
  near(one.bars[2].t0, 5);
  near(manualBars({ bpm: 119, beats: 4, pins: [5, 45] }, 60).bpm, 120);
  assert.deepEqual(manualBars({ bpm: null }, 60).bars, []);
});

test('탭 템포', () => {
  near(tapTempo([1, 1.51, 1.99, 2.5, 3.01]).bpm, 119.6, 1);
  assert.equal(tapTempo([1, 1.5]), null);
});

test('마디 조회와 박 목록', () => {
  const g = new Grid(Array.from({ length: 5 }, (_, i) => ({ t0: 1 + i * 2, t1: 3 + i * 2 })), 4);
  assert.equal(g.at(0.5), -1);
  assert.equal(g.at(3), 1);
  assert.equal(g.nearest(4.4), 2);
  assert.equal(g.bpmAt(4), 120);
  assert.deepEqual(g.beatsBetween(2.9, 3.6).map((b) => [b.t, b.beat, b.bar]), [[3, 0, 1], [3.5, 1, 1]]);
});

test('템포가 조금씩 흔들리는 연주를 따라간다', () => {
  const at = (k) => 2 * k + 0.08 * Math.sin(k / 5), segs = fitGrid(Array.from({ length: 40 }, (_, k) => ({ t: at(k), f: 0 })));
  assert.equal(segs.length, 1);
  for (let k = 0; k < 39; k++) near(barAt(segs[0], k), at(k), 0.025);
  assert.equal(fitGrid(events(0, 2, 40))[0].drift, undefined);
});

test('마디선이 아니라 첫 음에 박을 맞춘다: 소리가 그림보다 늦은 영상 포함', () => {
  const D = 1.6, beat = D / 4, n = 32, rate = 8000, rhythm = [0, 1, 1.5, 2.5, 3]; // 한 마디 안의 음 (박 단위)
  for (const late of [0, 0.19]) {
    // 커서는 마디(폭 160)를 일정하게 지나고, 첫 음표는 마디선에서 16 만큼 떨어져 있다 → 그림의 첫 박은 0.16초 뒤
    const xs = rhythm.map((r) => 16 + (r / 4) * 160), frames = [];
    for (let i = 0; i < n * D * 30; i++) {
      const t = i / 30, k = Math.floor(t / D), c = (t / D - k) * 160;
      frames.push({ t, c, L: 0, R: 160, x0: 0, x1: 160, gap: 12, page: `${k}/0`, notes: { all: xs, heads: [xs[0]] } });
    }
    const pcm = new Int16Array(Math.round((n + 1) * D * rate));
    for (let k = 0; k < n; k++) for (const r of rhythm) {
      const s = Math.round((k * D + r * beat + 0.16 + late) * rate);
      for (let j = 0; j < 1200 && s + j < pcm.length; j++) pcm[s + j] += 12000 * Math.exp(-j / 300) * Math.sin(j * 0.5);
    }
    const { segs } = alignSegments([{ a: 0, D, K: n, n: n + 1, pts: [] }], frames, onsets(pcm, rate));
    near(segs[0].a, 0.16 + late, 0.02);
  }
});

test('가짜 마디선은 지우고 놓친 마디선은 채운다', () => {
  // 마디 폭 200, 마디 길이 2초. 셋째 마디 안(x=520)에 가짜 선이 있고, 다섯째와 여섯째 사이(x=1000)의 선은 놓쳤다
  const lines = [0, 200, 400, 520, 600, 800, 1200], frames = [];
  for (let i = 0; i < 235; i++) {
    const t = i / 20, c = t * 100 + 1, k = lines.findLastIndex((x) => x <= c);
    frames.push({ t, c, page: '1/0', x0: 0, x1: 1200, L: lines[k], R: lines[k + 1] });
  }
  const bars = Array.from({ length: 6 }, (_, i) => ({ t0: i * 2 + 0.1, t1: i * 2 + 2.1 }));
  const spans = [...new Set(repairBars(bars, frames).map((f) => `${Math.round(f.L / 10) * 10}-${Math.round(f.R / 10) * 10}`))];
  assert.deepEqual(spans, ['0-200', '200-400', '400-600', '600-800', '800-1000', '1000-1200']);
});

test('마디를 하나도 못 찾아도 분석이 죽지 않는다', () => {
  assert.deepEqual(planTiles([], [{ t: 0, c: 10, page: '1/0', L: 0, R: 100 }, { t: 0.1, c: 101, page: '1/0', L: 100, R: 200 }]), []);
});
