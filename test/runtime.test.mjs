/**
 * src/runtime.mjs 的接縫測試。
 *
 * 以真實 Engine 搭配假 storage／假校方 API，驗證三個對外接縫：
 * 1. createRuntime：載入設定與目標後建立引擎。
 * 2. bindStatePersistence：去抖動、合併、立即沖寫與失敗記錄。
 * 3. autoLoginEngine：成功、缺帳密、登入失敗、身分驗證失敗與清單預取。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Engine } from '../src/engine.mjs';
import { createStorage } from '../src/storage.mjs';
import { autoLoginEngine, bindStatePersistence, createRuntime } from '../src/runtime.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 建立可控的假校方 API，並記錄所有呼叫參數。
 * @param {object} [overrides]
 * @returns {{api: object, calls: object}}
 */
function createLoginApi(overrides = {}) {
  const calls = { login: [], verifyIdentity: [], listLectures: [] };
  const api = {
    async login(username, password) {
      calls.login.push([username, password]);
      return { token: 'token-1', emp_id: 'S12345678', emp_nm: '王小明', emp_rl: 'Student' };
    },
    async verifyIdentity(token, info) {
      calls.verifyIdentity.push([token, info]);
      return { chi_name: '王小明' };
    },
    async listLectures(token) {
      calls.listLectures.push(token);
      return [{ eid01: 'E1', rescnm: '測試講座', canapp: 'Y' }];
    },
    ...overrides
  };
  return { api, calls };
}

describe('createRuntime 執行期組裝', () => {
  test('載入設定與已儲存目標，並以同一組依賴建立引擎', async () => {
    const config = {
      engine: { intervalMs: 5000, bfree: 'Y' },
      account: { username: 'S12345678' }
    };
    const targets = [{ eid01: 'E1', rescnm: '測試講座', chk4: 'Y' }];
    const order = [];
    const storage = {
      async loadConfig() {
        order.push('loadConfig');
        return config;
      },
      async loadState() {
        order.push('loadState');
        return { targets };
      }
    };
    const api = { marker: 'fake-api' };

    const runtime = await createRuntime({ storage, api });

    assert.deepEqual(order, ['loadConfig', 'loadState']);
    assert.ok(runtime.engine instanceof Engine);
    assert.equal(runtime.engine.api, api);
    assert.equal(runtime.config, config);
    assert.equal(runtime.engine.settings.intervalMs, 5000);
    assert.equal(runtime.engine.settings.bfree, 'Y');
    assert.equal(runtime.engine.targets.length, 1);
    assert.equal(runtime.engine.targets[0].eid01, 'E1');
    assert.deepEqual(runtime.engine.targets[0].literacies, ['健康力']);
  });

  test('與真實 storage 接縫時採用預設設定且不殘留目標', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'asia-runtime-'));
    try {
      const storage = createStorage({ dataDir });
      const { engine, config } = await createRuntime({ storage, api: { marker: true } });

      assert.equal(engine.settings.intervalMs, 2500);
      assert.equal(engine.settings.bfree, 'N');
      assert.deepEqual(engine.targets, []);
      assert.equal(config.account.username, '');
      assert.equal(config.account.password, '');
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test('state 缺少 targets 時仍建立空目標引擎', async () => {
    const storage = {
      loadConfig: async () => ({}),
      loadState: async () => ({})
    };
    const { engine } = await createRuntime({ storage, api: {} });
    assert.deepEqual(engine.targets, []);
  });
});

