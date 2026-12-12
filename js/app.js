/* 앱 셸: 데이터 로드, 검색, 질문 흐름, 학습, 공유 DB */
(function () {
  'use strict';

  var DEFAULTS = {
    url: 'https://ypmgckrcotfrrvgbjefi.supabase.co',
    key: 'sb_publishable_5BkE0qApLc6_Adh4_YU8DA_dc4LcOnd',
    // 정적 샤드(Cloudflare Pages) — 538,035건 전체를 서버 DB 없이 검색한다.
    shards: 'https://idontknow-shards.pages.dev',
    // 예전 Turso Worker. 비워 두면 쓰지 않는다(샤드가 기본 백엔드).
    worker: ''
  };
  var PACK_ORDER = ['00', '07', '08', '01', '02', '03', '04', '05', '06'];

  var state = {
    index: null,
    model: null,
    session: null,
    query: '',
    mode: 'idle',
    loading: 0,
    total: 0,
    sharedCount: 0,
    supa: null,
    shards: null,
    shardStats: null,
    cloud: null,
    cloudStats: null,
    cloudTried: false,
    lastHits: 0,
    searchSeq: 0,
    known: new Set(),
    pending: []
  };

  var el = {};
  function $(id) { return document.getElementById(id); }

  function fmt(n) { return (n || 0).toLocaleString('ko-KR'); }

  function catName(code) {
    if (state.index && state.index.catNames && state.index.catNames[code]) return state.index.catNames[code];
    return '기타';
  }

  function fetchJSON(path) {
    return fetch(path, { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error(path + ' ' + r.status);
      return r.json();
    });
  }

  /* ------------------------------------------------------------ data load */
  function addEntries(list) {
    if (!list || !list.length) return 0;
    var fresh = [];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var key = e[0] + '|' + e[1];
      if (state.known.has(key) || state.known.has(e[0])) continue;
      state.known.add(e[0]);
      state.known.add(key);
      fresh.push(e);
    }
    if (fresh.length) state.model.addMany(fresh);
    updateCount();
    return fresh.length;
  }

  function compact(n) {
    if (!n) return '0';
    if (n >= 10000) return (Math.round(n / 1000) / 10).toFixed(1).replace(/\.0$/, '') + '만';
    return fmt(n);
  }

  function updateCount() {
    var n = state.model ? state.model.N : 0;
    state.total = n;
    // 정적 샤드에 연결되면 배지는 전체 DB 건수(53.8만)를 보여준다
    var shown = state.cloudStats && state.cloudStats.total ? state.cloudStats.total : n;
    el.dbCount.textContent = state.cloudStats ? compact(shown) : fmt(shown);
    el.dbPill.title = state.cloudStats
      ? '전체 DB ' + fmt(shown) + '건 (샤드·내 기기 ' + fmt(n) + '건)'
      : '현재 검색 가능한 항목 ' + fmt(n) + '건';
    el.loadText.textContent = state.loading > 0
      ? '불러오는 중 ' + fmt(n) + '개'
      : (state.cloudStats ? '전체 ' + fmt(shown) + '건 검색' : '검색 준비 완료');
  }

  /* --------------------------------------------------------- 정적 샤드 연동 */
  async function syncShards() {
    if (!state.shards || !state.shards.ready) {
      setSync('warn', '로컬 모드 · 샤드 미설정');
      updateCount();
      return false;
    }
    try {
      var st = await state.shards.stats();
      state.shardStats = st;
      state.cloudStats = { total: st.totalEntries || 0 };
      updateCount();
      setSync('on', '정적 샤드 연결됨 · 전체 ' + fmt(st.totalEntries) + '건');
      return true;
    } catch (e) {
      state.shardStats = null;
      state.cloudStats = null;
      updateCount();
      setSync('warn', '샤드 연결 실패 · 내 기기 데이터로 검색');
      return false;
    }
  }

  async function boot() {
    el = {
      query: $('query'), form: $('searchForm'), result: $('resultArea'),
      ask: $('askPanel'), askText: $('askText'), askStep: $('askStep'),
      answers: $('answers'), entropyRing: $('entropyRing'), entropyPct: $('entropyPct'),
      undo: $('undoBtn'), skip: $('skipBtn'),
      dbCount: $('dbCount'), dbPill: $('dbPill'), loadText: $('loadText'),
      syncDot: $('syncDot'), syncText: $('syncText'),
      feed: $('feedPanel'), feedList: $('feedList'), feedCount: $('feedCount'),
      learn: $('learnModal'), learnForm: $('learnForm'), learnName: $('learnName'),
      learnCat: $('learnCat'), learnDesc: $('learnDesc'), learnAlias: $('learnAlias'),
      settings: $('settingsModal'), toast: $('toast')
    };

    var cfg = RFStore.config();
    if (!cfg.url && !cfg.key) { cfg.url = DEFAULTS.url; cfg.key = DEFAULTS.key; }
    if (cfg.shards == null) cfg.shards = DEFAULTS.shards;   // 빈 문자열은 '샤드 없이 로컬만'
    if (cfg.worker == null) cfg.worker = DEFAULTS.worker;
    state.supa = makeSupa(cfg);
    state.shards = RFShards.makeShards({ base: cfg.shards });
    state.cloud = makeCloud({ url: cfg.worker });

    bindUI();
    renderLoading('시드 데이터를 불러오는 중이에요');

    try {
      state.index = await fetchJSON('data/index.json');
    } catch (e) {
      renderError('데이터를 불러오지 못했어요. 새로고침 해 주세요.');
      return;
    }
    fillCategories(state.index.catNames);
    state.model = new RFEngine.Engine([]);

    // 첫 화면은 핵심 팩만으로 바로 쓸 수 있게
    try {
      var core = await fetchJSON('data/' + state.index.packs[0].f);
      addEntries(core.e);
    } catch (e) {
      renderError('핵심 데이터를 불러오지 못했어요.');
      return;
    }
    renderIdle();
    if (state.query) runSearch(state.query);

    loadRest();
    loadLearned();
    syncShards().then(syncShared);
    registerSW();
    if (new URLSearchParams(location.search).get('learn') === '1') openLearn();
  }

  async function loadRest() {
    state.loading = 1;
    updateCount();
    for (var i = 1; i < state.index.packs.length; i++) {
      var pack = state.index.packs[i];
      try {
        var data = await fetchJSON('data/' + pack.f);
        var rows = data.e || [];
        for (var k = 0; k < rows.length; k += 1500) {
          addEntries(rows.slice(k, k + 1500));
          await new Promise(function (r) { setTimeout(r, 0); });
        }
      } catch (e) { /* 한 팩 실패는 전체를 막지 않는다 */ }
      updateCount();
    }
    state.loading = 0;
    updateCount();
    if (state.query) runSearchLocal(state.query, true);
  }

  async function loadLearned() {
    var rows = await RFStore.allLearned();
    if (!rows.length) return;
    var list = rows.map(function (r) { return [r.t, r.c, r.d, r.a || [], r.b >>> 0]; });
    addEntries(list);
    renderFeed(rows);
  }

  async function syncShared() {
    if (!state.supa || !state.supa.ready) {
      if (!state.cloudStats) setSync('warn', '로컬 모드 · 공유 DB 키 없음');
      return;
    }
    try {
      var rows = await state.supa.listEntries(3000);
      state.sharedCount = rows.length;
      var list = rows.map(function (r) {
        return [r.title, r.category, r.description || '', r.aliases || [], (r.bits || 0) >>> 0];
      });
      var added = addEntries(list);
      if (!state.cloudStats) {
        setSync('on', state.sharedCount
          ? '공유 DB 연결됨 · 최근 학습 ' + fmt(state.sharedCount) + '건'
          : '공유 DB 연결됨 · 아직 학습 0건');
      } else if (state.sharedCount) {
        // 샤드 상태 줄은 그대로 두고, 공유 학습 건수는 배지 툴팁과 피드에 붙인다
        el.dbPill.title = '전체 DB ' + fmt(state.cloudStats.total) + '건 · 공유 학습 ' + fmt(state.sharedCount) + '건';
        el.feedCount.textContent = el.feedCount.textContent || '공유 학습 ' + fmt(state.sharedCount) + '건';
      }
      if (added && state.query) runSearchLocal(state.query, true);
      renderSharedFeed(rows.slice(0, 4));
    } catch (e) {
      if (state.cloudStats) return;
      setSync('warn', e.message && e.message.indexOf('404') >= 0
        ? '공유 DB 준비 안 됨 · schema.sql 실행 필요'
        : '공유 DB 연결 실패 · 로컬 모드');
    }
  }

  function setSync(kind, text) {
    el.syncDot.className = 'dot' + (kind ? ' ' + kind : '');
    el.syncText.textContent = text;
    var s = $('setShared');
    if (s) s.textContent = text;
    var l = $('setLocal');
    RFStore.allLearned().then(function (rows) { if (l) l.textContent = fmt(rows.length); });
  }

  /* ---------------------------------------------------------------- search */
  var searchTimer = null;
  function onQueryInput() {
    clearTimeout(searchTimer);
    var q = el.query.value.trim();
    if (!q) { state.query = ''; state.session = null; renderIdle(); return; }
    searchTimer = setTimeout(function () { runSearch(q); }, 190);
  }

  function runSearch(query, silent) {
    query = (query || '').trim();
    if (!query || !state.model) return;
    state.query = query;
    runSearchLocal(query, silent);
    askShards(query);
  }

  /* 정적 샤드(538,035건)에서 후보를 받아온다.
   * 응답이 늦으면 로컬(내 기기 6만 건) 결과를 그대로 보여주고, 도착하면 순위를 갱신한다. */
  function askShards(query) {
    if (!state.shards || !state.shards.ready) return;
    var seq = ++state.searchSeq;
    state.shards.search(query, { limit: 60 }).then(function (res) {
      if (seq !== state.searchSeq) return;
      if (res && typeof res.total === 'number') state.lastHits = res.total;
      if (!res || !res.results || !res.results.length) { updateCount(); return; }
      applyShardResults(query, res);
    }).catch(function () { /* 샤드가 없거나 느리면 로컬 결과 유지 */ });
  }

  /* 샤드 후보(전체 53.8만 건)를 내 기기 모델에 더한 뒤 엔진으로 다시 순위를 매긴다.
   * 샤드의 토큰 점수는 후보를 고르는 데만 쓰고, 최종 순위는 낱말·문자열 일치까지
   * 보는 로컬 엔진 점수로 정한다(문장 일치가 강한 질의에서 이쪽이 정확하다). */
  var shardAdded = 0;
  function applyShardResults(query, res) {
    var rows = (res.results || []).map(function (r) {
      return [r.title, r.category, r.description || '', r.aliases || [], (r.bits || 0) >>> 0];
    });
    if (shardAdded > 6000) rows = [];      // 세션 중 모델이 무한히 커지지 않게
    var added = addEntries(rows);
    shardAdded += added;
    updateCount();
    if (added) runSearchLocal(query, true);
  }

  function runSearchLocal(query, silent) {
    query = (query || '').trim();
    if (!query || !state.model) return;
    var res = state.model.search(query, 60);
    if (!res.results.length) {
      state.session = null;
      hideAsk();
      renderEmpty(query);
      return;
    }
    var session = RFEngine.makeSession(res);
    RFEngine.recompute(session, state.model.weights);
    state.session = session;
    decide(session, silent);
  }

  function decide(session, silent) {
    if (session.done || session.results.length === 1) {
      hideAsk();
      renderResult(session);
      return;
    }
    var q = RFEngine.nextQuestion(session, state.model.weights);
    if (!q) {
      hideAsk();
      renderResult(session);
      return;
    }
    session.current = q;
    renderAsk(q, session);
    renderCandidates(session, true);
  }

  function renderAsk(q, session) {
    el.ask.hidden = false;
    el.askText.textContent = q.text;
    el.askStep.textContent = String(session.answers.length + 1);
    el.undo.hidden = session.answers.length === 0;
    var H = session.entropy;
    var Hmax = Math.log(Math.max(2, session.results.length)) / Math.LN2;
    var known = Math.max(0, Math.min(1, 1 - H / Hmax));
    el.entropyRing.setAttribute('stroke-dashoffset', String(113 * (1 - known)));
    el.entropyPct.textContent = Math.round(known * 100) + '%';
  }

  function hideAsk() { el.ask.hidden = true; }

  function answer(value) {
    if (!state.session || !state.session.current) return;
    RFEngine.answer(state.session, state.session.current.attr, value, state.model.weights);
    logAnswer(state.session.current.attr, value);
    if (state.session.done) {
      hideAsk();
      renderResult(state.session);
      return;
    }
    var q = RFEngine.nextQuestion(state.session, state.model.weights);
    if (!q) { hideAsk(); renderResult(state.session); return; }
    state.session.current = q;
    renderAsk(q, state.session);
    renderCandidates(state.session, true);
  }

  var attrStats = {};
  function logAnswer(attr, value) {
    if (value === 'irrelevant') return;
    var s = attrStats[attr] || (attrStats[attr] = { yes: 0, total: 0 });
    s.total++;
    if (value === 'yes') s.yes++;
    // 신뢰도: '예' 답변이 일관되게 나오는 속성일수록 조금 더 강하게 반영
    state.model.weights[attr] = Math.max(0.5, Math.min(1, 0.6 + 0.4 * (s.yes / s.total)));
  }

  /* --------------------------------------------------------------- render */
  function renderLoading(text) {
    el.result.innerHTML = '<div class="panel loading"><span class="spinner"></span>' + esc(text) + '</div>';
  }
  function renderError(text) {
    el.result.innerHTML = '<div class="panel empty"><h3>잠시 문제가 생겼어요</h3><p>' + esc(text) + '</p></div>';
  }

  function renderIdle() {
    el.result.innerHTML =
      '<div class="panel empty">' +
      '<h3>기억나는 대로 설명해 보세요</h3>' +
      '<p>완벽한 이름이 아니어도 괜찮아요. “책 사이에 꽂는거”처럼 쓰임새·모양·색으로 적으면, ' +
      '질문으로 좁혀서 정답을 찾아드려요.</p>' +
      '<button class="btn primary" id="idleLearn" style="max-width:220px;margin:0 auto">정답을 직접 알려주기</button>' +
      '</div>';
  }

  function renderEmpty(query) {
    el.result.innerHTML =
      '<div class="panel empty">' +
      '<h3>“' + esc(query) + '” 는 아직 없네요</h3>' +
      '<p>다른 말로 설명해 보시거나, 정답을 알려주시면 공유 DB에 쌓여서 다음 사람이 찾을 수 있어요.</p>' +
      '<button class="btn primary" id="emptyLearn" style="max-width:240px;margin:0 auto">정답 직접 알려주기</button>' +
      '</div>';
  }

  function confidencePct(p) {
    return Math.max(1, Math.min(99, Math.round(p * 100)));
  }

  function renderResult(session) {
    var results = session.results.slice();
    var order = session.order || results.map(function (r, i) { return { idx: i, p: results[i].p }; })
      .sort(function (a, b) { return b.p - a.p; });
    var top = results[order[0].idx];
    var e = top.entry;
    var pct = confidencePct(order[0].p);

    var html = '<div class="result-head"><h2>가장 비슷한 것</h2><span>후보 ' + results.length + '개</span></div>';
    html += '<article class="answer-card">' +
      '<div class="answer-top"><span class="badge">1순위</span>' +
      '<span class="cat-chip">' + esc(catName(e.c)) + '</span></div>' +
      '<h3 class="answer-title">' + esc(e.t) + '</h3>' +
      '<p class="answer-desc">' + esc(e.d) + '</p>' +
      '<div class="confidence"><div class="bar"><i style="width:' + pct + '%"></i></div>' +
      '<b>확신 ' + pct + '%</b></div>' +
      '<div class="answer-actions">' +
      '<button class="btn primary" data-act="confirm">이게 맞아요</button>' +
      '<button class="btn" data-act="wrong">아니에요</button>' +
      '</div></article>';

    if (!session.done) {
      html += '<div class="hint">아직 확신이 낮아요. <button class="link" id="moreQ">질문 조금 더 받기</button></div>';
    }

    var rest = order.slice(1, 6);
    if (rest.length) {
      html += '<div class="panel" style="padding:8px 16px"><ul class="cands">';
      for (var i = 0; i < rest.length; i++) {
        var r = results[rest[i].idx];
        html += '<li data-idx="' + rest[i].idx + '" data-pick="' + esc(r.entry.t) + '">' +
          '<span class="rank">' + (i + 2) + '</span>' +
          '<span class="t"><b>' + esc(r.entry.t) + '</b><span>' + esc(catName(r.entry.c)) + ' · ' + esc(r.entry.d) + '</span></span>' +
          '<span class="p">' + confidencePct(rest[i].p) + '%</span></li>';
      }
      html += '</ul></div>';
    }
    el.result.innerHTML = html;
    bindResultActions();
  }

  function renderCandidates(session, compact) {
    var order = session.order || [];
    if (!order.length || order.length < 2) return;
    var top3 = order.slice(0, 4);
    var html = '<div class="panel" style="padding:10px 16px"><ul class="cands">';
    for (var i = 0; i < top3.length; i++) {
      var r = session.results[top3[i].idx];
      html += '<li data-idx="' + top3[i].idx + '" data-pick="' + esc(r.entry.t) + '">' +
        '<span class="rank">' + (i + 1) + '</span>' +
        '<span class="t"><b>' + esc(r.entry.t) + '</b><span>' + esc(catName(r.entry.c)) + '</span></span>' +
        '<span class="p">' + confidencePct(top3[i].p) + '%</span></li>';
    }
    html += '</ul></div>';
    var old = el.result.querySelector('.cands');
    if (old && old.parentNode) {
      old.parentNode.outerHTML = html;
      bindResultActions();
    } else {
      el.result.insertAdjacentHTML('beforeend', html);
      bindResultActions();
    }
  }

  function bindResultActions() {
    el.result.querySelectorAll('[data-act]').forEach(function (b) {
      b.onclick = function () {
        if (b.getAttribute('data-act') === 'confirm') confirmTop();
        else openLearn();
      };
    });
    el.result.querySelectorAll('[data-pick]').forEach(function (li) {
      li.onclick = function () {
        var title = li.getAttribute('data-pick');
        pickCandidate(title);
      };
    });
    var more = $('moreQ');
    if (more) more.onclick = function () {
      if (!state.session) return;
      state.session.done = false;
      var q = RFEngine.nextQuestion(state.session, state.model.weights);
      if (q) { state.session.current = q; renderAsk(q, state.session); renderCandidates(state.session); }
    };
    var il = $('idleLearn'); if (il) il.onclick = openLearn;
    var el2 = $('emptyLearn'); if (el2) el2.onclick = openLearn;
  }

  function attrIndex(attr) {
    for (var i = 0; i < RFEngine.ATTRS.length; i++) if (RFEngine.ATTRS[i][0] === attr) return i;
    return null;
  }

  function sendFeedback(chosenTitle, correct) {
    var q = state.query;
    if (state.cloud && state.cloud.ready) {
      state.cloud.feedback({
        query: q, chosen: chosenTitle, correct: !!correct,
        attrIdx: attrIndex((state.session && state.session.asked[0]) || 'thing')
      }).catch(function () {});
      return;
    }
    state.supa.addLog({ query: q, result: chosenTitle, correct: !!correct,
      questions: state.session ? state.session.answers.length : 0 });
    state.supa.bumpAttribute((state.session && state.session.asked[0]) || 'thing', !!correct);
  }

  function confirmTop() {
    if (!state.session || !state.session.order) return;
    var top = state.session.results[state.session.order[0].idx];
    RFStore.addLog({ query: state.query, result: top.entry.t, correct: true, questions: state.session.answers.length });
    sendFeedback(top.entry.t, true);
    toast('정답을 확인했어요. 같은 설명으로 찾는 사람에게 도움이 됩니다.');
  }

  function pickCandidate(title) {
    var row = state.session.results.filter(function (r) { return r.entry.t === title; })[0];
    if (!row) return;
    RFStore.addLog({ query: state.query, result: title, correct: true, questions: state.session.answers.length });
    sendFeedback(title, true);
    toast('“' + title + '” 로 기록했어요.');
  }

  /* ---------------------------------------------------------------- learn */
  function fillCategories(catNames) {
    var opts = Object.keys(catNames).map(function (k) { return { k: k, n: catNames[k] }; })
      .sort(function (a, b) { return a.n.localeCompare(b.n, 'ko'); });
    el.learnCat.innerHTML = opts.map(function (o) {
      return '<option value="' + esc(o.k) + '">' + esc(o.n) + '</option>';
    }).join('');
    el.learnCat.value = 'obj';
  }

  function openLearn() {
    el.learnDesc.value = state.query || '';
    el.learnName.value = '';
    el.learnAlias.value = '';
    el.learn.hidden = false;
    setTimeout(function () { el.learnName.focus(); }, 30);
  }

  async function saveLearn(ev) {
    ev.preventDefault();
    var name = el.learnName.value.trim();
    if (!name) return;
    var cat = el.learnCat.value || 'obj';
    var desc = el.learnDesc.value.trim() || (name + '에 대한 설명');
    var aliases = el.learnAlias.value.split(',').map(function (s) { return s.trim(); })
      .filter(function (s) { return s && s !== name; }).slice(0, 4);
    var bits = RFEngine.learnBits(cat, desc + ' ' + aliases.join(' '));
    var entry = {
      t: name, c: cat, d: desc.slice(0, 300), a: aliases, b: bits >>> 0,
      created_at: new Date().toISOString(), source: 'local'
    };

    state.known.delete(name);
    state.model.add([entry.t, entry.c, entry.d, entry.a, entry.b]);
    await RFStore.putLearned(entry);
    var shared = false;
    if (state.cloud && state.cloud.ready) {
      try {
        var saved = await state.cloud.learn(Object.assign({ query: state.query }, entry));
        shared = !!(saved && saved.ok);
        if (shared && state.cloudStats) state.cloudStats.total = (state.cloudStats.total || 0) + 1;
      } catch (e) {
        state.pending.push(entry);
      }
    } else {
      try {
        shared = await state.supa.addEntry(entry);
      } catch (e) {
        state.pending.push(entry);
      }
    }
    el.learn.hidden = true;
    updateCount();
    toast(shared
      ? '서버 DB에 저장했어요 · 전체 ' + fmt(state.cloudStats && state.cloudStats.total || state.model.N) + '건'
      : '내 기기에 저장했어요 · 서버가 연결되면 함께 반영됩니다');
    renderFeed(await RFStore.allLearned());
    runSearch(name);
    el.query.value = name;
  }

  function renderFeed(rows) {
    if (!rows || !rows.length) { el.feed.hidden = true; return; }
    el.feed.hidden = false;
    var list = rows.slice().sort(function (a, b) {
      return String(b.created_at || '').localeCompare(String(a.created_at || ''));
    }).slice(0, 6);
    el.feedList.innerHTML = list.map(function (r) {
      return '<li><b>' + esc(r.t) + '</b><em>' + esc(catName(r.c)) + '</em>' +
        '<span>' + timeAgo(r.created_at) + '</span></li>';
    }).join('');
    el.feedCount.textContent = fmt(rows.length) + '개';
  }

  function renderSharedFeed(rows) {
    if (!rows || !rows.length) return;
    var items = rows.map(function (r) {
      return '<li><b>' + esc(r.title) + '</b><em>' + esc(catName(r.category)) + '</em><span>공유</span></li>';
    }).join('');
    if (el.feed.hidden) {
      el.feed.hidden = false;
      el.feedList.innerHTML = items;
      el.feedCount.textContent = '공유 DB';
    }
  }

  function timeAgo(iso) {
    if (!iso) return '';
    var d = new Date(iso).getTime();
    if (!d) return '';
    var s = Math.max(1, Math.floor((Date.now() - d) / 1000));
    if (s < 60) return '방금';
    if (s < 3600) return Math.floor(s / 60) + '분 전';
    if (s < 86400) return Math.floor(s / 3600) + '시간 전';
    return Math.floor(s / 86400) + '일 전';
  }

  /* ------------------------------------------------------------- settings */
  function openSettings() {
    var cfg = RFStore.config();
    if (!cfg.url && !cfg.key) cfg = DEFAULTS;
    $('suUrl').value = cfg.url || '';
    $('suKey').value = cfg.key || '';
    $('shardUrl').value = (cfg.shards != null ? cfg.shards : DEFAULTS.shards) || '';
    el.settings.hidden = false;
  }

  async function saveSettings() {
    var cfg = {
      url: $('suUrl').value.trim(), key: $('suKey').value.trim(),
      shards: $('shardUrl').value.trim(),
      worker: RFStore.config().worker || ''
    };
    RFStore.saveConfig(cfg);
    state.supa = makeSupa(cfg);
    state.shards = RFShards.makeShards({ base: cfg.shards });
    state.cloud = makeCloud({ url: cfg.worker });
    state.cloudStats = null;
    state.shardStats = null;
    el.settings.hidden = true;
    setSync('', '샤드 다시 연결 중');
    await syncShards();
    await syncShared();
    toast('설정을 저장했어요.');
  }

  /* ---------------------------------------------------------------- misc */
  function bindUI() {
    el.form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      clearTimeout(searchTimer);
      runSearch(el.query.value);
    });
    el.query.addEventListener('input', onQueryInput);
    $('examples').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-q]');
      if (!b) return;
      el.query.value = b.getAttribute('data-q');
      runSearch(el.query.value);
    });
    el.answers.addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-a]');
      if (b) answer(b.getAttribute('data-a'));
    });
    el.undo.addEventListener('click', function () {
      if (!state.session) return;
      RFEngine.undo(state.session, state.model.weights);
      var q = RFEngine.nextQuestion(state.session, state.model.weights);
      if (q) { state.session.current = q; renderAsk(q, state.session); }
      else { hideAsk(); renderResult(state.session); }
    });
    el.skip.addEventListener('click', function () {
      if (!state.session) return;
      state.session.done = true;
      hideAsk();
      renderResult(state.session);
    });
    el.learnForm.addEventListener('submit', saveLearn);
    $('learnClose').onclick = function () { el.learn.hidden = true; };
    $('learnCancel').onclick = function () { el.learn.hidden = true; };
    el.learn.addEventListener('click', function (ev) { if (ev.target === el.learn) el.learn.hidden = true; });
    $('settingsBtn').onclick = openSettings;
    $('settingsClose').onclick = function () { el.settings.hidden = true; };
    el.settings.addEventListener('click', function (ev) { if (ev.target === el.settings) el.settings.hidden = true; });
    $('saveSettings').onclick = saveSettings;
    $('resetBtn').onclick = async function () {
      await RFStore.clearLearned();
      toast('로컬 학습 항목을 지웠어요. 새로고침하면 시드 DB만 남습니다.');
    };
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { el.learn.hidden = true; el.settings.hidden = true; }
    });
  }

  var toastTimer = null;
  function toast(msg) {
    el.toast.hidden = false;
    el.toast.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.hidden = true; }, 3200);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function registerSW() {
    if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        if (reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
        reg.addEventListener('updatefound', function () {
          var nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', function () {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              toast('새 버전이 준비되었어요. 새로고침하면 반영돼요.');
            }
          });
        });
      }).catch(function () {});
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        // 새 서비스 워커가 제어권을 잡으면 페이지 갱신
        location.reload();
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
