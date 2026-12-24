/**
 * 프레임 한 장에서 타브 악보의 구조를 읽어낸다. (DOM 의존 없음)
 *
 *  findStaff(img)               → 보표(가로줄 4~6개)들의 위치와, 그것을 감싸는 악보 띠(band)
 *  readStave(img, stave, inv)   → 보표 하나를 세로로 눌러 담은 열(column) 프로필
 *  findBars(profile)            → 마디선 x 좌표들
 *  findColorCursor(profile)     → 채도가 뚜렷한 커서의 x 좌표 (한 장만으로 판단)
 *
 * img 는 {data, width, height} (ImageData 호환, RGBA).
 * 픽셀 단위 상수는 모두 폭 640 기준이고, 실제 폭에 맞춰 늘려 쓴다.
 */

/** RGBA → 휘도 배열. 어두운 배경의 악보는 뒤집어서 이후 단계가 항상 "밝은 배경 + 어두운 선"만 다루게 한다. */
function toLum(img, invert) {
  const { data, width, height } = img;
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    const l = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    out[p] = invert ? 255 - l : l;
  }
  return out;
}

/** 가로로 길게 이어지는 얇고 어두운 줄이 있는 행을 찾는다. */
function findLineRows(lum, w, h, u, need, paper = 150, ink = 14) {
  const n1 = Math.max(2, Math.round(2 * u)), n2 = n1 + 1;
  const score = new Float32Array(h);
  for (let y = n2; y < h - n2; y++) {
    let hit = 0;
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const c = lum[r + x];
      // 위아래로 조금 떨어진 곳이 둘 다 밝아야 "선"이다. (사진/그림자의 경계는 한쪽만 밝다)
      const up = Math.max(lum[r - n1 * w + x], lum[r - n2 * w + x]);
      const dn = Math.max(lum[r + n1 * w + x], lum[r + n2 * w + x]);
      const bg = Math.min(up, dn);
      if (bg > paper && bg - c > ink) hit++;
    }
    score[y] = hit / w;
  }
  const rows = [];
  for (let y = 1; y < h - 1; y++) {
    if (score[y] < need) continue;
    let y1 = y;
    while (y1 + 1 < h && score[y1 + 1] >= need) y1++;
    if (y1 - y <= 3 * u) {
      let sw = 0, sy = 0;
      for (let k = y - 1; k <= y1 + 1; k++) { sw += score[k]; sy += score[k] * k; }
      const cover = Math.max(...score.subarray(y, y1 + 1));
      rows.push({ y: sy / sw, cover, thick: sw / cover });
    }
    y = y1 + 1;
  }
  return rows;
}

/** 등간격으로 놓인 4~6개의 줄 묶음(보표)들을 찾는다. */
function groupStaves(rows, u) {
  const staves = [];
  let i = 0;
  while (i < rows.length - 3) {
    const gap = rows[i + 1].y - rows[i].y;
    let j = i + 1;
    while (j + 1 < rows.length && Math.abs(rows[j + 1].y - rows[j].y - gap) <= Math.max(1.3, gap * 0.16)) j++;
    // 음표를 묶는 빔이 마침 한 칸 위/아래에 있으면 줄이 하나 더 있는 것처럼 보인다. 빔은 줄보다 굵고 군데군데 끊긴다.
    let a = i, b = j;
    const odd = (k, l) => { const r = rows.slice(a, b + 1).filter((q) => q !== rows[k]), m = (f) => r.map(f).sort((p, q) => p - q)[r.length >> 1]; return l >= 5 && (rows[k].thick > m((q) => q.thick) + 1.2 * u || rows[k].cover < m((q) => q.cover) * 0.72); };
    if (odd(a, b - a + 1)) a++;
    if (odd(b, b - a + 1)) b--;
    const n = b - a + 1;
    if (n >= 4 && n <= 6 && gap >= 3.5 * u) {
      staves.push({ top: rows[a].y, bottom: rows[b].y, lines: n, gap: (rows[b].y - rows[a].y) / (n - 1) });
      i = j + 1;
    } else i++;
  }
  return staves;
}

