'use strict';
/* =========================================================
   수업톡 (프로토타입 v0.3)
   - GitHub Pages에 올리는 채팅형 수업 화면
   - 백엔드: 구글 시트 + Apps Script (apps-script/Code.gs)
   - API_URL을 비워 두면 데모 모드(이 브라우저의 localStorage로 흉내)
   ========================================================= */

// ===== 설정 =====
// API_URL 등은 index.html의 window.SUTALK_CONFIG에서 정함(여기 값은 기본값)
const CONFIG = {
  API_URL: '',          // Apps Script 웹 앱 URL (https://script.google.com/macros/s/..../exec)
  POLL_MS: 3000,        // 학생 화면: 새 카드 확인 간격
  ADMIN_POLL_MS: 4000,  // 관리자 화면: 응답·피드 확인 간격
  CLOSED_POLL_MS: 8000, // 수업이 닫혀 있을 때 확인 간격
  REQ_TIMEOUT_MS: 20000,// 요청 한 번의 제한 시간
  FAIL_LIMIT: 3,        // 연속 실패가 이만큼이면 "연결 끊김" 표시
  TITLE: '수업톡'
};

Object.assign(CONFIG, window.SUTALK_CONFIG || {});
const params = new URLSearchParams(location.search);
const DEMO = !CONFIG.API_URL || params.has('demo');
const TARGET_ORIGIN = location.origin && location.origin !== 'null' ? location.origin : '*';

// ===== 작은 도우미 =====
const sleep = ms => new Promise(r => setTimeout(r, ms));
const $ = sel => document.querySelector(sel);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
const store = {
  get(k) { try { return JSON.parse(sessionStorage.getItem(k)); } catch (_) { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
  del(k) { try { sessionStorage.removeItem(k); } catch (_) {} }
};
const fmtTime = ms => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
const fmtSec = ms => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function uuid() {
  try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (_) {}
  const a = new Uint8Array(16); crypto.getRandomValues(a);
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ===== 상태 =====
const S = {
  token: null, role: null, id: null, name: null,
  lessons: [], lesson: null, def: null, cardMap: {},
  after: 0, items: [], seen: new Set(), mine: {},
  frames: new Map(), gen: 0,
  scroller: null, stick: true,
  roster: [], resp: null,
  conn: { el: null, fails: 0, last: 0 }
};

// ===== 연결 상태 표시 =====
function connBadge() { const el = h('span', { class: 'conn', id: 'conn', text: '● 연결 중…' }); S.conn = { el, fails: 0, last: 0 }; return el; }
function connOk() {
  const c = S.conn; c.fails = 0; c.last = Date.now();
  if (c.el) { c.el.className = 'conn ok'; c.el.replaceChildren('● 연결됨', h('span', { class: 'last', text: ' · 마지막 수신 ' + fmtSec(c.last) })); }
}
function connFail() {
  const c = S.conn; c.fails++;
  if (!c.el) return;
  const last = h('span', { class: 'last', text: c.last ? ' · 마지막 수신 ' + fmtSec(c.last) : '' });
  if (c.fails >= CONFIG.FAIL_LIMIT) { c.el.className = 'conn bad'; c.el.replaceChildren('● 연결 끊김 – 자동 재연결 중', last); }
  else { c.el.className = 'conn warn'; c.el.replaceChildren('● 재연결 중…', last); }
}
let toastTimer = 0;
function toast(msg, bad) {
  let el = $('#toast');
  if (!el) { el = h('div', { id: 'toast', class: 'toast' }); document.body.append(el); }
  el.textContent = msg; el.className = 'toast show' + (bad ? ' bad' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.className = 'toast'; }, bad ? 6000 : 2500);
}

// ===== API =====
// 재시도해도 body(요청ID 포함)는 같게 보냄 → 서버가 같은 요청ID를 두 번 저장하지 않음
async function api(action, data = {}) {
  const body = Object.assign({ action, token: S.token }, data);
  if (DEMO) return Demo.handle(JSON.parse(JSON.stringify(body)));
  const payload = JSON.stringify(body);
  let last = { ok: false, net: true, err: '서버에 연결하지 못했습니다.' };
  for (let i = 0; i < 3; i++) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), CONFIG.REQ_TIMEOUT_MS);
    try {
      const r = await fetch(CONFIG.API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // CORS 사전 요청을 피하는 형식
        body: payload, signal: ac.signal
      });
      const j = await r.json();
      clearTimeout(t);
      if (!j.ok && j.retry && i < 2) { last = j; await sleep(400 + Math.random() * 1600); continue; }
      if (!j.ok && j.auth) { logout(j.err); return j; }
      return j;
    } catch (e) {
      // 네트워크 끊김·시간 초과·동시 실행 한도 초과(HTML 오류 페이지)
      clearTimeout(t);
      last = { ok: false, net: true, err: '서버에 연결하지 못했습니다. 잠시 후 다시 시도하세요.' };
      if (i < 2) await sleep(400 + Math.random() * 1600);
    }
  }
  return last;
}

// 실패를 "확실한 거부"와 "결과 모름"으로 나눔
//  - 모름: 네트워크 끊김·시간 초과·서버 혼잡 → 같은 요청ID로 다시 보내야 안전
//  - 확실: 서버가 이유를 들어 거부(수업 닫힘 등) → 저장되지 않았으므로 새 ID로 다시 해도 됨
const isUnknown = r => !r.ok && !!(r.net || r.retry);

