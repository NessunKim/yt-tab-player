/** 연습 화면: 엔진·악보·타임라인·단축키를 엮는다. */
import { Grid, manualBars, tapTempo } from '/shared/grid.js';
import { Engine } from './engine.js';
import { Sheet } from './sheet.js';
import { Timeline } from './timeline.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const INSTRUMENT = { bass: '베이스', guitar: '기타' };
const toneLabel = () => ({ flat: '원음', boost: `${INSTRUMENT[P.engine.instrument]} 강조`, cut: `${INSTRUMENT[P.engine.instrument]} 줄이기` })[prefs.tone];
const COUNT_LABEL = { off: '카운트인', start: '카운트인: 시작할 때', every: '카운트인: 매번' };
const PRESETS = [50, 60, 70, 80, 90, 100];

/** 곡과 무관한 개인 설정 */
const prefs = {
  dark: false, zoom: 1, pip: true, countIn: 'off', metronome: false, tone: 'flat', volume: 1, metVolume: 0.6, metOffset: 0,
  ...JSON.parse(localStorage.getItem('btv') ?? '{}'),
};
const savePrefs = () => localStorage.setItem('btv', JSON.stringify(prefs));

let P = null; // 열려 있는 곡
let sheet, timeline;

export function closePractice() {
  if (!P) return;
  P.off.abort();
  cancelAnimationFrame(P.raf);
  P.engine.destroy();
  flush();
  P = null;
  if (document.fullscreenElement) document.exitFullscreen();
}

export function openPractice({ meta, analysis, state }) {
  const off = new AbortController(), on = { signal: off.signal };
  const S = {
    view: 'tab', rate: 1, loop: null, loopOn: false, sections: [], crop: null, lastT: 0, practiceSec: 0, practicedAt: null, ...state,
    grid: { mode: 'auto', bpm: null, pins: [], nudge: 0, beats: 4, first: 1, ...state.grid },
    trainer: { on: false, from: 60, to: 100, step: 5, every: 2, ...state.trainer },
  };
  const videos = $$('#screen video').map((v) => v.cloneNode());
  $$('#screen video').forEach((v, i) => v.replaceWith(videos[i])); // 오디오 그래프에 한 번 연결된 <video> 는 재사용할 수 없다
  const engine = new Engine(...videos);
  P = { id: meta.id, meta, analysis, S, engine, off, grid: new Grid(), taps: [], again: false, wall: 0, cur: -2 };

  document.title = `${meta.title} – yt-tab-player`;
  $('#title').textContent = meta.title;

  if (!sheet) {
    sheet = new Sheet($('#sheet'), { onSeek: seekBar, onLoop: dragLoop });
    timeline = new Timeline($('#timeline'), { onSeek: (t) => P.engine.seek(t), onLoop: dragLoop, onHover: tip });
    wire();
  }
  sheet.setSong(meta.id, analysis);
  timeline.set({ duration: analysis.duration, wave: analysis.wave, time: 0 });

  engine.load(`/media/${meta.id}/video.mp4`);
  engine.setVolume(prefs.volume);
  engine.setMetVolume(prefs.metVolume);
  engine.setTone(prefs.tone, S.instrument ?? (analysis.strings === 6 ? 'guitar' : 'bass')); // 6줄 악보면 기타
  engine.metOffset = prefs.metOffset;
  engine.metronome = prefs.metronome;
  engine.countIn = prefs.countIn;
  engine.setRate(S.rate);
  engine.addEventListener('state', () => { $('#play use').setAttribute('href', engine.playing ? '#i-pause' : '#i-play'); P.wall = performance.now(); save(); }, on);
  engine.addEventListener('rate', showRate, on);
  engine.addEventListener('count', (e) => { $('#count').textContent = e.detail.n || ''; }, on);
  engine.addEventListener('loop', (e) => train(e.detail.reps), on);
  engine.v.addEventListener('loadedmetadata', () => { engine.seek(S.lastT); layout(); }, { once: true, ...on });

  applyGrid();
  setView(analysis.tiles.length || S.view !== 'sheet' ? S.view : 'tab');
  showPrefs();
  showRate();
  addEventListener('keydown', onKey, on);
  addEventListener('resize', layout, on);
  addEventListener('pagehide', flush, on);
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.pop, [data-pop]')) closePops(); }, on);
  P.raf = requestAnimationFrame(frame);
}

// ── 저장 ─────────────────────────────────────────────────────────
let saveTimer = 0;
function save() { clearTimeout(saveTimer); saveTimer = setTimeout(flush, 600); }
function flush() {
  clearTimeout(saveTimer);
  if (!P) return;
  P.S.lastT = +P.engine.time.toFixed(3) || P.S.lastT;
  P.S.rate = P.engine.rate;
  navigator.sendBeacon(`/api/songs/${P.id}/state`, new Blob([JSON.stringify(P.S)], { type: 'application/json' }));
}

