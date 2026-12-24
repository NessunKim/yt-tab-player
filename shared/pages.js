/**
 * 연속된 프레임에서 "같은 악보 화면(페이지)"을 묶고, 그 안에서 움직이는 것 = 재생 커서를 찾는다.
 *
 *  1) 한 페이지가 보이는 동안의 프레임들을 열 프로필의 중앙값으로 합치면 커서가 지워진 페이지가 된다.
 *  2) 각 프레임에서 이것을 빼면 커서만 남는다 → 커서의 색·투명도·모양에 의존하지 않는다.
 *       가는 차이 = 커서 선,  넓은 차이 = 현재 마디를 칠하는 하이라이트 상자
 *  3) 한 장만 보면 엉뚱한 것도 섞이므로, "왼쪽에서 오른쪽으로 꾸준히 움직이는 하나의 경로"를 페이지 전체에서 고른다.
 */
import { findBars, findColorCursor, findFaintBars, findNotes, findStaff, readStave, runs } from './detect.js';

const med = (a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; };

export class PageReader {
  /**
   * @param {(records:object[]) => void} emit 시간순으로, 페이지가 끝날 때마다 호출된다
   * @param {boolean} [faint] 줄이 아주 옅은 악보
   */
  constructor(emit, faint = false) {
    this.emit = emit;
    this.faint = faint;
    this.page = null;
    this.wait = 0;
    this.id = 0;
    this.steps = []; // 최근 프레임들의 순간 변화량 → 배경이 비치는 영상의 평소 흔들림을 안다
  }

  push(n, t, img) {
    const p = this.page;
    if (p) {
      const st = p.staff.staves.map((s) => readStave(img, s, p.staff.invert));
      if (this.#same(p, st) && !this.#drifted(p, img)) { p.frames.push({ n, t, st }); this.#trim(p); return; }
      this.flush();
    }
    if (!this.page && this.wait > 0 && --this.wait) { this.emit([{ n, t, c: null, bars: [] }]); return; }
    const staff = findStaff(img, this.faint);
    if (!staff) { this.wait = 3; this.emit([{ n, t, c: null, bars: [] }]); return; }
    const st = staff.staves.map((s) => readStave(img, s, staff.invert));
    this.page = { id: ++this.id, staff, w: img.width, ref: st, frames: [{ n, t, st }] };
  }

  /** 음표 배치가 그대로인가. 배경색이 아니라 주변과의 명암만 비교하므로 하이라이트 이동에는 반응하지 않는다. */
  #same(p, st) {
    const change = (ref) => {
      let diff = 0, ink = 0;
      ref.forEach((r, i) => {
        const a = r.dark, b = st[i].dark;
        for (let x = r.x0; x <= r.x1; x++) { diff += Math.abs(a[x] - b[x]); ink += a[x]; }
        ink += (r.x1 - r.x0) * 0.03;
      });
      return diff / ink;
    };
    if (change(p.ref) > 0.42) return false;
    // 비슷한 리듬이 이어지는 두 페이지는 서로 많이 닮았다. 그래도 넘어가는 순간에는 평소보다 확 바뀐다.
    if (p.frames.length < 3) return true;
    const step = change(p.frames[p.frames.length - 3].st), usual = this.steps.length ? med([...this.steps]) : 0;
    if (step > Math.max(0.17, usual * 2.5 + 0.1)) return false;
    if (this.steps.push(step) > 45) this.steps.shift();
    return true;
  }

