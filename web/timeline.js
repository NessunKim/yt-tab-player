/** 곡 전체를 한 줄로 보여 주는 타임라인. 클릭 = 마디 이동, 드래그 = 반복 구간, 구간 끝을 잡고 조절. */

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class Timeline {
  /** @param {{onSeek:(t:number)=>void, onLoop:(a:number,b:number,done:boolean)=>void, onHover:(i:number|null,x:number)=>void}} cb */
  constructor(canvas, cb) {
    this.cv = canvas;
    this.cb = cb;
    this.grid = null;
    this.duration = 1;
    this.wave = [];
    this.sections = [];
    this.loop = null;
    this.loopOn = false;
    this.time = 0;
    this.first = 1;
    new ResizeObserver(() => this.#bake()).observe(canvas);

    let drag = null;
    const pos = (e) => e.clientX - canvas.getBoundingClientRect().left;
    const barAt = (x) => { const g = this.grid; return g?.length ? Math.min(g.length - 1, Math.max(0, g.at(this.#t(x)))) : null; };
    const edge = (x) => {
      if (!this.loop || !this.grid?.length) return null;
      const a = this.#x(this.grid.bars[this.loop.a].t0), b = this.#x(this.grid.bars[this.loop.b].t1);
      if (Math.abs(x - a) < 7) return 'a';
      if (Math.abs(x - b) < 7) return 'b';
      return null;
    };
    canvas.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      canvas.setPointerCapture(e.pointerId);
      const x = pos(e), i = barAt(x), h = edge(x);
      if (h) drag = { anchor: h === 'a' ? this.loop.b : this.loop.a, last: i, moved: true, resize: true };
      else drag = { anchor: i, last: i, x, moved: false };
    });
    canvas.addEventListener('pointermove', (e) => {
      const x = pos(e), i = barAt(x);
      cb.onHover(i, x);
      canvas.style.cursor = edge(x) ? 'ew-resize' : 'pointer';
      if (!drag || i === null) return;
      if (!drag.moved && Math.abs(x - drag.x) < 6) return;
      if (drag.moved && i === drag.last) return;
      drag.moved = true;
      drag.last = i;
      cb.onLoop(Math.min(drag.anchor, i), Math.max(drag.anchor, i), false);
    });
    canvas.addEventListener('pointerup', (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      if (d.moved) cb.onLoop(Math.min(d.anchor, d.last), Math.max(d.anchor, d.last), true);
      else cb.onSeek(d.anchor !== null && this.#t(pos(e)) >= this.grid.bars[0].t0 ? this.grid.bars[d.anchor].t0 : this.#t(pos(e)));
    });
    canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('pointerleave', () => cb.onHover(null, 0));
  }

  #x(t) { return (t / this.duration) * this.cv.clientWidth; }
  #t(x) { return Math.min(this.duration, Math.max(0, (x / this.cv.clientWidth) * this.duration)); }

  set(props) { Object.assign(this, props); this.#bake(); }

  /** 재생 위치를 뺀 나머지는 바뀔 때만 다시 그린다 */
  #bake() {
    const W = this.cv.clientWidth, H = this.cv.clientHeight, r = devicePixelRatio || 1;
    if (!W || !H) return;
    this.cv.width = W * r; this.cv.height = H * r;
    const base = (this.base = document.createElement('canvas'));
    base.width = W * r; base.height = H * r;
    const g = base.getContext('2d');
    g.scale(r, r);
    const top = 20, mid = top + (H - top - 14) / 2, amp = (H - top - 18) / 2;
    const muted = css('--muted'), line = css('--line'), amber = css('--amber'), text = css('--text');

    g.fillStyle = css('--wave');
    const n = this.wave.length;
    for (let x = 0; x < W; x += 2) {
      const v = n ? this.wave[Math.min(n - 1, Math.floor((x / W) * n))] : 0.1;
      const h = Math.max(1, v * amp);
      g.fillRect(x, mid - h, 1.4, h * 2);
    }

    const bars = this.grid?.bars ?? [];
    if (bars.length) {
      const px = this.#x(bars[bars.length >> 1].t1) - this.#x(bars[bars.length >> 1].t0);
      const every = [1, 2, 4, 8, 16, 32].find((k) => k * px >= 34) ?? 64;
      g.font = `10px ${css('--mono')}`;
      g.textBaseline = 'alphabetic';
      bars.forEach((b, i) => {
        const x = Math.round(this.#x(b.t0)) + 0.5, major = (i + this.first - 1) % every === 0;
        if (!major && px < 5) return;
        g.strokeStyle = line;
        g.globalAlpha = major ? 1 : 0.45;
        g.beginPath(); g.moveTo(x, top); g.lineTo(x, H - (major ? 0 : 14)); g.stroke();
        g.globalAlpha = 1;
        if (major) { g.fillStyle = muted; g.fillText(i + this.first, x + 3, H - 2); }
      });
    }

    if (this.loop && bars[this.loop.a] && bars[this.loop.b]) {
      const a = this.#x(bars[this.loop.a].t0), b = this.#x(bars[this.loop.b].t1);
      g.fillStyle = this.loopOn ? amber : muted;
      g.globalAlpha = this.loopOn ? 0.26 : 0.16; g.fillRect(a, top, b - a, H - top - 14);
      g.globalAlpha = 1;
      g.fillRect(a, top, 2, H - top - 14); g.fillRect(b - 2, top, 2, H - top - 14);
      g.fillRect(a, top, 7, 4); g.fillRect(b - 7, top, 7, 4);
    }

    g.font = `600 11px ${css('--sans')}`;
    g.textBaseline = 'middle';
    for (const [i, s] of this.sections.entries()) {
      if (!bars[s.a] || !bars[s.b]) continue;
      const a = this.#x(bars[s.a].t0), b = this.#x(bars[s.b].t1);
      g.fillStyle = css('--section');
      g.beginPath(); g.roundRect(a + 0.5, 1, Math.max(3, b - a - 1), 15, 3); g.fill();
      g.save();
      // 구간이 짧으면 이름은 다음 구간 전까지의 빈자리로 넘겨 쓴다
      const next = this.sections[i + 1], end = next && bars[next.a] ? this.#x(bars[next.a].t0) - 4 : W;
      const out = g.measureText(s.name).width + 8 > b - a;
      g.beginPath(); g.rect(a, 0, Math.max(b, end) - a, 18); g.clip();
      g.fillStyle = text; g.fillText(s.name, out ? b + 4 : a + 5, 9);
      g.restore();
    }
    this.red = css('--red');
    this.draw(this.time);
  }

  draw(t) {
    this.time = t;
    if (!this.base) return;
    const g = this.cv.getContext('2d'), r = devicePixelRatio || 1, x = this.#x(t);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.cv.width, this.cv.height);
    g.drawImage(this.base, 0, 0);
    g.scale(r, r);
    g.fillStyle = this.red;
    g.fillRect(x - 1, 18, 2, this.cv.clientHeight - 32);
  }
}