// ── 마디 그리드 ───────────────────────────────────────────────────
function applyGrid() {
  const { S, analysis, engine } = P, g = S.grid;
  const auto = analysis.bars.map(([t0, t1]) => ({ t0: t0 + g.nudge, t1: t1 + g.nudge }));
  const bars = g.mode === 'manual' ? manualBars(g, analysis.duration, g.nudge).bars : auto;
  P.grid = engine.grid = new Grid(bars, g.beats);
  $('#beats').replaceChildren(...Array.from({ length: g.beats }, () => document.createElement('i')));
  $('#bar-all').textContent = bars.length ? `/${bars.length + g.first - 1} 마디` : '';
  // 악보 이미지는 자동 인식한 마디 기준이라, 직접 맞춘 그리드에서는 번호가 어긋날 수 있다
  P.sheetOk = analysis.tiles.length > 0 && g.mode === 'auto';
  $('#views [data-view=sheet]').disabled = !P.sheetOk;
  if (!P.sheetOk && S.view === 'sheet') setView('tab');
  notice(!bars.length ? ['이 영상에서는 마디를 자동으로 나누지 못했습니다.', '직접 맞추기', () => { startManual(); openPop('pop-grid'); }]
    : analysis.guess && g.mode === 'auto' && !g.nudge && !S.guessSeen ? ['재생 커서가 없는 영상이라 악보가 넘어가는 시점으로 마디를 추정했습니다. 박이 어긋나면 미세 조정하세요.', '미세 조정', () => { S.guessSeen = true; save(); notice(null); openPop('pop-grid'); }]
      : null);
  sheet.setNumbers(g.first);
  timeline.set({ grid: P.grid, first: g.first });
  P.cur = -2;
  setLoopTimes(S.loop, S.loopOn);
  showSections();
  showGridPop();
}

/** 저장은 시각(초)으로, 화면은 마디 번호로 → 그리드가 조금 바뀌어도 구간이 밀리지 않는다 */
function toBars(r) {
  const g = P.grid;
  if (!r || !g.length) return null;
  const eps = Math.min(0.3, (r.t1 - r.t0) * 0.2);
  const a = Math.max(0, g.at(r.t0 + eps)), b = Math.max(a, g.at(r.t1 - eps));
  return { a, b };
}
const span = (a, b) => ({ t0: P.grid.bars[a].t0, t1: P.grid.bars[b].t1 });
const label = ({ a, b }) => (a === b ? `${a + P.S.grid.first}` : `${a + P.S.grid.first}–${b + P.S.grid.first}`);

function startManual() {
  const g = P.S.grid;
  if (g.mode === 'manual') return;
  if (!g.bpm) {
    const b = P.grid.bars[0];
    g.bpm = b ? +((60 * g.beats) / (b.t1 - b.t0)).toFixed(2) : 120;
    if (b) g.pins = [b.t0];
  }
  g.mode = 'manual';
  applyGrid();
  save();
}
function tap() {
  const now = performance.now(), t = P.engine.heard;
  if (now - (P.tapAt ?? 0) > 2500 || t < P.taps.at(-1)) P.taps = [];
  P.tapAt = now;
  P.taps.push(t);
  if (P.S.grid.mode === 'auto') return tapPhase();
  const r = P.taps.length >= 4 && tapTempo(P.taps);
  if (!r) return toast(`탭 ${P.taps.length}`);
  P.S.grid.bpm = +r.bpm.toFixed(1);
  if (!P.S.grid.pins.length) P.S.grid.pins = [+r.start.toFixed(3)];
  toast(`${P.S.grid.bpm} BPM`);
  applyGrid();
  save();
}
/** 자동 인식은 템포는 정확해도 박의 위치가 반 박쯤 어긋날 수 있다. 박자에 맞춰 친 것들의 평균만큼 그리드를 민다. */
function tapPhase() {
  const g = P.grid;
  if (!g.length) return;
  if (P.taps.length < 8) return toast(`박자에 맞춰 계속 치세요 ${P.taps.length}/8`);
  const beat = (t) => { const b = g.bars[Math.max(0, g.at(t))]; return (b.t1 - b.t0) / g.beats; };
  // 박 주기 위의 각도로 바꿔 평균을 내야 ±반 박 근처에서 값이 상쇄되지 않는다
  let x = 0, y = 0;
  for (const t of P.taps) { const b = g.bars[Math.max(0, g.at(t))], a = (2 * Math.PI * (t - b.t0)) / beat(t); x += Math.cos(a); y += Math.sin(a); }
  const off = (Math.atan2(y, x) / (2 * Math.PI)) * beat(P.taps.at(-1));
  P.taps = [];
  P.S.grid.nudge = +(P.S.grid.nudge + off).toFixed(3);
  toast(`박자를 ${off > 0 ? '+' : '−'}${Math.abs(Math.round(off * 1000))}ms 밀었습니다`);
  applyGrid();
  save();
}
function pin() {
  const g = P.S.grid, t = P.engine.heard, bar = (60 / g.bpm) * g.beats;
  // 한 번도 직접 찍지 않았으면 추정값을 버리고, 가까운 첫 박은 새 것으로 바꾼다
  g.pins = P.pinned || g.pins.length > 1 ? g.pins.filter((p) => Math.abs(p - t) > bar * 0.6) : [];
  P.pinned = true;
  g.pins.push(+t.toFixed(3));
  g.pins.sort((a, b) => a - b);
  applyGrid();
  save();
  toast(g.pins.length > 1 ? `첫 박 ${g.pins.length}곳으로 보정` : '첫 박 지정');
}

