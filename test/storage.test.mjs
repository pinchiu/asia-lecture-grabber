import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStorage, merge, clampNumber, DEFAULT_CONFIG } from '../src/storage.mjs';

describe('storage.mjs 儲存層、序列化佇列與設定正規化', () => {
  let testDir = '';
  let storage = null;

  beforeEach(async () => {
    testDir = await mkdtemp(path.join(tmpdir(), 'storage-test-'));
    storage = createStorage({ dataDir: testDir });
  });

  afterEach(async () => {
    if (testDir) {
      await rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
    testDir = '';
    storage = null;
  });

  test('clampNumber 邊界數值約束與非有限數 fallback', () => {
    assert.equal(clampNumber(500, 1000, 30000, 2500), 1000);
    assert.equal(clampNumber(40000, 1000, 30000, 2500), 30000);
    assert.equal(clampNumber(5000, 1000, 30000, 2500), 5000);
    assert.equal(clampNumber('invalid', 1000, 30000, 2500), 2500);
    assert.equal(clampNumber(NaN, 1000, 30000, 2500), 2500);
    assert.equal(clampNumber(Infinity, 1000, 30000, 2500), 2500);
    assert.equal(clampNumber(-Infinity, 1000, 30000, 2500), 2500);
    assert.equal(clampNumber(-1, 0, 10, 5), 0);
  });

  test('merge 深度物件合併、陣列覆寫與 undefined 忽略', () => {
    const base = { a: 1, sub: { x: 10, y: 20 }, arr: [1, 2] };
    const patch = { b: 2, sub: { y: 30, z: 40, x: undefined }, arr: [3] };
    const res = merge(base, patch);

    assert.equal(res.a, 1);
    assert.equal(res.b, 2);
    assert.equal(res.sub.x, 10);
    assert.equal(res.sub.y, 30);
    assert.equal(res.sub.z, 40);
    assert.deepEqual(res.arr, [3]);
  });

  test('merge 對非物件輸入具備防守性', () => {
    assert.deepEqual(merge({ a: 1 }, null), { a: 1 });
    assert.deepEqual(merge({ a: 1 }, []), { a: 1 });
    assert.deepEqual(merge(5, { a: 1 }), { a: 1 });
    assert.deepEqual(merge({ a: 1 }, 'text'), { a: 1 });
  });

  test('初始讀取應回傳預設設定與空目標', async () => {
    const conf = await storage.loadConfig();
    assert.equal(conf.engine.intervalMs, DEFAULT_CONFIG.engine.intervalMs);
    assert.equal(conf.graduation.history.total, 0);
    assert.equal(conf.account.password, '');

    const st = await storage.loadState();
    assert.deepEqual(st.targets, []);
  });

  test('儲存設定並支援自動約束數值', async () => {
    const updated = await storage.saveConfig({
      account: { username: 'testuser', idLast4: '1234' },
      engine: { intervalMs: 50, burstIntervalMs: 50000, bfree: 'y' }
    });

    assert.equal(updated.account.username, 'testuser');
    assert.equal(updated.account.idLast4, '1234');
    assert.equal(updated.engine.intervalMs, 1000); // 最小 1000
    assert.equal(updated.engine.burstIntervalMs, 10000); // 最大 10000
    assert.equal(updated.engine.bfree, 'Y');

    const reloaded = await storage.loadConfig();
    assert.equal(reloaded.account.username, 'testuser');
    assert.equal(reloaded.engine.intervalMs, 1000);
    assert.equal(reloaded.engine.bfree, 'Y');

    // 實際寫入磁碟的內容必須是合法且可讀的 JSON
    const raw = await readFile(storage.configFile, 'utf8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.account.username, 'testuser');
    assert.equal(parsed.engine.intervalMs, 1000);
  });

  test('並行 saveConfig 必須依呼叫順序串列化，最後一筆勝出', async () => {
    const order = [];

    const first = storage
      .saveConfig({ account: { username: 'first' } })
      .then(() => order.push('first'));
    const second = storage
      .saveConfig({ account: { username: 'second' } })
      .then(() => order.push('second'));

    await Promise.all([first, second]);

    assert.deepEqual(order, ['first', 'second']);
    const conf = await storage.loadConfig();
    assert.equal(conf.account.username, 'second');
  });

  test('多筆並行設定寫入不得遺失任何欄位', async () => {
    const patches = Array.from({ length: 10 }, (_, index) => ({
      notify: { [`key${index}`]: index }
    }));

    await Promise.all(patches.map((patch) => storage.saveConfig(patch)));

    const conf = await storage.loadConfig();
    for (let index = 0; index < 10; index += 1) {
      assert.equal(conf.notify[`key${index}`], index);
    }
  });

  test('saveConfig 失敗後佇列必須能自行復原', async () => {
    const blockedDir = path.join(testDir, 'blocked');
    // 以檔案佔用預期的資料夾路徑，迫使 mkdir 失敗
    await writeFile(blockedDir, 'not a directory', 'utf8');
    const blockedStorage = createStorage({ dataDir: blockedDir });

    await assert.rejects(() => blockedStorage.saveConfig({ engine: { intervalMs: 2000 } }));

    await rm(blockedDir, { force: true });
    const recovered = await blockedStorage.saveConfig({ engine: { intervalMs: 2200 } });
    assert.equal(recovered.engine.intervalMs, 2200);
    assert.equal((await blockedStorage.loadConfig()).engine.intervalMs, 2200);
  });

  test('saveState 失敗後佇列必須能自行復原', async () => {
    const blockedDir = path.join(testDir, 'blocked-state');
    await writeFile(blockedDir, 'not a directory', 'utf8');
    const blockedStorage = createStorage({ dataDir: blockedDir });

    await assert.rejects(() => blockedStorage.saveState({ targets: [{ eid01: 'FAIL' }] }));

    await rm(blockedDir, { force: true });
    const recovered = await blockedStorage.saveState({ targets: [{ eid01: 'RECOVERED' }] });
    assert.equal(recovered.targets[0].eid01, 'RECOVERED');
    assert.equal((await blockedStorage.loadState()).targets[0].eid01, 'RECOVERED');
  });

  test('saveState 與 loadState 寫入與回讀', async () => {
    const targetObj = {
      eid01: '12345',
      reseid: 'RES001',
      rescnm: '資訊科技專題',
      status: 'waiting',
      literacies: ['創新力']
    };

    await storage.saveState({ targets: [targetObj] });
    const loaded = await storage.loadState();
    assert.equal(loaded.targets.length, 1);
    assert.equal(loaded.targets[0].eid01, '12345');
    assert.equal(loaded.targets[0].rescnm, '資訊科技專題');
    assert.deepEqual(loaded.targets[0].literacies, ['創新力']);
  });

  test('並行 saveState 必須依呼叫順序串列化，不得競爭損壞', async () => {
    const order = [];
    const promises = [];
    for (let index = 0; index < 10; index += 1) {
      promises.push(
        storage
          .saveState({ targets: [{ eid01: `item_${index}`, status: 'waiting' }] })
          .then(() => order.push(index))
      );
    }
    await Promise.all(promises);

    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const finalState = await storage.loadState();
    assert.ok(Array.isArray(finalState.targets));
    assert.equal(finalState.targets.length, 1);
    assert.equal(finalState.targets[0].eid01, 'item_9');
  });

  test('設定與狀態使用獨立佇列，可交錯寫入互不影響', async () => {
    const writes = [];
    for (let index = 0; index < 5; index += 1) {
      writes.push(storage.saveConfig({ engine: { intervalMs: 1000 + index * 100 } }));
      writes.push(storage.saveState({ targets: [{ eid01: `T${index}` }] }));
    }
    await Promise.all(writes);

    const conf = await storage.loadConfig();
    assert.equal(conf.engine.intervalMs, 1400);
    const st = await storage.loadState();
    assert.equal(st.targets[0].eid01, 'T4');
  });

  test('saveState 非物件輸入應正規化為空目標結構', async () => {
    await storage.saveState('INVALID');
    const st = await storage.loadState();
    assert.deepEqual(st.targets, []);

    await storage.saveState(null);
    assert.deepEqual((await storage.loadState()).targets, []);
  });

  test('清除密碼時必須保留學號與身分證末四碼', async () => {
    await storage.saveConfig({
      account: { username: 'student01', password: 'secret-pass', idLast4: '5678' }
    });

    let conf = await storage.loadConfig();
    assert.equal(conf.account.password, 'secret-pass');

    await storage.saveConfig({ account: { password: '' } });
    conf = await storage.loadConfig();
    assert.equal(conf.account.password, '');
    assert.equal(conf.account.username, 'student01');
    assert.equal(conf.account.idLast4, '5678');
  });

  test('讀取時應對越界、負值與錯誤型別進行正規化', async () => {
    await writeFile(
      storage.configFile,
      JSON.stringify({
        engine: {
          intervalMs: 1,
          burstIntervalMs: 999999,
          minRequestGapMs: 1,
          retryGapMs: 1,
          burstLeadMs: -5,
          postOpenBurstMs: 1,
          bfree: 'y',
          stopWhenAllDone: 'yes'
        },
        ai: { maxTargets: 99 },
        graduation: {
          history: { health: -3, care: '4', innovation: null, excellence: 2, total: -1 }
        }
      }),
      'utf8'
    );

    const conf = await storage.loadConfig();

    assert.equal(conf.engine.intervalMs, 1000);
    assert.equal(conf.engine.burstIntervalMs, 10000);
    assert.equal(conf.engine.minRequestGapMs, 300);
    assert.equal(conf.engine.retryGapMs, 1000);
    assert.equal(conf.engine.burstLeadMs, 0);
    assert.equal(conf.engine.postOpenBurstMs, 2000);
    assert.equal(conf.engine.bfree, 'Y');
    assert.equal(conf.engine.stopWhenAllDone, true);
    assert.equal(conf.ai.maxTargets, 10);
    assert.equal(conf.graduation.history.health, 0);
    assert.equal(conf.graduation.history.care, 4);
    assert.equal(conf.graduation.history.innovation, 0);
    assert.equal(conf.graduation.history.excellence, 2);
    assert.equal(conf.graduation.history.total, 0);
  });

  test('部分設定檔應與預設值深度合併，不得遺失其他區塊', async () => {
    await writeFile(
      storage.configFile,
      JSON.stringify({ notify: { sound: false } }),
      'utf8'
    );

    const conf = await storage.loadConfig();
    assert.equal(conf.notify.sound, false);
    assert.equal(conf.notify.desktop, DEFAULT_CONFIG.notify.desktop);
    assert.equal(conf.engine.intervalMs, DEFAULT_CONFIG.engine.intervalMs);
    assert.equal(conf.ai.model, DEFAULT_CONFIG.ai.model);
  });

  test('損毀的 JSON 檔案應自動優雅恢復為預設結構', async () => {
    // 刻意寫入損毀之 JSON 內容
    await writeFile(storage.configFile, '{ "broken": json ... ', 'utf8');
    const recoveredConfig = await storage.loadConfig();
    assert.equal(recoveredConfig.engine.intervalMs, DEFAULT_CONFIG.engine.intervalMs);

    await writeFile(storage.stateFile, 'INVALID DATA', 'utf8');
    const recoveredState = await storage.loadState();
    assert.deepEqual(recoveredState.targets, []);
  });
});
