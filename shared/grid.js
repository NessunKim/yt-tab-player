/**
 * 커서/마디선 관측값 → 마디 경계 이벤트 → 마디 그리드. (DOM 의존 없음)
 *
 *  BarTracker : 프레임 관측을 순서대로 받아 "마디가 바뀐 순간"을 모은다. 재생하면서 계속 쌓인다.
 *  fitGrid    : 이벤트들을 일정 템포 구간(segment)들로 맞춘다. 빠진 이벤트·잘못된 이벤트에 강하다.
 *  buildBars  : segment → 실제 마디 목록 [{t0, t1}]
 *  manualBars : BPM + 기준점(pin)으로 만드는 수동 그리드
 *  Grid       : 마디/박 조회
 */
const median = (a) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const MIN_BAR = 0.45; // 이보다 가까운 두 이벤트는 같은 마디선이다
const SAME = 0.2;     // 반복 재생으로 같은 이벤트를 다시 봤다고 볼 간격

class BarTracker {
  /** @param {{events?:{t:number,f:number,n:number}[], cover?:number[]}} [saved] */
  constructor(saved) {
    this.events = saved?.events?.map((e) => ({ ...e })) ?? [];
    this.cover = saved?.cover?.slice() ?? []; // 초 단위: 0 안 봄 / 1 봤는데 커서 없음 / 2 커서 있음
    this.prev = null;
    this.page = [];
    this.lastEventT = -1;
  }
  toJSON() {
    return { events: this.events.map((e) => ({ t: +e.t.toFixed(3), f: e.f, n: e.n })), cover: this.cover };
  }
  /** 탐색(seek) 등으로 시간이 끊겼을 때 */
  cut() { this.prev = null; this.lastEventT = -1; }

  /**
   * @param {{t:number, bars:number[], cursor:number|null, width:number, page?:string}} r  page = 같은 악보 화면임을 아는 경우의 식별자
   * @returns {{t:number, flip:boolean, L:number|null, R:number|null, phi:number|null, event:null|{t:number,flip:boolean}}}
   */
  push(r) {
    const sec = Math.floor(r.t);
    while (this.cover.length <= sec) this.cover.push(0);
    if (this.prev && (r.t <= this.prev.t || r.t - this.prev.t > 0.7)) this.cut();
    if (r.cursor === null) {
      if (this.cover[sec] !== 2) this.cover[sec] = 1;
      if (this.prev && r.t - this.prev.t > 0.4) this.cut();
      return { t: r.t, L: null, R: null, phi: null, event: null };
    }
    this.cover[sec] = 2;

    // 커서가 마디선 위에 겹치면 그 마디선이 순간적으로 안 보인다. 같은 페이지에서 본 마디선은 기억해 둔다.
    const tol = r.width * 0.005;
    const common = r.bars.filter((b) => this.page.some((p) => Math.abs(p - b) <= tol)).length;
    const same = r.page !== undefined ? r.page === this.pageId : r.bars.length > 0 && common >= Math.max(1, r.bars.length * 0.6);
    this.pageId = r.page;
    if (r.page !== undefined) this.page = r.bars;
    else if (same) {
      this.page = this.page.slice();
      for (const b of r.bars) if (!this.page.some((p) => Math.abs(p - b) <= tol * 2)) this.page.push(b);
      this.page.sort((a, b) => a - b);
    } else this.page = r.bars.slice();

    const c = r.cursor;
    let L = null, R = null;
    for (const b of this.page) { if (b <= c) L = b; else { R = b; break; } }
    const phi = L !== null && R !== null ? (c - L) / (R - L) : null;

    let ev = null;
    const p = this.prev;
    if (p) {
      const mid = (p.t + r.t) / 2;
      // 전환 효과 때문에 몇 프레임을 건너뛰었다면 넘긴 시각이 정확하지 않으므로 위상 기준(flip)으로 쓰지 않는다
      if (c < p.c - r.width * 0.06) ev = { t: mid, flip: r.t - p.t < 0.1 };
      else if (same) {
        const x = this.page.find((b) => b > p.c && b <= c);
        if (x !== undefined) ev = { t: p.t + ((x - p.c) / Math.max(0.01, c - p.c)) * (r.t - p.t), flip: false };
      }
      // 커서는 고정되고 악보가 흐르는 영상
      if (!ev && phi !== null && p.phi !== null && phi < p.phi - 0.3) ev = { t: mid, flip: false };
    }
    if (ev && this.lastEventT >= 0 && ev.t - this.lastEventT < MIN_BAR) {
      if (ev.flip) { this.lastEventT = ev.t; this.#replaceLast(ev); }
      ev = null;
    }
    if (ev) { this.lastEventT = ev.t; this.#record(ev); }
    this.prev = { t: r.t, c, phi };
    return { t: r.t, L, R, phi, event: ev };
  }

  #record(ev) {
    const i = this.events.findIndex((e) => Math.abs(e.t - ev.t) < SAME);
    if (i >= 0) {
      const e = this.events[i], n = Math.min(e.n, 7);
      e.t = (e.t * n + ev.t) / (n + 1); e.n = n + 1; e.f = e.f || ev.flip ? 1 : 0;
      this.last = e;
    } else {
      this.last = { t: ev.t, f: ev.flip ? 1 : 0, n: 1 };
      this.events.push(this.last);
      this.events.sort((a, b) => a.t - b.t);
    }
  }
  #replaceLast(ev) {
    if (this.last && this.last.n === 1) { this.last.t = ev.t; this.last.f = 1; }
  }
  /** 곡 전체 대비 관측한 비율 */
  coverage(duration) {
    if (!duration) return 0;
    let c = 0;
    for (const v of this.cover) if (v) c++;
    return Math.min(1, c / Math.max(1, Math.floor(duration)));
  }
}