// ── 이동 ─────────────────────────────────────────────────────────
function seekBar(i) {
  const g = P.grid;
  if (!g.length) return;
  P.again = false;
  P.engine.seek(g.bars[clamp(i, 0, g.length - 1)].t0);
}
function step(n) {
  const g = P.grid, t = P.engine.time;
  if (!g.length) return P.engine.seek(t + n * 2);
  const i = g.at(t);
  if (i < 0) return n > 0 ? seekBar(0) : P.engine.seek(0);
  const b = g.bars[i];
  // 마디 중간에서 "이전"은 먼저 그 마디의 처음으로. 연달아 누르면 계속 앞으로 간다.
  const into = (t - b.t0) / (b.t1 - b.t0) > (P.engine.playing ? 0.4 : 0.02);
  seekBar(n < 0 && into ? i + n + 1 : i + n);
}
function restart() {
  const { S, engine, grid } = P;
  engine.seek(S.loopOn ? P.loop.t0 : grid.bars[0]?.t0 ?? 0);
}

// ── 구간 반복 ─────────────────────────────────────────────────────
function setLoopTimes(r, on) {
  const S = P.S, b = toBars(r);
  // S.loop 은 사용자가 잡은 시각 그대로 두고, 재생에는 지금 그리드에 맞춘 P.loop 을 쓴다.
  // (그리드를 바꿨다 되돌려도 구간이 조금씩 넓어지지 않는다)
  if (b || !r) S.loop = r && { t0: r.t0, t1: r.t1 };
  P.loop = b ? span(b.a, b.b) : null;
  P.loopBars = b;
  S.loopOn = !!(on && b);
  P.engine.setLoop(P.loop, S.loopOn);
  sheet.setLoop(b, S.loopOn);
  timeline.set({ loop: b, loopOn: S.loopOn });
  $('#loop').classList.toggle('on', S.loopOn);
  $('#loop-txt').textContent = b ? label(b) : '구간 없음';
  $('#loop-state').textContent = b ? (S.loopOn ? '반복 중' : '반복 꺼짐') : '';
  $('#loop').disabled = !b;
  $('#unloop').classList.toggle('gone', !b);
  $$('.sec').forEach((el) => el.classList.toggle('on', isSection(S.sections[+el.dataset.i])));
}
const isSection = (s) => !!(s && P.S.loop && Math.abs(s.t0 - P.S.loop.t0) < 0.1 && Math.abs(s.t1 - P.S.loop.t1) < 0.1);
function setLoop(a, b, on = true) {
  const g = P.grid;
  if (!g.length) return;
  P.again = false;
  a = clamp(a, 0, g.length - 1);
  setLoopTimes(span(a, clamp(b, a, g.length - 1)), on);
  save();
}
function dragLoop(a, b, done) {
  setLoop(a, b);
  const t = P.engine.time, L = P.loop;
  if (done && L && (t < L.t0 - 0.05 || t >= L.t1)) P.engine.seek(L.t0);
}
function loopFromHere(n) {
  const i = Math.max(0, P.grid.at(P.engine.time));
  setLoop(i, i + n - 1);
}
/** 틀렸을 때 한 번: 방금 친 마디들을 바로 다시 */
function again() {
  const g = P.grid, t = P.engine.time;
  if (!g.length) return;
  if (P.again && P.loopBars) setLoop(P.loopBars.a - 1, P.loopBars.b);
  else {
    let i = Math.max(0, g.at(t));
    if (t - g.bars[i].t0 < (g.bars[i].t1 - g.bars[i].t0) * 0.3) i = Math.max(0, i - 1);
    setLoop(i - 1, i);
  }
  P.again = true;
  P.engine.seek(P.loop.t0);
  P.engine.play();
}
function edge(which) {
  const i = Math.max(0, P.grid.at(P.engine.time)), L = P.loopBars;
  if (which === 'a') setLoop(i, L && L.b >= i ? L.b : i);
  else setLoop(L && L.a <= i ? L.a : i, i);
}
function toggleLoop() {
  if (!P.loop) return loopFromHere(4);
  setLoopTimes(P.S.loop, !P.S.loopOn);
  save();
}
function clearLoop() { setLoopTimes(null, false); save(); }