// ===== 시작 =====
async function boot() {
  document.title = CONFIG.TITLE;
  if (DEMO) $('#demoBadge').hidden = false;
  const saved = store.get('auth');
  if (saved) {
    Object.assign(S, saved);
    const r = await api('lessons');
    if (r.ok) { S.lessons = r.lessons; return afterLogin(store.get('lessonId')); }
    if (r.net) { showLogin('서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 로그인하세요.'); return; }
    store.del('auth');
  }
  showLogin();
}

function logout(msg) {
  S.gen++;
  store.del('auth'); store.del('lessonId');
  Object.assign(S, { token: null, role: null, id: null, name: null, lesson: null });
  showLogin(msg);
}

function showLogin(msg) {
  S.gen++;
  const id = h('input', { type: 'text', id: 'lid', autocomplete: 'username', placeholder: '학번 또는 관리자 아이디' });
  const pw = h('input', { type: 'password', id: 'lpw', autocomplete: 'current-password', placeholder: '비밀번호' });
  const err = h('div', { class: 'err', text: msg || '' });
  const btn = h('button', { class: 'primary', id: 'lbtn', style: 'width:100%' }, '로그인');
  async function go() {
    if (!id.value.trim() || !pw.value) { err.textContent = '아이디와 비밀번호를 입력하세요.'; return; }
    btn.disabled = true; err.textContent = '';
    const r = await api('login', { id: id.value.trim(), pw: pw.value });
    btn.disabled = false;
    if (!r.ok) { err.textContent = r.err || '로그인 실패'; return; }
    Object.assign(S, { token: r.token, role: r.role, id: r.id, name: r.name });
    store.set('auth', { token: r.token, role: r.role, id: r.id, name: r.name });
    S.lessons = r.lessons;
    afterLogin();
  }
  pw.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  id.addEventListener('keydown', e => { if (e.key === 'Enter') pw.focus(); });
  btn.addEventListener('click', go);
  const box = h('div', { class: 'center-box' },
    h('h1', { text: CONFIG.TITLE }),
    h('p', { class: 'sub', text: '수업 채팅방에 들어가기' }),
    h('div', { class: 'field' }, h('label', { for: 'lid', text: '아이디' }), id),
    h('div', { class: 'field' }, h('label', { for: 'lpw', text: '비밀번호' }), pw),
    err, btn,
    DEMO ? h('div', { class: 'hint' },
      '데모 계정 · 관리자 admin / admin · 학생 20301, 20302, 20303 / 1234', h('br'),
      '같은 브라우저에서 탭을 두 개 열어 한쪽은 관리자, 한쪽은 학생으로 들어가면 서로 연결됩니다.', h('br'),
      h('button', { style: 'margin-top:8px;font-size:13px', onclick: () => { Demo.reset(); err.textContent = '데모 데이터를 초기화했습니다.'; } }, '데모 데이터 초기화')
    ) : null
  );
  render(box);
  id.focus();
}

function render(...nodes) { const app = $('#app'); app.replaceChildren(...nodes); window.scrollTo(0, 0); }

async function afterLogin(preferId) {
  const list = S.role === 'admin' ? S.lessons : S.lessons.filter(l => l.open);
  const pick = list.find(l => l.id === preferId);
  if (pick) return enterLesson(pick);
  if (S.role === 'student' && list.length === 1) return enterLesson(list[0]);
  showLessonPicker();
}

function showLessonPicker(msg) {
  S.gen++;
  const list = S.role === 'admin' ? S.lessons : S.lessons.filter(l => l.open);
  const err = h('div', { class: 'err', text: msg || '' });
  const box = h('div', { class: 'center-box' },
    h('h1', { text: S.role === 'admin' ? '수업 관리' : '수업 선택' }),
    h('p', { class: 'sub', text: `${S.name} (${S.id})` }),
    list.length ? list.map(l => h('div', { class: 'lesson-item' },
      h('div', null, h('div', { text: l.title }),
        h('div', { class: 'state' + (l.open ? ' open' : ''), text: (l.open ? '열림' : '닫힘') + ' · ' + (l.cls || '전체') })),
      h('button', { class: 'primary', onclick: () => enterLesson(l) }, S.role === 'admin' ? '관리' : '입장')
    )) : h('p', { class: 'empty', text: '지금 열린 수업이 없습니다.' }),
    err,
    h('div', { style: 'display:flex;gap:8px;margin-top:12px' },
      h('button', { onclick: async () => {
        const r = await api('lessons');
        if (r.ok) { S.lessons = r.lessons; showLessonPicker(); } else err.textContent = r.err || '불러오지 못했습니다.';
      } }, '새로고침'),
      h('button', { onclick: () => logout() }, '로그아웃'))
  );
  render(box);
}

async function loadLessonDef(lesson) {
  const res = await fetch('lessons/' + encodeURIComponent(lesson.file) + '?t=' + Date.now());
  if (!res.ok) throw new Error('수업 파일을 불러오지 못했습니다: lessons/' + lesson.file);
  const def = await res.json();
  def.cards = def.cards || []; def.feedback = def.feedback || [];
  const map = {};
  for (const c of def.cards) map[c.id] = c;
  for (const c of def.feedback) map[c.id] = Object.assign({ kind: 'feedback' }, c);
  return { def, map };
}

