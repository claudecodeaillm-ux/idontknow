/*
 * 역방향 찾기 — 정적 샤드 검색 클라이언트 (Turso/Worker 대체)
 *
 *  e/{bucket}.json : entry_id//1024 버킷. { "<id>": [title, category, description, aliases, bits] }
 *  t/{hex3}.json   : 토큰 FNV-1a 32bit & 0xfff 버킷. { "<token>": [entry_id, w, entry_id, w, ...] }
 *  meta.json       : { totalEntries, bucketSize, tokenBuckets, version }
 *
 * 흐름: 질의 토큰화 → t 샤드 병렬 fetch(메모리 캐시) → w·IDF 스코어링 →
 *       상위 후보의 e 샤드 병렬 fetch → 제목 일치 보정 → 결과 반환
 *
 * 토큰 해시는 반드시 shards/build_shards.py 의 fnv1a16 과 같아야 한다
 * (UTF-16 코드유닛 기준 FNV-1a 32bit).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RFShards = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var TOKEN_BUCKETS = 4096;
  var MASK = TOKEN_BUCKETS - 1;
  var TOKEN_CAP = 2000;        // 토큰당 최대 색인 수(빌드 스크립트와 동일)
  var TOKEN_LIMIT = 24;        // 질의 토큰 최대 개수
  var CAND_FETCH_MAX = 120;    // 엔트리를 실제로 받아올 후보 최대 개수
  var BUCKET_FETCH_MAX = 144;  // 검색 1회에 받을 e 샤드 파일 최대
  var E_CACHE_MAX = 200;       // e 샤드 메모리 캐시(약 5MB)
  var W_DAMP = 0.3;            // tf 가중 완화: 제목 일치(w=5)가 설명 일치를 압도하지 않게
  var IDF_MAX = 9;

  /* ------------------------------------------------------------ 해시 */
  function fnv1a16(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function bucketOf(token) { return fnv1a16(token) & MASK; }

  function pad(n, width) {
    var s = String(n);
    while (s.length < width) s = '0' + s;
    return s;
  }

  function hex3(n) {
    var s = (n >>> 0).toString(16);
    while (s.length < 3) s = '0' + s;
    return s;
  }

  function bucketName(token) { return hex3(bucketOf(token)); }

  /* ------------------------------------------------------------ 텍스트 처리
   * worker/src/index.js 의 규칙과 동일 (색인 토큰 규칙 = scripts/namu_tokens.py)
   */
  var PARTICLES = ['으로부터', '이라는', '이라고', '에서는', '에게서', '에서도', '으로서',
    '에서', '에게', '한테', '보다', '처럼', '만큼', '까지', '부터', '이랑', '라고',
    '라는', '이라', '이나', '거나', '으로', '이란',
    '은', '는', '이', '가', '을', '를', '의', '에', '도', '만', '와', '과', '랑',
    '야', '아', '요', '로', '께', '서'];
  var ENDINGS = ['하는', '되는', '있는', '없는', '같은', '스러운', '적인', '하던', '되던',
    '하러', '하려', '해서', '해도', '하며', '하고', '한', '된', '인', '할', '될',
    '던', '는', '은', '며', '면', '고', '거', '것', '게', '수', '등', '들', '서',
    '죠', '네'];
  var AFFIXES = PARTICLES.concat(ENDINGS).sort(function (a, b) { return b.length - a.length; });
  var ENDING_SET = {};
  ENDINGS.forEach(function (e) { ENDING_SET[e] = 1; });

  var SYNONYMS = {
    '꽂': ['끼우', '끼', '넣', '삽입', '꽂이'],
    '꽂이': ['꽂', '홀더', '받침'],
    '끼우': ['꽂', '끼', '넣', '삽입'],
    '끼': ['끼우', '꽂'],
    '걸': ['걸이', '고리', '매달', '후크'],
    '걸이': ['고리', '후크', '걸'],
    '받치': ['받침', '받침대', '지지'],
    '받침': ['받치', '대'],
    '덮': ['뚜껑', '덮개', '커버'],
    '싸': ['포장', '감싸', '랩', '비닐'],
    '자르': ['가위', '칼', '절단', '썰'],
    '썰': ['자르', '칼', '도마'],
    '닦': ['걸레', '수건', '휴지', '청소'],
    '씻': ['세척', '설거지', '샤워', '비누'],
    '마시': ['음료', '컵', '물'],
    '먹': ['음식', '식사', '간식', '먹거리'],
    '타': ['탈것', '자전거', '버스', '자동차'],
    '신': ['신발', '양말'],
    '쓰': ['사용', '착용', '물건'],
    '입': ['옷', '의류', '착용'],
    '물건': ['도구', '물체', '용품'],
    '재': ['측정', '자', '줄자'],
    '붙': ['테이프', '풀', '접착', '스티커'],
    '빨래': ['세탁', '빨랫'],
    '머리': ['헤어', '머리카락'],
    '켜': ['전원', '스위치', '작동'],
    '묶': ['끈', '짐', '밴드'],
    '긁': ['효자손', '등긁개'],
    '멈추': ['정지', '스톱']
  };

  var STOP = {};
  ('이다 있다 한다 되는 있는 없는 이며 하며 그리고 또한 대한 위한 통해 따라 ' +
   '관해 대하 것 수 등 및 또는 그 이 저 나 너 우리 무엇 어떤 이거 저거 이것 ' +
   '저것 거기 여기 일종 종류 하나 경우 것들 정도 형태 사용 이용 만들 제작 시작 ' +
   '현재 년 월 일 명 개 종 속 과 목 아과 이다 있는데 하여 그러 그런 이런 ' +
   '저런 우리들 너희 자기 자신 매우 아주 가장 또한 특히 하지만 그러나 그래서 ' +
   '때문 그때 이때 다음 한편 이외').split(' ').forEach(function (w) { if (w) STOP[w] = 1; });

  function norm(text) {
    var s = String(text == null ? '' : text).normalize('NFC').toLowerCase();
    s = s.replace(/[\u200b\u0000-\u001f]/g, ' ');
    s = s.replace(/[^\w가-힣ㄱ-ㅎ\s]/g, ' ');
    return s.replace(/\s+/g, ' ').trim();
  }

  function stripAffixes(word) {
    var w = word;
    for (var pass = 0; pass < 4; pass++) {
      var cut = false;
      for (var i = 0; i < AFFIXES.length; i++) {
        var a = AFFIXES[i];
        if (w.length > a.length && w.slice(-a.length) === a) {
          var need = ENDING_SET[a] ? 1 : 2;
          if (w.length - a.length >= need) {
            w = w.slice(0, w.length - a.length);
            cut = true;
            break;
          }
        }
      }
      if (!cut) break;
    }
    return w;
  }

  function words(text) {
    var out = [];
    var parts = norm(text).split(' ');
    for (var i = 0; i < parts.length; i++) {
      var w = parts[i];
      if (!w) continue;
      out.push(stripAffixes(w) || w);
    }
    return out;
  }

  function bigrams(text) {
    var out = [];
    var parts = norm(text).split(' ');
    for (var k = 0; k < parts.length; k++) {
      var w = parts[k];
      for (var i = 0; i < w.length - 1; i++) {
        var a = w[i], b = w[i + 1];
        if (/[가-힣]/.test(a) && /[가-힣]/.test(b)) out.push(a + b);
      }
    }
    return out;
  }

  function queryTokens(q) {
    var map = new Map();
    function add(tok, w) {
      if (!tok || tok.length < 1 || tok.length > 24) return;
      if (STOP[tok]) return;
      var cur = map.get(tok);
      if (cur == null || cur < w) map.set(tok, w);
    }
    var ws = words(q);
    for (var i = 0; i < ws.length; i++) {
      add(ws[i], 3);
      var syn = SYNONYMS[ws[i]] || [];
      for (var j = 0; j < syn.length; j++) add(syn[j], 1);
    }
    var bg = bigrams(q);
    for (var k = 0; k < bg.length; k++) add(bg[k], 2);
    if (map.size > TOKEN_LIMIT) {
      var sorted = [];
      map.forEach(function (w, t) { sorted.push([t, w]); });
      sorted.sort(function (a, b) { return b[1] - a[1]; });
      map = new Map(sorted.slice(0, TOKEN_LIMIT));
    }
    return map;
  }

  /* ------------------------------------------------------------ 샤드 클라이언트 */
  function makeShards(cfg) {
    cfg = cfg || {};
    var base = String(cfg.base || cfg.url || '').replace(/\/+$/, '');
    var ready = !!base;
    var metaPromise = null;
    var shardVer = '';
    var tCache = new Map();
    var eCache = new Map();
    var stats = { tokenFetches: 0, entryFetches: 0 };

    function fetchJSON(url, noCache) {
      return fetch(url, { cache: noCache ? 'no-cache' : 'force-cache' }).then(function (r) {
        if (!r.ok) throw new Error(url + ' ' + r.status);
        // 없는 샤드는 호스팅이 200 + index.html 로 답할 수 있다 → 빈 객체로 본다
        var ct = (r.headers && r.headers.get) ? (r.headers.get('content-type') || '') : '';
        if (ct && ct.indexOf('json') < 0) return {};
        return r.text().then(function (t) {
          var head = t.slice(0, 1);
          if (head !== '{') return {};
          return JSON.parse(t);
        });
      });
    }

    function meta() {
      if (!metaPromise) {
        var bust = Math.floor(Date.now() / 60000);
        metaPromise = fetchJSON(base + '/meta.json?_=' + bust, true).then(function (m) {
          shardVer = String((m && m.totalEntries) || '') + '-' + String((m && m.bucketSize) || '');
          return m;
        }, function (e) {
          metaPromise = null;
          throw e;
        });
      }
      return metaPromise;
    }

    function getBucket(kind, name) {
      var cache = kind === 't' ? tCache : eCache;
      var key = kind + '/' + name;
      var hit = cache.get(key);
      if (hit) return hit;
      var qs = shardVer ? ('?v=' + encodeURIComponent(shardVer)) : '';
      var p = fetchJSON(base + '/' + kind + '/' + name + '.json' + qs, false);
      cache.set(key, p);
      p.then(function () {
        stats[kind === 't' ? 'tokenFetches' : 'entryFetches']++;
      }, function () {
        cache.delete(key);
      });
      if (eCache.size > E_CACHE_MAX) {
        var oldest = eCache.keys().next();
        if (!oldest.done) eCache.delete(oldest.value);
      }
      return p;
    }

    function empty(q) {
      return { ok: true, q: q, total: 0, took: 0, results: [] };
    }

    /* 후보 엔트리를 실제로 받아올 대상 고르기: 점수 순으로 훑되 e 샤드 요청 수를 제한한다. */
    function pickFetchList(ordered, shift, width) {
      var seenBucket = {};
      var ids = [];
      var nBucket = 0;
      for (var i = 0; i < ordered.length && ids.length < CAND_FETCH_MAX; i++) {
        var id = ordered[i].id;
        var b = id >> shift;
        if (!seenBucket[b]) {
          if (nBucket >= BUCKET_FETCH_MAX) continue;
          seenBucket[b] = 1;
          nBucket++;
        }
        ids.push(id);
      }
      return ids;
    }

    function search(q, opts) {
      opts = opts || {};
      var limit = opts.limit || 40;
      var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var nq = norm(q);
      return meta().then(function (m) {
        var N = m.totalEntries || 1;
        var eBucket = m.bucketSize || 64;
        var eShift = Math.round(Math.log(eBucket) / Math.LN2);
        var eWidth = String(Math.ceil(N / eBucket)).length;
        var tokens = queryTokens(q);
        var toks = [];
        tokens.forEach(function (w, t) { toks.push([t, w]); });
        if (!toks.length) return empty(q);

        var bucketNames = {};
        for (var i = 0; i < toks.length; i++) bucketNames[bucketName(toks[i][0])] = 1;
        var names = Object.keys(bucketNames);

        return Promise.all(names.map(function (nm) { return getBucket('t', nm); }))
          .then(function (files) {
            var byBucket = {};
            for (var k = 0; k < names.length; k++) byBucket[names[k]] = files[k];

            var acc = new Map();     // id -> { s, cnt }
            for (var t = 0; t < toks.length; t++) {
              var tok = toks[t][0], qw = toks[t][1];
              var pairs = byBucket[bucketName(tok)][tok];
              if (!pairs || !pairs.length) continue;
              var df = pairs.length >> 1;
              var idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
              if (idf > IDF_MAX) idf = IDF_MAX;
              var wq = qw * idf;
              for (var j = 0; j < pairs.length; j += 2) {
                var id = pairs[j];
                var pw = Math.pow(pairs[j + 1], W_DAMP);   // w 를 완만하게
                var cur = acc.get(id);
                if (cur) { cur.s += pw * wq; cur.cnt += 1; }
                else acc.set(id, { s: pw * wq, cnt: 1 });
              }
            }

            var ntok = toks.length;
            var ordered = [];
            acc.forEach(function (v, id) {
              var cov = 0.35 + 0.65 * v.cnt / ntok;
              ordered.push({ id: id, s: v.s * cov * cov, cnt: v.cnt });
            });
            if (!ordered.length) return empty(q);
            var total = ordered.length;
            ordered.sort(function (a, b) { return b.s - a.s || a.id - b.id; });
            if (ordered.length > 160) ordered = ordered.slice(0, 160);

            var fetchIds = pickFetchList(ordered, eShift, eWidth);
            var byBucketIds = {};
            for (var f = 0; f < fetchIds.length; f++) {
              var bid = fetchIds[f] >> eShift;
              (byBucketIds[bid] = byBucketIds[bid] || []).push(fetchIds[f]);
            }
            var eNames = Object.keys(byBucketIds).map(function (b) { return pad(b, eWidth); });

            return Promise.all(eNames.map(function (nm) { return getBucket('e', nm); }))
              .then(function (eFiles) {
                var entriesById = {};
                for (var x = 0; x < eNames.length; x++) {
                  var obj = eFiles[x];
                  for (var key in obj) entriesById[key] = obj[key];
                }
                var out = [];
                for (var z = 0; z < ordered.length; z++) {
                  var c = ordered[z];
                  var row = entriesById[c.id];
                  if (!row) continue;
                  var title = row[0] || '';
                  var ntitle = norm(title);
                  var bonus = 0;
                  if (ntitle === nq) bonus = 60;
                  else if (nq && ntitle.indexOf(nq.slice(0, 1)) === 0) bonus = 20;
                  out.push({
                    id: c.id,
                    title: row[0],
                    category: row[1],
                    description: row[2],
                    aliases: row[3] || [],
                    bits: (row[4] || 0) >>> 0,
                    score: c.s + bonus
                  });
                }
                out.sort(function (a, b) { return b.score - a.score || a.id - b.id; });
                if (out.length > limit) out = out.slice(0, limit);
                var t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                return {
                  ok: true,
                  q: q,
                  total: total,
                  took: Math.round(t1 - t0),
                  tokens: toks.length,
                  fetched: { token: names.length, entry: eNames.length },
                  results: out
                };
              });
          });
      });
    }

    return {
      ready: ready,
      url: base,
      stats: function () {
        return meta().then(function (m) {
          return {
            ok: true,
            total: m.totalEntries || 0,
            totalEntries: m.totalEntries || 0,
            bucketSize: m.bucketSize,
            tokenBuckets: m.tokenBuckets,
            version: m.version,
            cached: { token: tCache.size, entry: eCache.size }
          };
        });
      },
      search: search,
      cacheStats: function () {
        return { token: tCache.size, entry: eCache.size, fetches: stats };
      },
      queryTokens: queryTokens
    };
  }

  return {
    makeShards: makeShards,
    queryTokens: queryTokens,
    norm: norm,
    fnv1a16: fnv1a16,
    bucketOf: bucketOf,
    bucketName: bucketName,
    TOKEN_CAP: TOKEN_CAP
  };
});