/** 보표의 줄이 실제로 그려진 가로 범위(악보가 화면 한쪽에만 떠 있는 영상이 있다)와 줄의 진하기. */
function findSpan(lum, w, h, stave, u, ink = 10) {
  let depth = 0, seen = 0;
  const n1 = Math.max(2, Math.round(2 * u)), step = Math.round(8 * u), cells = Math.ceil(w / step), hit = new Float32Array(cells);
  for (let k = 0; k < stave.lines; k++) {
    const yc = Math.round(stave.top + k * stave.gap);
    for (let x = 0; x < w; x++) {
      let d = 0;
      for (let y = Math.max(n1 + 1, yc - 1); y <= Math.min(h - n1 - 2, yc + 1); y++) {
        const i = y * w + x, bg = Math.min(Math.max(lum[i - n1 * w], lum[i - (n1 + 1) * w]), Math.max(lum[i + n1 * w], lum[i + (n1 + 1) * w]));
        if (bg > 150) d = Math.max(d, bg - lum[i]);
      }
      if (d > ink) { hit[Math.floor(x / step)] += 1 / (step * stave.lines); depth += d; seen++; }
    }
  }
  let best = [0, cells - 1], len = 0;
  for (let i = 0; i < cells; i++) {
    if (hit[i] < 0.4) continue;
    let b = i;
    for (let k = i, miss = 0; k < cells && miss <= 3; k++) { if (hit[k] >= 0.4) { b = k; miss = 0; } else miss++; }
    if (b - i + 1 > len) { len = b - i + 1; best = [i, b]; }
    i = b;
  }
  return { x0: Math.max(0, (best[0] - 1) * step), x1: Math.min(w - 1, (best[1] + 2) * step), depth: seen ? depth / seen : 60 };
}

/** 보표 주변에서 악보 배경색이 이어지는 세로 범위. */
function findBand(lum, w, h, staves) {
  const top = staves[0].top, bottom = staves[staves.length - 1].bottom;
  const hist = new Uint32Array(256);
  for (let y = Math.max(0, Math.round(top - 8)); y < Math.min(h, bottom + 8); y++)
    for (let x = 0; x < w; x += 2) hist[lum[y * w + x]]++;
  let bg = 255;
  for (let v = 255, best = 0; v > 120; v--) if (hist[v] > best) { best = hist[v]; bg = v; }
  const inBand = (y) => {
    let c = 0;
    for (let x = 0; x < w; x += 2) if (Math.abs(lum[y * w + x] - bg) <= 14) c++;
    return c / (w / 2) >= 0.55;
  };
  // 8분음표를 묶는 굵은 빔은 한 행을 거의 다 채운다. 그 정도 두께는 건너뛰고 계속 본다.
  const patience = Math.max(5, Math.round(staves[0].gap * 1.2));
  // 악보가 사진 위에 얹혀 배경이 끝없이 이어지는 경우가 있어, 보표에서 너무 멀리는 가지 않는다.
  const reach = (bottom - top) / staves.length * 2.2 + staves[0].gap * 7;
  const walk = (y, dir) => {
    let last = y;
    const from = y;
    for (let miss = 0; y >= 0 && y < h && miss < patience && Math.abs(y - from) < reach; y += dir) {
      if (inBand(y)) { last = y; miss = 0; } else if (y < top - 1 || y > bottom + 1) miss++;
    }
    return last;
  };
  return { y0: walk(Math.floor(top), -1), y1: walk(Math.ceil(bottom), 1) + 1 };
}

/**
 * @param {boolean} [faint] 종이와 거의 구별되지 않는 옅은 줄을 찾는다. 대신 하얀 종이 위에서 화면을 거의 다 가로지르는 줄만 인정한다.
 * @returns {null | {staves:{top,bottom,lines,gap,x0,x1,depth}[], invert:boolean, band:{y0,y1}}} staves 는 위에서 아래 순서
 */
function findStaff(img, faint = false) {
  const { width: w, height: h } = img, u = w / 640;
  if (faint) {
    const lum = toLum(img, false), staves = groupStaves(findLineRows(lum, w, h, u, 0.6, 205, 4), u);
    if (!staves.length) return null;
    for (const s of staves) Object.assign(s, findSpan(lum, w, h, s, u, 3), { faint: true });
    return { staves, invert: false, band: findBand(lum, w, h, staves) };
  }
  for (const need of [0.45, 0.33]) {
    for (const invert of [false, true]) {
      const lum = toLum(img, invert);
      const staves = groupStaves(findLineRows(lum, w, h, u, need), u);
      if (staves.length) {
        for (const s of staves) Object.assign(s, findSpan(lum, w, h, s, u));
        return { staves, invert, band: findBand(lum, w, h, staves) };
      }
    }
  }
  return null;
}

/**
 * 보표 하나를 세로로 눌러 담는다.
 *  dark : 열마다, 좌우보다 어두운 픽셀의 비율 (마디선 = 1 에 가까움)
 *  tail : 보표 바로 아래에서의 같은 값 (여기까지 이어지면 마디선이 아니라 음표 기둥)
 *  cols : 줄 사이 칸(bands)별 평균 색 [band][x][L,U,V], 0~255 로 양자화
 */