async function enterLesson(lesson) {
  S.gen++;
  try {
    const { def, map } = await loadLessonDef(lesson);
    Object.assign(S, { lesson, def, cardMap: map, after: 0, items: [], seen: new Set(), mine: {}, stick: true });
    S.frames.clear();
    store.set('lessonId', lesson.id);
  } catch (e) {
    render(h('div', { class: 'center-box' }, h('p', { class: 'err', text: e.message }),
      h('button', { onclick: () => showLessonPicker() }, '돌아가기')));
    return;
  }
  if (S.role === 'admin') enterAdmin(); else enterStudent();
}

// ===== 카드(iframe) 공통 =====
const io = new IntersectionObserver(entries => {
  for (const e of entries) postTo(e.target, { type: 'visible', v: e.isIntersecting });
});
function postTo(iframe, msg) { try { iframe.contentWindow.postMessage(msg, TARGET_ORIGIN); } catch (_) {} }

function cardMessage(it, def) {
  const head = h('div', { class: 'msg-head' },
    h('span', { class: 'msg-title', text: def ? def.title : it.card }),
    it.target !== 'ALL' ? h('span', { class: 'badge', text: S.role === 'admin' ? '→ ' + it.target : '나에게 온 카드' }) : null,
    h('span', { class: 'msg-time', text: fmtTime(it.time) }));
  return h('div', { class: 'msg' + (it.target !== 'ALL' ? ' msg-private' : ''), 'data-seq': it.seq }, head);
}

function mountFrame(wrap, it, def) {
  const ver = (S.def && S.def.version) || '1';
  const f = h('iframe', { class: 'card-frame', src: def.file + '?v=' + encodeURIComponent(ver), title: def.title });
  wrap.append(f);
  S.frames.set(f.contentWindow, { iframe: f, item: it, def });
  io.observe(f);
}

window.addEventListener('message', async ev => {
  const rec = S.frames.get(ev.source);
  if (!rec) return;
  const m = ev.data || {};
  if (m.type === 'ready') {
    const it = rec.item;
    postTo(rec.iframe, {
      type: 'init',
      role: S.role, id: S.id, name: S.name,
      cardId: rec.def.id, seq: it.seq,
      comment: it.comment || '',
      target: it.target,
      submitted: S.role === 'student' ? (S.mine[it.seq] ?? null) : null,
      ref: it.ref || '', refSeq: it.refSeq || 0,
      refTitle: it.ref && S.cardMap[it.ref] ? S.cardMap[it.ref].title : '',
      refAnswer: it.refAnswer || null          // 피드백을 보낼 때 서버가 고정 저장한 답
    });
  } else if (m.type === 'height') {
    rec.iframe.style.height = Math.max(40, Math.ceil(m.h)) + 'px';
    if (S.stick) scrollToBottom(false);
  } else if (m.type === 'submit') {
    let r;
    if (S.role !== 'student') r = { ok: false, err: '관리자 화면에서는 제출되지 않습니다.' };
    else if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(m.reqId || ''))) r = { ok: false, err: '카드를 새로고침한 뒤 다시 제출하세요.' };
    else if (rec.busy) return;   // 같은 카드의 앞선 제출을 아직 처리 중
    else {
      const answer = typeof m.answer === 'string' ? m.answer : JSON.stringify(m.answer);
      // 카드의 제출 버튼 한 번 = 요청ID 하나. 통신 재시도는 같은 ID로 보내므로 중복 저장되지 않음
      rec.busy = true;
      try { r = await api('submit', { lesson: S.lesson.id, cardId: rec.def.id, seq: rec.item.seq, answer, rid: m.reqId }); }
      finally { rec.busy = false; }
      if (r.ok) S.mine[rec.item.seq] = answer;
    }
    postTo(rec.iframe, { type: 'submitted', reqId: m.reqId, ok: !!r.ok, err: r.err || '',
                         unknown: isUnknown(r), definite: !r.ok && !isUnknown(r) });
  }
});

// ===== 스크롤 =====
function nearBottom() {
  const el = S.scroller; if (!el) return true;
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 150;
}
function scrollToBottom(smooth) {
  const el = S.scroller; if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}
function bindScroller(el, newBtn) {
  S.scroller = el; S.stick = true;
  const target = el === document.scrollingElement ? window : el;
  target.addEventListener('scroll', () => {
    S.stick = nearBottom();
    if (S.stick && newBtn) newBtn.hidden = true;
  }, { passive: true });
}

// ===== 학생 화면 =====
function enterStudent() {
  const feed = h('main', { class: 'feed', id: 'feed' }, h('div', { class: 'empty', id: 'emptyMsg', text: '선생님이 카드를 보내면 여기에 나타납니다.' }));
  const newBtn = h('button', { class: 'new-btn', hidden: true, onclick: () => { scrollToBottom(true); newBtn.hidden = true; } }, '새 카드 ↓');
  const closed = h('div', { class: 'closed-overlay', hidden: true }, h('div', null, '지금은 수업이 닫혀 있습니다.', h('br'), h('small', { text: '선생님이 열면 자동으로 이어집니다.' })));
  const top = h('header', { class: 'topbar' },
    h('div', { class: 'title', text: S.def.title || S.lesson.title }),
    connBadge(),
    h('div', { class: 'who', text: `${S.name} (${S.id})` }),
    h('button', { onclick: () => logout() }, '나가기'));
  render(top, feed, newBtn, closed);
  bindScroller(document.scrollingElement, newBtn);
  studentLoop(S.gen, feed, newBtn, closed);
}

