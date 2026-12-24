/**
 * 재생 엔진: 구간 반복, 카운트인, 메트로놈, 배속, 음색.
 *
 * 같은 영상을 두 개의 <video> 로 띄운다. 반복이 켜지면 대기 중인 쪽을 반복 시작점에 미리 세워 두고,
 * 끝에 닿는 순간 교대한다 → 탐색 지연 때문에 박자가 끊기는 일이 없다.
 *
 * 이벤트: 'state'(재생/정지), 'seek', 'loop'{reps}, 'count'{n|0}, 'rate'
 */
import { Grid } from '/shared/grid.js';

/** 정지 중에 보여 줄 화면은 실제 위치보다 살짝 뒤 프레임 — 마디 경계에서 직전 마디의 마지막 프레임이 보이는 것을 피한다 */
const PEEK = 0.05;
/** 첫 박에 딱 맞춰 틀면 그 음의 시작이 잘린다. 항상 이만큼(영상 시간) 먼저 틀고, 반복의 끝도 똑같이 당긴다. */
const ATTACK = 0.03;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

const FLAT = { low: 0, mid: 0, high: 0, cut: 10, gain: 1 };
/** 악기별 음색. low = 170Hz 아래, mid = 1.3kHz 부근, high = 1.8kHz 위 (dB), cut = 이 아래를 잘라 냄 (Hz) */
export const TONES = {
  bass: {
    flat: FLAT,
    boost: { low: 10, mid: 0, high: -9, cut: 10, gain: 0.7 },
    cut: { low: -6, mid: 0, high: 0, cut: 260, gain: 1.1 },
  },
  // 기타는 보컬과 음역이 겹친다. 강조는 킥·베이스를 걷어 내고 가운데를 올리고, 줄이기는 가운데를 파서 드럼·베이스 위주로 남긴다.
  guitar: {
    flat: FLAT,
    boost: { low: -8, mid: 7, high: 0, cut: 110, gain: 0.7 },
    cut: { low: 2, mid: -16, high: -3, cut: 10, gain: 1.1 },
  },
};