describe('bindStatePersistence 目標持久化', () => {
  test('變更後延遲寫入完整目標陣列', async () => {
    const engine = { targets: [{ eid01: 'E1' }], onChange: () => {} };
    const saved = [];
    const storage = {
      saveState: async (state) => {
        saved.push(state);
      }
    };

    bindStatePersistence(engine, storage, 30);
    engine.onChange();
    assert.equal(saved.length, 0, '去抖動期間不應立即寫入');

    await wait(80);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { targets: engine.targets });
    assert.equal(saved[0].targets, engine.targets, '應寫入引擎目前的目標參考');
  });

  test('連續多次變更只寫入一次（合併）', async () => {
    const engine = { targets: [], onChange: () => {} };
    let saveCount = 0;
    const storage = {
      saveState: async () => {
        saveCount += 1;
      }
    };

    bindStatePersistence(engine, storage, 30);
    engine.onChange();
    engine.onChange();
    engine.onChange();

    await wait(80);
    assert.equal(saveCount, 1);
  });

  test('呼叫回傳的 flush 立即寫入並清除待執行計時器', async () => {
    const engine = { targets: [{ eid01: 'E2' }], onChange: () => {} };
    const saved = [];
    const storage = {
      saveState: async (state) => {
        saved.push(state);
      }
    };

    const flush = bindStatePersistence(engine, storage, 50);
    engine.onChange();
    await flush();

    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { targets: engine.targets });

    await wait(100);
    assert.equal(saved.length, 1, 'flush 後不應再次寫入');
  });

  test('沒有待執行變更時 flush 仍會寫入目前狀態', async () => {
    const engine = { targets: [], onChange: () => {} };
    const saved = [];
    const storage = {
      saveState: async (state) => {
        saved.push(state);
      }
    };

    const flush = bindStatePersistence(engine, storage, 50);
    await flush();
    assert.deepEqual(saved, [{ targets: [] }]);
  });

  test('寫入失敗時以 console.error 記錄且不拋出未處理例外', async () => {
    const engine = { targets: [], onChange: () => {} };
    const storage = {
      saveState: async () => {
        throw new Error('磁碟滿了');
      }
    };
    const errors = [];
    const originalConsoleError = console.error;
    console.error = (...args) => {
      errors.push(args);
    };

    try {
      bindStatePersistence(engine, storage, 10);
      engine.onChange();
      await wait(60);
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(errors.length, 1);
    assert.equal(errors[0][0], '[state] 保存失敗：');
    assert.equal(errors[0][1], '磁碟滿了');
  });

  test('flush 直接拒絕時可被呼叫端捕捉', async () => {
    const engine = { targets: [], onChange: () => {} };
    const storage = {
      saveState: async () => {
        throw new Error('拒絕');
      }
    };

    const flush = bindStatePersistence(engine, storage, 10);
    await assert.rejects(() => flush(), /拒絕/);
  });
});