async function studentLoop(gen, feed, newBtn, closed) {
  let first = true;
  while (gen === S.gen) {
    const r = await api('poll', { lesson: S.lesson.id, after: S.after, wantMine: first });
    if (gen !== S.gen) return;
    let wait = CONFIG.POLL_MS;
    if (r.ok) {
      connOk();
      closed.hidden = r.open;
      if (!r.open) wait = CONFIG.CLOSED_POLL_MS;
      if (r.mine) { S.mine = r.mine; first = false; }
      if (r.items.length) {
        const wasNear = nearBottom() || S.items.length === 0;
        for (const it of r.items) addStudentItem(it, feed);
        S.stick = wasNear;
        if (wasNear) scrollToBottom(true); else newBtn.hidden = false;
      }
    } else {
      connFail();
      wait = Math.min(CONFIG.POLL_MS * (1 + S.conn.fails), 15000);   // 실패가 이어지면 간격을 늘림
    }
    await sleep(wait);
  }
}

function addStudentItem(it, feed) {
  const key = it.seq + '|' + it.target;
  if (S.seen.has(key)) return;
  S.seen.add(key);
  S.after = Math.max(S.after, it.seq);
  S.items.push(it);
  const empty = $('#emptyMsg'); if (empty) empty.remove();
  const def = S.cardMap[it.card];
  const wrap = cardMessage(it, def);
  feed.append(wrap);
  if (def) mountFrame(wrap, it, def);
  else wrap.append(h('div', { class: 'msg-missing', text: '카드를 찾을 수 없습니다: ' + it.card }));
}

// ===== 관리자 화면 =====
function isInputCard(def) { return def && (def.kind === 'input' || def.input === true); }

