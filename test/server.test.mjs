import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp, startServer } from '../src/server.mjs';
import { createStorage } from '../src/storage.mjs';
import { Engine } from '../src/engine.mjs';
import { Scheduler } from '../src/schedule.mjs';
import * as defaultApi from '../src/asia.mjs';

/* ------------------------------------------------------------------ */
/* 測試工具                                                            */
/* ------------------------------------------------------------------ */

const LECTURE_ROWS = [
  {
    eid01: 'L01',
    reseid: 'RES01',
    rescnm: '健康與生活講座',
    teachm: '王講師',
    locale: 'I101',
    rescsd: '2026/12/20',
    stime: '10:00',
    etime: '12:00',
    canapp: 'Y',
    cnt_10: 0,
    appnum: '1/50',
    maxstd: 50,
    selnum: 20,
    chk4: 'Y',
    chk5: 'N',
    chk6: 'N',
    chk7: 'N',
    apptim: '2026/12/01-2026/12/19 08:00'
  },
  {
    eid01: 'L02',
    reseid: 'RES02',
    rescnm: '創新思維工作坊',
    teachm: '李講師',
    locale: 'I202',
    rescsd: '2026/12/21',
    stime: '14:00',
    etime: '16:00',
    canapp: 'F',
    cnt_10: 0,
    appnum: '50/50',
    maxstd: 50,
    selnum: 50,
    chk6_flg: 'Y',
    apptim: '2026/12/01-2026/12/20 08:00'
  }
];

class MockApiError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * 建立可完整驅動引擎與 server 路由的校方 API 替身。
 * 所有呼叫皆記錄於 calls，狀態可於個別測試中調整以模擬失敗情境。
 */
function createMockApi() {
  const calls = {
    login: [],
    verifyIdentity: [],
    listLectures: 0,
    listRegistered: 0,
    registerLecture: [],
    cancelLecture: []
  };

  const state = {
    lectures: LECTURE_ROWS.map((row) => ({ ...row })),
    registered: [],
    loginError: null,
    verifyError: null,
    lecturesError: null,
    registeredError: null,
    registerError: null,
    cancelError: null,
    registerResult: { ok: true, message: '報名成功' },
    cancelResult: { ok: true }
  };

  return {
    BASE_URL: 'https://mock.asia.edu.tw/',
    getBaseUrl: () => 'https://mock.asia.edu.tw/',
    ApiError: MockApiError,
    STATUS_LABEL: {
      Y: '可報名',
      F: '已額滿',
      N1: '未開放',
      N2: '已截止',
      C: '現場報名',
      D: '其他'
    },
    calls,
    state,

    async login(username, password) {
      calls.login.push({ username, password });
      if (state.loginError) throw state.loginError;
      return {
        token: `token-${username}`,
        emp_id: username,
        emp_nm: '測試生',
        emp_rl: 'Student'
      };
    },

    async verifyIdentity(token, payload) {
      calls.verifyIdentity.push({ token, payload });
      if (state.verifyError) throw state.verifyError;
      return {
        chi_name: '測試生',
        dept_name_s: '資訊工程學系',
        email: 'test@asia.edu.tw'
      };
    },

    async listLectures(token) {
      calls.listLectures += 1;
      if (state.lecturesError) throw state.lecturesError;
      return state.lectures.map((row) => ({ ...row }));
    },

    async listRegistered(token) {
      calls.listRegistered += 1;
      if (state.registeredError) throw state.registeredError;
      return state.registered.map((row) => ({ ...row }));
    },

    async registerLecture(token, payload) {
      calls.registerLecture.push({ token, ...payload });
      if (state.registerError) throw state.registerError;
      return { ...state.registerResult };
    },

    async cancelLecture(token, encryptedId) {
      calls.cancelLecture.push({ token, encryptedId });
      if (state.cancelError) throw state.cancelError;
      return { ...state.cancelResult };
    },

    async getLecture(token, eid01) {
      return state.lectures.find((row) => row.eid01 === eid01) || null;
    }
  };
}

/**
 * 發送真實 loopback HTTP 請求。
 * body 會自動序列化為 JSON 並補上 Content-Type；rawBody 則原樣送出。
 */
function request(server, method, pathname, { body, rawBody = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const address = server.address();
    const reqHeaders = { ...headers };
    const headerNames = Object.keys(reqHeaders).map((key) => key.toLowerCase());

    let payload = rawBody;
    if (body !== undefined) payload = JSON.stringify(body);
    if (payload !== null && payload !== undefined) {
      if (!headerNames.includes('content-type')) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: address.port,
        path: pathname,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON 回應（靜態檔、202 空內容）維持 null */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (payload !== null && payload !== undefined) req.write(payload);
    req.end();
  });
}

/** 建立獨立儲存目錄、引擎、排程器與已監聽的 HTTP 服務。 */
async function createFixture({ config, setupApi, publicDir, onSave } = {}) {
  const testDir = await mkdtemp(path.join(tmpdir(), 'server-route-'));
  const storage = createStorage({ dataDir: testDir });
  if (config) await storage.saveConfig(config);
  const loadedConfig = await storage.loadConfig();

  const api = createMockApi();
  if (setupApi) setupApi(api);

  const engine = new Engine({
    api,
    settings: loadedConfig.engine,
    targets: []
  });

  const scheduler = new Scheduler({
    enabled: loadedConfig.schedule?.enabled !== false,
    entries: loadedConfig.schedule?.entries || [],
    engine,
    log: (level, message) => engine.log(level, message),
    onSave: onSave || (() => {})
  });

  const app = createApp({
    engine,
    scheduler,
    storage,
    config: loadedConfig,
    api,
    ...(publicDir ? { publicDir } : {})
  });

  const server = app.server;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    testDir,
    storage,
    api,
    engine,
    scheduler,
    app,
    server,
    port: server.address().port,
    origin: `http://127.0.0.1:${server.address().port}`
  };
}

async function closeFixture(fixture) {
  if (!fixture) return;
  fixture.engine.stop('測試結束');
  if (fixture.server.listening) {
    fixture.server.closeAllConnections?.();
    await new Promise((resolve) => fixture.server.close(resolve));
  }
  await rm(fixture.testDir, { recursive: true, force: true }).catch(() => {});
}