/** 최소제곱 직선 t = a + k*D */
function lsq(pts) {
  const n = pts.length;
  let sk = 0, st = 0, skk = 0, skt = 0;
  for (const { k, t } of pts) { sk += k; st += t; skk += k * k; skt += k * t; }
  const den = n * skk - sk * sk;
  if (!den) return null;
  const D = (n * skt - sk * st) / den;
  return { D, a: (st - D * sk) / n };
}

/**
 * @param {{t:number,f?:number}[]} events
 * @returns {{a:number, D:number, K:number, n:number, pts:{k,t}[]}[]}  마디 k(0..K)의 시작 = a + k*D
 */
function fitGrid(events) {
  const ev = events.slice().sort((x, y) => x.t - y.t);
  const segs = [];
  let i = 0;
  while (i < ev.length - 2) {
    // 이 근처의 마디 길이: 이벤트가 빠지면 2배, 3배가 되므로 중앙값에서 출발해 정수비를 허용한다.
    const diffs = [];
    for (let j = i; j < Math.min(ev.length - 1, i + 10); j++) diffs.push(ev[j + 1].t - ev[j].t);
    let D = median(diffs);
    const near = diffs.map((d) => d / Math.max(1, Math.round(d / D))).filter((d) => Math.abs(d - D) < D * 0.15);
    D = median(near.length ? near : diffs);
    if (!(D > MIN_BAR && D < 12)) { i++; continue; }

    const pts = [{ k: 0, t: ev[i].t, f: ev[i].f }];
    let fit = { a: ev[i].t, D };
    let miss = 0, firstMiss = -1, j = i + 1;
    for (; j < ev.length; j++) {
      const last = pts[pts.length - 1];
      // 멀리 떨어진 이벤트는 누적 오차를 피하려고 직전 인라이어를 기준으로 센다
      const k = Math.round((ev[j].t - fit.a) / fit.D);
      const res = Math.abs(ev[j].t - (fit.a + k * fit.D));
      if (k > last.k && res < Math.min(0.14, fit.D * 0.1)) {
        pts.push({ k, t: ev[j].t, f: ev[j].f });
        if (pts.length >= 3) fit = lsq(pts) ?? fit;
        miss = 0; firstMiss = -1;
      } else {
        if (!miss) firstMiss = j;
        if (++miss >= 3) break;
      }
    }
    if (pts.length >= 3) {
      segs.push({ a: fit.a, D: fit.D, K: pts[pts.length - 1].k, n: pts.length, pts });
    }
    const next = firstMiss > 0 ? firstMiss : j;
    i = pts.length >= 3 ? Math.max(i + 1, next) : i + 1;
  }
  return tidy(segs).map((s) => ({ ...s, drift: drift(s) }));
}