function enterAdmin() {
  const L = S.lesson;
  const sw = h('input', { type: 'checkbox', id: 'openSw' });
  sw.checked = !!L.open;
  const swLabel = h('span', { class: L.open ? 'on' : 'off', text: L.open ? '수업 열림' : '수업 닫힘' });
  sw.addEventListener('change', async () => {
    sw.disabled = true;
    const want = sw.checked;
    const r = await api('setOpen', { lesson: L.id, open: want });
    sw.disabled = false;
    if (r.ok) {
      L.open = want; swLabel.textContent = L.open ? '수업 열림' : '수업 닫힘'; swLabel.className = L.open ? 'on' : 'off';
      toast(L.open ? '수업을 열었습니다.' : '수업을 닫았습니다.');
    } else {
      sw.checked = !want;
      toast((want ? '수업 열기' : '수업 닫기') + ' 실패: ' + (r.err || '연결 오류') + ' — 다시 눌러 주세요.', true);
    }
  });
  const top = h('header', { class: 'topbar' },
    h('div', { class: 'title', text: (S.def.title || L.title) + ' · 관리자' }),
    connBadge(),
    h('label', { class: 'switch' }, sw, swLabel),
    h('button', { onclick: () => showLessonPicker() }, '수업 목록'),
    h('button', { onclick: () => logout() }, '로그아웃'));

  // 1열: 보낼 카드
  const queue = h('div', { class: 'scroll', id: 'queue' });
  for (const c of S.def.cards) {
    const sendBtn = h('button', { class: 'primary', 'data-card': c.id }, '전체에 보내기');
    const qmsg = h('div', { class: 'q-msg' });
    const item = h('div', { class: 'queue-item', id: 'q-' + c.id },
      h('div', { class: 'q-title', text: c.title }),
      h('div', { class: 'q-meta' }, h('span', { class: 'kind', text: kindName(c) }), h('span', { class: 'q-count', text: '' })),
      h('div', { class: 'q-btns' },
        h('button', { onclick: () => window.open(c.file + '?preview', '_blank') }, '미리보기'),
        sendBtn),
      qmsg);
    let unsettledRid = null;   // 결과를 모르는 발송의 요청ID
    sendBtn.addEventListener('click', async () => {
      const resent = !!unsettledRid;
      const rid = unsettledRid || uuid();
      unsettledRid = rid; item.dataset.unsettled = '1';
      sendBtn.disabled = true; qmsg.className = 'q-msg';
      qmsg.textContent = resent ? '앞선 발송이 처리됐는지 확인하는 중…' : '보내는 중…';
      const r = await api('send', { lesson: L.id, rid, items: [{ target: 'ALL', card: c.id, comment: '' }] });
      sendBtn.disabled = false;
      if (r.ok) {
        unsettledRid = null; delete item.dataset.unsettled;
        qmsg.textContent = resent ? (r.dup ? '앞선 발송이 이미 처리돼 있었습니다(중복 발송 없음).' : '보냈습니다.') : '';
        updateQueueMarks(); adminPollNow();
      } else if (isUnknown(r)) {
        qmsg.className = 'q-msg bad';
        qmsg.textContent = '발송됐는지 확인하지 못했습니다(' + (r.err || '연결 오류') + '). 「발송 확인」을 누르면 같은 요청으로 확인하므로 두 번 발송되지 않습니다.';
        sendBtn.textContent = '발송 확인';
      } else {
        unsettledRid = null; delete item.dataset.unsettled;
        qmsg.className = 'q-msg bad'; qmsg.textContent = '보내지 못했습니다: ' + (r.err || '오류');
        updateQueueMarks();
      }
    });
    queue.append(item);
  }
  queue.append(h('div', { class: 'hint', text: '개별 피드백 카드(' + S.def.feedback.map(f => f.title).join(', ') + ')는 오른쪽 응답 표에서 학생별로 보냅니다.' }));

  // 2열: 피드
  const feed = h('div', { class: 'scroll', id: 'adminFeed' }, h('div', { class: 'empty', id: 'emptyMsg', text: '아직 보낸 카드가 없습니다.' }));

  // 3열: 응답 — 질문은 "발송 회차"(발송번호) 단위로 고름
  const respSel = h('select', { id: 'respSel' });
  const checkAll = h('input', { type: 'checkbox', title: '제출한 학생 모두 선택' });
  const tbody = h('tbody');
  const table = h('table', { class: 'resp-table' },
    h('thead', null, h('tr', null, h('th', null, checkAll), h('th', { text: '학생' }), h('th', { text: '답변' }), h('th', { text: '피드백 카드' }), h('th', { text: '코멘트' }))),
    tbody);
  const sendMsg = h('span', { class: 'msgline', text: '' });
  const sendBtn = h('button', { class: 'primary', id: 'sendFb' }, '체크한 학생에게 보내기');
  const bulkSel = h('select', { style: 'width:auto' }, S.def.feedback.map(f => h('option', { value: f.id, text: f.title })));
  const bulkBtn = h('button', null, '체크한 행에 일괄 적용');
  const respCol = h('section', { class: 'admin-col' },
    h('h3', { text: '학생 응답 · 개별 피드백' }),
    h('div', { class: 'resp-tools' }, h('span', { text: '질문' }), respSel),
    h('div', { class: 'resp-status', id: 'respStatus', text: '' }),
    h('div', { class: 'resp-tools' }, h('span', { text: '피드백' }), bulkSel, bulkBtn),
    h('div', { class: 'scroll' }, table),
    h('div', { class: 'send-bar' }, sendMsg, sendBtn));

  render(top, h('div', { class: 'admin-grid' },
    h('section', { class: 'admin-col' }, h('h3', { text: '보낼 카드' }), queue),
    h('section', { class: 'admin-col' }, h('h3', { text: '학생 화면(보낸 카드)' }), feed),
    respCol));
  bindScroller(feed, null);

  S.resp = { view: null, rows: new Map(), tbody, sendMsg, sel: respSel, optionsKey: '', unsettled: null, lastOk: 0, fails: 0 };
  respSel.addEventListener('change', () => { setRespView(respSel.value); });
  checkAll.addEventListener('change', () => {
    for (const row of S.resp.rows.values()) if (row.hasAnswer || !checkAll.checked) { row.chk.checked = checkAll.checked; row.tr.classList.toggle('checked', row.chk.checked); }
    updateSendCount();
  });
  bulkBtn.addEventListener('click', () => { for (const row of S.resp.rows.values()) if (row.chk.checked) row.sel.value = bulkSel.value; });
  sendBtn.addEventListener('click', async () => {
    const R = S.resp;
    if (R.unsettled) {   // 결과를 모르는 앞선 발송부터 같은 ID·같은 목록으로 확인
      const u = R.unsettled;
      sendBtn.disabled = true; sendMsg.className = 'msgline'; sendMsg.textContent = `앞선 발송(${u.items.length}명)이 처리됐는지 확인하는 중…`;
      const r = await api('send', { lesson: L.id, rid: u.rid, items: u.items });
      sendBtn.disabled = false;
      if (r.ok) {
        R.unsettled = null; sendBtn.textContent = '체크한 학생에게 보내기';
        clearSentRows(u.items);
        sendMsg.textContent = r.dup ? `앞선 발송(${u.items.length}명)은 이미 처리돼 있었습니다. 중복 발송 없음.` : `앞선 발송(${u.items.length}명)을 보냈습니다.`;
        adminPollNow();
      } else if (isUnknown(r)) {
        sendMsg.className = 'msgline bad';
        sendMsg.textContent = '아직 확인하지 못했습니다(' + (r.err || '연결 오류') + '). 연결을 확인하고 다시 누르세요.';
      } else {
        R.unsettled = null; sendBtn.textContent = '체크한 학생에게 보내기';
        sendMsg.className = 'msgline bad'; sendMsg.textContent = '앞선 발송은 처리되지 않았습니다: ' + (r.err || '오류') + ' — 체크를 확인하고 다시 보내세요.';
      }
      return;
    }
    const v = R.view;
    if (!v) { sendMsg.textContent = '먼저 질문을 고르세요.'; return; }
    const items = [];
    for (const [sid, row] of S.resp.rows) if (row.chk.checked)
      items.push({
        target: sid, card: row.sel.value, comment: row.cmt.value.trim(),
        ref: v.card, refSeq: row.lastSeq || v.seq || 0,
        refRid: row.lastRid || ''          // 교사가 본 바로 그 답. 서버가 이 ID로 답을 찾아 고정 저장
      });
    if (!items.length) { sendMsg.textContent = '체크한 학생이 없습니다.'; return; }
    const rid = uuid();
    sendBtn.disabled = true; sendMsg.className = 'msgline'; sendMsg.textContent = '보내는 중…';
    const r = await api('send', { lesson: L.id, rid, items });
    sendBtn.disabled = false;
    if (r.ok) {
      sendMsg.textContent = `${items.length}명에게 보냈습니다.`;
      clearSentRows(items); checkAll.checked = false;
      adminPollNow();
    } else if (isUnknown(r)) {
      R.unsettled = { rid, items };   // 같은 ID·같은 목록을 보관(그 사이 체크·코멘트를 바꿔도 이 목록으로 확인)
      sendBtn.textContent = '앞선 발송 확인';
      sendMsg.className = 'msgline bad';
      sendMsg.textContent = `발송됐는지 확인하지 못했습니다(${r.err || '연결 오류'}). 「앞선 발송 확인」을 누르면 같은 요청으로 확인하므로 두 번 발송되지 않습니다.`;
    } else {
      sendMsg.className = 'msgline bad';
      sendMsg.textContent = '보내지 못했습니다: ' + (r.err || '오류') + ' — 체크와 코멘트는 그대로 두었습니다.';
    }
  });

  adminInit(S.gen, feed);
}