describe('autoLoginEngine 自動登入', () => {
  test('成功登入會設定工作階段、驗證身分並預取講座清單', async () => {
    const { api, calls } = createLoginApi();
    const engine = new Engine({ api });
    let stateEvents = 0;
    engine.on('state', () => {
      stateEvents += 1;
    });
    const config = {
      account: { username: ' S12345678 ', password: 'pw', idLast4: '1234' }
    };

    const ok = await autoLoginEngine({ engine, api, config });

    assert.equal(ok, true);
    assert.deepEqual(calls.login, [['S12345678', 'pw']]);
    assert.equal(engine.session.token, 'token-1');
    assert.equal(engine.session.emp_id, 'S12345678');
    assert.equal(engine.session.emp_nm, '王小明');
    assert.equal(engine.session.emp_rl, 'Student');
    assert.equal(engine.session.idLast4, '1234');
    assert.equal(engine.session.username, 'S12345678');
    assert.equal(engine.session.password, 'pw');
    assert.deepEqual(calls.verifyIdentity, [
      ['token-1', { p_no: 'S12345678', p_id: '1234', p_type: 'S' }]
    ]);
    assert.deepEqual(calls.listLectures, ['token-1']);
    assert.equal(engine.lectures.length, 1);
    assert.equal(engine.lectures[0].eid01, 'E1');
    assert.deepEqual(engine.stdInfo, { chi_name: '王小明' });
    assert.ok(engine.stats.lastSyncAt > 0);
    assert.ok(
      engine.logs.some((entry) => entry.level === 'success' && entry.message.includes('[自動登入成功]'))
    );
    assert.ok(engine.logs.some((entry) => entry.message.includes('身分驗證成功：王小明')));
    assert.ok(stateEvents >= 1);
  });

  test('登入回應缺少姓名與角色時以帳號回退，角色非 Student 採 T', async () => {
    const { api, calls } = createLoginApi({
      login: async () => ({ token: 'token-2', emp_id: '', emp_nm: '', emp_rl: '' })
    });
    const engine = new Engine({ api });
    const config = { account: { username: 'T99887766', password: 'pw', idLast4: '5678' } };

    const ok = await autoLoginEngine({ engine, api, config });

    assert.equal(ok, true);
    assert.equal(engine.session.emp_id, 'T99887766');
    assert.equal(engine.session.emp_nm, '');
    assert.equal(engine.session.emp_rl, '');
    assert.deepEqual(calls.verifyIdentity, [
      ['token-2', { p_no: 'T99887766', p_id: '5678', p_type: 'T' }]
    ]);
  });

  test('沒有帳號或密碼時直接回傳 false 且不呼叫校方', async () => {
    for (const account of [
      { username: '', password: 'pw' },
      { username: '   ', password: 'pw' },
      { username: 'S1', password: '' },
      {}
    ]) {
      const { api, calls } = createLoginApi();
      const engine = new Engine({ api });

      const ok = await autoLoginEngine({ engine, api, config: { account } });

      assert.equal(ok, false);
      assert.deepEqual(calls.login, []);
      assert.equal(engine.session, null);
    }
  });

  test('登入失敗只記錄警告並回傳 false', async () => {
    const { api, calls } = createLoginApi({
      login: async () => {
        throw new Error('帳號或密碼錯誤');
      }
    });
    const engine = new Engine({ api });
    const config = { account: { username: 'S1', password: 'bad', idLast4: '1234' } };

    const ok = await autoLoginEngine({ engine, api, config });

    assert.equal(ok, false);
    assert.equal(engine.session, null);
    assert.deepEqual(calls.listLectures, []);
    assert.ok(
      engine.logs.some(
        (entry) => entry.level === 'warn' && entry.message.includes('自動登入失敗（可能密碼已變更）：帳號或密碼錯誤')
      )
    );
  });

  test('身分驗證失敗不阻斷登入，仍完成清單預取', async () => {
    const { api } = createLoginApi({
      verifyIdentity: async () => {
        throw new Error('身分證末四碼錯誤');
      }
    });
    const engine = new Engine({ api });
    const config = { account: { username: 'S1', password: 'pw', idLast4: '1234' } };

    const ok = await autoLoginEngine({ engine, api, config });

    assert.equal(ok, true);
    assert.equal(engine.stdInfo, null);
    assert.equal(engine.lectures.length, 1);
    assert.ok(
      engine.logs.some(
        (entry) => entry.level === 'warn' && entry.message.includes('身分驗證失敗：身分證末四碼錯誤')
      )
    );
  });

  test('未設定身分證末四碼時跳過身分驗證', async () => {
    const { api, calls } = createLoginApi({
      verifyIdentity: async () => {
        throw new Error('不應被呼叫');
      }
    });
    const engine = new Engine({ api });
    const config = { account: { username: 'S1', password: 'pw' } };

    const ok = await autoLoginEngine({ engine, api, config });

    assert.equal(ok, true);
    assert.deepEqual(calls.verifyIdentity, []);
    assert.equal(engine.session.idLast4, '');
  });

  test('清單預取失敗被吞掉，登入仍視為成功', async () => {
    const { api } = createLoginApi({
      listLectures: async () => {
        throw new Error('清單逾時');
      }
    });
    const engine = new Engine({ api });
    const config = { account: { username: 'S1', password: 'pw', idLast4: '1234' } };

    const ok = await autoLoginEngine({ engine, api, config });

    assert.equal(ok, true);
    assert.deepEqual(engine.lectures, []);
    assert.equal(engine.stats.lastSyncAt, 0);
  });
});