/**
 * 메트로놈 없이 연주한 곡은 템포가 조금씩 흔들린다. 관측값들이 직선에서 "한쪽으로 몰려" 벗어나면 그 흐름을 따라간다.
 * @returns {number[]|undefined} 마디선 k 마다 더할 시간(초). 일정한 템포면 없음
 */
function drift({ a, D, K, pts }) {
  if (pts.length < 8) return undefined;
  const res = pts.map((p) => ({ k: p.k, r: p.t - (a + p.k * D) })), out = [];
  for (let k = 0; k <= K; k++) {
    // 가까운 마디일수록 크게 치는 국소 직선 맞춤
    let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const { k: q, r } of res) {
      const d = Math.abs(q - k) / 6;
      if (d >= 1) continue;
      const w = (1 - d ** 3) ** 3, x = q - k;
      sw += w; sx += w * x; sy += w * r; sxx += w * x * x; sxy += w * x * r;
    }
    const den = sw * sxx - sx * sx;
    out.push(den > 1e-6 ? (sxx * sy - sx * sxy) / den : sw ? sy / sw : NaN);
  }
  for (let k = 1; k <= K; k++) if (Number.isNaN(out[k])) out[k] = out[k - 1];
  const rms = (l) => Math.sqrt(l.reduce((s, v) => s + v * v, 0) / l.length);
  return rms(out) > 0.018 ? out : undefined;
}

/** 구간 s 의 k 번째 마디선 시각 */
const barAt = (s, k) => s.a + k * s.D + (s.drift?.[k] ?? 0);

/** 곡의 주된 템포(±5%)에 속하는 구간들 */
const mainTempo = (segs) => segs
  .map((s) => segs.filter((q) => Math.abs(q.D / s.D - 1) < 0.05))
  .sort((a, b) => b.reduce((n, s) => n + s.n, 0) - a.reduce((n, s) => n + s.n, 0))[0] ?? [];

/** 잘못 읽은 이벤트 몇 개가 우연히 등간격이 되어 생긴 구간을 버린다. 템포가 정말 바뀌는 곡은 근거가 충분하므로 남는다. */
function tidy(segs) {
  const main = mainTempo(segs), best = main.reduce((m, s) => (!m || s.n > m.n ? s : m), null);
  return segs.filter((s) => {
    const seen = s.n / (s.K + 1), off = Math.abs(s.D / best.D - 1);
    return off < 0.015 || (main.includes(s) ? seen >= 0.5 : s.n >= 6 && seen >= 0.7);
  });
}

/**
 * 자동 인식 결과를 믿어도 되는가 (0~1): 만들어진 마디 가운데 실제로 경계를 확인한 비율 × 템포의 일관성.
 * 낮으면 틀린 마디를 보여 주느니 "인식 못 함"으로 두고 직접 맞추게 하는 편이 낫다.
 */
function trust(segs) {
  if (segs.reduce((n, s) => n + s.n, 0) < 6) return 0;
  const sum = (l, f) => l.reduce((n, s) => n + f(s), 0);
  const seen = sum(segs, (s) => s.n) / sum(segs, (s) => s.K + 1);
  const solid = sum(segs.filter((s) => s.n >= 5), (s) => s.n) / sum(segs, (s) => s.n);
  return +(seen * solid).toFixed(3);
}

/**
 * 관측한 구간은 그대로, 아직 안 본 구간은 같은 템포로 연장한다.
 * "봤는데 커서가 없던" 구간(인트로 영상, 아웃트로)에는 마디를 만들지 않는다.
 */
