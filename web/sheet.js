/** 영상에서 잘라 낸 마디 이미지들로 악보를 그린다. 클릭 = 이동, 드래그 = 반복 구간 지정. */

const lerpCurve = (curve, f) => {
  const x = Math.min(0.9999, Math.max(0, f)) * (curve.length - 1), i = Math.floor(x);
  return curve[i] + (curve[i + 1] - curve[i]) * (x - i);
};

export class Sheet {
  /**
   * @param {HTMLElement} root 스크롤 컨테이너
   * @param {{onSeek:(i:number)=>void, onLoop:(a:number,b:number,done:boolean)=>void}} cb
   */
  constructor(root, cb) {
    this.root = root;
    this.cb = cb;
    this.page = document.createElement('div');
    this.page.className = 'sheet-page';
    this.head = document.createElement('div');
    this.head.className = 'playhead';
    root.append(this.page);
    this.bars = [];
    this.cur = -1;
    this.userScroll = 0;
    for (const ev of ['wheel', 'touchmove']) root.addEventListener(ev, () => { this.userScroll = performance.now(); }, { passive: true });

    let down = null;
    const barAt = (e) => { const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.bar'); return el && this.page.contains(el) ? +el.dataset.i : null; };
    this.page.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      const i = barAt(e);
      if (i === null) return;
      e.preventDefault();
      if (e.shiftKey && this.cur >= 0) { this.cb.onLoop(Math.min(this.cur, i), Math.max(this.cur, i), true); return; }
      down = { i, last: i };
      this.page.setPointerCapture(e.pointerId);
    });
    this.page.addEventListener('pointermove', (e) => {
      if (!down) return;
      const i = barAt(e);
      if (i === null || i === down.last) return;
      down.last = i;
      down.moved = true;
      this.cb.onLoop(Math.min(down.i, i), Math.max(down.i, i), false);
    });
    const up = () => {
      if (!down) return;
      const d = down;
      down = null;
      if (d.moved) this.cb.onLoop(Math.min(d.i, d.last), Math.max(d.i, d.last), true);
      else this.cb.onSeek(d.i);
    };
    this.page.addEventListener('pointerup', up);
    this.page.addEventListener('pointercancel', () => { down = null; });
  }

  setSong(id, analysis) {
    this.tiles = new Map(analysis.tiles.map((t) => [t.i, t]));
    this.gap = analysis.gap || 20;
    this.url = (i) => `/media/${id}/tiles/${i}.png?v=${analysis.stamp ?? 0}`;
    this.count = analysis.bars.length;
    this.page.replaceChildren();
    const widths = analysis.tiles.map((t) => t.w).sort((a, b) => a - b);
    const mid = widths[widths.length >> 1] || 300, h = analysis.tiles[0]?.h || 160;
    this.bars = [];
    // 원본이 페이지를 넘기는 영상이면 페이지(보통 4마디)를 줄바꿈 단위로 묶는다
    const paged = analysis.tiles.some((t) => t.page);
    const pageW = [];
    let line = this.page;
    for (let i = 0; i < this.count; i++) {
      const t = this.tiles.get(i);
      // 악보를 얻지 못한 마디들은 따로 묶는다 (페이지 폭 계산을 흐트러뜨리지 않게)
      if (paged && (!i || t?.page || !t !== !this.tiles.get(i - 1))) {
        line = document.createElement('div');
        line.className = 'line';
        this.page.append(line);
        if (t) pageW.push(0);
      }
      if (paged && t) pageW[pageW.length - 1] += t.w;
      const el = document.createElement('div');
      el.className = 'bar';
      el.dataset.i = i;
      el.style.setProperty('--w', t?.w ?? mid * 0.5);
      el.style.setProperty('--h', t?.h ?? h);
      if (t) {
        const img = new Image();
        img.loading = 'lazy';
        img.draggable = false;
        img.alt = '';
        img.src = this.url(i);
        el.append(img);
      } else el.classList.add('blank');
      const no = document.createElement('span');
      no.className = 'no';
      const tag = document.createElement('span');
      tag.className = 'tag';
      el.append(no, tag);
      line.append(el);
      this.bars.push(el);
    }
    this.pageW = paged ? pageW.sort((a, b) => a - b)[Math.floor((pageW.length - 1) * 0.9)] : 0;
    this.cur = -1;
  }

  /**
   * 줄(현) 간격이 화면에서 항상 비슷한 크기가 되도록 맞춘 뒤 사용자 배율을 곱한다.
   * 페이지 단위로 묶인 악보는 한 줄에 페이지가 딱 떨어지게 조정한다.
   * @returns {number} 실제 적용한 배율
   */
  setZoom(z) {
    let k = (17 / this.gap) * z;
    const W = this.root.clientWidth - 34;
    if (this.pageW && W > 0) {
      const n = Math.max(1, Math.round(W / (k * this.pageW)));
      k = Math.max(k * 0.55, Math.min(k * 1.3, W / (n * this.pageW)));
    }
    this.page.style.setProperty('--k', k);
    this.follow(true);
    return k;
  }
  setNumbers(first) { this.bars.forEach((el, i) => { el.querySelector('.no').textContent = i + first; }); }
  setSections(list) {
    this.bars.forEach((el) => { el.querySelector('.tag').textContent = ''; });
    for (const s of list) { const el = this.bars[s.a]; if (el) el.querySelector('.tag').textContent = s.name; }
  }
  setLoop(loop, on) {
    this.page.classList.toggle('loop-off', !on);
    this.bars.forEach((el, i) => {
      el.classList.toggle('in-loop', !!loop && i >= loop.a && i <= loop.b);
      el.classList.toggle('loop-a', !!loop && i === loop.a);
      el.classList.toggle('loop-b', !!loop && i === loop.b);
    });
  }

  /** @param {number} i 현재 마디 @param {number} f 마디 안의 진행률 0~1 */
  update(i, f) {
    if (i !== this.cur) {
      this.bars[this.cur]?.classList.remove('now');
      this.bars[i]?.classList.add('now');
      this.bars[i]?.append(this.head);
      this.cur = i;
      this.follow();
    }
    const c = this.tiles?.get(i)?.curve;
    this.head.style.left = `${(c ? lerpCurve(c, f) : f) * 100}%`;
  }

  /** 현재 줄이 위쪽 1/4 지점에 오도록 스크롤. 사용자가 방금 직접 스크롤했다면 건드리지 않는다. */
  follow(force = false) {
    const el = this.bars[this.cur];
    if (!el || !this.root.clientHeight) return;
    if (!force && performance.now() - this.userScroll < 2500) return;
    const y = el.getBoundingClientRect().top - this.page.getBoundingClientRect().top;
    const top = y - Math.max(12, (this.root.clientHeight - el.offsetHeight) * 0.22);
    if (Math.abs(this.root.scrollTop - top) > 4) this.root.scrollTo({ top, behavior: force ? 'instant' : 'smooth' });
  }
}