function clearSentRows(items) {
  for (const it of items) {
    const row = S.resp && S.resp.rows.get(it.target);
    if (row) { row.chk.checked = false; row.cmt.value = ''; row.tr.classList.remove('checked'); }
  }
}

function kindName(c) {
  return { info: '설명', motion: '모션', figure: '그림', input: '입력', feedback: '피드백' }[c.kind] || c.kind || '카드';
}

async function adminInit(gen, feed) {
  let r;
  for (;;) {
    r = await api('roster', { lesson: S.lesson.id });
    if (gen !== S.gen) return;
    if (r.ok) break;
    connFail(); await sleep(3000);
    if (gen !== S.gen) return;
  }
  S.roster = r.roster;
  rebuildRespOptions();
  adminLoop(gen, feed);
}

let adminKick = null;
function adminPollNow() { if (adminKick) adminKick(); }

async function adminLoop(gen, feed) {
  while (gen === S.gen) {
    const r = await api('poll', { lesson: S.lesson.id, after: S.after });
    if (gen !== S.gen) return;
    if (r.ok) {
      connOk();
      if (r.items.length) {
        const wasNear = nearBottom();
        for (const it of r.items) addAdminItem(it, feed);
        if (wasNear) scrollToBottom(true);
        updateQueueMarks(); rebuildRespOptions(); updateFeedbackMarks();
      }
    } else connFail();
    await refreshResponses();
    if (gen !== S.gen) return;
    await new Promise(res => { const t = setTimeout(res, CONFIG.ADMIN_POLL_MS); adminKick = () => { clearTimeout(t); res(); }; });
    adminKick = null;
  }
}

function addAdminItem(it, feed) {
  const key = it.seq + '|' + it.target;
  if (S.seen.has(key)) return;
  S.seen.add(key);
  S.after = Math.max(S.after, it.seq);
  S.items.push(it);
  const empty = $('#emptyMsg'); if (empty) empty.remove();
  const def = S.cardMap[it.card];
  if (it.target !== 'ALL') {
    // 개별 카드는 관리자 피드에서 한 줄로만 표시(학생 30명분 iframe이 쌓이지 않도록)
    const st = S.roster.find(s => s.id === it.target);
    feed.append(h('div', { class: 'private-line' },
      `→ ${it.target} ${st ? st.name : ''} · ${def ? def.title : it.card}` + (it.comment ? `\n“${it.comment}”` : '') + ` · ${fmtTime(it.time)}`));
    return;
  }
  const wrap = cardMessage(it, def);
  feed.append(wrap);
  if (def) mountFrame(wrap, it, def);
}

function updateQueueMarks() {
  const count = {};
  for (const it of S.items) if (it.target === 'ALL') count[it.card] = (count[it.card] || 0) + 1;
  for (const c of S.def.cards) {
    const el = document.getElementById('q-' + c.id); if (!el) continue;
    const n = count[c.id] || 0;
    el.classList.toggle('sent', n > 0);
    el.querySelector('.q-count').textContent = n ? ` 보냄 ×${n}` : '';
    el.querySelector('button[data-card]').textContent = el.dataset.unsettled ? '발송 확인' : (n ? '다시 보내기' : '전체에 보내기');
  }
}

// --- 응답 표: 보기 단위 ---
//  'seq:N'  = 전체에 보낸 입력 카드의 N번 회차
//  'card:ID' = 학생별로 보낸 입력형 피드백 카드 전체
function rebuildRespOptions() {
  const R = S.resp; if (!R) return;
  const opts = [];
  const nth = {};
  for (const it of S.items) {
    if (it.target !== 'ALL' || !isInputCard(S.cardMap[it.card])) continue;
    nth[it.card] = (nth[it.card] || 0) + 1;
    opts.push({ value: 'seq:' + it.seq, text: `${S.cardMap[it.card].title} · ${nth[it.card]}회차 (${fmtTime(it.time)} 발송)` });
  }
  opts.reverse();   // 최근 회차가 위로
  for (const f of S.def.feedback) if (isInputCard(f)) opts.push({ value: 'card:' + f.id, text: `${f.title} (개별 발송 전체)` });
  const key = opts.map(o => o.value).join(',');
  if (key === R.optionsKey) return;
  R.optionsKey = key;
  const prev = R.sel.value;
  const hasBroadcast = opts.some(o => o.value.startsWith('seq:'));
  R.sel.replaceChildren(...(hasBroadcast ? [] : [h('option', { value: '', text: '아직 보낸 질문이 없습니다' })]),
    ...opts.map(o => h('option', { value: o.value, text: o.text })));
  // 새 회차가 생기면 그 회차로 자동 전환(교사가 다른 회차를 보고 있던 게 아니면)
  const newest = hasBroadcast ? opts[0].value : '';
  const keep = prev && opts.some(o => o.value === prev) && !(R.autoFollow && newest && prev !== newest);
  const next = keep ? prev : newest;
  R.sel.value = next;
  if (!R.view || R.view.key !== next) setRespView(next, true);
}