// ── 저장한 구간 ───────────────────────────────────────────────────
function showSections() {
  const S = P.S, box = $('#sections');
  S.sections.sort((x, y) => x.t0 - y.t0);
  box.replaceChildren(...S.sections.map((s, i) => {
    const el = document.createElement('div');
    el.className = 'sec';
    el.dataset.i = i;
    const go = document.createElement('button'), del = document.createElement('button'), small = document.createElement('small');
    go.type = del.type = 'button';
    const b = toBars(s);
    small.textContent = `${b ? label(b) : ''}${s.rate ? ` · ${Math.round(s.rate * 100)}%` : ''}`;
    go.append(s.name, small);
    go.title = '누르면 이 구간 반복, 더블클릭하면 이름 변경';
    go.onclick = () => { setLoopTimes(s, true); if (s.rate && !S.trainer.on) P.engine.setRate(s.rate); P.engine.seek(P.loop?.t0 ?? s.t0); save(); };
    go.ondblclick = () => rename(el, s);
    del.className = 'x';
    del.textContent = '✕';
    del.title = '구간 삭제';
    del.onclick = () => { S.sections = S.sections.filter((x) => x !== s); showSections(); save(); };
    el.append(go, del);
    return el;
  }));
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'quiet';
  add.textContent = '＋ 반복 구간 저장 (S)';
  add.onclick = addSection;
  box.append(add);
  if (!S.sections.length) {
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = '타임라인이나 악보를 드래그하면 그 마디들이 반복됩니다.';
    box.append(hint);
  }
  const list = S.sections.map((s) => ({ ...toBars(s), name: s.name }));
  timeline.set({ sections: list });
  sheet.setSections(list);
  setLoopTimes(S.loop, S.loopOn);
}
function addSection() {
  const S = P.S;
  if (!P.loop) return toast('먼저 반복 구간을 잡아 주세요');
  if (S.sections.some(isSection)) return toast('이미 저장한 구간입니다');
  const s = { name: `구간 ${S.sections.length + 1}`, ...S.loop, rate: P.engine.rate };
  S.sections.push(s);
  showSections();
  save();
  rename($$('.sec')[S.sections.indexOf(s)], s);
}
function rename(el, s) {
  const input = document.createElement('input');
  input.type = 'text';
  input.value = s.name;
  el.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const end = (ok) => { if (done) return; done = true; if (ok && input.value.trim()) s.name = input.value.trim(); showSections(); save(); };
  input.onblur = () => end(true);
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.isComposing) end(true); if (e.key === 'Escape') end(false); };
}

// ── 속도 ─────────────────────────────────────────────────────────
function showRate() {
  const r = Math.round(P.engine.rate * 100);
  $('#rate').textContent = r;
  $('#rate-box').classList.toggle('slow', r < 100);
  $$('#presets button').forEach((b) => b.classList.toggle('on', +b.dataset.p === r));
  P.bpmShown = null;
}
function setRate(pct) {
  P.engine.setRate(clamp(pct, 25, 150) / 100);
  const s = P.S.sections.find(isSection);
  if (s && P.S.loopOn) { s.rate = P.engine.rate; showSections(); }
  save();
}
const bump = (d) => setRate(Math.round(P.engine.rate * 100) + d);
function train(reps) {
  const T = P.S.trainer, r = Math.round(P.engine.rate * 100);
  if (!T.on || r >= T.to || reps % T.every) return;
  setRate(Math.min(T.to, r + T.step));
  toast(`${Math.round(P.engine.rate * 100)}%`);
}
function setTrainer(on) {
  P.S.trainer.on = on;
  if (on) {
    setRate(P.S.trainer.from);
    toast(P.S.loopOn ? `${P.S.trainer.from}%부터 시작` : '반복 구간을 잡으면 시작합니다');
  }
  showPrefs();
  save();
}

