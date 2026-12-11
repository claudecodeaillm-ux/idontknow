/*
 * 역방향 찾기 엔진 — 100% 로컬 알고리즘. 외부 AI API를 쓰지 않는다.
 *  - 한국어 토큰화(조사/어미 제거, 초성, 자모) + 어휘 확장
 *  - BM25(TF-IDF) 검색 + 문자 2-gram 유사도 보정
 *  - 섀넌 엔트로피 / 상호정보량 기반 질문 선택
 *  - 베이즈 확률 갱신 + 피드백 가중치
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RFEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------- attributes
  var ATTRS = [
    ['thing', '손으로 만질 수 있는 물건인가요?'],
    ['food', '먹는 음식인가요?'],
    ['drink', '마시는 음료인가요?'],
    ['person', '사람인가요?'],
    ['game', '게임인가요?'],
    ['video', '영화·드라마·애니 같은 영상 작품인가요?'],
    ['comic', '만화나 웹툰인가요?'],
    ['book', '책인가요?'],
    ['animal', '동물인가요?'],
    ['plant', '식물인가요?'],
    ['place', '장소인가요?'],
    ['concept', '개념이나 용어인가요?'],
    ['music', '노래나 음악인가요?'],
    ['internet', '인터넷 방송인(유튜버·스트리머)인가요?'],
    ['singer', '가수인가요?'],
    ['actor', '배우인가요?'],
    ['sport', '운동이나 스포츠와 관련 있나요?'],
    ['kitchen', '주방에서 쓰는 물건인가요?'],
    ['electronics', '전자기기인가요?'],
    ['stationery', '문구류인가요?'],
    ['clothing', '옷이나 패션용품인가요?'],
    ['toy', '장난감이나 취미용품인가요?'],
    ['instrument', '악기인가요?'],
    ['vehicle', '탈것(타고 다니는 것)인가요?'],
    ['sweet', '단맛이 나는 음식인가요?'],
    ['korea', '한국과 관련이 있나요?'],
    ['living', '살아있는 생물인가요?'],
    ['small', '손에 들 수 있을 만큼 작나요?'],
    ['indoor', '집 안에서 쓰는 물건인가요?'],
    ['modern', '2000년 이후에 나온 것인가요?'],
    ['artifact', '사람이 만든 물건인가요?'],
    ['slang', '신조어나 유행어인가요?']
  ];
  var ATTR_BITS = {};
  ATTRS.forEach(function (a, i) { ATTR_BITS[a[0]] = (1 << i) >>> 0; });

  var CAT_BASE = {
    obj: ['thing', 'artifact', 'small'],
    stationery: ['thing', 'artifact', 'stationery', 'small', 'indoor'],
    kitchen: ['thing', 'artifact', 'kitchen', 'small', 'indoor'],
    electro: ['thing', 'artifact', 'electronics', 'indoor'],
    furniture: ['thing', 'artifact', 'indoor'],
    clothing: ['thing', 'artifact', 'clothing', 'small'],
    toy: ['thing', 'artifact', 'toy', 'small'],
    instrument: ['thing', 'artifact', 'instrument', 'small', 'indoor'],
    vehicle: ['thing', 'artifact', 'vehicle'],
    food: ['food'],
    dessert: ['food', 'sweet'],
    drink: ['food', 'drink'],
    youtuber: ['person', 'internet', 'modern'],
    singer: ['person', 'singer'],
    actor: ['person', 'actor'],
    comedian: ['person'],
    voice: ['person', 'actor'],
    writer: ['person'],
    athlete: ['person', 'sport'],
    model: ['person'],
    person: ['person'],
    game: ['game'],
    boardgame: ['game', 'thing', 'toy'],
    movie: ['video'],
    drama: ['video'],
    anime: ['video'],
    comic: ['comic'],
    webtoon: ['comic'],
    book: ['book'],
    music: ['music'],
    animal: ['animal', 'living'],
    plant: ['plant', 'living'],
    place: ['place'],
    concept: ['concept'],
    slang: ['slang'],
    idiom: ['concept', 'korea'],
    word: ['concept', 'korea'],
    etc: ['concept']
  };

  // ---------------------------------------------------------------- text utils
  var SBASE = 0xac00;
  var SLAST = 0xd7a3;
  var CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
  var JUNG = 'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ';
  var JONG = ' ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ';

  function isSyllable(ch) {
    var c = ch.charCodeAt(0);
    return c >= SBASE && c <= SLAST;
  }

  function chosungOf(text) {
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (isSyllable(ch)) {
        out += CHO.charAt(Math.floor((ch.charCodeAt(0) - SBASE) / 588));
      } else if (ch.trim()) {
        out += ch;
      }
    }
    return out;
  }

  function jamoOf(text) {
    var out = '';
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (isSyllable(ch)) {
        var n = ch.charCodeAt(0) - SBASE;
        out += CHO.charAt(Math.floor(n / 588)) +
               JUNG.charAt(Math.floor((n % 588) / 28)) +
               JONG.charAt(n % 28);
      } else {
        out += ch;
      }
    }
    return out;
  }

  function norm(text) {
    if (!text) return '';
    var s = String(text);
    if (s.normalize) s = s.normalize('NFC');
    s = s.toLowerCase();
    s = s.replace(/[\u200b\u0000-\u001f]/g, ' ');
    s = s.replace(/[^\p{L}\p{N}\s]/gu, ' ');
    return s.replace(/\s+/g, ' ').trim();
  }

  var PARTICLES = ['으로부터', '이라는', '이라고', '에서는', '에게서', '에서도', '으로서',
    '에서', '에게', '한테', '보다', '처럼', '만큼', '까지', '부터', '이랑', '라고',
    '라는', '이라', '이나', '거나', '으로', '이란', '에서는', '에게',
    '은', '는', '이', '가', '을', '를', '의', '에', '도', '만', '와', '과', '랑', '야', '아', '요', '로', '께', '서'];
  var ENDINGS = ['하는', '되는', '있는', '없는', '같은', '스러운', '적인', '하던', '되던',
    '하러', '하려', '해서', '해도', '하며', '하고', '한', '된', '인', '할', '될', '던',
    '는', '은', '며', '면', '고', '거', '것', '게', '수', '등', '들', '서', '죠', '네'];
  var AFFIXES = PARTICLES.concat(ENDINGS).sort(function (a, b) { return b.length - a.length; });
  var ENDING_SET = {};
  ENDINGS.forEach(function (e) { ENDING_SET[e] = 1; });

  function stripAffixes(word) {
    var w = word;
    for (var pass = 0; pass < 4; pass++) {
      var cut = false;
      for (var i = 0; i < AFFIXES.length; i++) {
        var a = AFFIXES[i];
        if (w.length > a.length && w.slice(-a.length) === a) {
          var rest = w.length - a.length;
          var need = ENDING_SET[a] ? 1 : 2;
          if (rest >= need) { w = w.slice(0, rest); cut = true; break; }
        }
      }
      if (!cut) break;
    }
    return w;
  }

  // 질문-설명 사이의 의미 간극을 좁히는 어휘 확장(도구/행위 중심)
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
    '묶': ['끈', '줄', '밴드'],
    '긁': ['효자손', '등긁개'],
    '멈추': ['정지', '스톱']
  };

  var STOP = {};
  ('이다 있다 한다 되는 있는 없는 이며 하며 그리고 또한 대한 위한 통해 따라 관해 대하 ' +
   '것 수 등 및 또는 그 이 저 나 너 우리 그녀 무엇 어떤 이거 저거 이것 저것 거기 여기 ' +
   '일종 종류 하나 경우 것들 정도 형태 사용 이용 만들 제작 시작 현재 ' +
   '년 월 일 명 개 종 속 과 목 아과').split(/\s+/).forEach(function (w) { STOP[w] = 1; });

  function addToken(map, term, weight) {
    if (!term || term.length < 1) return;
    if (STOP[term]) return;
    var cur = map[term];
    if (cur) map[term] = cur + weight;
    else map[term] = weight;
  }

  function tokenize(text, opts) {
    opts = opts || {};
    var out = {};
    var s = norm(text);
    if (!s) return out;
    var words = s.split(' ');
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (!w) continue;
      var stem = stripAffixes(w);
      if (stem.length < 1) stem = w;
      addToken(out, stem, 1);
      if (opts.expand !== false) {
        var syn = SYNONYMS[stem];
        if (syn) {
          for (var j = 0; j < syn.length; j++) {
            if (syn[j].length >= 2) addToken(out, syn[j], 0.45);
          }
        }
      }
      if (opts.jamo && w.length >= 2 && /[가-힣]/.test(w)) {
        addToken(out, '~' + jamoOf(w), 0.3);
      }
    }
    return out;
  }

  function bigrams(text) {
    var s = norm(text).replace(/ /g, '');
    var out = [];
    for (var i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
    return out;
  }

  function dice(a, b) {
    var A = bigrams(a), B = bigrams(b);
    if (!A.length || !B.length) return 0;
    var map = {}, hit = 0;
    for (var i = 0; i < A.length; i++) map[A[i]] = (map[A[i]] || 0) + 1;
    for (var j = 0; j < B.length; j++) {
      if (map[B[j]]) { map[B[j]]--; hit++; }
    }
    return (2 * hit) / (A.length + B.length);
  }

  function entropyOf(ps) {
    var h = 0;
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i];
      if (p > 1e-12) h -= p * Math.log(p) / Math.LN2;
    }
    return h;
  }

  function normalizePs(ps) {
    var sum = 0, i;
    for (i = 0; i < ps.length; i++) sum += ps[i];
    if (sum <= 0) {
      for (i = 0; i < ps.length; i++) ps[i] = 1 / ps.length;
      return ps;
    }
    for (i = 0; i < ps.length; i++) ps[i] /= sum;
    return ps;
  }

  // ---------------------------------------------------------------- engine
  function Engine(entries) {
    this.entries = [];
    this.post = new Map();      // term -> array of packed (docId<<7 | tf)
    this.N = 0;
    this.totalLen = 0;
    this.version = 0;
    this.weights = {};          // attribute reliability 0..1
    if (entries && entries.length) this.addMany(entries);
  }

  Engine.prototype.addMany = function (list) {
    for (var i = 0; i < list.length; i++) this.add(list[i]);
  };

  Engine.prototype.add = function (entry) {
    if (Object.prototype.toString.call(entry) === '[object Array]') {
      entry = { t: entry[0], c: entry[1], d: entry[2], a: entry[3] || [], b: entry[4] || 0 };
    }
    var title = entry.t || entry.title || '';
    var desc = entry.d || entry.description || '';
    if (!title) return -1;
    var id = this.entries.length;
    var doc = {
      id: id,
      t: title,
      c: entry.c || entry.category || 'concept',
      d: desc,
      a: entry.a || entry.aliases || [],
      b: (entry.b || entry.bits || 0) >>> 0,
      nt: norm(title),
      wa: 0
    };
    var terms = {};
    // "홀 (물건)" 같은 괄호 한정어는 이름이 아니므로 약하게 색인
    var titleCore = title.replace(/\s*\([^)]*\)\s*$/, '') || title;
    var tfTitle = tokenize(titleCore, { expand: false, chosung: true });
    var tfFull = tokenize(title, { expand: false, chosung: false });
    var tfAlias = {};
    for (var k = 0; k < doc.a.length; k++) {
      var t2 = tokenize(doc.a[k], { expand: false, chosung: true });
      for (var key in t2) tfAlias[key] = (tfAlias[key] || 0) + t2[key];
    }
    var tfDesc = tokenize(desc, { expand: false, chosung: false });
    for (var t3 in tfTitle) terms[t3] = (terms[t3] || 0) + tfTitle[t3] * 5;
    for (var t3f in tfFull) terms[t3f] = (terms[t3f] || 0) + tfFull[t3f] * 0.6;
    // 복합 명사 대응: 제목 단어의 앞부분(2~3음절)도 색인해 "붕어"로 "붕어빵"을 찾게
    for (var tk in tfTitle) {
      if (tk.length < 3 || !/[가-힣]/.test(tk)) continue;
      for (var L = 2; L <= 3 && L < tk.length; L++) {
        var pre = tk.slice(0, L);
        terms[pre] = (terms[pre] || 0) + tfTitle[tk] * 1.5;
      }
    }
    for (var t4 in tfAlias) terms[t4] = (terms[t4] || 0) + tfAlias[t4] * 5;
    for (var t5 in tfDesc) terms[t5] = (terms[t5] || 0) + tfDesc[t5];

    var dl = 0;
    for (var term in terms) {
      dl += terms[term];
      var tf = Math.round(terms[term]);
      if (tf < 1) tf = 1;
      if (tf > 60) tf = 60;
      var packed = (id << 7) | tf;
      var arr = this.post.get(term);
      if (arr) arr.push(packed);
      else this.post.set(term, [packed]);
    }
    doc.dl = dl || 1;
    this.entries.push(doc);
    this.N++;
    this.totalLen += doc.dl;
    this.version++;
    return id;
  };

  Engine.prototype.avgdl = function () {
    return this.totalLen / Math.max(1, this.N);
  };

  Engine.prototype._coverageBonus = function (doc, qTokens, idfMap) {
    var nt = doc.nt, nd = norm(doc.d);
    var total = 0, hit = 0;
    for (var term in qTokens) {
      if (qTokens[term] < 1) continue;
      if (term.charAt(0) === '@' || term.charAt(0) === '~') continue;
      var idf = idfMap[term] || 3.5;
      if (idf > 8) idf = 8;
      total += idf;
      if ((term.length >= 1 && nt.indexOf(term) >= 0) || (term.length >= 2 && nd.indexOf(term) >= 0)) hit += idf;
    }
    if (!total) return 0;
    var cov = hit / total;
    return 17 * cov * cov;
  };

  Engine.prototype._substringBonus = function (doc, tokens) {
    var nt = doc.nt, nd = norm(doc.d), bonus = 0, used = 0;
    for (var term in tokens) {
      if (term.charAt(0) === '@' || term.charAt(0) === '~') continue;
      if (tokens[term] < 1) continue;
      if (term.length === 1 && nt.indexOf(term) >= 0) { bonus += 2; used++; }
      else if (term.length >= 2 && nt.indexOf(term) >= 0) { bonus += 4; used++; }
      else if (term.length >= 3 && nd.indexOf(term) >= 0) { bonus += 0.8; used++; }
      if (used >= 6) break;
    }
    return Math.min(bonus, 18);
  };

  var GENERIC_ALIAS = { '물건': 1, '도구': 1, '음식': 1, '드라마': 1, '영화': 1, '만화': 1,
    '노래': 1, '게임': 1, '동물': 1, '식물': 1, '인물': 1, '기업': 1, '브랜드': 1, '장소': 1,
    '개념': 1, '단어': 1, '가수': 1, '배우': 1, '작품': 1, '제품': 1, '회사': 1 };

  Engine.prototype._exactBonus = function (doc, nq, chosungQ, tokens) {
    var bonus = 0;
    var nt = doc.nt;
    if (!nt) return 0;
    if (nt === nq) bonus += 34;
    else if (nt.indexOf(nq) >= 0 && nq.length >= 2) bonus += 12;
    else if (nq.indexOf(nt) >= 0 && nt.length >= 2) bonus += 8;
    for (var i = 0; i < doc.a.length; i++) {
      var na = norm(doc.a[i]);
      if (!na || GENERIC_ALIAS[na]) continue;
      if (na === nq) { bonus += 26; break; }
      if (na.length >= 2 && nq.indexOf(na) >= 0) { bonus += 4; break; }
    }
    if (chosungQ && chosungQ.length >= 2 && chosungOf(doc.t) === chosungQ) bonus += 16;
    var nd = norm(doc.d);
    if (nd.indexOf(nq) >= 0 && nq.length >= 3) bonus += 7;
    var dTitle = dice(nq, nt);
    if (dTitle > 0.4) bonus += 9 * dTitle;
    return bonus;
  };

  var CAT_HINT = {
    '유튜버': ['internet'], '스트리머': ['internet'], '방송인': ['internet'],
    '게임': ['game'], '영화': ['video'], '드라마': ['video'], '애니': ['video'],
    '만화': ['comic'], '웹툰': ['comic'], '노래': ['music'], '가수': ['singer'],
    '배우': ['actor'], '음식': ['food'], '빵': ['food'], '과자': ['food'],
    '동물': ['animal'], '식물': ['plant'], '꽃': ['plant'], '장소': ['place'],
    '도구': ['thing'], '물건': ['thing'], '쓰는': ['thing'], '쓴다': ['thing'],
    '악기': ['instrument'], '전자': ['electronics'],
    '옷': ['clothing'], '신발': ['clothing'], '장난감': ['toy'], '탈것': ['vehicle']
  };

  Engine.prototype.search = function (query, limit) {
    limit = limit || 60;
    var nq = norm(query);
    var qTokens = tokenize(query);
    var qKeys = Object.keys(qTokens);
    var scores = new Map();
    var avg = this.avgdl() || 1;
    var k1 = 1.4, b = 0.72;
    var i, j;

    for (i = 0; i < qKeys.length; i++) {
      var term = qKeys[i];
      var list = this.post.get(term);
      if (!list) continue;
      var df = list.length;
      var idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
      var qw = qTokens[term];
      if (qw > 1.6) qw = 1.6;
      for (j = 0; j < list.length; j++) {
        var packed = list[j];
        var docId = packed >> 7;
        var tf = packed & 127;
        var doc = this.entries[docId];
        var tfPart = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.dl / avg));
        var s = idf * tfPart * qw;
        scores.set(docId, (scores.get(docId) || 0) + s);
      }
    }

    var chosungQ = /^[ㄱ-ㅎ]+$/.test(nq.replace(/ /g, '')) ? nq.replace(/ /g, '') : '';
    if (chosungQ) {
      var cq = [];
      for (var ci = 0; ci < this.entries.length; ci++) {
        var ce = this.entries[ci];
        if (chosungOf(ce.t) === chosungQ) cq.push({ id: ci, s: 40 });
      }
      if (cq.length) {
        var cps = cq.map(function () { return 1; });
        var cres = cq.slice(0, 40).map(function (c) {
          return { entry: this.entries[c.id], score: c.s, p: 1 };
        }, this);
        normalizePs(cps);
        return { results: cres, entropy: entropyOf(cps), tokens: qKeys };
      }
    }
    var idfMap = {};
    for (var qi = 0; qi < qKeys.length; qi++) {
      var qk = qKeys[qi];
      var pl = this.post.get(qk);
      idfMap[qk] = pl ? Math.log(1 + (this.N - pl.length + 0.5) / (pl.length + 0.5)) : 6;
    }
    var cands = [];
    scores.forEach(function (s, id) {
      cands.push({ id: id, s: s });
    });
    cands.sort(function (x, y) { return y.s - x.s; });
    if (cands.length > limit * 4) cands = cands.slice(0, limit * 4);

    // 약한 결과/오타는 문자 2-gram 유사도로 보완
    if (cands.length < 5 && nq.length >= 2) {
      var seen = {};
      cands.forEach(function (c) { seen[c.id] = 1; });
      var extra = [];
      for (var id = 0; id < this.entries.length; id++) {
        if (seen[id]) continue;
        var d = this.entries[id];
        var sim = Math.max(dice(nq, d.nt), d.a.length ? dice(nq, norm(d.a[0])) : 0);
        if (sim > 0.34) extra.push({ id: id, s: sim * 4 });
      }
      extra.sort(function (x, y) { return y.s - x.s; });
      cands = cands.concat(extra.slice(0, limit));
    }

    var hintBits = 0;
    Object.keys(CAT_HINT).forEach(function (word) {
      if (nq.indexOf(word) >= 0) {
        CAT_HINT[word].forEach(function (a) { hintBits |= ATTR_BITS[a]; });
      }
    });

    var out = [];
    for (i = 0; i < cands.length; i++) {
      var c = cands[i];
      var doc = this.entries[c.id];
      var bonus = this._exactBonus(doc, nq, chosungQ, qTokens)
        + this._substringBonus(doc, qTokens)
        + this._coverageBonus(doc, qTokens, idfMap);
      if (hintBits && (doc.b & hintBits)) bonus += 6;
      c.s += bonus;
      if (c.s > 0.2) out.push(c);
    }
    out.sort(function (x, y) { return y.s - x.s; });
    out = out.slice(0, limit);

    if (!out.length) return { results: [], entropy: 0, tokens: qKeys };

    var top = out[0].s;
    var tau = Math.max(1.0, top * 0.10);
    var ps = out.map(function (c) { return Math.exp((c.s - top) / tau); });
    normalizePs(ps);
    var results = out.map(function (c, k) {
      return { entry: this.entries[c.id], score: c.s, p: ps[k] };
    }, this);
    return { results: results, entropy: entropyOf(ps), tokens: qKeys };
  };

  // ---------------------------------------------------------------- session
  var ANSWER_MATRIX = {
    yes: [0.86, 0.03],
    maybe: [0.11, 0.08],
    unknown: [0.03, 0.045],
    no: [0.015, 0.86]
  };

  function makeSession(searchResult) {
    var all = searchResult.results;
    var topScore = all.length ? all[0].score : 0;
    var cut = Math.max(2.0, topScore * 0.34);
    var kept = all.filter(function (r) { return r.score >= cut; });
    if (kept.length < 3) kept = all.slice(0, 8);
    var results = kept.slice(0, 40);
    var sum = results.reduce(function (a, r) { return a + r.p; }, 0) || 1;
    results.forEach(function (r) { r.p = r.p / sum; });
    return {
      results: results,
      prior: results.map(function (r) { return r.p; }),
      p: results.map(function (r) { return r.p; }),
      asked: [],
      answers: [],
      entropy: searchResult.entropy,
      done: false,
      confidence: results.length ? (results[0].p || 0) : 0
    };
  }

  function recompute(session, weights) {
    var p = session.prior.slice();
    var K = p.length;
    for (var a = 0; a < session.answers.length; a++) {
      var ans = session.answers[a];
      var matrix = ANSWER_MATRIX[ans.answer];
      if (!matrix) continue;
      var rel = Math.max(0, Math.min(1, (weights && weights[ans.attr] != null) ? weights[ans.attr] : 0.85));
      var lt = ans.answer === 'yes' ? 0.55 + 0.33 * rel : matrix[0];
      var lf = ans.answer === 'no' ? 0.55 + 0.33 * rel : matrix[1];
      if (ans.answer === 'maybe') { lt = 0.10 + 0.02 * rel; lf = 0.07; }
      if (ans.answer === 'unknown') { lt = 0.03; lf = 0.045; }
      for (var i = 0; i < K; i++) {
        var has = (session.results[i].entry.b & ATTR_BITS[ans.attr]) !== 0;
        p[i] *= has ? lt : lf;
      }
      normalizePs(p);
    }
    // 바닥 확률: 한 번의 오답으로 후보가 전멸하지 않게
    var floor = 0.02 / Math.max(1, K);
    for (var j = 0; j < K; j++) p[j] = p[j] * 0.98 + floor;
    normalizePs(p);
    session.p = p;
    session.entropy = entropyOf(p);
    var order = p.map(function (v, idx) { return { idx: idx, p: v }; })
      .sort(function (x, y) { return y.p - x.p; });
    session.order = order;
    session.confidence = order.length ? order[0].p : 0;
    var ratio = order.length > 1 ? order[0].p / Math.max(1e-9, order[1].p) : 99;
    session.done = session.entropy < 0.8
      || (session.confidence > 0.55 && ratio > 1.8)
      || (session.confidence > 0.3 && ratio > 3.5);
    return session;
  }

  function nextQuestion(session, weights) {
    if (!session || session.results.length < 2) return null;
    var p = session.p;
    var K = p.length;
    var H = entropyOf(p);
    var best = null;
    for (var a = 0; a < ATTRS.length; a++) {
      var id = ATTRS[a][0];
      if (session.asked.indexOf(id) >= 0) continue;
      var bit = ATTR_BITS[id];
      var qt = 0;
      for (var i = 0; i < K; i++) if (session.results[i].entry.b & bit) qt += p[i];
      var qf = 1 - qt;
      if (qt < 0.06 || qf < 0.06) continue;
      var expected = 0;
      var keys = ['yes', 'maybe', 'unknown', 'no'];
      var post = [];
      for (var k = 0; k < keys.length; k++) {
        var m = ANSWER_MATRIX[keys[k]];
        var pAns = 0, total = 0;
        post.length = 0;
        for (var ci = 0; ci < K; ci++) {
          var hasBit = (session.results[ci].entry.b & bit) !== 0;
          var l = hasBit ? m[0] : m[1];
          var v = p[ci] * l;
          post.push(v);
          total += v;
        }
        if (total <= 1e-12) continue;
        pAns = total;
        for (var ci2 = 0; ci2 < K; ci2++) post[ci2] /= total;
        expected += pAns * entropyOf(post);
      }
      var gain = H - expected;
      if (!best || gain > best.gain) {
        best = { attr: id, text: ATTRS[a][1], gain: gain, qt: qt };
      }
    }
    if (!best || best.gain < 0.055) return null;
    return best;
  }

  function answer(session, attr, value, weights) {
    if (value === 'irrelevant') {
      session.asked.push(attr);
      return recompute(session, weights);
    }
    session.asked.push(attr);
    session.answers.push({ attr: attr, answer: value });
    return recompute(session, weights);
  }

  function undo(session, weights) {
    if (!session.answers.length) return session;
    var last = session.answers.pop();
    var idx = session.asked.lastIndexOf(last.attr);
    if (idx >= 0) session.asked.splice(idx, 1);
    return recompute(session, weights);
  }

  function learnBits(category, text) {
    var bits = 0;
    var base = CAT_BASE[category] || [];
    for (var i = 0; i < base.length; i++) bits |= ATTR_BITS[base[i]];
    var s = String(text || '');
    if (/대한민국|한국|서울|부산|조선|한글/.test(s)) bits |= ATTR_BITS.korea;
    if (/단맛|달콤|사탕|과자|케이크|빵|아이스크림|초콜릿|디저트/.test(s)) bits |= ATTR_BITS.sweet;
    var m = s.match(/(19\d{2}|20\d{2})/);
    if (m && parseInt(m[1], 10) >= 2000) bits |= ATTR_BITS.modern;
    return bits >>> 0;
  }

  return {
    ATTRS: ATTRS,
    ATTR_BITS: ATTR_BITS,
    CAT_BASE: CAT_BASE,
    Engine: Engine,
    tokenize: tokenize,
    norm: norm,
    chosungOf: chosungOf,
    jamoOf: jamoOf,
    dice: dice,
    entropyOf: entropyOf,
    makeSession: makeSession,
    nextQuestion: nextQuestion,
    answer: answer,
    undo: undo,
    recompute: recompute,
    learnBits: learnBits,
    ANSWER_MATRIX: ANSWER_MATRIX
  };
});