function setRespView(value, auto) {
  const R = S.resp;
  R.autoFollow = !!auto || (value && value === (R.sel.options[0] && R.sel.options[0].value));
  if (!value) { R.view = null; buildRespTable(); return; }
  const [kind, v] = value.split(':');
  if (kind === 'seq') {
    const it = S.items.find(x => x.seq === Number(v));
    R.view = { key: value, seq: Number(v), card: it ? it.card : '' };
  } else R.view = { key: value, seq: 0, card: v };
  buildRespTable();
  refreshResponses();
}

function buildRespTable() {
  const R = S.resp; if (!R) return;
  R.rows.clear(); R.tbody.replaceChildren();
  if (!R.view) return;
  for (const st of S.roster) addRespRow(st.id, st.name);
  updateFeedbackMarks();
}

function addRespRow(sid, name) {
  const R = S.resp;
  const chk = h('input', { type: 'checkbox' });
  const sel = h('select', null, S.def.feedback.map(f => h('option', { value: f.id, text: f.title })));
  const cmt = h('input', { type: 'text', placeholder: '한두 문장 코멘트' });
  const ansTd = h('td', { class: 'ans' }, h('span', { class: 'none', text: '미제출' }));
  const metaEl = h('div', { class: 'meta' });
  const tr = h('tr', null, h('td', null, chk), h('td', null, h('div', { text: name }), h('div', { class: 'meta', text: sid })), ansTd, h('td', null, sel, metaEl), h('td', null, cmt));
  chk.addEventListener('change', () => { tr.classList.toggle('checked', chk.checked); updateSendCount(); });
  R.tbody.append(tr);
  const row = { tr, ansTd, metaEl, chk, sel, cmt, hasAnswer: false, lastRid: '', lastSeq: 0, n: 0 };
  R.rows.set(sid, row);
  return row;
}

function updateSendCount() {
  let n = 0; for (const row of S.resp.rows.values()) if (row.chk.checked) n++;
  S.resp.sendMsg.className = 'msgline';
  S.resp.sendMsg.textContent = n ? `${n}명 선택` : '';
}

async function refreshResponses() {
  const R = S.resp; if (!R || !R.view) return;
  const view = R.view;
  const q = view.seq ? { seq: view.seq } : { cardId: view.card };
  const r = await api('responses', Object.assign({ lesson: S.lesson.id }, q));
  if (view !== R.view) return;
  respStatus(r.ok, r.err);
  if (!r.ok) return;
  // 학생별 최신 답과 제출 횟수
  const latest = new Map();
  for (const x of r.rows) {
    const cur = latest.get(x.id) || { n: 0 };
    cur.n++;
    if (!cur.time || x.time >= cur.time) Object.assign(cur, x);
    latest.set(x.id, cur);
  }
  for (const [sid, x] of latest) {
    const row = R.rows.get(sid) || addRespRow(sid, x.name || sid);
    if (row.lastRid === x.rid && row.n === x.n) continue;   // 바뀐 것만 갱신(입력 중인 코멘트 보존)
    row.lastRid = x.rid; row.lastSeq = x.seq; row.n = x.n; row.hasAnswer = true;
    row.ansTd.replaceChildren(h('div', { text: x.answer }), h('div', { class: 'meta', text: `${fmtTime(x.time)} · ${x.n}번째 제출` }));
  }
}

// 응답 표는 카드 목록과 따로 조회하므로 갱신 상태도 따로 표시
function respStatus(ok, err) {
  const R = S.resp, el = $('#respStatus'); if (!el) return;
  if (ok) { R.lastOk = Date.now(); R.fails = 0; el.className = 'resp-status'; el.textContent = '응답 표 갱신 ' + fmtSec(R.lastOk); }
  else {
    R.fails++;
    el.className = 'resp-status bad';
    el.textContent = '응답 표 갱신 실패 – 다시 시도 중' + (err ? ` (${err})` : '') + (R.lastOk ? ' · 마지막 갱신 ' + fmtSec(R.lastOk) + ' 기준 내용입니다' : '');
  }
}

function updateFeedbackMarks() {
  const R = S.resp; if (!R || !R.view) return;
  const v = R.view;
  const sent = {};
  for (const it of S.items) {
    if (it.target === 'ALL') continue;
    const match = v.seq ? it.refSeq === v.seq : it.ref === v.card;
    if (!match) continue;
    const def = S.cardMap[it.card];
    (sent[it.target] = sent[it.target] || []).push(def ? def.title : it.card);
  }
  for (const [sid, row] of R.rows) row.metaEl.textContent = sent[sid] ? '보낸 피드백: ' + sent[sid].join(', ') : '';
}

/* =========================================================
   데모 백엔드 — Code.gs와 같은 규칙을 localStorage로 흉내
   ========================================================= */
