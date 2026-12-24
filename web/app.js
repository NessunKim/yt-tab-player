/** 화면 전환과 곡 목록 */
import { openPractice, closePractice } from './practice.js';

const $ = (s) => document.querySelector(s);
export const api = async (path, method = 'GET', body) => {
  const r = await fetch(`/api/${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `오류 ${r.status}`);
  return data;
};

const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) if (k in n) n[k] = v; else n.setAttribute(k, v);
  n.append(...kids.filter((k) => k !== null));
  return n;
};
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
};

function practiced(s) {
  if (!s.practiceSec) return '아직 연습 안 함';
  const m = Math.round(s.practiceSec / 60);
  const total = m < 1 ? '1분 미만' : m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(s.practicedAt).setHours(0, 0, 0, 0)) / 864e5);
  return `${total} 연습 · ${days <= 0 ? '오늘' : days === 1 ? '어제' : `${days}일 전`} · ${Math.round(s.rate * 100)}%`;
}

function songCard(s) {
  const del = el('button', { className: 'del', type: 'button', title: '삭제' }, icon('x'));
  del.onclick = async () => {
    if (!confirm(`"${s.title}"\n\n영상과 연습 기록을 모두 지울까요?`)) return;
    await api(`songs/${s.id}`, 'DELETE').catch((e) => alert(e.message));
    refresh();
  };
  const thumb = el('div', { className: 'thumb' });
  thumb.style.backgroundImage = `url(/media/${s.id}/thumb.jpg)`;
  return el('article', { className: 'song' }, el('a', { href: `#/song/${s.id}` }, thumb, el('h2', {}, s.title), el('p', {}, practiced(s))), del);
}

function jobCard(j) {
  const box = el('div', { className: 'thumb' });
  if (j.error) {
    const retry = el('button', { type: 'button' }, '다시 시도'), drop = el('button', { type: 'button', className: 'quiet' }, '닫기');
    retry.onclick = () => add(j.id);
    drop.onclick = async () => { await api(`songs/${j.id}/dismiss`, 'POST'); refresh(); };
    box.append(el('p', { className: 'err' }, j.error), el('div', {}, retry, drop));
  } else {
    const fill = el('i');
    fill.style.width = `${Math.round(j.pct * 100)}%`;
    box.append(el('b', {}, j.stage), el('div', { className: 'bar-track' }, fill));
  }
  return el('article', { className: 'song job' }, box, el('h2', {}, j.title ?? j.id));
}

let timer = 0, opening = null, lastJson = '';
async function refresh() {
  clearTimeout(timer);
  if ($('#library').hidden) return;
  let data;
  try { data = await api('songs'); } catch {
    $('#add-msg').textContent = '서버에 연결할 수 없습니다. 실행 창이 켜져 있는지 확인해 주세요.';
    timer = setTimeout(refresh, 3000);
    return;
  }
  const busy = new Set(data.jobs.map((j) => j.id));
  // 방금 추가한 곡이 준비되면 바로 연습 화면으로
  if (opening && !busy.has(opening) && data.songs.some((s) => s.id === opening)) { location.hash = `#/song/${opening}`; opening = null; return; }
  const key = JSON.stringify(data);
  if (key !== lastJson) {
    lastJson = key;
    const cards = [...data.jobs.map(jobCard), ...data.songs.filter((s) => !busy.has(s.id)).map(songCard)];
    $('#songs').replaceChildren(...(cards.length ? cards : [el('p', { className: 'empty' }, '연습할 타브 영상 주소를 붙여넣으세요. 영상을 내려받아 마디를 인식하고, 전체 악보를 만들어 둡니다. 곡당 30초쯤 걸립니다.')]));
  }
  if (data.jobs.some((j) => !j.error)) timer = setTimeout(refresh, 500);
}

async function add(url) {
  $('#add-msg').textContent = '';
  try {
    const { id } = await api('songs', 'POST', { url });
    $('#url').value = '';
    opening = id;
    refresh();
  } catch (e) { $('#add-msg').textContent = e.message; }
}

$('#add').onsubmit = (e) => { e.preventDefault(); if ($('#url').value.trim()) add($('#url').value); };
document.addEventListener('paste', (e) => {
  if ($('#library').hidden || e.target === $('#url')) return;
  const t = e.clipboardData.getData('text');
  if (/youtu\.?be/.test(t)) add(t);
});
$('#update').onclick = async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  b.textContent = '업데이트 중…';
  try { b.textContent = (await api('update-ytdlp', 'POST')).message; } catch (err) { b.textContent = err.message; }
  b.disabled = false;
};
$('#bookmarklet').href = `javascript:location.href='${location.origin}/#add='+encodeURIComponent(location.href)`;
$('#bookmarklet').onclick = (e) => e.preventDefault();

async function route() {
  const h = location.hash;
  if (h.startsWith('#add=')) {
    history.replaceState(null, '', '#/');
    show('library');
    add(decodeURIComponent(h.slice(5)));
    return;
  }
  const id = /^#\/song\/([\w-]{11})$/.exec(h)?.[1];
  closePractice();
  if (id) {
    try {
      const song = await api(`songs/${id}`);
      if (song.analysis) { show('practice'); openPractice(song); return; }
      await add(id); // 분석이 끝나지 않은 곡이면 이어서 처리
    } catch { /* 없는 곡 → 목록으로 */ }
    history.replaceState(null, '', '#/');
  }
  document.title = 'yt-tab-player';
  show('library');
  lastJson = '';
  refresh();
}
function show(name) { for (const s of ['library', 'practice']) $(`#${s}`).hidden = s !== name; }
addEventListener('hashchange', route);
route();