function buildBars(segs, cover, duration, nudge = 0) {
  const ok = (t) => t >= 0 && t < duration && cover[Math.floor(t)] !== 1;
  const bars = [];
  const add = (t0, t1) => bars.push({ t0, t1 });
  segs.forEach((s, si) => {
    const end = bars.length ? bars[bars.length - 1].t1 : 0;
    const hasPrev = bars.length > 0;
    const from = barAt(s, 0), gap = from - end;
    if (hasPrev && gap > 0.05 && gap <= s.D * 1.5 && ok(end + gap / 2)) add(end, from);
    else {
      const back = [];
      for (let t = from - s.D; t >= end - (hasPrev ? 0.3 * s.D : 0.02) && ok(t + s.D / 2); t -= s.D) back.push(t);
      back.reverse().forEach((t) => add(Math.max(t, end), t + s.D));
    }
    for (let k = 0; k < s.K; k++) add(barAt(s, k), barAt(s, k + 1));
    const next = segs[si + 1];
    const lim = next ? barAt(next, 0) : duration;
    let t = barAt(s, s.K);
    while (t + s.D * 0.65 <= lim && ok(t + s.D / 2)) { add(t, t + s.D); t += s.D; }
  });
  // 겹침 정리
  const out = [];
  for (const b of bars) {
    const last = out[out.length - 1];
    if (last && b.t0 < last.t1 - 1e-6) { if (b.t0 <= last.t0 + 0.05) continue; last.t1 = b.t0; }
    if (b.t1 - b.t0 > 0.15) out.push({ t0: b.t0 + nudge, t1: Math.min(duration, b.t1 + nudge) });
  }
  return out;
}

/**
 * 수동 그리드. pins = 사용자가 "여기가 마디 시작"이라고 찍은 시각들.
 * 첫 pin은 위상을, 둘 이상이면 BPM 오차까지 보정한다 → 곡 뒷부분에서 한 번 더 찍을수록 정확해진다.
 */
function manualBars({ bpm, beats = 4, pins = [] }, duration, nudge = 0) {
  if (!(bpm > 20) || !duration) return { bars: [], bpm };
  let D = (60 / bpm) * beats, a = pins.length ? pins[0] : 0;
  if (pins.length >= 2) {
    const s = [...pins].sort((x, y) => x - y);
    const pts = [{ k: 0, t: s[0] }];
    for (let i = 1; i < s.length; i++) {
      const fit = pts.length >= 2 ? lsq(pts) : { a: s[0], D };
      const k = Math.round((s[i] - fit.a) / fit.D);
      if (k > pts[pts.length - 1].k) pts.push({ k, t: s[i] });
    }
    const fit = pts.length >= 2 ? lsq(pts) : null;
    if (fit) { D = fit.D; a = fit.a; }
  }
  const bars = [];
  for (let t = a - Math.floor(a / D + 1e-6) * D; t + D * 0.5 < duration; t += D)
    bars.push({ t0: t + nudge, t1: Math.min(duration, t + D + nudge) });
  return { bars, bpm: (60 * beats) / D };
}

/** 탭 템포: 찍은 시각들(미디어 시간)에서 박 간격을 추정 */
function tapTempo(taps) {
  if (taps.length < 3) return null;
  const pts = taps.map((t, k) => ({ k, t }));
  const f = lsq(pts);
  return f && f.D > 0.15 ? { bpm: 60 / f.D, start: f.a } : null;
}

class Grid {
  constructor(bars = [], beats = 4) { this.bars = bars; this.beats = beats; }
  get length() { return this.bars.length; }
  /** t가 속한(또는 직전) 마디 번호. 첫 마디 이전이면 -1 */
  at(t) {
    const b = this.bars;
    let lo = 0, hi = b.length - 1, r = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m].t0 <= t + 1e-3) { r = m; lo = m + 1; } else hi = m - 1; }
    return r;
  }
  /** t와 가장 가까운 마디 경계의 번호 */
  nearest(t) {
    const i = this.at(t);
    if (i < 0) return 0;
    if (i + 1 < this.length && this.bars[i + 1].t0 - t < t - this.bars[i].t0) return i + 1;
    return i;
  }
  bpmAt(t) {
    const b = this.bars[Math.max(0, this.at(t))];
    return b ? (60 * this.beats) / (b.t1 - b.t0) : null;
  }
  /** (from, to] 구간의 박 목록 → 메트로놈 */
  beatsBetween(from, to) {
    const out = [];
    for (let i = Math.max(0, this.at(from)); i < this.length && this.bars[i].t0 <= to; i++) {
      const { t0, t1 } = this.bars[i];
      for (let k = 0; k < this.beats; k++) {
        const t = t0 + ((t1 - t0) * k) / this.beats;
        if (t > from && t <= to) out.push({ t, beat: k, bar: i });
      }
    }
    return out;
  }
}

export { BarTracker, fitGrid, barAt, trust, buildBars, manualBars, tapTempo, Grid, median };