const Demo = (() => {
  const KEY = 'sutalk_demo_v2';
  let mem = null;
  const seed = () => ({
    seq: 0, sent: [], responses: [], rids: {},
    students: [
      { id: '20301', name: '김가람', pw: '1234', cls: '2-3' },
      { id: '20302', name: '이나래', pw: '1234', cls: '2-3' },
      { id: '20303', name: '박다솜', pw: '1234', cls: '2-3' }
    ],
    admins: [{ id: 'admin', pw: 'admin', name: '교사' }],
    lessons: [{ id: 'L1', title: '열역학 제2법칙', cls: '2-3', open: true, file: 'thermo2.json' }]
  });
  function load() {
    try { const s = localStorage.getItem(KEY); if (s) return JSON.parse(s); } catch (_) {}
    return mem || seed();
  }
  function save(db) { mem = db; try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (_) {} }
  const classOk = (lesson, cls) => !lesson.cls || lesson.cls === '전체' || lesson.cls.split(/[,\s]+/).includes(cls);
  const fail = (err, extra) => Object.assign({ ok: false, err }, extra || {});
  const ridOk = rid => /^[A-Za-z0-9_-]{8,64}$/.test(String(rid || ''));

  async function handle(req) {
    await sleep(120 + Math.random() * 120);
    const db = load();
    if (req.action === 'login') {
      const a = db.admins.find(x => x.id === req.id && x.pw === req.pw);
      if (a) return { ok: true, token: JSON.stringify({ id: a.id, role: 'admin', name: a.name }), role: 'admin', id: a.id, name: a.name, lessons: db.lessons };
      const s = db.students.find(x => x.id === req.id && x.pw === req.pw);
      if (!s) return fail('아이디 또는 비밀번호가 맞지 않습니다.');
      return { ok: true, token: JSON.stringify({ id: s.id, role: 'student', name: s.name, cls: s.cls }), role: 'student', id: s.id, name: s.name, lessons: db.lessons.filter(l => classOk(l, s.cls)) };
    }
    let u; try { u = JSON.parse(req.token); } catch (_) { return fail('다시 로그인하세요.', { auth: true }); }
    const L = db.lessons.find(l => l.id === req.lesson);
    const admin = u.role === 'admin';
    switch (req.action) {
      case 'lessons': return { ok: true, lessons: admin ? db.lessons : db.lessons.filter(l => classOk(l, u.cls)) };
      case 'poll': {
        if (!L) return fail('수업이 없습니다.');
        if (!admin && !classOk(L, u.cls)) return fail('이 수업의 대상이 아닙니다.');
        if (!admin && !L.open) return { ok: true, open: false, items: [] };
        const items = db.sent.filter(x => x.lesson === L.id && x.seq > (req.after || 0) && (admin || x.target === 'ALL' || x.target === u.id))
          .map(({ lesson, rid, ...x }) => x);
        let mine;
        if (!admin && req.wantMine) { mine = {}; for (const x of db.responses) if (x.lesson === L.id && x.id === u.id) mine[x.seq] = x.answer; }
        return { ok: true, open: L.open, items, mine };
      }
      case 'submit': {
        if (admin) return fail('학생만 제출할 수 있습니다.');
        if (!ridOk(req.rid)) return fail('요청 ID가 없습니다.');
        if (!L || !L.open) return fail('수업이 닫혀 있어 제출할 수 없습니다.');
        const visible = db.sent.some(x => x.lesson === L.id && x.seq === req.seq && x.card === req.cardId && (x.target === 'ALL' || x.target === u.id));
        if (!visible) return fail('받지 않은 카드에는 제출할 수 없습니다.');
        if (db.rids[req.rid]) return { ok: true, dup: true };
        db.responses.push({ time: Date.now(), lesson: L.id, card: req.cardId, seq: req.seq, id: u.id, name: u.name, answer: String(req.answer).slice(0, 5000), rid: req.rid });
        db.rids[req.rid] = 1;
        save(db); return { ok: true };
      }
      case 'send': {
        if (!admin) return fail('권한이 없습니다.');
        if (!ridOk(req.rid)) return fail('요청 ID가 없습니다.');
        if (db.rids[req.rid]) return { ok: true, dup: true };
        for (const it of req.items || []) {
          const target = String(it.target || 'ALL');
          let ref = it.ref || '', refSeq = Number(it.refSeq) || 0, refAnswer = '';
          const r = it.refRid ? db.responses.find(x => x.rid === it.refRid && x.lesson === L.id) : null;
          if (r && r.id === target) { ref = r.card; refSeq = r.seq; refAnswer = r.answer; }
          db.sent.push({ seq: ++db.seq, time: Date.now(), lesson: L.id, target, card: it.card, comment: it.comment || '', ref, refSeq, refAnswer, rid: req.rid });
        }
        db.rids[req.rid] = 1;
        save(db); return { ok: true };
      }
      case 'responses': {
        if (!admin) return fail('권한이 없습니다.');
        const seq = Number(req.seq) || 0;
        return { ok: true, rows: db.responses.filter(x => x.lesson === L.id && (seq ? x.seq === seq : x.card === req.cardId))
          .map(x => ({ time: x.time, id: x.id, name: x.name, seq: x.seq, card: x.card, answer: x.answer, rid: x.rid })) };
      }
      case 'roster': {
        if (!admin) return fail('권한이 없습니다.');
        return { ok: true, roster: db.students.filter(s => classOk(L, s.cls)).map(s => ({ id: s.id, name: s.name })) };
      }
      case 'setOpen': {
        if (!admin) return fail('권한이 없습니다.');
        L.open = !!req.open; save(db); return { ok: true };
      }
    }
    return fail('알 수 없는 요청');
  }
  return { handle, reset() { mem = null; try { localStorage.removeItem(KEY); } catch (_) {} } };
})();

boot();