  /** 넘어가는 애니메이션 도중에 잡은 보표 위치는 1~2픽셀 어긋나 있을 수 있다. 멈춘 뒤 다시 재서 다르면 새로 시작한다. */
  #drifted(p, img) {
    if (p.frames.length !== 3 && p.frames.length !== 12) return false;
    const now = findStaff(img, this.faint), S = p.staff.staves;
    return !!now && (now.staves.length !== S.length || now.staves.some((s, i) => Math.abs(s.top - S[i].top) > 0.7 || Math.abs(s.bottom - S[i].bottom) > 0.7));
  }

  /** 끝없이 정지한 화면에서 메모리가 불어나지 않게 1분 단위로 끊는다 */
  #trim(p) { if (p.frames.length >= 1800) this.flush(true); }

  flush(keep = false) {
    const p = this.page;
    this.page = null;
    if (!p) return;
    if (p.frames.length) this.emit(p.frames.length >= 8 ? this.#solve(p) : this.#quick(p));
    if (keep) this.page = { id: p.id, staff: p.staff, w: p.w, ref: p.ref, frames: [] };
  }

  /** 페이지로 묶이지 않는 짧은 구간(전환 중, 계속 흐르는 악보): 색이 뚜렷한 커서만 한 장씩 읽는다 */
  #quick(p) {
    return p.frames.map(({ n, t, st }) => {
      let pick = null, c = null;
      for (let i = st.length - 1; i >= 0 && c === null; i--) { c = findColorCursor(st[i]); pick = i; }
      if (c === null) return { n, t, c: null, bars: [] };
      return { n, t, c, bars: findBars(st[pick], c), ...this.#extent(p, [pick]), still: false };
    });
  }

  #solve(p) {
    const { rec, path } = this.#read(p);
    // 비슷한 리듬이 이어지면 다음 페이지가 같은 페이지로 보일 수 있다. 커서가 왼쪽으로 크게 돌아간 곳에서 나눠 다시 읽는다.
    for (let i = 1, last = null; i < path.length; i++) {
      if (path[i - 1]) last = path[i - 1];
      if (!path[i] || !last || path[i].q !== last.q || path[i].x > last.x - p.w * 0.25) continue;
      const half = (frames, id) => (frames.length >= 8 ? this.#solve({ ...p, id, frames }) : this.#quick({ ...p, frames }));
      return [...half(p.frames.slice(0, i), p.id), ...half(p.frames.slice(i), ++this.id)];
    }
    return rec;
  }

  #read(p) {
    const { w } = p, u = w / 640, F = p.frames, S = p.staff.staves;
    let clean = S.map((_, s) => this.#clean(F, s, null, u));
    let look = F.map((f) => S.map((_, s) => this.#moving(f.st[s], clean[s], u)));
    let sys = this.#systems(look, S.length, u);
    let path = this.#path(this.#candidates(look, sys, u), F, w, u);
    // 커서가 오래 머문 자리는 중앙값에 커서가 남는다. 찾은 경로로 커서를 피해 다시 합치고 한 번 더 찾는다.
    if (path.filter(Boolean).length > F.length * 0.3) {
      clean = S.map((_, s) => this.#clean(F, s, path, u));
      look = F.map((f) => S.map((_, s) => this.#moving(f.st[s], clean[s], u)));
      sys = this.#systems(look, S.length, u);
      path = this.#path(this.#candidates(look, sys, u), F, w, u);
    }

    const moved = path.some(Boolean);
    if (!moved) sys = this.#twins(clean, u);
    const bars = sys.map((g) => {
      // 오선보와 타브가 한 단이면 마디선은 두 보표에 똑같이 있다. 한쪽에만 있는 것은 긴 음표 기둥이다.
      const tab = clean[g[g.length - 1]], low = tab.faint || tab.depth < 45 ? findFaintBars(tab) : findBars(tab);
      const common = low.filter((x) => g.slice(0, -1).every((s) => Math.max(...clean[s].dark.subarray(Math.max(0, Math.round(x - 3 * u)), Math.round(x + 3 * u) + 1)) > 0.6));
      return common.length ? common : low;
    });

    const notes = sys.map((g, q) => findNotes(clean[g[g.length - 1]], bars[q]));

    // 커서 선 없이 하이라이트 상자만 있는 영상
    const boxes = look.map((f) => {
      let best = null;
      sys.forEach((g, q) => { for (const s of g) { const r = f[s].wide; if (r && (!best || r.peak > best.r.peak * 1.6)) best = { q, r }; } });
      return best;
    });
    const wideN = boxes.filter(Boolean).length, thinN = path.filter(Boolean).length;
    // 마디 하나를 통째로 칠하는 상자라면, 진짜 커서 선은 그 안쪽을 움직인다. 멈춘 채 모서리에 붙어 있거나 상자 밖에 남아 있는 선은 상자의 잔상이다.
    const edge = (x, q) => [clean[sys[q][0]].x0, ...bars[q], clean[sys[q][0]].x1].some((b) => Math.abs(b - x) < 5 * u);
    const stray = path.filter((c, i) => {
      const o = c && boxes[i];
      return o && edge(o.r.a, o.q) && edge(o.r.b, o.q) && (c.x < o.r.a + 2.5 * u || c.x > o.r.b - 2.5 * u);
    }).length;
    const stuck = path.filter((c, i) => c && path[i - 1] && Math.abs(c.x - path[i - 1].x) < 1).length;
    const box = wideN > F.length * 0.4 && (thinN < wideN * 0.6 || (stray > thinN * 0.7 && stuck > thinN * 0.8));
    const rows = moved || box ? undefined : sys.map((g, q) => ({ bars: bars[q], page: `${p.id}/${q}`, s: q, ...this.#extent(p, g) }));

    const rec = F.map((f, i) => {
      const hit = box ? boxes[i] && { q: boxes[i].q, x: (boxes[i].r.a + boxes[i].r.b) / 2 } : path[i];
      if (!hit) return { n: f.n, t: f.t, c: null, bars: [], rows };
      return { n: f.n, t: f.t, c: hit.x, bars: bars[hit.q], notes: notes[hit.q], s: hit.q, ...this.#extent(p, sys[hit.q]), still: true, box, page: `${p.id}/${hit.q}` };
    });
    return { rec, path: box ? rec.map((r) => (r.c === null ? null : { q: r.s, x: r.c })) : path };
  }

  /** 커서가 지워진 보표. path 를 주면 커서가 그 열 근처에 있던 프레임은 빼고 합친다. */
  #clean(F, s, path, u) {
    const { w, nb, x0, x1 } = F[0].st[s], cols = new Uint8Array(nb * w * 3), dark = new Float32Array(w), tail = new Float32Array(w);
    const N = Math.min(41, F.length), pick = Array.from({ length: N }, (_, i) => Math.floor((i * F.length) / N));
    for (let x = x0; x <= x1; x++) {
      let use = path ? pick.filter((i) => !path[i] || Math.abs(path[i].x - x) > 14 * u) : pick;
      if (use.length < 3) use = pick;
      for (let k = 0; k < nb; k++) for (let c = 0; c < 3; c++) { const at = (k * w + x) * 3 + c; cols[at] = med(use.map((i) => F[i].st[s].cols[at])); }
      dark[x] = med(use.map((i) => F[i].st[s].dark[x]));
      tail[x] = med(use.map((i) => F[i].st[s].tail[x]));
    }
    return { ...F[0].st[s], cols, dark, tail };
  }

  /** 커서가 늘 같은 x 에 함께 걸치는 이웃 보표들(오선보 + 타브)을 한 단으로 묶는다 */
  #systems(look, count, u) {
    const out = count ? [[0]] : [];
    for (let s = 1; s < count; s++) {
      let both = 0, a = 0, b = 0;
      for (const f of look) {
        const p = f[s - 1].thin, q = f[s].thin;
        if (p.length) a++;
        if (q.length) b++;
        if (p.some((r) => q.some((v) => Math.abs(r.x - v.x) < 4 * u))) both++;
        else if (!p.length && !q.length && f[s - 1].wide && f[s].wide && Math.abs(f[s - 1].wide.x - f[s].wide.x) < 8 * u) { a++; b++; both++; }
      }
      if (both >= 4 && both > Math.min(a, b) * 0.4) out[out.length - 1].push(s); else out.push([s]);
    }
    return out;
  }

  /** 커서가 없을 때의 단 묶기: 위아래 보표의 마디선 위치가 똑같으면 한 단이다 */
  #twins(clean, u) {
    const out = [[0]], own = clean.map((c) => findBars(c));
    for (let s = 1; s < clean.length; s++) {
      const hit = own[s].filter((x) => Math.max(...clean[s - 1].dark.subarray(Math.max(0, Math.round(x - 3 * u)), Math.round(x + 3 * u) + 1)) > 0.6).length;
      if (hit >= 2 && hit >= own[s].length * 0.8) out[out.length - 1].push(s); else out.push([s]);
    }
    return out;
  }

  /** 프레임마다 단(system)별 커서 후보 {q, x, g}. 여러 보표에 걸친 것일수록 믿을 만하다. */
  #candidates(look, sys, u) {
    const out = look.map((f) => sys.flatMap((g, q) => {
      const list = [];
      for (const s of g) for (const r of f[s].thin) {
        const m = list.find((c) => Math.abs(c.x - r.x) < 4 * u);
        if (m) { m.n++; m.g += r.peak; if (r.peak > m.peak) { m.peak = r.peak; m.x = r.x; } } else list.push({ q, x: r.x, g: r.peak, peak: r.peak, n: 1 });
      }
      return list.map((c) => ({ q, x: c.x, g: (Math.min(1, c.g / g.length / 60) * 0.7 + 0.3) * (c.n / g.length) }));
    }));
    // 페이지 내내 같은 자리에 있는 것은 커서보다는 하이라이트 상자의 모서리나 잔상일 가능성이 크다
    const count = new Map(), key = (c) => c.q * 1e4 + Math.round(c.x / (3 * u)), many = Math.max(6, out.length * 0.1);
    for (const l of out) for (const c of l) count.set(key(c), (count.get(key(c)) ?? 0) + 1);
    for (const l of out) for (const c of l) c.g *= Math.max(0.15, Math.min(1, many / count.get(key(c))));
    return out;
  }

  /**
   * 후보들 중에서 하나의 매끄러운 경로를 고른다 (동적 계획법).
   * 커서는 멈춰 있거나 오른쪽으로 조금씩 간다. 되돌아가거나 멀리 뛰는 것(줄바꿈, 반복)은 드물어야 한다.
   */
  #path(cand, F, w, u) {
    const JUMP = 5, HOP = 0.8, BACK = 12;
    const dp = cand.map((l) => l.map(() => ({ v: 0, from: null })));
    let top = null; // 지금까지 가장 좋은 끝점
    const tops = [];
    cand.forEach((list, i) => {
      list.forEach((c, j) => {
        let v = 0, from = null;
        if (top && top.v - JUMP > v) { v = top.v - JUMP; from = top.at; }
        for (let b = 1; b <= BACK && i - b >= 0; b++)
          cand[i - b].forEach((o, k) => {
            if (o.q !== c.q) return;
            const dx = c.x - o.x, cost = dx < -2 * u ? Infinity : dx <= (2 + 5 * b) * u ? 0 : dx < w * 0.13 ? HOP : Infinity;
            const s = dp[i - b][k].v - cost - (b - 1) * 0.05;
            if (s > v) { v = s; from = [i - b, k]; }
          });
        dp[i][j] = { v: v + c.g, from };
      });
      dp[i].forEach((d, j) => { if (!top || d.v > top.v) top = { v: d.v, at: [i, j] }; });
      tops.push(top);
    });
    const path = new Array(F.length).fill(null);
    let len = 0;
    for (let at = top?.at; at; at = dp[at[0]][at[1]].from) { path[at[0]] = cand[at[0]][at[1]]; len++; }
    // 몇 프레임짜리 토막은 커서가 아니다
    if (len < 4) return path.fill(null);
    const xs = path.filter(Boolean).map((c) => c.x);
    if (len > 45 && Math.max(...xs) - Math.min(...xs) < 8 * u) return path.fill(null); // 전혀 움직이지 않는 것도 아니다
    for (let i = 0; i < path.length;) {
      if (!path[i]) { i++; continue; }
      let j = i, n = 0, last = i;
      while (j < path.length && j - last <= BACK) { if (path[j]) { const d = path[j].x - path[last].x; if (path[j].q !== path[i].q || d < -2 * u || d >= w * 0.13) break; n++; last = j; } j++; }
      if (n < 4) for (let k = i; k <= last; k++) path[k] = null;
      i = last + 1;
    }
    return path;
  }

  /** 커서 없는 페이지와 비교해 달라진 열들 */
  #moving(now, ref, u) {
    const { w, nb, x0, x1 } = ref, n = nb * 3, D = new Int16Array(n * w), v = [];
    for (let k = 0; k < nb; k++) for (let x = x0; x <= x1; x++) for (let c = 0; c < 3; c++) { const i = (k * w + x) * 3 + c; D[i] = now.cols[i] - ref.cols[i]; }
    // 숫자가 커서를 가리는 칸이 하나쯤 있을 수 있어, 가장 적게 변한 칸은 봐준다
    const second = () => { v.sort((a, b) => a - b); return v[nb >= 3 ? 1 : 0]; };
    const flat = new Float32Array(w), edge = new Float32Array(w), C = Math.round(20 * u) * 3;
    const lo = x0 * 3, hi = x1 * 3;
    for (let x = x0; x <= x1; x++) {
      v.length = 0;
      for (let k = 0; k < nb; k++) { const i = (k * w + x) * 3; v.push(Math.abs(D[i]) + Math.abs(D[i + 1]) + Math.abs(D[i + 2])); }
      flat[x] = second();
      // 좌우 어느 쪽과 비교해도 튀는 열 = 가는 선. 하이라이트 상자 안에서도 그대로 통한다.
      v.length = 0;
      for (let k = 0; k < nb; k++) {
        const o = k * w * 3, i = o + x * 3, a = o + Math.max(lo, x * 3 - C), b = o + Math.min(hi, x * 3 + C);
        v.push(Math.min(Math.abs(D[i] - D[a]) + Math.abs(D[i + 1] - D[a + 1]) + Math.abs(D[i + 2] - D[a + 2]), Math.abs(D[i] - D[b]) + Math.abs(D[i + 1] - D[b + 1]) + Math.abs(D[i + 2] - D[b + 2])));
      }
      edge[x] = second();
    }
    const level = (a) => Math.max(9, med(Array.from(a.subarray(x0, x1 + 1))) * 4 + 3);
    const wide = runs(flat, w, level(flat), Math.round(2 * u)).filter((r) => r.b - r.a > w * 0.05).sort((p, q) => q.b - q.a - (p.b - p.a))[0] ?? null;
    const thin = runs(edge, w, level(edge), 1).filter((r) => r.b - r.a <= w * 0.034).sort((p, q) => q.peak - p.peak).slice(0, 4);
    return { thin, wide };
  }

  /** 이 단이 차지하는 세로 범위 (악보 이미지를 자를 때 사용) */
  #extent(p, group) {
    const S = p.staff.staves, { y0, y1 } = p.staff.band, top = group[0], bot = group[group.length - 1];
    return {
      gap: S[bot].gap, lines: S[bot].lines, invert: p.staff.invert, x0: S[bot].x0, x1: S[bot].x1,
      y0: top > 0 ? Math.round((S[top - 1].bottom + S[top].top) / 2) : y0,
      y1: bot < S.length - 1 ? Math.round((S[bot].bottom + S[bot + 1].top) / 2) : y1,
    };
  }
}

/**
 * 커서가 아예 없는 영상: 악보가 넘어가는 시각과 그 화면에 그려진 마디 수로 마디 길이를 추정한다.
 * 화면마다 "머문 시간 ÷ 마디 수"가 곡 내내 일정하면 믿을 만하다. 그 속도로 움직이는 가상의 커서를 만들어 돌려준다.
 * @param {object[]} records  PageReader 가 내보낸, 커서 없는(rows 가 있는) 기록들
 * @returns {object[]} 추정할 수 없으면 빈 배열
 */
export function paceByPages(records, width) {
  const pages = [];
  for (const r of records) {
    const id = r.rows[0].page, last = pages[pages.length - 1];
    if (last?.id === id) last.frames.push(r); else pages.push({ id, frames: [r] });
  }
  pages.forEach((p, i) => {
    const end = p.frames[p.frames.length - 1].t, next = pages[i + 1]?.frames[0].t;
    p.t0 = p.frames[0].t;
    p.t1 = next !== undefined && next - end < 0.5 ? next : null; // 다음 화면으로 바로 이어질 때만 머문 시간을 안다
    p.cells = p.frames[0].rows.flatMap((row) => {
      const xs = [row.x0, ...row.bars, row.x1], out = [];
      for (let k = 0; k + 1 < xs.length; k++) if (xs[k + 1] - xs[k] > width * 0.06) out.push({ row, a: xs[k], b: xs[k + 1] });
      return out;
    });
    p.D = p.t1 && p.cells.length ? (p.t1 - p.t0) / p.cells.length : null;
  });
  const known = pages.filter((p) => p.D > 0.6 && p.D < 8);
  const main = known.map((p) => known.filter((q) => Math.abs(q.D / p.D - 1) < 0.04)).sort((a, b) => b.length - a.length)[0] ?? [];
  if (main.length < 4 || main.length < known.length * 0.4) return [];
  const D = med(main.map((p) => p.D));
  // 그려진 마디를 다 쓰기 전에 넘어가는 화면(되돌이표 등)도 머문 시간이 마디 길이의 정수배면 앞에서부터 맞춘다
  const fits = (p) => { const m = (p.t1 - p.t0) / D; return p.t1 && Math.round(m) >= 1 && Math.round(m) < p.cells.length && Math.abs(m - Math.round(m)) < 0.12; };
  return pages.filter((p) => main.includes(p) || fits(p)).flatMap((p) => p.frames.map((r) => {
    const unit = main.includes(p) ? p.D : (p.t1 - p.t0) / Math.round((p.t1 - p.t0) / D);
    const k = Math.min(p.cells.length - 1e-3, Math.max(0, (r.t - p.t0) / unit)), cell = p.cells[Math.floor(k)];
    return { ...cell.row, n: r.n, t: r.t, c: cell.a + (cell.b - cell.a) * Math.max(0.002, k - Math.floor(k)), still: true, box: false };
  }));
}
