/**
 * 수업톡 백엔드 (Google Apps Script, 구글 시트에 연결된 스크립트)  — v0.3
 *
 * 시트 탭
 *   학생   : 학번 | 이름 | 비번 | 반
 *   관리자 : 아이디 | 비번 | 이름
 *   수업   : 수업ID | 수업명 | 대상반 | 개방(체크박스) | 카드목록파일
 *   발송   : 번호 | 시각 | 수업ID | 대상 | 카드ID | 코멘트 | 참조카드 | 참조발송번호 | 참조답변 | 요청ID   ← 프로그램이 기록
 *   응답   : 시각 | 수업ID | 카드ID | 발송번호 | 학번 | 이름 | 답변 | 답변ID                       ← 프로그램이 기록
 *
 * 처음 한 번: 편집기에서 setup 실행 → 권한 승인
 * 배포: 배포 > 새 배포 > 웹 앱, 실행 사용자 "나", 액세스 "모든 사용자"
 *
 * v0.2 변경
 *  - 요청ID(답변ID)로 재시도 중복 저장 방지
 *  - 발송 목록 캐시 키에 "발송 버전"을 넣어, 오래된 조회가 새 캐시를 덮지 못하게 함
 *  - 응답을 발송번호(회차)별로 조회
 *  - 피드백 발송 때 학생이 쓴 답을 서버가 찾아 "참조답변"으로 고정 저장
 * v0.3 변경
 *  - 발송번호를 시트의 실제 최대 번호와 대조해 매김(번호 저장 실패 뒤에도 중복 번호 없음)
 *  - 이미 처리된 발송 요청의 재시도도 빠진 후속 단계(번호 기록·캐시 버전)를 복구한 뒤 성공 처리
 */

const T = { STU: '학생', ADM: '관리자', LES: '수업', SENT: '발송', RESP: '응답' };
const HEADERS = {
  '학생':   ['학번', '이름', '비번', '반'],
  '관리자': ['아이디', '비번', '이름'],
  '수업':   ['수업ID', '수업명', '대상반', '개방', '카드목록파일'],
  '발송':   ['번호', '시각', '수업ID', '대상', '카드ID', '코멘트', '참조카드', '참조발송번호', '참조답변', '요청ID'],
  '응답':   ['시각', '수업ID', '카드ID', '발송번호', '학번', '이름', '답변', '답변ID']
};
const TOKEN_HOURS = 12;
const CACHE_SEC = { lessons: 10, people: 60, sent: 21600, verMiss: 20, rid: 21600 };
const RID_SCAN_ROWS = 3000;  // 캐시가 비었을 때 중복 확인용으로 훑어볼 최근 행 수(한 열만 읽음)

// ---------- 진입점 ----------
function doGet() {
  return ContentService.createTextOutput('수업톡 API 동작 중 (v0.3)');
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); }
  catch (_) { return out({ ok: false, err: '잘못된 요청' }); }
  try { return out(route(req)); }
  catch (err) {
    const msg = String((err && err.message) || err);
    return out({
      ok: false, err: msg,
      auth: /로그인/.test(msg),
      // retry = "같은 요청ID로 다시 보내면 안전하고, 다시 보내야 하는" 오류
      //  - 서버 혼잡·잠금 시간 초과(저장 전 실패)
      //  - 저장 단계를 시작한 뒤의 오류(저장됐는지 모름 → 같은 ID 재시도가 빠진 단계를 복구)
      retry: !!(err && err.retrySafe) || /too many|simultaneous|Lock|잠금|시간 초과/i.test(msg)
    });
  }
}

