/**
 * 마디선을 지난 시각은 첫 박이 아니다. 악보에는 마디선과 첫 음표 사이에 여백이 있어서 커서가 0.1~0.25초 먼저 지나간다.
 * 그대로 쓰면 메트로놈이 통째로 이르게 들리므로, 두 가지로 첫 박을 다시 맞춘다.
 *   1) 그림: 커서가 그 마디의 첫 음표에 닿는 시각
 *   2) 그림과 소리의 어긋남: 커서가 음표들을 지난 시각과 실제 음의 시작을 겹쳐 본다. (0.2초씩 밀린 영상도 있다)
 *   3) 소리: 1+2 근처에서 박마다 소리가 가장 세게 시작되는 지점 → 수 ms 단위로 정확해진다
 */
import { barAt, median } from '../shared/grid.js';

export const ONSET_HZ = 200;

/** 16비트 모노 샘플 → 소리가 커지는 정도 (초당 200칸) */
export function onsets(x, rate) {
  const hop = rate / ONSET_HZ, n = Math.floor(x.length / hop), e = new Float32Array(n), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 1; k < hop; k++) { const v = x[i * hop + k] - x[i * hop + k - 1]; s += v * v; }
    e[i] = Math.log(1 + s);
  }
  for (let i = 3; i < n; i++) out[i] = Math.max(0, e[i] - (e[i - 1] + e[i - 2] + e[i - 3]) / 3);
  return out;
}

/** 흐르지 않고 음표에서 음표로 건너뛰는 커서인가: 움직인 거리의 대부분이 한 프레임짜리 큰 이동이다 */
function isHopping(frames) {
  let big = 0, all = 0;
  for (let i = 1; i < frames.length; i++) {
    const dx = frames[i].c - frames[i - 1].c;
    if (frames[i].page !== frames[i - 1].page || dx <= 0) continue;
    all += dx;
    if (dx > frames[i].gap * 1.1) big += dx;
  }
  return big > all * 0.6;
}

/** 그림으로 본 첫 박의 지연(초). 가장 많은 마디가 동의하는 값. @returns {{at:number, share:number}|null} */
function fromHeads(bars, frames, hopping) {
  const lags = [];
  let i = 0;
  for (const { t0, t1 } of bars) {
    while (i < frames.length && frames[i].t < t0 - 0.1) i++;
    // 경계 근처의 프레임은 아직 앞 마디일 수 있으므로, 마디 중간에서 본 마디선과 같은 것만 센다
    const mid = frames.find((f, j) => j >= i && f.t >= t0 + (t1 - t0) * 0.4);
    if (!mid || mid.t > t1 || mid.box || !mid.notes) continue;
    const lo = mid.L ?? mid.x0, head = mid.notes.heads.find((h) => h > lo && (mid.R === null || h < mid.R));
    if (head === undefined) continue;
    let p = null;
    for (let j = i; j < frames.length && frames[j].t < t1; j++) {
      const f = frames[j];
      if (f.L !== mid.L || f.page !== mid.page) continue;
      // 건너뛰는 커서는 음표 바로 앞에 내려앉기도 한다
      if (f.c < head - (hopping ? f.gap * 1.2 : 0)) { p = f; continue; }
      lags.push((p && f.t - p.t < 0.1 ? p.t + (f.t - p.t) * Math.min(1, (head - p.c) / (f.c - p.c)) : f.t) - t0);
      break;
    }
  }
  if (lags.length < 4) return null;
  const width = median(bars.map((b) => b.t1 - b.t0)) * 0.035;
  const best = lags.map((v) => lags.filter((w) => Math.abs(w - v) < width)).sort((a, b) => b.length - a.length)[0];
  return { at: median(best), share: best.length / bars.length };
}

/** 커서가 음표들을 지나간 시각 */
function noteTimes(frames, hopping) {
  const out = [];
  for (let i = 1; i < frames.length; i++) {
    const p = frames[i - 1], f = frames[i], dx = f.c - p.c;
    if (f.box || !f.notes || f.t - p.t > 0.12) continue;
    if (hopping) {
      if ((f.page !== p.page || Math.abs(dx) > f.gap * 0.5) && f.notes.all.some((x) => Math.abs(x - f.c) < f.gap * 0.7)) out.push(f.t);
    } else if (f.page === p.page && dx > 0) for (const x of f.notes.all) if (x > p.c && x <= f.c) out.push(p.t + ((x - p.c) / dx) * (f.t - p.t));
  }
  return out;
}

/**
 * 그림보다 소리가 얼마나 늦은가(초)의 후보들. 리듬이 단순하면 한 박이나 반 박 밀려도 똑같이 잘 겹치므로 여러 개일 수 있다.
 */