export class Engine extends EventTarget {
  constructor(a, b) {
    super();
    this.v = a; // 지금 들리는 쪽
    this.w = b; // 대기 중인 쪽
    this.rate = 1;
    this.loop = null;
    this.loopOn = false;
    this.grid = new Grid();
    this.metronome = false;
    this.metVolume = 0.6;
    this.volume = 1;
    this.tone = 'flat';
    this.instrument = 'bass';
    this.countIn = 'off'; // off | start | every
    this.playing = false;
    this.counting = false;
    this.reps = 0;
    this.metOffset = 0; // 사용자가 귀로 맞춘 메트로놈 미세 조정(초)
    this.lastT = 0;
    this.cue = null; // 정지 중 이동한 위치. 재생하면 정확히 여기서 시작한다
    this.startedAt = null;
    this.token = 0;
    this.clicks = [];
    for (const el of [a, b]) {
      el.preservesPitch = true;
      el.addEventListener('ended', () => { if (el === this.v) this.pause(); });
    }
    this.timer = setInterval(() => this.#tick(), 10);
  }

  destroy() {
    clearInterval(this.timer);
    this.pause();
    for (const el of [this.v, this.w]) { el.removeAttribute('src'); el.load(); }
    this.ctx?.close();
  }

  load(src) {
    for (const el of [this.v, this.w]) el.src = src;
    this.v.classList.add('on');
    this.w.classList.remove('on');
  }

  /** 연주상의 현재 위치 (마디·박과 비교할 때 쓴다) */
  get time() { return this.cue ?? this.v.currentTime + ATTACK; }
  /** 지금 들리는 소리의 위치 (귀로 듣고 찍을 때 쓴다) */
  get heard() { return this.v.currentTime; }
  get #from() { return Math.max(0, this.loop.t0 - ATTACK); }
  get #to() { return this.loop.t1 - ATTACK; }
  get duration() { return this.v.duration || 0; }

  // ── 오디오 그래프 ─────────────────────────────────────────────
  async #audio() {
    if (!this.ctx) {
      const c = (this.ctx = new AudioContext({ latencyHint: 'interactive' }));
      this.low = new BiquadFilterNode(c, { type: 'lowshelf', frequency: 170 });
      this.mid = new BiquadFilterNode(c, { type: 'peaking', frequency: 1300, Q: 0.5 });
      this.high = new BiquadFilterNode(c, { type: 'highshelf', frequency: 1800 });
      this.hp1 = new BiquadFilterNode(c, { type: 'highpass', frequency: 10, Q: 0.6 });
      this.hp2 = new BiquadFilterNode(c, { type: 'highpass', frequency: 10, Q: 0.9 });
      this.master = new GainNode(c);
      const limiter = new DynamicsCompressorNode(c, { threshold: -3, knee: 2, ratio: 12, attack: 0.002, release: 0.1 });
      this.gains = new Map();
      for (const el of [this.v, this.w]) {
        const g = new GainNode(c);
        c.createMediaElementSource(el).connect(g).connect(this.low);
        this.gains.set(el, g);
      }
      this.low.connect(this.mid).connect(this.high).connect(this.hp1).connect(this.hp2).connect(this.master).connect(limiter).connect(c.destination);
      this.clickOut = new GainNode(c, { gain: this.metVolume });
      this.clickOut.connect(c.destination);
      this.setTone(this.tone);
    }
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }
  setTone(name, instrument = this.instrument) {
    this.instrument = TONES[instrument] ? instrument : 'bass';
    this.tone = TONES[this.instrument][name] ? name : 'flat';
    if (!this.ctx) return;
    const p = TONES[this.instrument][this.tone], t = this.ctx.currentTime, k = 0.03;
    this.low.gain.setTargetAtTime(p.low, t, k);
    this.mid.gain.setTargetAtTime(p.mid, t, k);
    this.high.gain.setTargetAtTime(p.high, t, k);
    this.hp1.frequency.setTargetAtTime(p.cut, t, k);
    this.hp2.frequency.setTargetAtTime(p.cut, t, k);
    this.master.gain.setTargetAtTime(p.gain * this.volume, t, k);
  }
  setVolume(v) { this.volume = clamp(v, 0, 1); this.setTone(this.tone); }
  setMetVolume(v) { this.metVolume = clamp(v, 0, 1); this.clickOut?.gain.setTargetAtTime(this.metVolume, this.ctx.currentTime, 0.01); }

