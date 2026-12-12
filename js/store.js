/* 저장소: IndexedDB(학습 항목) + localStorage(설정) + Supabase REST(공유 학습 DB)
 *
 * 기본 검색 데이터는 정적 샤드(js/shards.js → Cloudflare Pages)에서 받아온다.
 * 공유 학습(사용자가 등록·확인한 항목)만 Supabase 에 쌓고 함께 검색에 반영한다.
 */
(function (global) {
  'use strict';

  var DB_NAME = 'reverse-finder';
  var DB_VER = 1;
  var dbp = null;

  function openDB() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      if (!global.indexedDB) return reject(new Error('no indexeddb'));
      var req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('learned')) db.createObjectStore('learned', { keyPath: 't' });
        if (!db.objectStoreNames.contains('logs')) db.createObjectStore('logs', { keyPath: 'id', autoIncrement: true });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbp;
  }

  function tx(store, mode, fn) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, mode);
        var s = t.objectStore(store);
        var out = fn(s);
        t.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : out); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error); };
      });
    });
  }

  function lsGet(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) { return fallback; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }

  var store = {
    async putLearned(entry) {
      try {
        await tx('learned', 'readwrite', function (s) { return s.put(entry); });
      } catch (e) {
        var arr = lsGet('rf.learned', []);
        arr = arr.filter(function (x) { return x.t !== entry.t; });
        arr.push(entry);
        lsSet('rf.learned', arr);
      }
      return entry;
    },
    async allLearned() {
      try {
        var req = await tx('learned', 'readonly', function (s) { return s.getAll(); });
        return req || [];
      } catch (e) {
        return lsGet('rf.learned', []);
      }
    },
    async clearLearned() {
      try {
        await tx('learned', 'readwrite', function (s) { return s.clear(); });
      } catch (e) {}
      lsSet('rf.learned', []);
    },
    async addLog(log) {
      try {
        await tx('logs', 'readwrite', function (s) { return s.add(log); });
      } catch (e) {
        var logs = lsGet('rf.logs', []);
        logs.push(log);
        lsSet('rf.logs', logs.slice(-300));
      }
    },
    config() {
      return Object.assign({ url: '', key: '' }, lsGet('rf.config', {}));
    },
    saveConfig(cfg) {
      lsSet('rf.config', cfg);
    }
  };

  /* ------------------------------------------------------------- Supabase */
  function makeSupa(cfg) {
    var base = (cfg.url || '').replace(/\/+$/, '');
    var key = cfg.key || '';
    function headers(extra) {
      var h = {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json'
      };
      if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
      return h;
    }
    function withTimeout(promise, ms) {
      return Promise.race([
        promise,
        new Promise(function (_, reject) { setTimeout(function () { reject(new Error('timeout')); }, ms); })
      ]);
    }
    return {
      ready: !!(base && key),
      async listEntries(limit) {
        if (!this.ready) return [];
        var url = base + '/rest/v1/entries?select=title,category,description,aliases,bits,created_at'
          + '&order=created_at.desc&limit=' + (limit || 3000);
        var r = await withTimeout(fetch(url, { headers: headers() }), 9000);
        if (!r.ok) throw new Error('entries ' + r.status);
        return r.json();
      },
      async addEntry(entry) {
        if (!this.ready) return false;
        var r = await withTimeout(fetch(base + '/rest/v1/entries', {
          method: 'POST',
          headers: headers({ Prefer: 'resolution=ignore-duplicates,return=minimal' }),
          body: JSON.stringify({
            title: entry.t, category: entry.c, description: entry.d,
            aliases: entry.a || [], bits: entry.b >>> 0
          })
        }), 9000);
        if (!r.ok && r.status !== 409) throw new Error('add ' + r.status);
        return true;
      },
      async addLog(log) {
        if (!this.ready) return false;
        try {
          var r = await withTimeout(fetch(base + '/rest/v1/learning_logs', {
            method: 'POST',
            headers: headers({ Prefer: 'return=minimal' }),
            body: JSON.stringify({
              query: (log.query || '').slice(0, 200),
              result_title: (log.result || '').slice(0, 80),
              correct: !!log.correct,
              question_count: log.questions || 0,
              source: 'web'
            })
          }), 7000);
          return r.ok;
        } catch (e) { return false; }
      },
      async bumpAttribute(attr, correct) {
        if (!this.ready) return false;
        try {
          var r = await withTimeout(fetch(base + '/rest/v1/rpc/bump_attribute', {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ p_attr: attr, p_correct: !!correct })
          }), 7000);
          return r.ok;
        } catch (e) { return false; }
      }
    };
  }

  /* ------------------------------------------------------------- Cloud API
   * Cloudflare Worker(/api/*) → Turso. URL이 비어 있으면 아무것도 하지 않는다.
   */
  function makeCloud(cfg) {
    var base = (cfg && cfg.url ? String(cfg.url) : '').replace(/\/+$/, '');
    var ready = !!base;

    function withTimeout(promise, ms, signal) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () { reject(new Error('timeout')); }, ms);
        if (signal) {
          signal.addEventListener('abort', function () {
            clearTimeout(timer);
            reject(new Error('abort'));
          });
        }
        promise.then(function (v) { clearTimeout(timer); resolve(v); },
          function (e) { clearTimeout(timer); reject(e); });
      });
    }

    function get(path, ms, signal) {
      if (!ready) return Promise.reject(new Error('no worker url'));
      return withTimeout(fetch(base + path, {
        method: 'GET', cache: 'no-store', signal: signal
      }).then(function (r) {
        if (!r.ok) throw new Error(path + ' ' + r.status);
        return r.json();
      }), ms || 6000);
    }

    function post(path, body, ms) {
      if (!ready) return Promise.reject(new Error('no worker url'));
      return withTimeout(fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(function (r) {
        if (!r.ok) throw new Error(path + ' ' + r.status);
        return r.json();
      }), ms || 8000);
    }

    return {
      ready: ready,
      url: base,
      stats: function () { return get('/api/stats', 5000); },
      recent: function (n) { return get('/api/recent?limit=' + (n || 20), 5000); },
      search: function (q, limit, signal) {
        return get('/api/search?q=' + encodeURIComponent(q) + '&limit=' + (limit || 40), 6000, signal);
      },
      learn: function (entry) {
        return post('/api/learn', {
          title: entry.t, category: entry.c, description: entry.d,
          aliases: entry.a || [], bits: entry.b >>> 0, query: entry.query || ''
        });
      },
      feedback: function (payload) { return post('/api/feedback', payload, 6000); }
    };
  }

  global.RFStore = store;
  global.makeSupa = makeSupa;
  global.makeCloud = makeCloud;
})(typeof self !== 'undefined' ? self : this);