// 저장 단계 이후에 난 오류에 표시를 붙여 다시 던짐
function afterWrite_(fn) {
  try { return fn(); }
  catch (e) { const err = (e && typeof e === 'object') ? e : new Error(String(e)); err.retrySafe = true; throw err; }
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function route(req) {
  if (req.action === 'login') return login(req);
  const u = verify(req.token);
  switch (req.action) {
    case 'lessons':   return { ok: true, lessons: lessonsFor(u) };
    case 'poll':      return poll(u, req);
    case 'submit':    return submit(u, req);
    case 'send':      needAdmin(u); return send(req);
    case 'responses': needAdmin(u); return responses(req);
    case 'roster':    needAdmin(u); return roster(req);
    case 'setOpen':   needAdmin(u); return setOpen(req);
  }
  throw new Error('알 수 없는 요청');
}

// ---------- 처음 설정 ----------
function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(HEADERS).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (sh && sh.getLastRow() > 0) {
      const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
      if (head.join('|') !== HEADERS[name].join('|')) {
        // 열 구성이 다른 옛 시트는 이름을 바꿔 보관하고 새로 만듦
        sh.setName(name + '_옛' + Utilities.formatDate(new Date(), 'Asia/Seoul', 'MMddHHmm'));
        sh = null;
      }
    }
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, HEADERS[name].length).setValues([HEADERS[name]]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  });
  const stu = ss.getSheetByName(T.STU);
  stu.getRange('A:D').setNumberFormat('@');   // 학번·비번 앞자리 0이 사라지지 않게 글자 형식
  if (stu.getLastRow() === 1) {
    stu.getRange(2, 1, 3, 4).setValues([
      ['20301', '김가람', '1234', '2-3'],
      ['20302', '이나래', '1234', '2-3'],
      ['20303', '박다솜', '1234', '2-3']
    ]);
  }
  const adm = ss.getSheetByName(T.ADM);
  adm.getRange('A:C').setNumberFormat('@');
  if (adm.getLastRow() === 1) adm.getRange(2, 1, 1, 3).setValues([['admin', '꼭바꾸세요', '교사']]);
  const les = ss.getSheetByName(T.LES);
  if (les.getLastRow() === 1) les.getRange(2, 1, 1, 5).setValues([['L1', '열역학 제2법칙', '2-3', false, 'thermo2.json']]);
  les.getRange('D2:D200').insertCheckboxes();
  ss.getSheetByName(T.SENT).getRange('J:J').setNumberFormat('@');
  ss.getSheetByName(T.RESP).getRange('H:H').setNumberFormat('@');
  secret_();
  clearCaches_(true);
}

// 시트를 직접 고치면 캐시를 비워 반영되게 함(단순 트리거)
function onEdit(e) {
  try {
    const name = e && e.range ? e.range.getSheet().getName() : '';
    clearCaches_(name === T.SENT);
  } catch (_) {}
}

function clearCaches_(bumpSent) {
  CacheService.getScriptCache().removeAll(['lessons', 'students', 'admins']);
  if (bumpSent) {
    try { readTable_(T.LES).forEach(r => bumpSentVer_(str_(r['수업ID']))); } catch (_) {}
  }
}

// ---------- 표 읽기·캐시 ----------
function sheet_(name) {
  const sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new Error('시트 탭이 없습니다: ' + name + ' (setup을 실행하세요)');
  return sh;
}
function readTable_(name) {
  const v = sheet_(name).getDataRange().getValues();
  const head = v.shift().map(String);
  return v.filter(r => r.some(c => c !== '' && c !== null))
          .map(r => { const o = {}; head.forEach((h, i) => o[h] = r[i]); return o; });
}
function cached_(key, sec, fn) {
  const c = CacheService.getScriptCache();
  const hit = c.get(key);
  if (hit) return JSON.parse(hit);
  const val = fn();
  try { c.put(key, JSON.stringify(val), sec); } catch (_) { /* 100KB 넘으면 캐시 생략 */ }
  return val;
}
const str_ = v => String(v == null ? '' : v).trim();
const ms_ = v => (v instanceof Date) ? v.getTime() : Number(v) || 0;

function lessons_() {
  return cached_('lessons', CACHE_SEC.lessons, () => readTable_(T.LES).map(r => ({
    id: str_(r['수업ID']), title: str_(r['수업명']), cls: str_(r['대상반']),
    open: r['개방'] === true || str_(r['개방']).toUpperCase() === 'TRUE',
    file: str_(r['카드목록파일'])
  })));
}
function students_() {
  return cached_('students', CACHE_SEC.people, () => readTable_(T.STU).map(r => ({
    id: str_(r['학번']), name: str_(r['이름']), pw: str_(r['비번']), cls: str_(r['반'])
  })));
}
function admins_() {
  return cached_('admins', CACHE_SEC.people, () => readTable_(T.ADM).map(r => ({
    id: str_(r['아이디']), pw: str_(r['비번']), name: str_(r['이름']) || '교사'
  })));
}