// ── 보기 ─────────────────────────────────────────────────────────
function setView(v) {
  if (v === 'sheet' && !P.sheetOk) return;
  P.S.view = $('#stage').dataset.view = v;
  $$('#views button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  $('#crop').hidden = true;
  $('#crop-btn').classList.remove('on');
  P.aheadKey = null;
  layout();
  if (v === 'sheet') requestAnimationFrame(() => sheet.follow(true));
  save();
}
function layout() {
  if (!P) return;
  const { S, analysis: A } = P, W = $('#stage').clientWidth, H = $('#stage').clientHeight, scr = $('#screen');
  const vw = A.width, vh = A.height;
  let c = { x0: 0, x1: 1, y0: 0, y1: 1 }, box;
  if (S.view === 'tab') {
    c = S.crop ?? (A.crop ? { ...c, ...A.crop } : c);
    const cw = (c.x1 - c.x0) * vw, ch = (c.y1 - c.y0) * vh, th = A.tiles[0]?.h;
    const canAhead = P.sheetOk && !!th;
    const k = Math.min(W / cw, (canAhead ? H * 0.68 : H) / ch);
    const w = cw * k, h = ch * k;
    // 남는 자리에 다음 마디들을 1~3줄로 미리 보여 준다
    const rest = H - h - 14;
    let ak = Math.min(k * 0.85, rest / (th + 8)), rows = 0;
    if (canAhead && ak * th >= 70) rows = clamp(Math.floor(rest / (th * ak + 8)), 1, 3); else ak = 0;
    P.ahead = { k: ak, rows };
    const ah = rows * (th * ak + 8);
    const ahead = $('#ahead');
    ahead.style.display = rows ? '' : 'none';
    ahead.style.setProperty('--k', ak);
    ahead.style.height = `${ah + 14}px`;
    P.aheadKey = null;
    const top = rows ? Math.max(0, (rest - ah) / 2) : (H - h) / 2;
    ahead.style.bottom = `${Math.max(0, (rest - ah) / 2)}px`;
    box = { left: (W - w) / 2, top, w, h, k };
  } else if (S.view === 'video') {
    const k = Math.min(W / vw, H / vh);
    box = { left: (W - vw * k) / 2, top: (H - vh * k) / 2, w: vw * k, h: vh * k, k };
  } else {
    const w = prefs.pip ? Math.min(380, W * 0.28) : 0, k = w / vw;
    box = { left: W - w - 26, top: H - vh * k - 14, w, h: vh * k, k };
  }
  Object.assign(scr.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.w}px`, height: `${box.h}px` });
  for (const v of [P.engine.v, P.engine.w])
    Object.assign(v.style, { width: `${vw * box.k}px`, height: `${vh * box.k}px`, left: `${-c.x0 * vw * box.k}px`, top: `${-c.y0 * vh * box.k}px` });
  $('#crop-reset').hidden = !S.crop;
  if (S.view === 'sheet') sheet.setZoom(prefs.zoom);
}
/** 지금 화면(페이지)에 보이지 않는 다음 마디들. 반복 중이면 구간 처음으로 이어진다. */
function showAhead(i) {
  const { analysis: A, S, loopBars: L, ahead } = P;
  if (S.view !== 'tab' || !ahead?.rows) return;
  const visible = i < 0 ? 0 : (sheet.tiles.get(i)?.after ?? 1);
  const key = `${i}|${S.loopOn && L ? `${L.a}-${L.b}` : ''}`;
  if (key === P.aheadKey) return;
  P.aheadKey = key;
  const looping = S.loopOn && L && i >= L.a && i <= L.b;
  const list = [];
  for (let n = 1, j = i, wrapped = false; list.length < 30; n++) {
    j++;
    if (looping && j > L.b) { if (wrapped) break; j = L.a; wrapped = true; }
    if (j >= A.bars.length) break;
    if (wrapped || n >= visible) list.push(j);
  }
  $('#ahead').replaceChildren(...list.map((j) => {
    const t = sheet.tiles.get(j), el = document.createElement('div');
    el.className = 'bar';
    el.style.setProperty('--w', t?.w ?? 200);
    el.style.setProperty('--h', t?.h ?? 100);
    if (t) { const img = new Image(); img.src = sheet.url(j); el.append(img); } else el.classList.add('blank');
    return el;
  }));
}
function tip(i, x) {
  const el = $('#tip');
  if (i === null) { el.hidden = true; return; }
  el.hidden = false;
  const has = P.sheetOk && sheet.tiles.has(i), img = el.firstElementChild;
  img.hidden = !has;
  if (has && img.dataset.i !== `${P.id}/${i}`) { img.dataset.i = `${P.id}/${i}`; img.src = sheet.url(i); }
  el.lastElementChild.textContent = `${i + P.S.grid.first}마디 · ${mmss(P.grid.bars[i].t0)}`;
  const half = el.offsetWidth / 2;
  el.style.left = `${clamp(x, half, $('#tl-wrap').clientWidth - half)}px`;
}

// ── 매 프레임 ─────────────────────────────────────────────────────
function frame(now) {
  if (!P) return;
  P.raf = requestAnimationFrame(frame);
  const { engine, grid, S } = P, t = engine.time, i = grid.at(t), b = grid.bars[i];
  if (engine.playing) {
    S.practiceSec += Math.min(1, (now - P.wall) / 1000);
    S.practicedAt = Date.now();
    if (now - (P.savedAt ?? 0) > 15000) { P.savedAt = now; flush(); }
  }
  P.wall = now;
  timeline.draw(t);
  $('#clock').textContent = `${mmss(t)} / ${mmss(P.analysis.duration)}`;
  const inside = b && t < b.t1 + 0.02;
  const f = b ? (t - b.t0) / (b.t1 - b.t0) : 0;
  if (i !== P.cur) {
    P.cur = i;
    $('#bar-no').textContent = i >= 0 ? i + S.grid.first : '–';
    showAhead(i);
  } else if (P.aheadKey === null || S.loopOn !== P.aheadLoop) showAhead(i);
  P.aheadLoop = S.loopOn;
  if (S.view === 'sheet') sheet.update(i, f);
  const beat = inside ? Math.floor(f * grid.beats + 1e-3) : -1;
  if (beat !== P.beat) { P.beat = beat; [...$('#beats').children].forEach((d, k) => d.classList.toggle('on', k === beat)); }
  const bpm = grid.bpmAt(t);
  const shown = bpm ? `${(bpm * engine.rate).toFixed(1)} BPM` : '';
  if (shown !== P.bpmShown) { P.bpmShown = shown; $('#bpm').textContent = shown; }
}

// ── 표시 ─────────────────────────────────────────────────────────
let toastTimer = 0;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1300);
}
function notice(n) {
  const el = $('#notice');
  el.hidden = !n;
  if (!n) return;
  const [msg, btn, fn] = n, p = document.createElement('span');
  p.textContent = msg;
  el.replaceChildren(p);
  if (btn) { const b = document.createElement('button'); b.type = 'button'; b.className = 'solid'; b.textContent = btn; b.onclick = fn; el.append(b); }
}
function showPrefs() {
  const T = P.S.trainer;
  $('#practice').classList.toggle('paper-dark', prefs.dark);
  // #stage 안의 선택자들이 data-view 와 함께 쓴다
  $('#stage').classList.toggle('paper-dark', prefs.dark);
  const m = /(\d+),(\d+),(\d+)/.exec(P.analysis.paper ?? '') ?? [0, 250, 250, 250];
  $('#practice').style.setProperty('--paper', `rgb(${m.slice(1).map((c) => (prefs.dark ? Math.round(229.5 - 0.8 * c) : c)).join(',')})`);
  $('#dark').classList.toggle('on', prefs.dark);
  $('#metro').classList.toggle('on', prefs.metronome);
  $('#countin').classList.toggle('on', prefs.countIn !== 'off');
  $('#countin').textContent = COUNT_LABEL[prefs.countIn];
  $('#tone').classList.toggle('on', prefs.tone !== 'flat');
  $('#tone').textContent = toneLabel();
  $$('[data-inst]').forEach((b) => b.classList.toggle('on', b.dataset.inst === P.engine.instrument));
  $('#trainer').classList.toggle('on', T.on);
  $('#tr-on').checked = T.on;
  for (const k of ['from', 'to', 'step', 'every']) $(`#tr-${k}`).value = T[k];
  $('#vol').value = prefs.volume;
  $('#met-vol').value = prefs.metVolume;
  $('#met-off').textContent = `${Math.round(prefs.metOffset * 1000)}ms`;
  sheet.setZoom(prefs.zoom);
}
function showGridPop() {
  const g = P.S.grid, n = P.analysis.bars.length;
  $('#grid-info').textContent = g.mode === 'manual'
    ? `직접 맞춤 · 실제 ${P.grid.bpmAt(0)?.toFixed(2) ?? '–'} BPM · 첫 박 ${g.pins.length}곳`
    : n ? `영상에서 ${n}마디 인식 · ${P.analysis.segments.map((s) => (60 * g.beats / s.bar).toFixed(1)).filter((v, i, a) => a.indexOf(v) === i).join(' → ')} BPM` : '자동 인식 실패';
  $$('#grid-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === g.mode));
  $('#grid-manual').hidden = g.mode !== 'manual';
  if (document.activeElement !== $('#g-bpm')) $('#g-bpm').value = g.bpm ?? '';
  $('#g-beats').value = g.beats;
  $('#g-first').value = g.first;
  $('#g-nudge').textContent = `${Math.round(g.nudge * 1000)}ms`;
}
function closePops() { $$('.pop').forEach((p) => { p.hidden = true; }); }
function openPop(id) {
  const pop = $(`#${id}`), was = !pop.hidden;
  closePops();
  if (was) return;
  pop.hidden = false;
  const r = $(`[data-pop=${id}]`).getBoundingClientRect();
  pop.style.left = `${clamp(r.right - pop.offsetWidth, 8, innerWidth - pop.offsetWidth - 8)}px`;
  pop.style.bottom = `${innerHeight - r.top + 8}px`; // 내용이 늘어나면 위로 자란다
}

const setPref = (k, v) => { prefs[k] = v; savePrefs(); showPrefs(); };
const cycle = (list, v) => list[(list.indexOf(v) + 1) % list.length];
const toggleMetro = () => { setPref('metronome', !prefs.metronome); P.engine.setMetronome(prefs.metronome); };
const cycleCount = () => { setPref('countIn', cycle(['off', 'start', 'every'], prefs.countIn)); P.engine.countIn = prefs.countIn; };
const cycleTone = () => { setPref('tone', cycle(['flat', 'boost', 'cut'], prefs.tone)); P.engine.setTone(prefs.tone); toast(toneLabel()); };
const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
function setZoom(d) {
  const before = sheet.setZoom(prefs.zoom);
  // 페이지 맞춤 때문에 크기가 그대로면 달라질 때까지 한 단계씩 더 간다
  for (let i = 0; i < 8; i++) {
    prefs.zoom = clamp(+(prefs.zoom * (d > 0 ? 1.12 : 1 / 1.12)).toFixed(3), 0.35, 4);
    if (Math.abs(sheet.setZoom(prefs.zoom) / before - 1) > 0.02) break;
  }
  savePrefs();
}

async function reanalyze() {
  const id = P.id;
  closePops();
  P.engine.pause();
  await fetch(`/api/songs/${id}/analyze`, { method: 'POST' });
  const poll = async () => {
    if (P?.id !== id) return;
    const s = await (await fetch(`/api/songs/${id}`)).json();
    if (!s.job) return location.reload();
    if (s.job.error) return notice([s.job.error, '닫기', () => notice(null)]);
    notice([`${s.job.stage} ${Math.round(s.job.pct * 100)}%`]);
    setTimeout(poll, 400);
  };
  poll();
}

// ── 단축키 ───────────────────────────────────────────────────────
// 한글 입력 상태에서도 먹도록 글자(key)가 아니라 자판 위치(code)로 판별한다
const KEYS = [
  ['Space', 'Space', '재생 / 정지', () => P.engine.toggle()],
  ['R', 'KeyR', '방금 친 두 마디 다시 (누를수록 길게)', again],
  ['← →', null, '한 마디 이동 (Shift: 네 마디)'],
  ['↑ ↓', null, '속도 5% (Shift: 1%)'],
  ['1 2 4 8', null, '지금부터 N마디 반복'],
  ['0', 'Digit0', '속도 100%', () => setRate(100)],
  ['L', 'KeyL', '구간 반복 켜기 / 끄기', toggleLoop],
  ['[ ]', null, '반복 시작 / 끝을 지금 마디로'],
  ['Enter', 'Enter', '반복 구간 처음으로', restart],
  ['S', 'KeyS', '반복 구간 저장', addSection],
  ['Esc', null, '반복 구간 해제'],
  ['G', 'KeyG', '점점 빠르게', () => setTrainer(!P.S.trainer.on)],
  ['M', 'KeyM', '메트로놈', toggleMetro],
  ['C', 'KeyC', '카운트인', cycleCount],
  ['E', 'KeyE', '원음 / 내 악기 강조 / 줄이기', cycleTone],
  ['V', 'KeyV', '타브 / 악보 / 영상', () => setView(cycle(P.sheetOk ? ['tab', 'sheet', 'video'] : ['tab', 'video'], P.S.view))],
  ['P', 'KeyP', '악보 보기에서 작은 영상 켜기 / 끄기', () => { setPref('pip', !prefs.pip); layout(); }],
  ['D', 'KeyD', '어두운 악보', () => setPref('dark', !prefs.dark)],
  ['F', 'KeyF', '전체 화면', toggleFull],
  ['T', null, '박자에 맞춰 8번 치면 박 위치를 맞춤'],
  ['PageDown / PageUp', null, '페달용: 재생·정지 / 구간 처음으로'],
];
function onKey(e) {
  if (e.ctrlKey || e.altKey || e.metaKey || $('#help').open) return;
  if (e.target.matches?.('input:not([type=range]):not([type=checkbox])')) { if (e.code === 'Escape') { e.target.blur(); closePops(); } return; }
  if ((e.code === 'Space' || e.code === 'Enter') && e.target.matches?.('button:focus-visible, a:focus-visible')) return;
  const shift = e.shiftKey, manual = P.S.grid.mode === 'manual';
  const act = {
    ArrowLeft: () => step(shift ? -4 : -1), ArrowRight: () => step(shift ? 4 : 1),
    ArrowUp: () => bump(shift ? 1 : 5), ArrowDown: () => bump(shift ? -1 : -5),
    BracketLeft: () => edge('a'), BracketRight: () => edge('b'),
    Digit1: () => loopFromHere(1), Digit2: () => loopFromHere(2), Digit4: () => loopFromHere(4), Digit8: () => loopFromHere(8),
    PageDown: () => P.engine.toggle(), PageUp: restart, Home: restart,
    KeyT: tap, KeyB: manual && pin,
    Slash: shift && (() => $('#help').showModal()),
    Escape: () => { if ($$('.pop').some((p) => !p.hidden)) closePops(); else clearLoop(); },
  }[e.code] || KEYS.find((k) => k[1] === e.code)?.[3];
  if (!act) return;
  e.preventDefault();
  if (e.repeat && !/^Arrow/.test(e.code)) return;
  act();
}

/** 버튼 연결 (화면은 하나뿐이므로 처음 한 번만) */
function wire() {
  const click = (sel, fn) => $$(sel).forEach((b) => b.addEventListener('click', (e) => { fn(b, e); if (e.detail) b.blur(); }));
  click('#play', () => P.engine.toggle());
  click('#prev', () => step(-1));
  click('#next', () => step(1));
  click('#loop', toggleLoop);
  click('#unloop', clearLoop);
  click('#again', again);
  click('[data-bars]', (b) => loopFromHere(+b.dataset.bars));
  click('#views button', (b) => setView(b.dataset.view));
  click('#dark', () => setPref('dark', !prefs.dark));
  click('#full', toggleFull);
  click('#help-btn', () => $('#help').showModal());
  click('#metro', toggleMetro);
  click('#countin', cycleCount);
  click('#tone', cycleTone);
  click('[data-inst]', (b) => { P.S.instrument = b.dataset.inst; P.engine.setTone(prefs.tone, b.dataset.inst); showPrefs(); save(); });
  click('[data-pop]', (b) => openPop(b.dataset.pop));
  click('[data-zoom]', (b) => setZoom(+b.dataset.zoom));
  click('[data-rate]', (b) => bump(+b.dataset.rate));
  $('#rate-box').addEventListener('wheel', (e) => { e.preventDefault(); bump(e.deltaY < 0 ? 1 : -1); }, { passive: false });
  $('#sheet').addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); setZoom(-e.deltaY); } }, { passive: false });
  $('#presets').replaceChildren(...PRESETS.map((p) => Object.assign(document.createElement('button'), { type: 'button', textContent: p })));
  $$('#presets button').forEach((b) => { b.dataset.p = b.textContent; });
  click('#presets button', (b) => setRate(+b.dataset.p));

  $('#tr-on').onchange = (e) => setTrainer(e.target.checked);
  for (const k of ['from', 'to', 'step', 'every']) $(`#tr-${k}`).onchange = (e) => {
    P.S.trainer[k] = clamp(Math.round(+e.target.value) || 1, +e.target.min, +e.target.max);
    if (k === 'from' && P.S.trainer.on) setRate(P.S.trainer.from);
    showPrefs(); save();
  };
  $('#vol').oninput = (e) => { prefs.volume = +e.target.value; savePrefs(); P.engine.setVolume(prefs.volume); };
  $('#met-vol').oninput = (e) => { prefs.metVolume = +e.target.value; savePrefs(); P.engine.setMetVolume(prefs.metVolume); };

  click('[data-met]', (b) => { setPref('metOffset', clamp(+(prefs.metOffset + +b.dataset.met).toFixed(3), -0.1, 0.1)); P.engine.metOffset = prefs.metOffset; });

  click('#grid-mode button', (b) => { if (b.dataset.mode === 'manual') startManual(); else { P.S.grid.mode = 'auto'; applyGrid(); save(); } });
  click('#g-tap', tap);
  click('#g-pin', pin);
  click('#g-clear', () => { P.S.grid.pins = []; applyGrid(); save(); });
  click('#g-redo', reanalyze);
  click('[data-half]', (b) => {
    const bar = P.grid.bars[Math.max(0, P.grid.at(P.engine.time))];
    if (!bar) return;
    P.S.grid.nudge = +(P.S.grid.nudge + (+b.dataset.half * (bar.t1 - bar.t0)) / P.grid.beats / 2).toFixed(3);
    applyGrid();
    save();
  });
  click('[data-nudge]', (b) => { P.S.grid.nudge = +(P.S.grid.nudge + +b.dataset.nudge).toFixed(3); applyGrid(); save(); });
  $('#g-bpm').onchange = (e) => { if (+e.target.value > 20) { P.S.grid.bpm = +e.target.value; P.S.grid.pins = P.S.grid.pins.slice(0, 1); applyGrid(); save(); } };
  $('#g-beats').onchange = (e) => { P.S.grid.beats = clamp(Math.round(+e.target.value) || 4, 2, 12); applyGrid(); save(); };
  $('#g-first').onchange = (e) => { P.S.grid.first = Math.round(+e.target.value) || 0; applyGrid(); save(); };

  // 타브 영역 직접 지정: 영상 위에서 위아래로 드래그
  const crop = $('#crop');
  click('#crop-btn', (b) => { crop.hidden = !crop.hidden; b.classList.toggle('on', !crop.hidden); crop.replaceChildren(); if (!crop.hidden) toast('악보가 있는 부분을 위아래로 드래그하세요'); });
  click('#crop-reset', () => { P.S.crop = null; layout(); save(); toast('자동 영역으로 되돌렸습니다'); });
  let y0 = null;
  const at = (e) => { const r = crop.getBoundingClientRect(); return clamp((e.clientY - r.top) / r.height, 0, 1); };
  crop.onpointerdown = (e) => { y0 = at(e); crop.setPointerCapture(e.pointerId); crop.replaceChildren(document.createElement('i')); };
  crop.onpointermove = (e) => {
    if (y0 === null) return;
    const y = at(e);
    Object.assign(crop.firstChild.style, { top: `${Math.min(y, y0) * 100}%`, height: `${Math.abs(y - y0) * 100}%` });
  };
  crop.onpointerup = (e) => {
    const a = Math.min(y0, at(e)), b = Math.max(y0, at(e));
    y0 = null;
    if (b - a < 0.05) return;
    P.S.crop = { x0: 0, x1: 1, y0: +a.toFixed(4), y1: +b.toFixed(4) };
    setView('tab');
  };

  $('#keys').replaceChildren(...KEYS.flatMap(([k, , desc]) => [
    Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: desc }),
  ]));
  new ResizeObserver(layout).observe($('#stage'));
}