function soundLags(frames, env, hopping) {
  const times = noteTimes(frames, hopping);
  if (times.length < 80) return [0];
  const curve = [];
  for (let k = -40; k <= 40; k++) {
    let s = 0;
    for (const t of times) { const i = Math.round((t + k / 100) * ONSET_HZ); if (i > 0 && i < env.length - 1) s += Math.max(env[i - 1], env[i], env[i + 1]); }
    curve.push(s);
  }
  const top = Math.max(...curve), mid = median(curve);
  if (top < mid * 1.35) return [0];
  const isPeak = (v, i) => v >= Math.max(...curve.slice(Math.max(0, i - 4), i + 5)) && v - mid > (top - mid) * 0.8;
  return [0, ...curve.flatMap((v, i) => (isPeak(v, i) ? [(i - 40) / 100] : []))];
}

/** 박마다 off 만큼 뒤에서 소리가 시작되는 정도의 평균 */
function score(bars, env, off) {
  let s = 0, c = 0;
  for (const { t0, t1 } of bars) {
    for (let b = 0; b < 4; b++) {
      const i = Math.round((t0 + ((t1 - t0) * b) / 4 + off) * ONSET_HZ);
      if (i > 0 && i < env.length - 1) { s += Math.max(env[i], 0.8 * env[i - 1], 0.8 * env[i + 1]); c++; }
    }
  }
  return c ? s / c : 0;
}

/** center ± reach(박) 안에서 소리와 가장 잘 맞는 지연. sharp = 평소 대비 얼마나 뚜렷한가 */
function fromSound(bars, env, center, reach) {
  const beat = median(bars.map((b) => b.t1 - b.t0)) / 4, step = 1 / ONSET_HZ, whole = [];
  for (let o = -beat / 2; o < beat / 2; o += step) whole.push(score(bars, env, center + o));
  let best = { v: 0, raw: 0, off: center };
  for (let o = -reach * beat; o <= reach * beat; o += step) {
    const raw = score(bars, env, center + o), v = raw * Math.exp(-((o / beat / 0.3) ** 2));
    if (v > best.v) best = { v, raw, off: center + o };
  }
  return { off: best.off, sharp: best.raw / (median(whole) || 1) };
}

const SHARP = 1.35;

/**
 * 각 템포 구간의 시작 시각을 첫 박에 맞춘다.
 * @param segs fitGrid 결과  @param frames 커서 기록  @param env onsets() 결과
 */
export function alignSegments(segs, frames, env) {
  const barsOf = (s) => Array.from({ length: s.K }, (_, k) => ({ t0: barAt(s, k), t1: barAt(s, k + 1) }));
  // 관측된 흔들림을 따라갈지, 일정한 템포로 볼지는 어느 쪽이 소리와 더 잘 맞는지로 정한다
  segs = segs.map((s) => {
    if (!s.drift) return s;
    const flat = { ...s, drift: undefined }, wide = (q) => fromSound(barsOf(q), env, s.D * 0.04, 0.5).sharp;
    return wide(s) > wide(flat) * 1.08 ? s : flat;
  });
  const all = segs.flatMap(barsOf);
  if (!all.length) return { segs, info: null };
  const beat = median(all.map((b) => b.t1 - b.t0)) / 4, hopping = isHopping(frames), seen = fromHeads(all, frames, hopping);
  const first = seen && seen.share > 0.25 ? seen.at : beat * 0.15;
  // 어긋남이 작을수록 있을 법하고, 박마다 소리가 뚜렷하게 맞아떨어질수록 믿을 만하다
  const { lag, song } = soundLags(frames, env, hopping)
    .map((l) => ({ lag: l, song: fromSound(all, env, first + l, 0.35) }))
    .reduce((a, b) => (b.song.sharp * Math.exp(-((b.lag / 0.35) ** 2)) > a.song.sharp * Math.exp(-((a.lag / 0.35) ** 2)) ? b : a));
  const center = first + lag;
  const base = song.sharp > SHARP ? song.off : center;
  return {
    segs: segs.map((s) => {
      const bars = barsOf(s), own = bars.length >= 8 ? fromSound(bars, env, base, 0.15) : null;
      return { ...s, a: s.a + (own && own.sharp > SHARP ? own.off : base) };
    }),
    info: { seen: seen && [+seen.at.toFixed(3), +seen.share.toFixed(2)], lag, sound: [+song.off.toFixed(3), +song.sharp.toFixed(2)], beat: +beat.toFixed(3), hopping, drift: segs.filter((s) => s.drift).length },
  };
}