async function login(fixture, overrides = {}) {
  return request(fixture.server, 'POST', '/api/login', {
    body: {
      username: 's1234567',
      password: 'pass1234',
      idLast4: '1234',
      ...overrides
    }
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

/* ------------------------------------------------------------------ */
/* 唯讀狀態、設定與排程                                                */
/* ------------------------------------------------------------------ */

describe('server.mjs 狀態快照、設定與靜態資源', () => {
  let fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('GET /api/state 應回傳 baseUrl 接縫、畢業門檻與未登入 session', async () => {
    const res = await request(fixture.server, 'GET', '/api/state');

    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.json.baseUrl, 'https://mock.asia.edu.tw/');
    assert.equal(res.json.graduation.threshold.total, 8);
    assert.equal(res.json.graduation.threshold.health, 2);
    assert.deepEqual(res.json.session, { loggedIn: false });
    assert.equal(typeof res.json.now, 'number');
    assert.equal(typeof res.json.engine, 'object');
  });

  test('GET /api/state 在 api 沒有 getBaseUrl 時應退回預設 BASE_URL', async () => {
    delete fixture.api.getBaseUrl;

    const res = await request(fixture.server, 'GET', '/api/state');
    assert.equal(res.status, 200);
    assert.equal(res.json.baseUrl, defaultApi.BASE_URL);
  });

  test('setConfig 應即時反映至狀態快照並同步引擎設定', () => {
    const next = {
      ...fixture.app.getConfig(),
      notify: { sound: false, desktop: false },
      account: { username: 's7654321', idLast4: '5678', password: '' },
      graduation: {
        history: { health: 1, care: 2, innovation: 3, excellence: 4, total: 10 }
      },
      engine: { ...fixture.app.getConfig().engine, intervalMs: 5000 }
    };

    fixture.app.setConfig(next);
    const snapshot = fixture.app.snapshot();

    assert.equal(snapshot.notify.sound, false);
    assert.equal(snapshot.account.username, 's7654321');
    assert.equal(snapshot.account.saved, false);
    assert.equal(snapshot.graduation.history.total, 10);
    assert.equal(fixture.engine.settings.intervalMs, 5000);
    assert.equal(fixture.app.getConfig().graduation.history.total, 10);

    // 非物件輸入不得破壞既有組態
    fixture.app.setConfig(null);
    assert.equal(fixture.app.getConfig().graduation.history.total, 10);
  });

  test('GET /api/config 應遮罩 AI 金鑰且不洩漏明文', async () => {
    const saved = await fixture.storage.saveConfig({
      ai: { enabled: true, apiKey: 'sk-secret-9876', model: 'gpt-4o-mini' }
    });
    fixture.app.setConfig(saved);

    const res = await request(fixture.server, 'GET', '/api/config');

    assert.equal(res.status, 200);
    assert.equal(res.json.config.ai.apiKey, '••••9876');
    assert.equal(res.json.config.ai.enabled, true);
    assert.ok(!res.text.includes('sk-secret-9876'));
  });

  test('GET /api/config 對短金鑰必須完整遮罩且不得洩漏明文', async () => {
    fixture.app.setConfig(await fixture.storage.saveConfig({ ai: { enabled: true, apiKey: 'abc' } }));

    const res = await request(fixture.server, 'GET', '/api/config');

    assert.equal(res.status, 200);
    assert.equal(res.json.config.ai.apiKey, '••••');
    assert.ok(!res.text.includes('"abc"'));
  });

  test('PUT /api/config 應更新引擎設定並持久化', async () => {
    const res = await request(fixture.server, 'PUT', '/api/config', {
      body: {
        engine: { intervalMs: 3200, stopWhenAllDone: true },
        notify: { sound: false }
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.engine.intervalMs, 3200);
    assert.equal(res.json.engine.stopWhenAllDone, true);
    assert.equal(res.json.config.notify.sound, false);
    assert.equal(fixture.engine.settings.intervalMs, 3200);

    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.engine.intervalMs, 3200);
    assert.equal(stored.notify.sound, false);
  });

  test('POST /api/config 應忽略遮罩值並接受新金鑰', async () => {
    fixture.app.setConfig(
      await fixture.storage.saveConfig({ ai: { enabled: true, apiKey: 'sk-original-1234' } })
    );

    const masked = await request(fixture.server, 'POST', '/api/config', {
      body: { ai: { apiKey: '••••1234', model: 'gpt-4o-mini' } }
    });
    assert.equal(masked.status, 200);
    assert.equal(masked.json.config.ai.apiKey, '••••1234');
    assert.equal((await fixture.storage.loadConfig()).ai.apiKey, 'sk-original-1234');

    const replaced = await request(fixture.server, 'POST', '/api/config', {
      body: { ai: { apiKey: ' sk-new-key-5678 ', model: 'gpt-4.1-mini' } }
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.json.config.ai.apiKey, '••••5678');
    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.ai.apiKey, 'sk-new-key-5678');
    assert.equal(stored.ai.model, 'gpt-4.1-mini');
  });

  test('POST /api/config 空物件應回 400', async () => {
    const res = await request(fixture.server, 'POST', '/api/config', { body: {} });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /沒有可更新的設定/);
  });

  test('PUT /api/config 應保存歷年素養補登與 AI 目標上限', async () => {
    const res = await request(fixture.server, 'PUT', '/api/config', {
      body: {
        graduation: {
          history: { health: 1, care: 2, innovation: 3, excellence: 4, total: 10 }
        },
        ai: { enabled: true, maxTargets: 5 }
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.config.graduation.history.total, 10);
    assert.equal(res.json.config.ai.maxTargets, 5);
    assert.equal(fixture.app.getConfig().graduation.history.innovation, 3);

    const state = await request(fixture.server, 'GET', '/api/state');
    assert.equal(state.json.graduation.history.total, 10);
    assert.equal(state.json.graduation.history.excellence, 4);
  });

  test('GET 與 PUT /api/schedule 應讀寫排程並持久化', async () => {
    const initial = await request(fixture.server, 'GET', '/api/schedule');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.schedule.enabled, true);
    assert.deepEqual(initial.json.schedule.entries, []);

    const added = await request(fixture.server, 'PUT', '/api/schedule', {
      body: {
        enabled: false,
        entry: { mode: 'window', days: [1, 3], startTime: '09:00', stopTime: '10:00' }
      }
    });
    assert.equal(added.status, 200);
    assert.equal(added.json.schedule.enabled, false);
    assert.equal(added.json.schedule.entries.length, 1);
    assert.equal(added.json.schedule.entries[0].mode, 'window');

    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.schedule.enabled, false);
    assert.equal(stored.schedule.entries.length, 1);

    const entryId = added.json.schedule.entries[0].id;
    const removed = await request(fixture.server, 'PUT', '/api/schedule', {
      body: { remove: entryId }
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.schedule.entries.length, 0);
  });

  test('POST /api/schedule 應可整批取代排程', async () => {
    const res = await request(fixture.server, 'POST', '/api/schedule', {
      body: {
        entries: [{ mode: 'at', startAt: Date.now() + 60_000, label: '測試排程' }]
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.schedule.entries.length, 1);
    assert.equal(res.json.schedule.entries[0].mode, 'at');
    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.schedule.entries.length, 1);
  });

  test('GET / 應回傳 index.html 且不允許快取', async () => {
    const res = await request(fixture.server, 'GET', '/');

    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.text, /亞洲大學/);
  });

  test('未知靜態檔案與未知 API 應分別回 404', async () => {
    const file = await request(fixture.server, 'GET', '/not-exists.html');
    assert.equal(file.status, 404);
    assert.match(file.text, /Not found/);

    const api = await request(fixture.server, 'GET', '/api/nonexistent_endpoint');
    assert.equal(api.status, 404);
    assert.equal(api.json.error, 'Not Found');
  });

  test('靜態路徑穿透與非法編碼應被拒絕', async () => {
    const traversal = await request(fixture.server, 'GET', '/%2e%2e/package.json');
    assert.equal(traversal.status, 403);
    assert.match(traversal.text, /Forbidden/);

    const encodedSlash = await request(fixture.server, 'GET', '/..%2fpackage.json');
    assert.equal(encodedSlash.status, 403);

    const encodedBackslash = await request(fixture.server, 'GET', '/..%5cpackage.json');
    assert.equal(encodedBackslash.status, 403);

    const apiTraversal = await request(fixture.server, 'GET', '/api/%2e%2e/state');
    assert.equal(apiTraversal.status, 403);
    assert.match(apiTraversal.text, /Forbidden/);

    const malformed = await request(fixture.server, 'GET', '/%ff');
    assert.equal(malformed.status, 400);
    assert.match(malformed.text, /Bad Request/);
  });
});

/* ------------------------------------------------------------------ */
/* 登入、身分驗證與登出                                                */
/* ------------------------------------------------------------------ */

describe('server.mjs 登入、身分驗證與登出', () => {
  let fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('POST /api/login 成功登入且未勾選記住密碼時應清除磁碟密碼', async () => {
    const res = await login(fixture, { remember: false });

    assert.equal(res.status, 200);
    assert.equal(res.json.session.loggedIn, true);
    assert.equal(res.json.session.emp_id, 's1234567');
    assert.equal(res.json.session.idLast4Set, true);
    assert.equal(res.json.session.identityVerified, true);
    assert.equal(res.json.identity.name, '測試生');
    assert.equal(res.json.identity.dept, '資訊工程學系');

    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.account.username, 's1234567');
    assert.equal(stored.account.password, '');
    assert.equal(stored.account.idLast4, '1234');

    // 記憶體中的 session 仍需保留密碼，才能於 401 時自動重新登入
    assert.equal(fixture.engine.session.password, 'pass1234');
  });

  test('POST /api/login 勾選記住密碼時應寫入磁碟', async () => {
    const res = await login(fixture, { remember: true });
    assert.equal(res.status, 200);

    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.account.password, 'pass1234');
  });

  test('POST /api/login 省略密碼時應沿用同帳號已儲存之密碼', async () => {
    fixture.app.setConfig(
      await fixture.storage.saveConfig({
        account: { username: 's1234567', password: 'saved-pass', idLast4: '1234' }
      })
    );

    const res = await request(fixture.server, 'POST', '/api/login', {
      body: { username: 's1234567', password: '', idLast4: '1234', remember: true }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.session.loggedIn, true);
    assert.deepEqual(fixture.api.calls.login, [{ username: 's1234567', password: 'saved-pass' }]);
    assert.equal((await fixture.storage.loadConfig()).account.password, 'saved-pass');
  });

  test('POST /api/login 不得跨帳號沿用其他帳號之儲存密碼', async () => {
    fixture.app.setConfig(
      await fixture.storage.saveConfig({
        account: { username: 's1234567', password: 'saved-pass', idLast4: '1234' }
      })
    );

    const res = await request(fixture.server, 'POST', '/api/login', {
      body: { username: 'other-user', password: '', idLast4: '1234' }
    });

    assert.equal(res.status, 400);
    assert.match(res.json.error, /請輸入學號與密碼/);
    assert.equal(fixture.api.calls.login.length, 0);
  });

  test('POST /api/login 省略密碼時應沿用已記住的同帳號密碼', async () => {
    const saved = await createFixture({
      config: { account: { username: 'saveduser', password: 'savedpass', idLast4: '9999' } }
    });

    try {
      const res = await request(saved.server, 'POST', '/api/login', {
        body: { username: 'saveduser' }
      });

      assert.equal(res.status, 200);
      assert.equal(res.json.session.loggedIn, true);
      assert.equal(saved.api.calls.login.length, 1);
      assert.equal(saved.api.calls.login[0].password, 'savedpass');

      const wrongUser = await request(saved.server, 'POST', '/api/login', {
        body: { username: 'otheruser' }
      });
      assert.equal(wrongUser.status, 400);
      assert.match(wrongUser.json.error, /請輸入學號與密碼/);
    } finally {
      await closeFixture(saved);
    }
  });

  test('POST /api/login 缺少帳密或末四碼格式錯誤應回 400', async () => {
    const missing = await request(fixture.server, 'POST', '/api/login', {
      body: { username: 's1234567', password: '' }
    });
    assert.equal(missing.status, 400);
    assert.match(missing.json.error, /請輸入學號與密碼/);

    const badId = await login(fixture, { idLast4: '12a4' });
    assert.equal(badId.status, 400);
    assert.match(badId.json.error, /4 位數字/);
    assert.equal(fixture.api.calls.login.length, 0);
  });

  test('POST /api/login 校方錯誤應轉為 502 且不建立 session', async () => {
    fixture.api.state.loginError = new MockApiError('校方系統忙碌');

    const res = await login(fixture);
    assert.equal(res.status, 502);
    assert.match(res.json.error, /校方系統忙碌/);
    assert.equal(fixture.engine.session, null);
  });

  test('POST /api/identity 需登入且驗證末四碼', async () => {
    const anonymous = await request(fixture.server, 'POST', '/api/identity', {
      body: { idLast4: '1234' }
    });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.json.error, /請先登入/);

    await login(fixture);

    const invalid = await request(fixture.server, 'POST', '/api/identity', {
      body: { idLast4: '12' }
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.error, /請輸入 4 位數字/);

    fixture.engine.stdInfo = null;
    const ok = await request(fixture.server, 'POST', '/api/identity', {
      body: { idLast4: '5678' }
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.identity.name, '測試生');
    assert.equal(fixture.engine.session.idLast4, '5678');
    assert.equal(fixture.api.calls.verifyIdentity.length, 2);
    assert.equal(fixture.api.calls.verifyIdentity.at(-1).payload.p_id, '5678');
  });

  test('POST /api/identity 校方驗證失敗應回 502 且不建立身分快取', async () => {
    await login(fixture);
    fixture.engine.stdInfo = null;
    fixture.api.state.verifyError = new MockApiError('身分驗證服務中斷');

    const res = await request(fixture.server, 'POST', '/api/identity', {
      body: { idLast4: '5678' }
    });

    assert.equal(res.status, 502);
    assert.match(res.json.error, /身分驗證服務中斷/);
    assert.equal(fixture.engine.stdInfo, null);
  });

  test('POST /api/logout 應停止引擎並清除 session', async () => {
    await login(fixture);
    assert.ok(fixture.engine.session);
    assert.ok(fixture.engine.session.token);

    const res = await request(fixture.server, 'POST', '/api/logout', { body: {} });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(fixture.engine.session, null);

    const state = await request(fixture.server, 'GET', '/api/state');
    assert.deepEqual(state.json.session, { loggedIn: false });
  });
});

/* ------------------------------------------------------------------ */
/* 講座清單、已報名清單與目標管理                                      */
/* ------------------------------------------------------------------ */

describe('server.mjs 講座、已報名清單與目標管理', () => {
  let fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('GET /api/lectures 應向校方重取並套用引擎快取', async () => {
    const res = await request(fixture.server, 'GET', '/api/lectures');

    assert.equal(res.status, 200);
    assert.equal(res.json.lectures.length, 2);
    assert.equal(typeof res.json.fetchedAt, 'number');
    assert.equal(fixture.engine.lectures.length, 2);
    assert.ok(fixture.engine.stats.lastSyncAt > 0);
  });

  test('GET /api/lectures 校方失敗但有快取時應回 200 與 warning', async () => {
    await request(fixture.server, 'GET', '/api/lectures');
    fixture.api.state.lecturesError = new MockApiError('校方暫時無法連線');

    const res = await request(fixture.server, 'GET', '/api/lectures');
    assert.equal(res.status, 200);
    assert.equal(res.json.lectures.length, 2);
    assert.match(res.json.warning, /校方暫時無法連線/);
  });

  test('GET /api/lectures 校方失敗且無快取時應回 502', async () => {
    fixture.api.state.lecturesError = new MockApiError('校方暫時無法連線');

    const res = await request(fixture.server, 'GET', '/api/lectures');
    assert.equal(res.status, 502);
    assert.match(res.json.error, /校方暫時無法連線/);
  });

  test('GET /api/registered 未登入回 401，登入後回傳清冊', async () => {
    const anonymous = await request(fixture.server, 'GET', '/api/registered');
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.json.error, /請先登入/);

    fixture.api.state.registered = [{ eid01: 'L01', eid: 'IDreg001', rescnm: '健康與生活講座' }];
    await login(fixture);

    const res = await request(fixture.server, 'GET', '/api/registered');
    assert.equal(res.status, 200);
    assert.equal(res.json.rows.length, 1);
    assert.equal(res.json.rows[0].eid, 'IDreg001');
  });

  test('GET /api/registered 校方 API 失敗時應回 502', async () => {
    await login(fixture);
    fixture.api.state.registeredError = new MockApiError('清冊服務暫時無法連線');

    const res = await request(fixture.server, 'GET', '/api/registered');

    assert.equal(res.status, 502);
    assert.match(res.json.error, /清冊服務暫時無法連線/);
  });

  test('POST /api/targets 應接受單一 eid01 欄位', async () => {
    const res = await request(fixture.server, 'POST', '/api/targets', {
      body: { eid01: 'L02' }
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, ['L02']);
    assert.deepEqual(res.json.missing, []);
    assert.equal(fixture.engine.targets[0].eid01, 'L02');
  });

  test('POST /api/targets 應加入存在的講座、回報缺漏並建立開放排程', async () => {
    const res = await request(fixture.server, 'POST', '/api/targets', {
      body: { eid01s: ['L01', 'L02', 'NOPE'] }
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, ['L01', 'L02']);
    assert.deepEqual(res.json.missing, ['NOPE']);
    assert.equal(fixture.engine.targets.length, 2);
    assert.ok(fixture.scheduler.view().entries.some((entry) => entry.mode === 'open'));
  });

  test('POST /api/targets 缺少識別碼應回 400', async () => {
    const res = await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: [] } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /請提供要加入的講座/);
  });

  test('POST /api/targets 應支援單一 eid01 參數', async () => {
    const res = await request(fixture.server, 'POST', '/api/targets', {
      body: { eid01: 'L01' }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, ['L01']);
    assert.deepEqual(res.json.missing, []);
  });

  test('POST /api/targets/remove 與 DELETE /api/targets/:id 應移除目標', async () => {
    await request(fixture.server, 'POST', '/api/targets', {
      body: { eid01s: ['L01', 'L02'] }
    });

    const removed = await request(fixture.server, 'POST', '/api/targets/remove', {
      body: { eid01: 'L01' }
    });
    assert.equal(removed.status, 200);
    assert.equal(fixture.engine.targets.length, 1);

    const deleted = await request(fixture.server, 'DELETE', '/api/targets/L02');
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.json, { ok: true, removed: 'L02' });
    assert.equal(fixture.engine.targets.length, 0);
  });

  test('DELETE /api/targets/:id 對不存在目標應維持成功且不報錯', async () => {
    const res = await request(fixture.server, 'DELETE', '/api/targets/NOT_REAL');
    assert.equal(res.status, 200);
    assert.equal(res.json.removed, 'NOT_REAL');
    assert.equal(fixture.engine.targets.length, 0);
  });

  test('DELETE /api/targets/:id 非法百分比編碼應回 400', async () => {
    const res = await request(fixture.server, 'DELETE', '/api/targets/%E0%A4%A');
    assert.equal(res.status, 400);
    assert.match(res.json.error, /目標代號格式不正確/);
  });

  test('POST /api/targets/clear 應只清除已完成目標', async () => {
    await request(fixture.server, 'POST', '/api/targets', {
      body: { eid01s: ['L01', 'L02'] }
    });
    const first = fixture.engine.targets.find((target) => target.eid01 === 'L01');
    fixture.engine.finish(first, 'registered', '測試完成');

    const res = await request(fixture.server, 'POST', '/api/targets/clear', { body: {} });
    assert.equal(res.status, 200);
    assert.equal(fixture.engine.targets.length, 1);
    assert.equal(fixture.engine.targets[0].eid01, 'L02');
  });
});

/* ------------------------------------------------------------------ */
/* 引擎、手動報名與退選                                                */
/* ------------------------------------------------------------------ */

describe('server.mjs 引擎、手動報名與退選', () => {
  let fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('POST /api/engine/start 未登入應回 401', async () => {
    const res = await request(fixture.server, 'POST', '/api/engine/start', { body: {} });
    assert.equal(res.status, 401);
    assert.match(res.json.error, /請先登入/);
  });

  test('POST /api/engine/start 沒有目標時應回 400 且不啟動', async () => {
    await login(fixture);

    const res = await request(fixture.server, 'POST', '/api/engine/start', { body: {} });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /請先加入至少一個目標講座/);
    assert.equal(fixture.engine.running, false);
  });

  test('POST /api/engine/start 與 stop 應切換引擎狀態', async () => {
    await login(fixture);
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });

    const started = await request(fixture.server, 'POST', '/api/engine/start', { body: {} });
    assert.equal(started.status, 200);
    assert.equal(started.json.ok, true);
    assert.equal(fixture.engine.running, true);

    const stopped = await request(fixture.server, 'POST', '/api/engine/stop', { body: {} });
    assert.equal(stopped.status, 200);
    assert.equal(fixture.engine.running, false);
  });

  test('POST /api/engine/start 沒有目標時應回 400 且不啟動', async () => {
    await login(fixture);

    const res = await request(fixture.server, 'POST', '/api/engine/start', { body: {} });

    assert.equal(res.status, 400);
    assert.match(res.json.error, /請先加入至少一個目標講座/);
    assert.equal(fixture.engine.running, false);
  });

  test('POST /api/register 未登入應回 401', async () => {
    const res = await request(fixture.server, 'POST', '/api/register', { body: { eid01: 'L02' } });
    assert.equal(res.status, 401);
    assert.match(res.json.error, /請先登入/);
  });

  test('POST /api/register 成功時應呼叫校方並累計報名數', async () => {
    await login(fixture);

    const res = await request(fixture.server, 'POST', '/api/register', { body: { eid01: 'L02' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.message, '報名成功');
    assert.equal(fixture.api.calls.registerLecture.length, 1);
    assert.equal(fixture.api.calls.registerLecture[0].eid01, 'L02');
    assert.equal(fixture.engine.stats.registrations, 1);
  });

  test('POST /api/register 校方拒絕時應回 400 且不累計', async () => {
    await login(fixture);
    fixture.api.state.registerResult = { ok: false, message: '名額已滿' };

    const res = await request(fixture.server, 'POST', '/api/register', { body: { eid01: 'L02' } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /名額已滿/);
    assert.equal(fixture.engine.stats.registrations, 0);
  });

  test('POST /api/register 快取未命中時應自動重取講座清單', async () => {
    await login(fixture);
    assert.equal(fixture.engine.lectures.length, 0);

    const res = await request(fixture.server, 'POST', '/api/register', {
      body: { eid01: 'L02' }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.message, '報名成功');
    assert.ok(fixture.api.calls.listLectures >= 1);
    assert.equal(fixture.api.calls.registerLecture[0].eid01, 'L02');
    assert.equal(fixture.engine.stats.registrations, 1);
  });

  test('POST /api/cancel 缺少加密代碼時必須 fail-closed 且不動本機狀態', async () => {
    await login(fixture);
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });
    const lecture = fixture.engine.lectures.find((row) => row.eid01 === 'L01');
    lecture.cnt_10 = 1;
    fixture.api.state.registered = [];

    const res = await request(fixture.server, 'POST', '/api/cancel', { body: { eid01: 'L01' } });

    assert.equal(res.status, 400);
    assert.match(res.json.error, /退選失敗/);
    assert.match(res.json.error, /加密代碼/);
    assert.equal(fixture.api.calls.cancelLecture.length, 0);
    assert.equal(fixture.engine.targets[0].status, 'waiting');
    assert.notEqual(fixture.engine.targets[0].note, '已退選');
    assert.equal(lecture.cnt_10, 1);
  });

  test('POST /api/cancel 已選清單查詢失敗時應 fail-closed', async () => {
    await login(fixture);
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });
    fixture.api.state.registeredError = new MockApiError('連線中斷');

    const res = await request(fixture.server, 'POST', '/api/cancel', { body: { eid01: 'L01' } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /無法連線已選清單/);
    assert.equal(fixture.api.calls.cancelLecture.length, 0);
  });

  test('POST /api/cancel 取得 ID 加密碼時應呼叫校方並更新本機狀態', async () => {
    await login(fixture);
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });
    const lecture = fixture.engine.lectures.find((row) => row.eid01 === 'L01');
    lecture.cnt_10 = 1;
    fixture.api.state.registered = [
      { eid01: 'L01', eid: 'IDEncryptedAbC123==', rescnm: '健康與生活講座' }
    ];

    const res = await request(fixture.server, 'POST', '/api/cancel', {
      body: { reseid: 'RES01', eid01: 'L01' }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.match(res.json.message, /已成功取消報名/);
    assert.deepEqual(fixture.api.calls.cancelLecture, [
      { token: 'token-s1234567', encryptedId: 'IDEncryptedAbC123==' }
    ]);
    assert.equal(fixture.engine.targets[0].status, 'waiting');
    assert.equal(fixture.engine.targets[0].note, '已退選');
    assert.equal(lecture.cnt_10, 0);
  });

  test('POST /api/cancel 校方回報失敗時不得標記成功', async () => {
    await login(fixture);
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });
    fixture.api.state.registered = [{ eid01: 'L01', eid: 'IDEncryptedAbC123==' }];
    fixture.api.state.cancelResult = { ok: false, message: '已超過退選時限' };

    const res = await request(fixture.server, 'POST', '/api/cancel', { body: { eid01: 'L01' } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /退選失敗/);
    assert.match(res.json.error, /已超過退選時限/);
    assert.equal(fixture.engine.targets[0].note, '');
  });

  test('POST /api/cancel 校方 API 例外時應回 502 且不得變更本機狀態', async () => {
    await login(fixture);
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });
    const lecture = fixture.engine.lectures.find((row) => row.eid01 === 'L01');
    lecture.cnt_10 = 1;
    fixture.api.state.registered = [{ eid01: 'L01', eid: 'IDEncryptedAbC123==' }];
    fixture.api.state.cancelError = new MockApiError('校方退選端點逾時');

    const res = await request(fixture.server, 'POST', '/api/cancel', { body: { eid01: 'L01' } });

    assert.equal(res.status, 502);
    assert.match(res.json.error, /校方退選端點逾時/);
    assert.equal(fixture.engine.targets[0].note, '');
    assert.equal(lecture.cnt_10, 1);
  });

  test('POST /api/cancel 缺少識別碼應回 400', async () => {
    await login(fixture);
    const res = await request(fixture.server, 'POST', '/api/cancel', { body: {} });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /請提供要退選的講座代號或編號/);
  });
});