/* 발송 목록 캐시
   - 정본 버전: ScriptProperties 'SENTVER_<수업ID>' (발송 잠금 안에서만 올림)
   - 빠른 사본: Cache 'sentver_<수업ID>' (발송이 6시간짜리로 넣음)
   - 목록 캐시 키 = 'sent_<수업ID>_<버전>'
   → 발송 전에 시작한 느린 조회가 끝나서 캐시에 넣어도 옛 버전 키에 들어가므로 새 조회에 섞이지 않음 */
function sentVer_(id) {
  const c = CacheService.getScriptCache();
  const hit = c.get('sentver_' + id);
  if (hit) return hit;
  const v = PropertiesService.getScriptProperties().getProperty('SENTVER_' + id) || '0';
  c.put('sentver_' + id, v, CACHE_SEC.verMiss);   // 캐시가 비었을 때만 짧게 채움(오래된 값이 남아도 최대 20초)
  return v;
}
function bumpSentVer_(id) {
  const p = PropertiesService.getScriptProperties();
  const v = String((Number(p.getProperty('SENTVER_' + id)) || 0) + 1);
  p.setProperty('SENTVER_' + id, v);
  CacheService.getScriptCache().put('sentver_' + id, v, CACHE_SEC.sent);
  return v;
}
function sent_(lessonId) {
  const ver = sentVer_(lessonId);
  return cached_('sent_' + lessonId + '_' + ver, CACHE_SEC.sent, () => readTable_(T.SENT)
    .filter(r => str_(r['수업ID']) === lessonId)
    .map(r => ({
      seq: Number(r['번호']), time: ms_(r['시각']), target: str_(r['대상']),
      card: str_(r['카드ID']), comment: str_(r['코멘트']),
      ref: str_(r['참조카드']), refSeq: Number(r['참조발송번호']) || 0, refAnswer: str_(r['참조답변'])
    })));
}
function lesson_(id) {
  const L = lessons_().find(l => l.id === str_(id));
  if (!L) throw new Error('수업을 찾을 수 없습니다.');
  return L;
}
function classOk_(L, cls) {
  return !L.cls || L.cls === '전체' || L.cls.split(/[,\s]+/).indexOf(cls) >= 0;
}

// ---------- 요청ID(중복 방지) ----------
function rid_(req) {
  const rid = str_(req.rid);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(rid)) throw new Error('요청 ID가 없습니다. 화면을 새로고침하세요.');
  return rid;
}
// 잠금 안에서 호출: 이미 처리한 요청인지 확인(캐시 → 시트 최근 행 순서)
function seenRid_(sheetName, rid) {
  if (CacheService.getScriptCache().get('rid_' + rid)) return true;
  const sh = sheet_(sheetName);
  const last = sh.getLastRow();
  if (last < 2) return false;
  const col = HEADERS[sheetName].length;          // 마지막 열이 요청ID/답변ID
  const n = Math.min(RID_SCAN_ROWS, last - 1);
  return sh.getRange(last - n + 1, col, n, 1).getValues().some(r => String(r[0]) === rid);
}
function markRid_(rid) { CacheService.getScriptCache().put('rid_' + rid, '1', CACHE_SEC.rid); }

// ---------- 로그인·토큰 ----------
function secret_() {
  const p = PropertiesService.getScriptProperties();
  let s = p.getProperty('SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SECRET', s); }
  return s;
}
function sign_(s) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, secret_()));
}
function makeToken_(o) {
  o.exp = Date.now() + TOKEN_HOURS * 3600 * 1000;
  const body = Utilities.base64EncodeWebSafe(JSON.stringify(o), Utilities.Charset.UTF_8);
  return body + '.' + sign_(body);
}
function verify(token) {
  if (!token) throw new Error('로그인이 필요합니다.');
  const parts = String(token).split('.');
  if (parts.length !== 2 || sign_(parts[0]) !== parts[1]) throw new Error('로그인 정보가 올바르지 않습니다.');
  const o = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString('UTF-8'));
  if (o.exp < Date.now()) throw new Error('로그인 시간이 지났습니다. 다시 로그인하세요.');
  return o;
}
function needAdmin(u) { if (u.role !== 'admin') throw new Error('권한이 없습니다.'); }

