/* 저장소: IndexedDB(학습 항목) + localStorage(설정) + Supabase REST(공유 DB) */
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

  global.RFStore = store;
  global.makeSupa = makeSupa;
})(typeof self !== 'undefined' ? self : this);