  #click(at, accent) {
    const c = this.ctx, o = new OscillatorNode(c, { type: 'triangle', frequency: accent ? 1760 : 1175 }), g = new GainNode(c, { gain: 0 });
    at = Math.max(at, c.currentTime);
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(accent ? 1 : 0.65, at + 0.001);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.055);
    o.connect(g).connect(this.clickOut);
    o.start(at);
    o.stop(at + 0.06);
    this.clicks.push(o);
    o.onended = () => { this.clicks = this.clicks.filter((x) => x !== o); };
  }
  #silenceClicks() {
    for (const o of this.clicks) try { o.stop(); } catch { /* 이미 끝난 소리 */ }
    this.clicks = [];
    this.metFrom = null;
  }

  // 감속 재생에서는 브라우저의 시간 늘이기 처리 때문에 실제 소리가 currentTime 보다 앞서 나온다.
  // 아래 두 값은 0.5초 간격 신호음 영상을 속도별로 녹음해 구한 근사식이다. (원속에서는 0)
  /** 반복 이음매: 끝나는 쪽 소리가 앞선 만큼 다음 영상을 일찍 시작한다 */
  get #lead() { return this.rate === 1 ? 0 : 0.012 + 0.085 * Math.max(0, 1 - this.rate); }
  /** 메트로놈: 소리가 앞선 만큼 클릭도 당긴다 */
  get #ahead() { return (this.rate < 1 ? 0.012 + 0.11 * (1 - this.rate) : 0) - this.metOffset; }

  // ── 재생 ─────────────────────────────────────────────────────
  toggle() { return this.playing ? this.pause() : this.play(); }

  async play() {
    if (this.playing) return;
    this.playing = true;
    this.reps = 0;
    const token = ++this.token;
    this.#emit('state');
    await this.#audio();
    if (token !== this.token) return;
    let t = this.time;
    if (this.loopOn && this.loop && t >= this.loop.t1 - 0.03) t = this.loop.t0;
    if (t >= this.duration - 0.05) t = 0;
    this.cue = null;
    t = Math.max(0, t - ATTACK);
    if (Math.abs(this.v.currentTime - t) > 0.002) {
      this.v.currentTime = t;
      await new Promise((r) => { this.v.addEventListener('seeked', r, { once: true }); setTimeout(r, 600); });
      if (token !== this.token) return;
    }
    this.#begin(this.countIn !== 'off');
  }

  pause() {
    this.token++;
    clearTimeout(this.wrapTimer); this.wrapTimer = 0;
    this.v.pause();
    this.w.pause();
    this.#silenceClicks();
    this.#stopCount();
    if (this.playing) { this.playing = false; this.#emit('state'); }
    this.#arm();
  }

  seek(t) {
    t = clamp(t, 0, Math.max(0, this.duration - 0.05));
    clearTimeout(this.wrapTimer); this.wrapTimer = 0;
    this.#silenceClicks();
    this.cue = this.playing ? null : t;
    const from = Math.max(0, t - ATTACK);
    this.v.currentTime = this.playing ? from : Math.min(t + PEEK, this.duration);
    this.lastT = from;
    this.startedAt = null;
    this.reps = 0;
    if (this.counting) { this.token++; this.#stopCount(); this.#begin(true); }
    this.#emit('seek');
  }

  setRate(r) {
    r = clamp(Math.round(r * 100) / 100, 0.25, 1.5);
    this.rate = r;
    this.v.playbackRate = this.w.playbackRate = r;
    clearTimeout(this.wrapTimer); this.wrapTimer = 0;
    this.#silenceClicks();
    this.#emit('rate');
  }

  setLoop(loop, on = this.loopOn) {
    const same = this.loop && loop && Math.abs(this.loop.t0 - loop.t0) < 1e-3;
    this.loop = loop;
    this.loopOn = !!(on && loop);
    if (!same) this.reps = 0;
    clearTimeout(this.wrapTimer); this.wrapTimer = 0;
    this.#arm();
  }

  /** 대기 중인 영상을 반복 시작점에 세워 둔다 */
  #arm() {
    if (!this.loopOn || !this.loop || !this.w.src) return;
    if (!this.w.paused) return;
    if (Math.abs(this.w.currentTime - this.#from) > 0.002) this.w.currentTime = this.#from;
  }

  #begin(withCount) {
    if (withCount && this.grid.length) this.#count(() => this.#go());
    else this.#go();
  }

  #go() {
    const el = this.v;
    el.playbackRate = this.rate;
    const g = this.gains.get(el).gain;
    g.cancelScheduledValues(0);
    g.setValueAtTime(1, this.ctx.currentTime);
    this.lastT = el.currentTime;
    this.metFrom = null;
    // 시작하자마자 나와야 하는 첫 박은 시계가 돌기를 기다리면 늦으므로 여기서 바로 예약한다
    const now = el.currentTime, first = this.metronome && this.grid.beatsBetween(now - 0.01, now + ATTACK + 0.01)[0];
    if (first) { this.#click(this.ctx.currentTime + Math.max(0, (first.t - now) / this.rate + this.metOffset), first.beat === 0); this.metFrom = now + ATTACK + 0.02; }
    this.startedAt = el.currentTime; // 시계가 실제로 돌기 시작할 때까지 메트로놈 계산을 미룬다
    el.play().catch(() => { if (el === this.v) this.pause(); });
  }

  /** 한 마디를 세고 done 을 부른다 */
  #count(done) {
    const token = ++this.token;
    const g = this.grid, bar = g.bars[clamp(g.nearest(this.time), 0, g.length - 1)];
    const beat = (bar.t1 - bar.t0) / g.beats / this.rate;
    const wait = 0.025, t0 = this.ctx.currentTime + wait;
    this.counting = true;
    this.countTimers = [];
    const later = (sec, fn) => this.countTimers.push(setTimeout(() => token === this.token && fn(), sec * 1000));
    for (let k = 0; k < g.beats; k++) {
      this.#click(t0 + k * beat, k === 0);
      later(wait + k * beat, () => this.#emit('count', { n: g.beats - k }));
    }
    later(wait + g.beats * beat - ATTACK / this.rate, () => { this.#stopCount(); done(); });
  }
  #stopCount() {
    this.countTimers?.forEach(clearTimeout);
    this.countTimers = null;
    if (this.counting) { this.counting = false; this.#emit('count', { n: 0 }); }
  }

  #wrap() {
    clearTimeout(this.wrapTimer); this.wrapTimer = 0;
    this.reps++;
    this.metFrom = null;
    this.#emit('loop', { reps: this.reps }); // 여기서 트레이너가 속도를 바꿀 수 있다
    if (!this.playing || !this.loop) return;
    clearTimeout(this.wrapTimer); this.wrapTimer = 0;
    const old = this.v, next = this.w;
    const ready = !next.seeking && next.readyState >= 2 && Math.abs(next.currentTime - this.#from) < 0.05;
    if (!ready) { // 대기 영상이 아직 준비되지 않았으면 그냥 되감는다
      old.currentTime = this.#from;
      this.lastT = this.#from;
      if (this.countIn === 'every') { old.pause(); this.#count(() => this.#go()); }
      return;
    }
    this.v = next; this.w = old;
    const finish = () => {
      old.pause();
      next.classList.add('on');
      old.classList.remove('on');
      this.#arm();
    };
    if (this.countIn === 'every') { finish(); this.lastT = this.#from; this.#count(() => this.#go()); return; }
    const lead = this.#lead, g = this.gains.get(old).gain, at = this.ctx.currentTime + lead;
    g.setValueAtTime(1, Math.max(this.ctx.currentTime, at - 0.006));
    g.linearRampToValueAtTime(0, at + 0.002);
    this.#go();
    if (lead) setTimeout(finish, lead * 1000); else finish();
  }

  #tick() {
    if (!this.playing || this.counting) return;
    const el = this.v, t = el.currentTime;
    if (this.startedAt !== null && t > this.startedAt + 0.004) this.startedAt = null;
    if (this.loopOn && this.loop && this.lastT < this.#to && !el.seeking) {
      // 카운트인으로 이어질 때는 다음 마디의 첫 음이 새어 나오지 않게 조금 일찍 끊는다
      const lead = this.#lead + (this.countIn === 'every' ? 0.015 : 0);
      const remain = (this.#to - t) / this.rate - lead;
      if (remain <= 0.002) return this.#wrap();
      if (remain < 0.03 && !this.wrapTimer) this.wrapTimer = setTimeout(() => this.playing && this.#wrap(), remain * 1000);
    }
    this.lastT = t;
    if (this.metronome && !el.seeking && this.startedAt === null) {
      const looping = this.loopOn && this.loop && t < this.#to;
      const to = Math.min(t + 0.16 * this.rate, looping ? this.#to : Infinity);
      const from = this.metFrom ?? t - 0.02;
      if (to > from) {
        for (const b of this.grid.beatsBetween(from, to)) this.#click(this.ctx.currentTime + (b.t - t) / this.rate - this.#ahead, b.beat === 0);
        this.metFrom = to;
      }
    }
  }

  setMetronome(on) { this.metronome = on; if (!on && !this.counting) this.#silenceClicks(); }

  #emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}