function readStave(img, stave, invert) {
  const { data, width: w } = img, u = w / 640;
  const y0 = Math.round(stave.top), y1 = Math.round(stave.bottom), n = y1 - y0 + 1;
  const tail0 = y1 + Math.round(2 * u), tail1 = Math.min(img.height - 1, tail0 + Math.max(3, Math.round(stave.gap * 0.8)));
  const dark = new Float32Array(w), tail = new Float32Array(w);
  const nb = stave.lines - 1, sum = new Float32Array(nb * w * 3), cnt = new Uint16Array(nb);
  const D = Math.round(4 * u), L = new Int16Array(w), sign = invert ? -1 : 1;
  const min = Math.max(stave.faint ? 4 : 10, Math.min(22, (stave.depth ?? 60) * 0.5)); // 줄이 흐린 악보는 마디선도 흐리다
  for (let y = y0; y <= tail1; y++) {
    const inTail = y > y1;
    if (inTail && y < tail0) continue;
    // 줄(현) 위를 피해 칸 안쪽 행만 색 프로필에 넣는다
    const pos = (y - stave.top) / stave.gap, band = Math.floor(pos), off = pos - band;
    const use = !inTail && band >= 0 && band < nb && off > 0.2 && off < 0.8;
    if (use) cnt[band]++;
    let i = y * w * 4, s = band * w * 3;
    for (let x = 0; x < w; x++, i += 4, s += 3) {
      const r = data[i], g = data[i + 1], b = data[i + 2], l = (r * 77 + g * 150 + b * 29) >> 8;
      L[x] = l;
      if (use) { sum[s] += l; sum[s + 1] += b - l; sum[s + 2] += r - l; }
    }
    const out = inTail ? tail : dark;
    for (let x = 0; x < w; x++) {
      const a = Math.max(0, x - D), b = Math.min(w - 1, x + D), a1 = Math.max(0, a - 1), b1 = Math.min(w - 1, b + 1);
      const nbr = sign > 0 ? Math.min(Math.max(L[a], L[a1]), Math.max(L[b], L[b1])) : Math.max(Math.min(L[a], L[a1]), Math.min(L[b], L[b1]));
      if ((nbr - L[x]) * sign > min) out[x]++;
    }
  }
  for (let x = 0; x < w; x++) { dark[x] /= n; tail[x] /= tail1 - tail0 + 1; }
  const cols = new Uint8Array(nb * w * 3);
  for (let k = 0, s = 0; k < nb; k++)
    for (let x = 0; x < w; x++, s += 3) {
      const c = cnt[k] || 1;
      cols[s] = sum[s] / c;
      cols[s + 1] = Math.max(0, Math.min(255, sum[s + 1] / c + 128));
      cols[s + 2] = Math.max(0, Math.min(255, sum[s + 2] / c + 128));
    }
  return { w, nb, dark, tail, cols, x0: stave.x0 ?? 0, x1: stave.x1 ?? w - 1, depth: stave.depth ?? 60, faint: !!stave.faint, sign };
}

/** 마디선: 보표 위 끝부터 아래 끝까지 빠짐없이 어두운 가는 세로줄 */
function findBars({ w, dark, tail, x0 = 0, x1 = w - 1 }, cursor = null) {
  const u = w / 640, found = [];
  for (let x = Math.max(1, x0); x < Math.min(w - 1, x1 + 1); x++) {
    if (dark[x] < 0.86) continue;
    let a = x, b = x;
    while (b + 1 < w && dark[b + 1] >= 0.6) b++;
    while (a > 0 && dark[a - 1] >= 0.6) a--;
    x = b + 1;
    if (b - a > 9 * u) continue;
    let stem = 0, s = 0, sx = 0, peak = 0;
    for (let k = a; k <= b; k++) { stem = Math.max(stem, tail[k]); peak = Math.max(peak, dark[k]); s += dark[k]; sx += dark[k] * k; }
    if (stem > 0.7) continue;
    const cx = sx / s;
    if (cursor !== null && Math.abs(cx - cursor) < 4 * u) continue;
    found.push({ cx, peak });
  }
  // 위쪽 빔에서 내려온 음표 기둥은 숫자 앞에서 끊긴다. 온전한 마디선들이 있으면 그보다 덜 채워진 줄은 기둥이다.
  const best = found.map((f) => f.peak).sort((a, b) => b - a)[1] ?? 0, bars = [];
  for (const { cx, peak } of found) {
    if (peak < best - 0.08) continue;
    // 겹세로줄·도돌이표는 하나로 합친다.
    if (bars.length && cx - bars[bars.length - 1] < w * 0.018) bars[bars.length - 1] = (bars[bars.length - 1] + cx) / 2;
    else bars.push(cx);
  }
  return bars;
}

/**
 * 반투명 악보의 아주 흐린 마디선. 픽셀 단위로는 잡음과 구별되지 않으므로,
 * 여러 프레임을 합친(clean) 프로필에서 "모든 칸이 함께 조금씩 어두운 가는 열"을 찾는다.
 * 옅은 악보에서는 줄마다 숫자가 쌓인 코드(기타)도 그렇게 보인다. 마디선은 어느 칸에서나 진하기가 같고 가늘지만, 숫자는 칸마다 다르고 넓다.
 */
