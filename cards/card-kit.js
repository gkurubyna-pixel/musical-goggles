/* 카드 키트: 모든 카드 HTML이 불러 쓰는 공통 스크립트
   - 부모(수업톡 화면)와 postMessage로 대화
   - 높이 자동 보고, 화면에 보이는지 알림, 답 제출, 수식(KaTeX) 렌더링
   사용법(카드 안에서):
     Card.onInit(ctx => { ctx.name, ctx.comment, ctx.submitted ... })
     Card.onVisible(v => { v가 false면 애니메이션 멈춤 })
     const r = await Card.submit('답 문자열')   // r.ok, r.err
     Card.form({...})                          // 입력 카드용 도우미
*/
(function () {
  const inFrame = window.parent !== window;
  const K = { ctx: null, visible: true, _init: [], _vis: [], _pending: {} };

  function newId() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (_) {}
    const a = new Uint8Array(16); crypto.getRandomValues(a);
    return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
  }

  K.onInit = fn => { K._init.push(fn); if (K.ctx) fn(K.ctx); };
  K.onVisible = fn => { K._vis.push(fn); fn(K.visible); };

  /* 제출과 요청ID 규칙
     - 새 제출(직전 제출이 성공했거나 확실히 거부됨) → 새 요청ID
     - 결과를 모르는 제출(연결 끊김·시간 초과) → "같은 ID, 같은 내용"을 보관해 두고 다음 클릭에 그대로 다시 보냄
       → 서버가 이미 저장했으면 dup으로 성공만 알려 주므로 두 번 저장되지 않음
     - 카드의 대기 시간(75초)은 부모 화면의 최대 처리 시간(요청 20초 × 3회 + 대기 ≈ 64초)보다 길게 둠 */
  const WAIT_MS = 75000;
  let unsettled = null;   // { rid, answer } : 결과를 모르는 제출
  let inflight = false;

  K.submit = answer => new Promise(res => {
    if (!inFrame) { res({ ok: false, definite: true, err: '미리보기 화면에서는 제출되지 않습니다.' }); return; }
    if (inflight) { res({ ok: false, busy: true, err: '앞선 제출을 처리하는 중입니다.' }); return; }
    const req = unsettled || { rid: newId(), answer };
    const resent = !!unsettled;
    unsettled = req;          // 결과를 받기 전까지는 "모름" 상태
    inflight = true;
    let finished = false;
    const finish = r => {
      if (finished) return; finished = true; inflight = false;
      delete K._pending[req.rid];
      if (r.ok || r.definite) unsettled = null;   // 성공 또는 확실한 거부일 때만 ID를 버림
      res(Object.assign({ resent, sentAnswer: req.answer }, r));
    };
    K._pending[req.rid] = finish;
    parent.postMessage({ type: 'submit', answer: req.answer, reqId: req.rid }, '*');
    setTimeout(() => finish({ ok: false, unknown: true, err: '저장됐는지 확인하지 못했습니다.' }), WAIT_MS);
  });
  K.unsettledAnswer = () => unsettled ? unsettled.answer : null;

  // 입력 카드 도우미: 제출 버튼·상태 표시·이전 답 복원·관리자 화면 잠금
  K.form = function (o) {
    const btn = o.button, st = o.status;
    const set = (msg, cls) => { st.textContent = msg; st.className = 'status ' + (cls || ''); };
    const done = () => { set('제출됨 ✓ 고쳐서 다시 낼 수 있어요.', 'ok'); btn.textContent = '다시 제출'; };
    K.onInit(c => {
      if (c.submitted) { try { o.restore(c.submitted); } catch (_) {} done(); }
      if (c.role === 'admin') { btn.disabled = true; set('관리자 화면: 학생에게 보이는 모습입니다.'); }
      if (c.role === 'preview') set('미리보기: 제출되지 않습니다.');
    });
    btn.addEventListener('click', async () => {
      const prev = K.unsettledAnswer();
      if (prev == null) {
        const err = o.validate ? o.validate() : null;
        if (err) { set(err, 'warn'); return; }
      }
      const edited = prev != null && prev !== o.collect();
      btn.disabled = true;
      set(prev != null ? '앞서 보낸 답이 저장됐는지 확인하는 중…' : '보내는 중…');
      const r = await K.submit(o.collect());   // 결과를 모르는 제출이 있으면 그 내용이 대신 전송됨
      btn.disabled = false;
      if (r.busy) return;
      if (r.ok) {
        if (r.resent && edited) {
          set('앞서 보낸 답이 저장됐습니다. 고친 내용을 내려면 「다시 제출」을 한 번 더 누르세요.', 'ok');
          btn.textContent = '다시 제출';
        } else done();
      } else if (r.unknown) {
        set('저장됐는지 확인하지 못했습니다. 연결을 확인하고 「제출 확인」을 누르세요. 같은 답이 두 번 저장되지 않습니다.', 'warn');
        btn.textContent = '제출 확인';
      } else {
        set(r.err || '제출하지 못했습니다.', 'warn');
        btn.textContent = '제출';
      }
    });
  };

  // 글자만 넣기(HTML로 해석하지 않음)
  K.text = (el, s) => { el.textContent = s == null ? '' : String(s); };

  function report() {
    if (!inFrame) return;
    const b = document.body;
    if (!b) return;
    parent.postMessage({ type: 'height', h: b.getBoundingClientRect().height + 2 }, '*');
  }
  function setCtx(c) {
    K.ctx = c;
    document.documentElement.dataset.role = c.role || 'student';
    K._init.forEach(f => { try { f(c); } catch (e) { console.error(e); } });
    report();
  }

  window.addEventListener('message', ev => {
    if (ev.source !== window.parent) return;
    const m = ev.data || {};
    if (m.type === 'init') setCtx(m);
    else if (m.type === 'visible') { K.visible = !!m.v; K._vis.forEach(f => f(K.visible)); }
    else if (m.type === 'submitted') { const f = K._pending[m.reqId]; if (f) f(m); }
  });

  document.addEventListener('DOMContentLoaded', () => {
    if (window.renderMathInElement) {
      try {
        window.renderMathInElement(document.body, {
          delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }],
          throwOnError: false
        });
      } catch (_) {}
    }
    new ResizeObserver(report).observe(document.body);
    report();
    if (inFrame) parent.postMessage({ type: 'ready' }, '*');
    else setCtx({ role: 'preview', id: '00000', name: '미리보기', comment: '(선생님 코멘트가 여기에 들어갑니다)', submitted: null, refTitle: '질문 1', refAnswer: '(학생이 처음 쓴 답이 여기에 들어갑니다)' });
  });

  window.Card = K;
})();