function login(req) {
  const id = str_(req.id), pw = str_(req.pw);
  if (!id || !pw) return { ok: false, err: '아이디와 비밀번호를 입력하세요.' };
  const a = admins_().find(x => x.id === id && x.pw === pw);
  if (a) {
    return { ok: true, role: 'admin', id: a.id, name: a.name,
             token: makeToken_({ id: a.id, role: 'admin', name: a.name }), lessons: lessons_() };
  }
  const s = students_().find(x => x.id === id && x.pw === pw);
  if (!s) { Utilities.sleep(800); return { ok: false, err: '아이디 또는 비밀번호가 맞지 않습니다.' }; }
  const u = { id: s.id, role: 'student', name: s.name, cls: s.cls };
  return { ok: true, role: 'student', id: s.id, name: s.name, token: makeToken_(u), lessons: lessonsFor(u) };
}

function lessonsFor(u) {
  const all = lessons_();
  return u.role === 'admin' ? all : all.filter(l => classOk_(l, u.cls));
}

// ---------- 학생·관리자 공통: 새 카드 확인 ----------
function poll(u, req) {
  const L = lesson_(req.lesson);
  const admin = u.role === 'admin';
  if (!admin) {
    if (!classOk_(L, u.cls)) throw new Error('이 수업의 대상이 아닙니다.');
    if (!L.open) return { ok: true, open: false, items: [] };
  }
  const after = Number(req.after) || 0;
  // 개별 카드는 서버에서 걸러서, 그 학생 것만 내려보냄
  const items = sent_(L.id).filter(x => x.seq > after && (admin || x.target === 'ALL' || x.target === u.id));
  const res = { ok: true, open: L.open, items: items };
  if (!admin && req.wantMine) {
    const mine = {};   // 발송번호 → 그 회차에 낸 최신 답
    readTable_(T.RESP).forEach(r => {
      if (str_(r['수업ID']) === L.id && str_(r['학번']) === u.id) mine[Number(r['발송번호'])] = str_(r['답변']);
    });
    res.mine = mine;
  }
  return res;
}

// ---------- 학생: 답 제출 ----------
function submit(u, req) {
  if (u.role !== 'student') throw new Error('학생만 제출할 수 있습니다.');
  const rid = rid_(req);
  const L = lesson_(req.lesson);
  if (!classOk_(L, u.cls)) throw new Error('이 수업의 대상이 아닙니다.');
  if (!L.open) throw new Error('수업이 닫혀 있어 제출할 수 없습니다.');
  const seq = Number(req.seq), cardId = str_(req.cardId);
  const ok = sent_(L.id).some(x => x.seq === seq && x.card === cardId && (x.target === 'ALL' || x.target === u.id));
  if (!ok) throw new Error('받지 않은 카드에는 제출할 수 없습니다.');
  const answer = safeText_(req.answer, 5000);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (seenRid_(T.RESP, rid)) return { ok: true, dup: true, rid: rid };   // 재시도: 이미 저장됨
    afterWrite_(() => {
      sheet_(T.RESP).appendRow([new Date(), L.id, cardId, seq, u.id, u.name, answer, rid]);
      markRid_(rid);
    });
  } finally { lock.releaseLock(); }
  return { ok: true, rid: rid };
}