function findFaintBars({ w, nb, cols, dark, tail, depth, faint, sign, x0, x1 }) {
  const u = w / 640, D = Math.round(4 * u) * 3, score = new Float32Array(w), most = new Float32Array(w);
  for (let x = x0 + D / 3; x <= x1 - D / 3; x++) {
    let m = 1e9;
    for (let k = 0; k < nb; k++) { const i = (k * w + x) * 3, d = Math.min((cols[i - D] - cols[i]) * sign, (cols[i + D] - cols[i]) * sign); m = Math.min(m, d); most[x] = Math.max(most[x], d); }
    score[x] = tail[x] > 0.7 ? 0 : m;
  }
  const line = (r) => {
    let x = r.a, a, b;
    for (let k = r.a; k <= r.b; k++) if (score[k] > score[x]) x = k;
    for (a = x; a > 0 && dark[a - 1] >= 0.5;) a--;
    for (b = x; b + 1 < w && dark[b + 1] >= 0.5;) b++;
    return score[x] >= most[x] * 0.6 && b - a + 1 <= 2.7 * u;
  };
  const out = [];
  for (const r of runs(score, w, Math.max(2.5, depth * 0.12), 1)) if (r.b - r.a <= 5 * u && (!faint || line(r)) && !(out.length && r.x - out[out.length - 1] < w * 0.018)) out.push(r.x);
  return out;
}

/**
 * 음표들의 x 좌표. 보표 아래로 내려온 기둥이 있으면 그것을(쉼표가 섞이지 않는다), 없으면 보표 안의 숫자를 쓴다.
 * @returns {{all:number[], heads:number[]}} all = 음표들, heads = 마디마다 맨 앞에 있는 것(쉼표 포함)
 */
function findNotes({ w, dark, tail, x0, x1 }, bars) {
  const u = w / 640, edges = [x0, ...bars, x1], digits = [], heads = [];
  const stems = runs(tail, w, 0.6, 1).filter((r) => r.b - r.a <= 5 * u && r.x > x0 && r.x < x1).map((r) => r.x);
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = Math.round(edges[i] + 5 * u), b = Math.round(edges[i + 1] - 5 * u);
    let first = stems.find((x) => x > a && x < b) ?? Infinity; // 맨 아랫줄 숫자는 보표에 반만 걸쳐 놓치기 쉽다. 기둥으로 보완한다
    for (let x = a; x < b; x++) {
      if (dark[x] < 0.18) continue;
      let end = x;
      for (let k = x, miss = 0; k < b && miss <= 3 * u; k++) { if (dark[k] >= 0.1) { end = k; miss = 0; } else miss++; }
      first = Math.min(first, (x + end) / 2);
      digits.push((x + end) / 2);
      x = end;
    }
    if (first < Infinity) heads.push(first);
  }
  return { all: stems.length >= digits.length * 0.4 ? stems : digits, heads };
}

/** 열 점수에서 기준을 넘는 연속 구간들 */
function runs(score, w, min, bridge) {
  const out = [];
  for (let x = 0; x < w; x++) {
    if (score[x] <= min) continue;
    let b = x, s = 0, sx = 0, peak = 0;
    for (let k = x, miss = 0; k < w && miss <= bridge; k++) {
      if (score[k] > min) { b = k; miss = 0; s += score[k]; sx += score[k] * k; peak = Math.max(peak, score[k]); } else miss++;
    }
    out.push({ a: x, b, x: sx / s, peak });
    x = b;
  }
  return out;
}

/** 채도가 있는 가는 세로줄. 악보가 계속 흘러가서 배경 차분을 쓸 수 없을 때의 대안. */
function findColorCursor({ w, nb, cols, x0 = 0, x1 = w - 1 }) {
  const u = w / 640, C = Math.round(6 * u), score = new Float32Array(w);
  for (let x = Math.max(C, x0); x < Math.min(w - C, x1 + 1); x++) {
    let m = 1e9;
    for (let k = 0; k < nb; k++) {
      const s = (k * w + x) * 3, a = s - C * 3, b = s + C * 3;
      m = Math.min(m, Math.abs(cols[s + 1] - cols[a + 1]) + Math.abs(cols[s + 2] - cols[a + 2]), Math.abs(cols[s + 1] - cols[b + 1]) + Math.abs(cols[s + 2] - cols[b + 2]));
    }
    score[x] = m;
  }
  const best = runs(score, w, 26, 1).filter((r) => r.b - r.a <= 14 * u).sort((p, q) => q.peak - p.peak)[0];
  return best ? best.x : null;
}

export { findStaff, readStave, findBars, findFaintBars, findNotes, findColorCursor, runs };