/* ------------------------------------------------------------------ */
/* AI 挑課、行事曆、日誌與 MCP                                         */
/* ------------------------------------------------------------------ */

describe('server.mjs AI、行事曆、日誌與 MCP 端點', () => {
  let fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('POST /api/ai/plan 未啟用 AI 時應使用本機規則並加入目標', async () => {
    const res = await request(fixture.server, 'POST', '/api/ai/plan', {
      body: { text: '健康力' }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'heuristic');
    assert.equal(res.json.ok, true);
    assert.equal(res.json.picks[0].eid01, 'L01');
    assert.deepEqual(res.json.added, ['L01']);
    assert.equal(fixture.engine.targets.length, 1);
  });

  test('POST /api/ai/plan 缺少描述應回 400', async () => {
    const res = await request(fixture.server, 'POST', '/api/ai/plan', { body: { text: '   ' } });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /請先描述想搶的講座/);
  });

  test('POST /api/ai/agent 應回傳挑課與排程建議', async () => {
    // 本機規則同時套用「晚上」時段篩選，先把測試講座調整為夜間時段。
    fixture.api.state.lectures[0] = { ...LECTURE_ROWS[0], stime: '20:00', etime: '22:00' };

    const res = await request(fixture.server, 'POST', '/api/ai/agent', {
      body: { text: '明天晚上八點 健康力' }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'heuristic');
    assert.equal(res.json.picks[0].eid01, 'L01');
    assert.equal(res.json.schedule.mode, 'at');
    assert.ok(res.json.schedule.startAt > Date.now());
    assert.match(res.json.reply, /排程/);
  });

  test('POST /api/ai/agent/apply 應套用挑課與排程', async () => {
    const res = await request(fixture.server, 'POST', '/api/ai/agent/apply', {
      body: {
        picks: [{ eid01: 'L01' }, { eid01: 'NOPE' }],
        schedule: { mode: 'open', leadSec: 10 }
      }
    });

    assert.equal(res.status, 200);
    assert.deepEqual(res.json.added, ['L01']);
    assert.equal(res.json.schedule.mode, 'open');
    assert.equal(res.json.schedule.leadSec, 10);
    assert.equal(res.json.scheduleView.entries.length, 1);
    assert.equal(fixture.engine.targets.length, 1);

    const stored = await fixture.storage.loadConfig();
    assert.equal(stored.schedule.entries.length, 1);
  });

  test('GET /api/calendar 應由已報名講座產生事件', async () => {
    fixture.engine.lectures = [{ ...LECTURE_ROWS[0], cnt_10: 1 }];

    const res = await request(fixture.server, 'GET', '/api/calendar');

    assert.equal(res.status, 200);
    assert.equal(res.json.events.length, 1);
    assert.equal(res.json.events[0].eid01, 'L01');
    assert.equal(res.json.events[0].title, '健康與生活講座');
    assert.deepEqual(res.json.events[0].literacies, ['健康力']);
    assert.equal(typeof res.json.events[0].startAt, 'number');
    assert.equal(typeof res.json.fetchedAt, 'number');
    assert.equal(fixture.api.calls.listRegistered, 0);
  });

  test('GET /api/calendar 登入後應合併校方清冊並去除重複', async () => {
    await login(fixture);
    fixture.engine.lectures = [{ ...LECTURE_ROWS[0], cnt_10: 1 }];
    fixture.api.state.registered = [
      { ...LECTURE_ROWS[0], cnt_10: 1 },
      { ...LECTURE_ROWS[1] }
    ];

    const res = await request(fixture.server, 'GET', '/api/calendar');
    assert.equal(res.status, 200);
    assert.equal(res.json.events.length, 2);
    assert.deepEqual(
      res.json.events.map((event) => event.eid01),
      ['L01', 'L02']
    );
    assert.equal(fixture.api.calls.listRegistered, 1);
  });

  test('GET /api/calendar 校方清冊失敗時應以本機快取盡力回傳', async () => {
    await login(fixture);
    fixture.engine.lectures = [{ ...LECTURE_ROWS[0], cnt_10: 1 }];
    fixture.api.state.registeredError = new MockApiError('清冊暫時無法連線');

    const res = await request(fixture.server, 'GET', '/api/calendar');

    assert.equal(res.status, 200);
    assert.equal(res.json.events.length, 1);
    assert.equal(res.json.events[0].eid01, 'L01');
    assert.equal(fixture.api.calls.listRegistered, 1);
  });

  test('GET /api/calendar.ics 應回傳標準 iCalendar 並使用決定性 UID', async () => {
    fixture.engine.lectures = [{ ...LECTURE_ROWS[0], cnt_10: 1 }];

    const first = await request(fixture.server, 'GET', '/api/calendar.ics');
    const second = await request(fixture.server, 'GET', '/api/calendar.ics');

    assert.equal(first.status, 200);
    assert.match(first.headers['content-type'], /text\/calendar/);
    assert.equal(first.headers['cache-control'], 'no-cache');
    assert.match(first.headers['content-disposition'], /asia-lectures\.ics/);
    assert.match(first.text, /BEGIN:VCALENDAR/);
    assert.match(first.text, /END:VCALENDAR/);
    assert.match(first.text, /UID:asia-lecture-L01@asia\.edu\.tw/);
    assert.ok(first.text.includes('\r\n'));
    assert.ok(first.text.endsWith('\r\n'));
    assert.equal(first.text, second.text);
  });

  test('行事曆在已選清冊查詢失敗時應優雅降級', async () => {
    await login(fixture);
    fixture.engine.lectures = [{ ...LECTURE_ROWS[0], cnt_10: 1 }];
    fixture.api.state.registeredError = new MockApiError('清冊暫時不可用');

    const calendar = await request(fixture.server, 'GET', '/api/calendar');
    assert.equal(calendar.status, 200);
    assert.equal(calendar.json.events.length, 1);
    assert.equal(calendar.json.events[0].eid01, 'L01');

    const ics = await request(fixture.server, 'GET', '/api/calendar.ics');
    assert.equal(ics.status, 200);
    assert.match(ics.text, /UID:asia-lecture-L01@asia\.edu\.tw/);
  });

  test('GET /api/logs 應支援 since 增量查詢', async () => {
    fixture.engine.log('info', '第一筆日誌');
    fixture.engine.log('warn', '第二筆日誌');

    const all = await request(fixture.server, 'GET', '/api/logs?since=0');
    assert.equal(all.status, 200);
    assert.equal(all.json.logs.length, 2);
    assert.equal(all.json.cursor, fixture.engine.logSeq);

    const incremental = await request(fixture.server, 'GET', '/api/logs?since=1');
    assert.equal(incremental.json.logs.length, 1);
    assert.equal(incremental.json.logs[0].id, 2);
    assert.equal(incremental.json.logs[0].level, 'warn');
  });

  test('POST /api/logs/clear 應清空日誌', async () => {
    fixture.engine.log('info', '待清除');
    const res = await request(fixture.server, 'POST', '/api/logs/clear', { body: {} });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(fixture.engine.logs.length, 0);

    const after = await request(fixture.server, 'GET', '/api/logs?since=0');
    assert.deepEqual(after.json.logs, []);
  });

  test('GET /api/mcp 應回傳 8 項工具並保留 public 快取標頭', async () => {
    const res = await request(fixture.server, 'GET', '/api/mcp');

    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'public, max-age=60');
    assert.equal(res.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(res.json.result.tools.length, 8);
    assert.equal(res.json.result._meta.ttlMs, 60000);
    for (const tool of res.json.result.tools) {
      assert.equal(typeof tool.name, 'string');
      assert.equal(typeof tool.description, 'string');
      assert.equal(typeof tool.inputSchema, 'object');
    }
  });

  test('POST /api/mcp 應可呼叫 tools/list 與 ping', async () => {
    const list = await request(fixture.server, 'POST', '/api/mcp', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    });
    assert.equal(list.status, 200);
    assert.equal(list.json.id, 1);
    assert.equal(list.json.result.tools.length, 8);
    assert.equal(list.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(list.headers['cache-control'], 'no-store');

    const ping = await request(fixture.server, 'POST', '/api/mcp', {
      body: { jsonrpc: '2.0', id: 'p1', method: 'ping' }
    });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.json.result.status, 'ok');
  });

  test('POST /api/mcp 通知應回 202 且無內容', async () => {
    const res = await request(fixture.server, 'POST', '/api/mcp', {
      body: { jsonrpc: '2.0', method: 'notifications/initialized' }
    });

    assert.equal(res.status, 202);
    assert.equal(res.text, '');
    assert.equal(res.headers['mcp-protocol-version'], '2026-07-28');
  });

  test('POST /api/mcp 格式錯誤應回 JSON-RPC -32700', async () => {
    const res = await request(fixture.server, 'POST', '/api/mcp', {
      rawBody: '{"jsonrpc":'
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.error.code, -32700);
    assert.equal(res.json.id, null);
  });

  test('POST /api/mcp 未知方法應回 -32601', async () => {
    const res = await request(fixture.server, 'POST', '/api/mcp', {
      body: { jsonrpc: '2.0', id: 2, method: 'unknown/method' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.error.code, -32601);
  });
});

/* ------------------------------------------------------------------ */
/* Origin、Content-Type 與請求內容安全                                 */
/* ------------------------------------------------------------------ */

describe('server.mjs 請求來源與內容型別防護', () => {
  let fixture;

  beforeEach(async () => {
    fixture = await createFixture();
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('跨站 Origin 的 POST 應回 403 且不執行任何副作用', async () => {
    const res = await request(fixture.server, 'POST', '/api/login', {
      body: { username: 's1234567', password: 'pass1234', idLast4: '1234' },
      headers: { Origin: 'https://evil.example' }
    });

    assert.equal(res.status, 403);
    assert.match(res.json.error, /僅允許本機或同源區網請求/);
    assert.equal(fixture.api.calls.login.length, 0);
    assert.equal(fixture.engine.session, null);
  });

  test('同源 loopback Origin 應被允許', async () => {
    const res = await request(fixture.server, 'POST', '/api/logout', {
      body: {},
      headers: { Origin: fixture.origin }
    });
    assert.equal(res.status, 200);
  });

  test('格式錯誤或非 IP 網域的 Origin 應回 403', async () => {
    const malformed = await request(fixture.server, 'POST', '/api/logout', {
      body: {},
      headers: { Origin: 'not-a-url' }
    });
    assert.equal(malformed.status, 403);
    assert.match(malformed.json.error, /Origin 格式不正確/);

    const external = await request(fixture.server, 'POST', '/api/logout', {
      body: {},
      headers: { Origin: 'https://example.com' }
    });
    assert.equal(external.status, 403);
  });

  test('GET /api/mcp 與 PUT /api/config 亦須通過 Origin 檢查', async () => {
    const mcp = await request(fixture.server, 'GET', '/api/mcp', {
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(mcp.status, 403);

    const before = fixture.app.getConfig().notify.sound;
    const config = await request(fixture.server, 'PUT', '/api/config', {
      body: { notify: { sound: !before } },
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(config.status, 403);
    assert.equal(fixture.app.getConfig().notify.sound, before);
  });

  test('跨站 DELETE 目標應回 403 且不移除目標', async () => {
    await request(fixture.server, 'POST', '/api/targets', { body: { eid01s: ['L01'] } });

    const res = await request(fixture.server, 'DELETE', '/api/targets/L01', {
      headers: { Origin: 'https://evil.example' }
    });
    assert.equal(res.status, 403);
    assert.equal(fixture.engine.targets.length, 1);
  });

  test('非 JSON Content-Type 的 POST 應回 415', async () => {
    const res = await request(fixture.server, 'POST', '/api/login', {
      rawBody: 'username=s1234567',
      headers: { 'Content-Type': 'text/plain' }
    });

    assert.equal(res.status, 415);
    assert.match(res.json.error, /Content-Type 必須為 application\/json/);
    assert.equal(fixture.api.calls.login.length, 0);
  });

  test('application/json 帶 charset 參數應被接受', async () => {
    const res = await request(fixture.server, 'POST', '/api/logout', {
      body: {},
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
  });

  test('POST 內容為損毀 JSON 時應回 400', async () => {
    const res = await request(fixture.server, 'POST', '/api/login', {
      rawBody: '{"username":'
    });

    assert.equal(res.status, 400);
    assert.match(res.json.error, /請求格式錯誤/);
  });

  test('超過 2 MB 的請求內容應被拒絕', async () => {
    const res = await request(fixture.server, 'POST', '/api/login', {
      rawBody: JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024 + 32) })
    });

    assert.equal(res.status, 400);
    assert.match(res.json.error, /請求內容過大/);
  });
});

/* ------------------------------------------------------------------ */
/* 靜態目錄符號連結隔離                                                */
/* ------------------------------------------------------------------ */

describe('server.mjs 靜態目錄符號連結隔離', () => {
  let rootDir;
  let publicDir;
  let fixture;

  before(async () => {
    rootDir = await mkdtemp(path.join(tmpdir(), 'server-symlink-'));
    publicDir = path.join(rootDir, 'public');
    const outsideDir = path.join(rootDir, 'outside');
    await mkdir(publicDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    await writeFile(path.join(publicDir, 'index.html'), '<!doctype html><title>亞洲大學測試首頁</title>', 'utf8');
    await writeFile(path.join(publicDir, 'ok.txt'), 'SAFE-CONTENT', 'utf8');
    await writeFile(path.join(rootDir, 'secret.txt'), 'TOP-SECRET', 'utf8');
    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP-SECRET', 'utf8');

    await symlink(path.join(rootDir, 'secret.txt'), path.join(publicDir, 'leak.txt'));
    await symlink(outsideDir, path.join(publicDir, 'assets'));
    await symlink(path.join(rootDir, 'missing.txt'), path.join(publicDir, 'dangling.txt'));
  });

  after(async () => {
    if (rootDir) await rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  beforeEach(async () => {
    fixture = await createFixture({ publicDir });
  });

  afterEach(async () => {
    await closeFixture(fixture);
    fixture = null;
  });

  test('指向外部檔案的符號連結應回 403 且不洩漏內容', async () => {
    const res = await request(fixture.server, 'GET', '/leak.txt');

    assert.equal(res.status, 403);
    assert.match(res.text, /Forbidden/);
    assert.ok(!res.text.includes('TOP-SECRET'));
  });

  test('指向外部目錄的符號連結亦應回 403', async () => {
    const res = await request(fixture.server, 'GET', '/assets/secret.txt');

    assert.equal(res.status, 403);
    assert.ok(!res.text.includes('TOP-SECRET'));
  });

  test('公開目錄內的一般檔案與首頁應正常提供', async () => {
    const ok = await request(fixture.server, 'GET', '/ok.txt');
    assert.equal(ok.status, 200);
    assert.equal(ok.text, 'SAFE-CONTENT');

    const index = await request(fixture.server, 'GET', '/');
    assert.equal(index.status, 200);
    assert.match(index.text, /亞洲大學測試首頁/);
  });

  test('指向不存在目標的符號連結應回 404 且不洩漏路徑', async () => {
    const res = await request(fixture.server, 'GET', '/dangling.txt');

    assert.equal(res.status, 404);
    assert.match(res.text, /Not found/);
    assert.ok(!res.text.includes(rootDir));
  });
});

/* ------------------------------------------------------------------ */
/* startServer 排程設定回寫接縫                                        */
/* ------------------------------------------------------------------ */

describe('startServer 排程設定回寫', () => {
  test('排程器儲存後應透過 app.setConfig 更新執行期設定', async () => {
    const testDir = await mkdtemp(path.join(tmpdir(), 'server-start-'));
    const storage = createStorage({ dataDir: testDir });
    const sigintBefore = process.listeners('SIGINT');
    const sigtermBefore = process.listeners('SIGTERM');
    let started = null;

    try {
      started = await startServer({ port: 0, host: '127.0.0.1', storage });

      assert.equal(started.app.getConfig().schedule.entries.length, 0);

      started.scheduler.ensureOpenSchedule();
      const updated = await waitFor(
        () => started.app.getConfig().schedule.entries.length === 1
      );

      assert.equal(updated, true);
      assert.equal(started.app.getConfig().schedule.entries[0].mode, 'open');

      const stored = await storage.loadConfig();
      assert.equal(stored.schedule.entries.length, 1);

      const state = await request(started.server, 'GET', '/api/state');
      assert.equal(state.status, 200);
      assert.equal(state.json.schedule.entries.length, 1);
    } finally {
      if (started) {
        started.server.closeAllConnections?.();
        await new Promise((resolve) => started.server.close(resolve));
      }
      for (const listener of process.listeners('SIGINT')) {
        if (!sigintBefore.includes(listener)) process.removeListener('SIGINT', listener);
      }
      for (const listener of process.listeners('SIGTERM')) {
        if (!sigtermBefore.includes(listener)) process.removeListener('SIGTERM', listener);
      }
      await rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