// ---------- 관리자 ----------
function send(req) {
  const rid = rid_(req);
  const L = lesson_(req.lesson);
  const items = (req.items || []).slice(0, 200);
  if (!items.length) throw new Error('보낼 카드가 없습니다.');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = sheet_(T.SENT);
    if (seenRid_(T.SENT, rid)) {
      // 재시도: 행은 이미 저장됨. 앞선 처리에서 빠졌을 수 있는 후속 단계(번호 기록·캐시 버전)를 복구한 뒤 성공으로 알림
      afterWrite_(() => finishSend_(L.id, rid, maxSeq_(sh)));
      return { ok: true, dup: true };
    }

    // 피드백이 가리키는 답(답변ID)을 서버에서 찾아 고정 저장
    const resp = {};
    if (items.some(it => it.refRid)) {
      readTable_(T.RESP).forEach(r => {
        if (str_(r['수업ID']) === L.id) resp[str_(r['답변ID'])] = r;
      });
    }
    // 발송번호 = max(시트에 실제로 있는 최대 번호, 저장된 번호) + 1
    // → 번호 저장(SEQ)이 실패했던 적이 있어도 시트와 대조하므로 같은 번호가 두 번 나오지 않음
    const props = PropertiesService.getScriptProperties();
    let seq = Math.max(maxSeq_(sh), Number(props.getProperty('SEQ')) || 0);
    const now = new Date();
    const rows = items.map(it => {
      seq++;
      const target = str_(it.target) || 'ALL';
      let refCard = str_(it.ref), refSeq = Number(it.refSeq) || '', refAns = '';
      const r = it.refRid ? resp[str_(it.refRid)] : null;
      if (r && str_(r['학번']) === target) {
        refCard = str_(r['카드ID']); refSeq = Number(r['발송번호']); refAns = str_(r['답변']);
      }
      return [seq, now, L.id, target, str_(it.card), safeText_(it.comment, 1000), refCard, refSeq, safeText_(refAns, 5000), rid];
    });
    // ① 행 저장 ② 후속 단계. 여기서 난 오류는 "결과 모름"(retry)으로 알려
    //    화면이 같은 요청ID로 다시 보내게 함 → 행이 있으면 후속 단계만 복구, 없으면 새로 저장
    afterWrite_(() => {
      sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
      finishSend_(L.id, rid, seq);
    });
  } finally { lock.releaseLock(); }
  return { ok: true };
}

// 발송 후속 단계: 여러 번 실행해도 결과가 같음
function finishSend_(lessonId, rid, seqHint) {
  const props = PropertiesService.getScriptProperties();
  if ((Number(props.getProperty('SEQ')) || 0) < seqHint) props.setProperty('SEQ', String(seqHint));
  markRid_(rid);
  bumpSentVer_(lessonId);   // 행을 쓴 "다음에" 버전을 올림 → 새 버전 캐시는 반드시 새 행을 포함
}

// 발송 탭의 실제 최대 번호(1열만 읽음)
function maxSeq_(sh) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  return sh.getRange(2, 1, last - 1, 1).getValues().reduce((m, r) => Math.max(m, Number(r[0]) || 0), 0);
}
function safeText_(s, max) {
  s = String(s == null ? '' : s).slice(0, max || 1000);
  return /^[=+\-@]/.test(s) ? "'" + s : s;   // 시트 수식으로 실행되는 것 방지
}

// 응답 조회: seq(발송번호)가 있으면 그 회차만, 없으면 카드ID 전체(개별 피드백 카드용)
function responses(req) {
  const L = lesson_(req.lesson);
  const seq = Number(req.seq) || 0, cardId = str_(req.cardId);
  if (!seq && !cardId) throw new Error('조회할 질문을 고르세요.');
  const rows = readTable_(T.RESP)
    .filter(r => str_(r['수업ID']) === L.id && (seq ? Number(r['발송번호']) === seq : str_(r['카드ID']) === cardId))
    .map(r => ({ time: ms_(r['시각']), id: str_(r['학번']), name: str_(r['이름']), seq: Number(r['발송번호']),
                 card: str_(r['카드ID']), answer: str_(r['답변']), rid: str_(r['답변ID']) }));
  return { ok: true, rows: rows };
}

function roster(req) {
  const L = lesson_(req.lesson);
  return { ok: true, roster: students_().filter(s => classOk_(L, s.cls)).map(s => ({ id: s.id, name: s.name })) };
}

function setOpen(req) {
  const id = str_(req.lesson);
  const sh = sheet_(T.LES);
  const v = sh.getDataRange().getValues();
  const head = v[0].map(String);
  const cId = head.indexOf('수업ID'), cOpen = head.indexOf('개방');
  for (let i = 1; i < v.length; i++) {
    if (str_(v[i][cId]) === id) {
      sh.getRange(i + 1, cOpen + 1).setValue(!!req.open);
      CacheService.getScriptCache().remove('lessons');
      return { ok: true };
    }
  }
  throw new Error('수업을 찾을 수 없습니다.');
}
