import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Engine, parseOpenAt, resolveCancelId } from '../src/engine.mjs';

const STUDENT_SESSION = {
  token: 'token-1',
  emp_id: '11000001',
  emp_nm: '測試生',
  emp_rl: 'Student',
  idLast4: '1234',
  username: '11000001',
  password: 'secret'
};

/**
 * 建立可記錄呼叫次數與參數的校方 API 替身。
 * 所有方法皆回傳 Promise，與真實 asia.mjs 介面一致。
 */
function createMockApi(overrides = {}) {
  const calls = {
    verifyIdentity: [],
    listLectures: [],
    registerLecture: [],
    cancelLecture: [],
    listRegistered: [],
    login: []
  };

  return {
    calls,
    async verifyIdentity(token, params) {
      calls.verifyIdentity.push({ token, params });
      if (overrides.verifyIdentity) return overrides.verifyIdentity(token, params);
      return { chi_name: '測試生', dept_name_s: '資工系', email: 'test@asia.edu.tw' };
    },
    async listLectures(token) {
      calls.listLectures.push(token);
      if (overrides.listLectures) return overrides.listLectures(token);
      return [];
    },
    async registerLecture(token, params) {
      calls.registerLecture.push({ token, params });
      if (overrides.registerLecture) return overrides.registerLecture(token, params);
      return { ok: true, message: '報名成功' };
    },
    async cancelLecture(token, cancelEid) {
      calls.cancelLecture.push({ token, cancelEid });
      if (overrides.cancelLecture) return overrides.cancelLecture(token, cancelEid);
      return { ok: true, message: '已成功取消報名' };
    },
    async listRegistered(token) {
      calls.listRegistered.push(token);
      if (overrides.listRegistered) return overrides.listRegistered(token);
      return [];
    },
    async login(username, password) {
      calls.login.push({ username, password });
      if (overrides.login) return overrides.login(username, password);
      return { token: 'new-token', emp_id: username, emp_nm: '自動登入者', emp_rl: 'Student' };
    }
  };
}

/**
 * 建立引擎與替身 API；預設已登入，傳入 session: null 可測試未登入情境。
 */
function createEngine({ overrides = {}, settings = {}, targets = [], session = STUDENT_SESSION } = {}) {
  const api = createMockApi(overrides);
  const engine = new Engine({ api, settings, targets });
  if (session) engine.setSession(session);
  return { engine, api };
}

/* ------------------------------ 設定與工具函式 ------------------------------ */

describe('engine.mjs 設定正規化與 parseOpenAt', () => {
  test('parseOpenAt 時間字串解析', () => {
    assert.equal(parseOpenAt(''), 0);
    assert.equal(parseOpenAt('invalid'), 0);
    assert.equal(parseOpenAt(null), 0);
    const ts = parseOpenAt('2026/10/25-2026/10/30');
    assert.ok(ts > 0);
    const date = new Date(ts);
    assert.equal(date.getFullYear(), 2026);
    assert.equal(date.getMonth() + 1, 10);
    assert.equal(date.getDate(), 25);
    assert.equal(date.getHours(), 0);
  });

  test('normalizeSettings 套用預設值', () => {
    const engine = new Engine();
    assert.equal(engine.settings.intervalMs, 2500);
    assert.equal(engine.settings.burstIntervalMs, 800);
    assert.equal(engine.settings.minRequestGapMs, 600);
    assert.equal(engine.settings.retryGapMs, 5000);
    assert.equal(engine.settings.postOpenBurstMs, 20_000);
    assert.equal(engine.settings.burstLeadMs, 120_000);
    assert.equal(engine.settings.bfree, 'N');
    assert.equal(engine.settings.stopWhenAllDone, false);
  });

  test('normalizeSettings 夾限數值下限', () => {
    const engine = new Engine({
      settings: {
        intervalMs: 100,
        burstIntervalMs: 100,
        minRequestGapMs: 100,
        retryGapMs: 1,
        postOpenBurstMs: 1,
        burstLeadMs: -10
      }
    });
    assert.equal(engine.settings.intervalMs, 1000);
    assert.equal(engine.settings.burstIntervalMs, 300);
    assert.equal(engine.settings.minRequestGapMs, 300);
    assert.equal(engine.settings.retryGapMs, 1000);
    assert.equal(engine.settings.postOpenBurstMs, 2000);
    assert.equal(engine.settings.burstLeadMs, 0);
  });

  test('normalizeSettings 夾限數值上限與非法數值', () => {
    const engine = new Engine({
      settings: {
        intervalMs: 999_999,
        burstIntervalMs: 999_999,
        minRequestGapMs: 999_999,
        retryGapMs: 999_999,
        postOpenBurstMs: 999_999,
        burstLeadMs: 999_999
      }
    });
    assert.equal(engine.settings.intervalMs, 30_000);
    assert.equal(engine.settings.burstIntervalMs, 10_000);
    assert.equal(engine.settings.minRequestGapMs, 5000);
    assert.equal(engine.settings.retryGapMs, 60_000);
    assert.equal(engine.settings.postOpenBurstMs, 120_000);
    assert.equal(engine.settings.burstLeadMs, 900_000);

    const invalid = new Engine({ settings: { intervalMs: 'abc', burstIntervalMs: 'abc' } });
    assert.equal(invalid.settings.intervalMs, 2500);
    assert.equal(invalid.settings.burstIntervalMs, 800);
  });

  test('normalizeSettings 正規化 bfree 與 stopWhenAllDone', () => {
    assert.equal(new Engine({ settings: { bfree: 'y' } }).settings.bfree, 'Y');
    assert.equal(new Engine({ settings: { bfree: 'N' } }).settings.bfree, 'N');
    assert.equal(new Engine({ settings: { bfree: '不確定' } }).settings.bfree, 'N');
    assert.equal(new Engine({ settings: { stopWhenAllDone: 1 } }).settings.stopWhenAllDone, true);
  });

  test('normalizeTarget 正規化未知狀態與素養旗標', () => {
    const engine = new Engine({
      targets: [
        { eid01: 'T1', status: 'bogus' },
        { eid01: 'T2', status: 'closed', chk5_flg: 'Y', chk7_flg: true },
        { eid01: 'T3', status: 'registered', chk4: 'Y' }
      ]
    });
    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.targets[1].status, 'closed');
    assert.deepEqual(engine.targets[1].literacies, ['關懷力', '卓越力']);
    assert.equal(engine.targets[2].status, 'registered');
    assert.ok(engine.targets[2].literacies.includes('健康力'));
    assert.equal(engine.targets[0].openAt, 0);
  });
});

/* --------------------------------- 生命週期 --------------------------------- */

describe('engine.mjs 生命週期與身分驗證', () => {
  test('setSession 登入與登出切換，登出時停止監控', () => {
    const { engine } = createEngine({ session: null });
    assert.equal(engine.sessionView().loggedIn, false);

    engine.setSession(STUDENT_SESSION);
    assert.equal(engine.sessionView().loggedIn, true);
    assert.equal(engine.sessionView().emp_id, '11000001');
    assert.equal(engine.sessionView().emp_nm, '測試生');
    assert.equal(engine.sessionView().idLast4Set, true);
    assert.ok(engine.logs.some((entry) => entry.message.includes('已登入')));

    engine.running = true;
    engine.setSession(null);
    assert.equal(engine.running, false);
    assert.equal(engine.session, null);
    assert.ok(engine.logs.some((entry) => entry.message === '停止監控：已登出'));
  });

  test('setSession 會重置身分驗證快取', async () => {
    const { engine } = createEngine();
    await engine.ensureIdentity();
    assert.ok(engine.stdInfo);
    engine.setSession(STUDENT_SESSION);
    assert.equal(engine.stdInfo, null);
  });

  test('ensureIdentity 快取驗證結果並依角色送出 p_type', async () => {
    const { engine, api } = createEngine();
    const first = await engine.ensureIdentity();
    const second = await engine.ensureIdentity();
    assert.equal(first, second);
    assert.equal(api.calls.verifyIdentity.length, 1);
    assert.deepEqual(api.calls.verifyIdentity[0].params, {
      p_no: '11000001',
      p_id: '1234',
      p_type: 'S'
    });
    assert.ok(engine.logs.some((entry) => entry.message.includes('身分驗證成功')));

    const { engine: teacher, api: teacherApi } = createEngine({
      session: { ...STUDENT_SESSION, emp_rl: 'Teacher' }
    });
    await teacher.ensureIdentity();
    assert.equal(teacherApi.calls.verifyIdentity[0].params.p_type, 'T');
  });

  test('ensureIdentity 缺少登入或末四碼時拒絕', async () => {
    const { engine } = createEngine({ session: null });
    await assert.rejects(() => engine.ensureIdentity(), /請先登入/);

    const { engine: noId } = createEngine();
    noId.session.idLast4 = '12';
    await assert.rejects(() => noId.ensureIdentity(), /身分證字號末四碼/);
  });

  test('start 需要登入與至少一個未完成目標', async () => {
    const { engine } = createEngine({ session: null });
    await assert.rejects(() => engine.start(), /請先登入再開始/);

    const { engine: noTargets } = createEngine();
    await assert.rejects(() => noTargets.start(), /請先加入至少一個目標講座/);

    const { engine: done } = createEngine({ targets: [{ eid01: 'DONE', status: 'registered' }] });
    await assert.rejects(() => done.start(), /請先加入至少一個目標講座/);
  });

  test('start 完成身分驗證後啟動監控並記錄開始時間', async () => {
    const { engine, api } = createEngine({ targets: [{ eid01: 'T1', rescnm: '啟動測試' }] });
    await engine.start();
    try {
      assert.equal(engine.running, true);
      assert.ok(engine.stats.startedAt > 0);
      assert.equal(engine.stats.lastError, '');
      assert.equal(engine._errorStreak, 0);
      assert.equal(api.calls.verifyIdentity.length, 1);
      assert.ok(engine.logs.some((entry) => entry.message.includes('開始監控 1 場講座')));
    } finally {
      engine.stop();
    }
  });

  test('start 在身分驗證失敗時不進入執行狀態', async () => {
    const { engine } = createEngine({ targets: [{ eid01: 'T1' }] });
    engine.session.idLast4 = '';
    await assert.rejects(() => engine.start(), /身分證字號末四碼/);
    assert.equal(engine.running, false);
    assert.equal(engine.stats.startedAt, 0);
  });

  test('start 重複呼叫不重複記錄', async () => {
    const { engine } = createEngine({ targets: [{ eid01: 'T1' }] });
    engine.running = true;
    const before = engine.logs.length;
    await engine.start();
    assert.equal(engine.logs.length, before);
    engine.stop();
  });

  test('stop 清除計時器、重設開始時間並記錄原因', () => {
    const { engine } = createEngine({ targets: [{ eid01: 'T1' }] });
    engine.running = true;
    engine.stats.startedAt = Date.now();
    engine.scheduleTick(60_000);
    assert.ok(engine.timer);
    engine.stop('測試原因');
    assert.equal(engine.running, false);
    assert.equal(engine.timer, null);
    assert.equal(engine.stats.startedAt, 0);
    assert.ok(engine.logs.some((entry) => entry.message === '停止監控：測試原因'));
  });

  test('stop 於未執行狀態下不重複記錄', () => {
    const { engine } = createEngine();
    const before = engine.logs.length;
    engine.stop();
    assert.equal(engine.logs.length, before);
  });

  test('scheduleTick 未執行時不建立計時器，執行時可替換既有計時器', () => {
    const { engine } = createEngine();
    engine.scheduleTick(10);
    assert.equal(engine.timer, null);

    engine.running = true;
    engine.scheduleTick(60_000);
    const first = engine.timer;
    assert.ok(first);
    engine.scheduleTick(60_000);
    assert.ok(engine.timer);
    assert.notEqual(engine.timer, first);
    engine.stop();
  });

  test('scheduleTick 到期後執行一輪 tick 並自動安排下一輪', async () => {
    const rows = [{ eid01: 'SCHED', rescnm: '排程講座', canapp: 'N1', cnt_10: 0 }];
    const { engine, api } = createEngine({
      overrides: { listLectures: async () => rows },
      settings: { intervalMs: 1000, minRequestGapMs: 300 },
      targets: [{ eid01: 'SCHED' }]
    });
    engine.running = true;
    engine.scheduleTick(0);

    // 等待排程器實際觸發，最多容忍 2 秒，避免測試因慢速主機偽陽性失敗。
    const deadline = Date.now() + 2000;
    while (engine.stats.ticks < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    engine.stop();

    assert.equal(api.calls.listLectures.length, 1);
    assert.equal(engine.stats.ticks, 1);
    assert.equal(engine._ticking, false);
    assert.equal(engine.timer, null);
  });
});

/* ------------------------------ 輪詢與狀態機 ------------------------------ */

describe('engine.mjs 輪詢、狀態機與節流', () => {
  test('tick 未執行或已在輪詢時直接返回', async () => {
    const { engine, api } = createEngine({ targets: [{ eid01: 'T1' }] });
    await engine.tick();
    assert.equal(api.calls.listLectures.length, 0);

    engine.running = true;
    engine._ticking = true;
    await engine.tick();
    assert.equal(api.calls.listLectures.length, 0);
    assert.equal(engine.stats.ticks, 0);
    engine.running = false;
    engine._ticking = false;
  });

  test('tick 更新統計並依 canapp 收斂目標狀態', async () => {
    const rows = [
      { eid01: 'REG', rescnm: '已報名', canapp: 'Y', cnt_10: 1 },
      { eid01: 'CLOSED', rescnm: '已截止', canapp: 'N2', cnt_10: 0 },
      { eid01: 'ONSITE', rescnm: '現場', canapp: 'C', cnt_10: 0 },
      { eid01: 'FORM', rescnm: '表單', canapp: 'D', cnt_10: 0 }
    ];
    const { engine } = createEngine({
      overrides: { listLectures: async () => rows },
      targets: rows.map((row) => ({ eid01: row.eid01, rescnm: row.rescnm }))
    });

    engine.running = true;
    await engine.tick();
    engine.stop();

    assert.equal(engine.stats.ticks, 1);
    assert.ok(engine.stats.lastSyncAt > 0);
    assert.deepEqual(engine.targets.map((target) => target.status), [
      'registered',
      'closed',
      'manual',
      'manual'
    ]);
    assert.equal(engine.stats.registrations, 1);
    assert.equal(engine.activeTargets().length, 0);
    assert.ok(engine.logs.some((entry) => entry.message.includes('系統顯示已完成報名')));
  });

  test('tick 重複輪詢已報名目標不重複累加報名數', async () => {
    const rows = [{ eid01: 'REG', rescnm: '重複', canapp: 'Y', cnt_10: 1 }];
    const { engine } = createEngine({
      overrides: { listLectures: async () => rows },
      targets: [{ eid01: 'REG', rescnm: '重複' }]
    });

    engine.running = true;
    await engine.tick();
    engine._lastRequestAt = 0;
    await engine.tick();
    engine.stop();

    assert.equal(engine.stats.ticks, 2);
    assert.equal(engine.stats.registrations, 1);
  });

  test('tick 對 Y 且未報名目標送出報名並收斂狀態', async () => {
    const rows = [{ eid01: 'GRAB', reseid: 'R_GRAB', rescnm: '秒殺講座', canapp: 'Y', cnt_10: 0 }];
    const { engine, api } = createEngine({
      overrides: { listLectures: async () => rows },
      targets: [{ eid01: 'GRAB', rescnm: '秒殺講座' }]
    });
    let eventEmitted = false;
    engine.on('registered', (data) => {
      eventEmitted = true;
      assert.equal(data.eid01, 'GRAB');
      assert.equal(data.status, 'registered');
    });

    engine.running = true;
    await engine.tick();
    engine.stop();

    assert.equal(api.calls.registerLecture.length, 1);
    assert.equal(api.calls.registerLecture[0].params.reseid, 'R_GRAB');
    assert.equal(eventEmitted, true);
    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.stats.registrations, 1);
    assert.equal(engine.stats.ticks, 1);
  });

  test('tick 遵守 retryGap，短時間內不重複送出報名', async () => {
    const rows = [{ eid01: 'FAST', reseid: 'R_FAST', rescnm: '秒殺', canapp: 'Y', cnt_10: 0 }];
    const { engine, api } = createEngine({
      overrides: { listLectures: async () => rows },
      settings: { retryGapMs: 1000 },
      targets: [{ eid01: 'FAST', rescnm: '秒殺' }]
    });
    engine._attemptAt.set('FAST', Date.now());

    engine.running = true;
    await engine.tick();
    engine.stop();

    assert.equal(api.calls.registerLecture.length, 0);
    assert.equal(engine.targets[0].status, 'waiting');
  });

  test('tick 對已額滿 F 目標維持等待且不送出報名，釋出後才搶課', async () => {
    let rows = [{ eid01: 'WAITLIST', reseid: 'R_WAIT', rescnm: '額滿待補', canapp: 'F', cnt_10: 0 }];
    const { engine, api } = createEngine({
      overrides: { listLectures: async () => rows },
      settings: { minRequestGapMs: 300, retryGapMs: 1000 },
      targets: [{ eid01: 'WAITLIST', rescnm: '額滿待補' }]
    });

    engine.running = true;
    await engine.tick();

    // 額滿不是終止狀態：不得停手，也不得送出報名。
    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.targets[0].lastCanapp, 'F');
    assert.equal(api.calls.registerLecture.length, 0);
    assert.equal(engine.stats.registrations, 0);

    // 名額釋出轉為可報名後，同一目標立即進入搶課。
    rows = [{ eid01: 'WAITLIST', reseid: 'R_WAIT', rescnm: '額滿待補', canapp: 'Y', cnt_10: 0 }];
    await engine.tick();
    engine.stop();

    assert.equal(api.calls.registerLecture.length, 1);
    assert.equal(api.calls.registerLecture[0].params.reseid, 'R_WAIT');
    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.stats.registrations, 1);
  });

  test('tick 對不存在於清單的目標不做任何事', async () => {
    const { engine } = createEngine({
      overrides: { listLectures: async () => [] },
      targets: [{ eid01: 'GONE', rescnm: '已下架' }]
    });

    engine.running = true;
    await engine.tick();
    engine.stop();

    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.targets[0].lastCanapp, '');
  });

  test('tick 請求失敗時記錄錯誤並啟動退避', async () => {
    const { engine } = createEngine({
      overrides: {
        listLectures: async () => {
          throw new Error('網路中斷');
        }
      },
      settings: { intervalMs: 1000 },
      targets: [{ eid01: 'T1' }]
    });

    engine.running = true;
    await engine.tick();
    engine.stop();

    assert.equal(engine.stats.lastError, '網路中斷');
    assert.equal(engine._errorStreak, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('監控請求失敗')));
  });

  test('tick 遇到 401 時觸發重新登入而非計入錯誤退避', async () => {
    const { engine } = createEngine({
      overrides: {
        listLectures: async () => {
          throw Object.assign(new Error('登入逾時'), { status: 401 });
        }
      },
      targets: [{ eid01: 'T1' }]
    });

    engine.running = true;
    await engine.tick();
    engine.stop();

    assert.equal(engine.session.token, 'new-token');
    assert.equal(engine._errorStreak, 0);
    assert.equal(engine.stats.lastError, '登入逾時');
  });

  test('applyRows 忽略非陣列並保留空清單快取', () => {
    const { engine } = createEngine({ targets: [{ eid01: 'T1' }] });
    engine.applyRows([{ eid01: 'T1', rescnm: '快取', canapp: 'N1' }]);
    assert.equal(engine.lectures.length, 1);

    engine.applyRows(null);
    assert.equal(engine.lectures.length, 1);

    engine.applyRows([]);
    assert.equal(engine.lectures.length, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('保留現存快取')));
  });

  test('applyRows 同步目標欄位與素養標籤', () => {
    const { engine } = createEngine({ targets: [{ eid01: 'T1', rescnm: '同步' }] });
    engine.applyRows([
      {
        eid01: 'T1',
        reseid: 'R1',
        rescnm: '同步',
        canapp: 'N1',
        appnum: '35/50',
        maxstd: 50,
        selnum: 35,
        apptim: '2026/11/01-2026/11/05',
        chk4: 'Y',
        chk5_flg: 'Y'
      }
    ]);

    const target = engine.targets[0];
    assert.equal(target.lastCanapp, 'N1');
    assert.equal(target.appnum, '35/50');
    assert.equal(target.maxstd, 50);
    assert.equal(target.selnum, 35);
    assert.equal(new Date(target.openAt).getDate(), 1);
    assert.equal(target.chk4, 'Y');
    assert.deepEqual(target.literacies, ['健康力', '關懷力']);
  });

  test('applyRows 於 watched 目標轉為可報名時啟動 burst，終止目標則否', () => {
    const { engine } = createEngine({
      settings: { intervalMs: 2500, burstIntervalMs: 800, postOpenBurstMs: 20_000 },
      targets: [{ eid01: 'WATCH' }]
    });
    engine.applyRows([{ eid01: 'WATCH', rescnm: '監控中', canapp: 'N1' }]);
    engine.applyRows([{ eid01: 'WATCH', rescnm: '監控中', canapp: 'Y' }]);
    assert.equal(engine.interval(), 800);
    assert.ok(engine.logs.some((entry) => entry.message.includes('切換高速模式')));

    const { engine: terminal } = createEngine({
      settings: { intervalMs: 2500, burstIntervalMs: 800 },
      targets: [{ eid01: 'DONE', status: 'registered' }]
    });
    terminal.applyRows([{ eid01: 'DONE', rescnm: '已完成', canapp: 'N1' }]);
    terminal.applyRows([{ eid01: 'DONE', rescnm: '已完成', canapp: 'Y' }]);
    assert.equal(terminal.interval(), 2500);
    assert.equal(terminal.logs.some((entry) => entry.message.includes('切換高速模式')), false);
  });

  test('interval 依 burst 到期與開放時刻動態切換', () => {
    const { engine } = createEngine({
      settings: { intervalMs: 2500, burstIntervalMs: 800, burstLeadMs: 120_000 }
    });
    assert.equal(engine.interval(), 2500);

    engine._burstUntil = Date.now() + 5000;
    assert.equal(engine.interval(), 800);
    engine._burstUntil = Date.now() - 1;
    assert.equal(engine.interval(), 2500);

    engine.targets = [{ eid01: 'T', status: 'waiting', openAt: Date.now() + 60_000 }];
    assert.equal(engine.interval(), 800);

    engine.targets[0].openAt = Date.now() + 600_000;
    assert.equal(engine.interval(), 2500);

    engine.targets[0].openAt = Date.now() - 180_001;
    assert.equal(engine.interval(), 2500);

    engine.targets[0].openAt = Date.now() - 60_000;
    assert.equal(engine.interval(), 800);
  });

  test('burst 視窗由 postOpenBurstMs 界定，到期後回歸禮貌間隔', () => {
    const { engine } = createEngine({
      settings: { intervalMs: 2500, burstIntervalMs: 800, postOpenBurstMs: 2000 },
      targets: [{ eid01: 'DECAY' }]
    });

    engine.applyRows([{ eid01: 'DECAY', rescnm: '名額釋出', canapp: 'N1' }]);
    assert.equal(engine.interval(), 2500);

    engine.applyRows([{ eid01: 'DECAY', rescnm: '名額釋出', canapp: 'Y' }]);
    const burstUntil = engine._burstUntil;
    assert.equal(engine.interval(), 800);
    assert.ok(burstUntil > Date.now());
    assert.ok(burstUntil <= Date.now() + 2000, 'burst 視窗長度應等於 postOpenBurstMs');

    // 模擬高速視窗到期，輪詢須自動退回禮貌間隔，不得永久爆速。
    engine._burstUntil = Date.now() - 1;
    assert.equal(engine.interval(), 2500);
  });

  test('interval 連續錯誤採指數退避且上限 30 秒', () => {
    const { engine } = createEngine({ settings: { intervalMs: 1000 } });
    assert.equal(engine.interval(), 1000);
    engine._errorStreak = 1;
    assert.equal(engine.interval(), 2000);
    engine._errorStreak = 2;
    assert.equal(engine.interval(), 4000);
    engine._errorStreak = 3;
    assert.equal(engine.interval(), 8000);
    engine._errorStreak = 4;
    assert.equal(engine.interval(), 16_000);

    const { engine: capped } = createEngine({ settings: { intervalMs: 2500 } });
    capped._errorStreak = 10;
    assert.equal(capped.interval(), 30_000);
  });

  test('paced 維持最小請求間隔並累加請求數', async () => {
    const { engine } = createEngine({ settings: { minRequestGapMs: 300 } });
    const stamps = [];
    const fn = async () => {
      stamps.push(Date.now());
      return 'done';
    };

    assert.equal(await engine.paced(fn), 'done');
    await engine.paced(fn);

    assert.equal(engine.stats.requests, 2);
    assert.equal(stamps.length, 2);
    assert.ok(stamps[1] - stamps[0] >= 250, `實際間隔 ${stamps[1] - stamps[0]} ms 應接近 300 ms`);
  });

  test('paced 預設維持 600ms 最小請求間隔', async () => {
    const { engine } = createEngine();
    assert.equal(engine.settings.minRequestGapMs, 600);

    const stamps = [];
    const fn = async () => {
      stamps.push(Date.now());
      return 'ok';
    };

    await engine.paced(fn);
    await engine.paced(fn);
    await engine.paced(fn);

    const gaps = [stamps[1] - stamps[0], stamps[2] - stamps[1]];
    for (const gap of gaps) {
      assert.ok(gap >= 550, `預設最小間隔 ${gap} ms 應接近 600 ms`);
    }
    assert.equal(engine.stats.requests, 3);
  });
});

/* --------------------------------- 報名路徑 --------------------------------- */

describe('engine.mjs 報名路徑', () => {
  test('tryRegister 成功時收斂為 registered 並傳遞 bfree', async () => {
    const { engine, api } = createEngine({
      settings: { bfree: 'Y' },
      targets: [{ eid01: 'T1', rescnm: '成功' }],
      overrides: { registerLecture: async () => ({ ok: true, message: '報名成功！' }) }
    });

    await engine.tryRegister(engine.targets[0], { reseid: 'R1' });

    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.stats.registrations, 1);
    assert.ok(engine._attemptAt.get('T1') > 0);
    const params = api.calls.registerLecture[0].params;
    assert.equal(params.eid01, 'T1');
    assert.equal(params.reseid, 'R1');
    assert.equal(params.std_info.bfree, 'Y');
  });

  test('tryRegister 回應失敗時保留 waiting 並記錄訊息', async () => {
    const { engine } = createEngine({
      targets: [{ eid01: 'T1', rescnm: '失敗' }],
      overrides: { registerLecture: async () => ({ ok: false, message: '名額已滿' }) }
    });

    await engine.tryRegister(engine.targets[0], { reseid: 'R1' });

    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.targets[0].note, '名額已滿');
    assert.equal(engine.stats.registrations, 0);
    assert.ok(engine.logs.some((entry) => entry.message.includes('報名未成功')));
  });

  test('tryRegister 身分驗證失敗時不送出報名', async () => {
    const { engine, api } = createEngine({ targets: [{ eid01: 'T1', rescnm: '驗證失敗' }] });
    engine.session.idLast4 = '1';

    await engine.tryRegister(engine.targets[0], {});

    assert.equal(api.calls.registerLecture.length, 0);
    assert.equal(engine.targets[0].status, 'waiting');
    assert.match(engine.targets[0].note, /身分證字號末四碼/);
    assert.ok(
      engine.logs.some((entry) => entry.level === 'error' && entry.message.includes('身份驗證失敗'))
    );
  });

  test('tryRegister 一般錯誤記錄 note，401 則觸發重新登入', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'T1', rescnm: '錯誤' }],
      overrides: {
        registerLecture: async () => {
          throw Object.assign(new Error('伺服器錯誤'), { status: 500 });
        }
      }
    });

    await engine.tryRegister(engine.targets[0], {});
    assert.equal(engine.targets[0].note, '伺服器錯誤');
    assert.equal(engine.stats.registrations, 0);
    assert.ok(engine.logs.some((entry) => entry.message.includes('報名失敗')));
    assert.equal(api.calls.login.length, 0);

    const { engine: unauthorized, api: unauthorizedApi } = createEngine({
      targets: [{ eid01: 'T2', rescnm: '逾期' }],
      overrides: {
        registerLecture: async () => {
          throw Object.assign(new Error('登入逾時'), { status: 401 });
        }
      }
    });

    await unauthorized.tryRegister(unauthorized.targets[0], {});
    assert.equal(unauthorizedApi.calls.login.length, 1);
    assert.equal(unauthorized.session.token, 'new-token');
    assert.equal(unauthorized.stats.registrations, 0);
  });

  test('manualRegister 需要登入與有效識別碼', async () => {
    const { engine } = createEngine({ session: null });
    await assert.rejects(() => engine.manualRegister('X'), /請先登入/);

    const { engine: loggedIn } = createEngine();
    await assert.rejects(() => loggedIn.manualRegister('   '), /請提供講座識別碼或課程代號/);
  });

  test('manualRegister 可命中快取並以 reseid 查找', async () => {
    const { engine, api } = createEngine({ overrides: { listLectures: async () => [] } });
    engine.lectures = [{ eid01: 'CACHE1', reseid: 'R_CACHE', rescnm: '快取講座', cnt_10: 0 }];

    const message = await engine.manualRegister('R_CACHE');

    assert.equal(message, '報名成功');
    assert.equal(api.calls.registerLecture.length, 1);
    assert.equal(api.calls.registerLecture[0].params.eid01, 'CACHE1');
    assert.equal(api.calls.listLectures.length, 1);
  });

  test('manualRegister 快取未命中時重新抓取清單', async () => {
    const rows = [{ eid01: 'FETCH1', reseid: 'R_FETCH', rescnm: '重抓講座', cnt_10: 0 }];
    const { engine, api } = createEngine({ overrides: { listLectures: async () => rows } });

    const message = await engine.manualRegister('FETCH1');

    assert.equal(message, '報名成功');
    assert.equal(api.calls.listLectures.length, 2);
    assert.equal(api.calls.registerLecture[0].params.reseid, 'R_FETCH');
  });

  test('manualRegister 找不到講座或校方拒絕時拋出錯誤', async () => {
    const { engine } = createEngine({ overrides: { listLectures: async () => [] } });
    await assert.rejects(() => engine.manualRegister('MISSING'), /找不到該講座/);

    const { engine: rejected } = createEngine({
      overrides: {
        listLectures: async () => [{ eid01: 'REJ', reseid: 'R_REJ', rescnm: '拒絕', cnt_10: 0 }],
        registerLecture: async () => ({ ok: false, message: '已額滿' })
      }
    });
    await assert.rejects(() => rejected.manualRegister('REJ'), /已額滿/);
    assert.equal(rejected.stats.registrations, 0);
  });

  test('manualRegister 成功後更新目標、統計與日誌', async () => {
    const rows = [{ eid01: 'TARGET1', reseid: 'R_T', rescnm: '目標講座', cnt_10: 0 }];
    const { engine, api } = createEngine({
      targets: [{ eid01: 'TARGET1', rescnm: '目標講座' }],
      overrides: {
        listLectures: async () => rows,
        registerLecture: async () => ({ ok: true, message: '報名成功' })
      }
    });

    const message = await engine.manualRegister('TARGET1');

    assert.equal(message, '報名成功');
    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.targets[0].note, '報名成功');
    assert.equal(engine.stats.registrations, 1);
    assert.equal(api.calls.verifyIdentity.length, 1);
  });

  test('manualRegister 非目標講座成功亦累加統計', async () => {
    const rows = [{ eid01: 'FREE1', reseid: 'R_FREE', rescnm: '額外講座', cnt_10: 0 }];
    const { engine } = createEngine({ overrides: { listLectures: async () => rows } });

    await engine.manualRegister('FREE1');

    assert.equal(engine.stats.registrations, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('[手動報名成功] 額外講座')));
  });

  test('manualRegister 依序解析 bfree 覆寫與全域設定', async () => {
    const rows = [{ eid01: 'B1', reseid: 'R_B', rescnm: '無障礙', cnt_10: 0 }];
    const { engine, api } = createEngine({
      settings: { bfree: 'Y' },
      overrides: { listLectures: async () => rows }
    });

    await engine.manualRegister('B1', { bfree: 'N' });
    await engine.manualRegister('B1', { bfree: 'X' });

    assert.equal(api.calls.registerLecture[0].params.std_info.bfree, 'N');
    assert.equal(api.calls.registerLecture[1].params.std_info.bfree, 'Y');
  });

  test('manualRegister 成功後刷新失敗不影響結果', async () => {
    let lectureCalls = 0;
    const { engine } = createEngine({
      targets: [{ eid01: 'T9', rescnm: '刷新失敗' }],
      overrides: {
        listLectures: async () => {
          lectureCalls += 1;
          if (lectureCalls === 1) {
            return [{ eid01: 'T9', reseid: 'R9', rescnm: '刷新失敗', cnt_10: 0 }];
          }
          throw new Error('刷新失敗');
        }
      }
    });

    const message = await engine.manualRegister('T9');

    assert.equal(message, '報名成功');
    assert.equal(engine.targets[0].status, 'registered');
  });

  test('manualRegister 身分驗證失敗時向上拋出', async () => {
    const rows = [{ eid01: 'IDFAIL', reseid: 'R_ID', rescnm: '驗證失敗', cnt_10: 0 }];
    const { engine } = createEngine({ overrides: { listLectures: async () => rows } });
    engine.session.idLast4 = '';

    await assert.rejects(() => engine.manualRegister('IDFAIL'), /身分證字號末四碼/);
    assert.equal(engine.stats.registrations, 0);
  });
});

/* ------------------------------ 退選 fail-closed ------------------------------ */

describe('engine.mjs 退選加密代碼解析與 fail-closed', () => {
  test('resolveCancelId 依固定優先序挑選加密代碼', () => {
    assert.equal(resolveCancelId({ id: 'IDRAW=', options: { eid: 'IDOPT=' } }), 'IDOPT=');
    assert.equal(resolveCancelId({ id: 'IDRAW=' }), 'IDRAW=');
    assert.equal(
      resolveCancelId({ match: { eid: 'IDMATCH=' }, options: { eid: 'IDOPT=' } }),
      'IDMATCH='
    );
    assert.equal(resolveCancelId({ match: { reseid: 'IDMATCHRESEID=' } }), 'IDMATCHRESEID=');
    assert.equal(resolveCancelId({ target: { eid: 'IDTARGET=' } }), 'IDTARGET=');
    assert.equal(resolveCancelId({ options: { reseid: 'IDOPTRESEID=' } }), 'IDOPTRESEID=');
    assert.equal(resolveCancelId({ lec: { eid: 'IDLEC=' } }), 'IDLEC=');
    assert.equal(resolveCancelId({ lec: { reseid: 'IDLECRESEID=' } }), 'IDLECRESEID=');
  });

  test('resolveCancelId 去除空白並拒絕非加密字串', () => {
    assert.equal(resolveCancelId({ id: '  IDABC+/=  ' }), 'IDABC+/=');
    assert.equal(resolveCancelId({ id: 'ID' }), '');
    assert.equal(resolveCancelId({ id: 'EID01' }), '');
    assert.equal(resolveCancelId({ id: 'id123' }), '');
    assert.equal(resolveCancelId({ id: 123 }), '');
    assert.equal(resolveCancelId({ id: 'ID 123' }), '');
    assert.equal(resolveCancelId(), '');
    assert.equal(resolveCancelId({ options: null }), '');
  });

  test('resolveCancelId 略過非加密候選並繼續往下比對', () => {
    assert.equal(
      resolveCancelId({ match: { eid: 'PLAIN_EID' }, options: { eid: 'IDNEXT=' } }),
      'IDNEXT='
    );
    assert.equal(
      resolveCancelId({ match: { eid: 'PLAIN_EID', reseid: 'PLAIN_RESEID' }, target: { eid: 'IDTARGET=' } }),
      'IDTARGET='
    );
    assert.equal(
      resolveCancelId({ match: { eid: ' IDTRIM= ' } }),
      'IDTRIM='
    );
    assert.equal(
      resolveCancelId({ id: '', options: { eid: null }, lec: { reseid: 'IDLECTAIL=' } }),
      'IDLECTAIL='
    );
  });

  test('cancelTarget 未登入時拒絕', async () => {
    const { engine } = createEngine({ session: null });
    await assert.rejects(() => engine.cancelTarget('X'), /請先登入/);
  });

  test('cancelTarget 對不存在識別碼一律 fail-closed', async () => {
    const { engine, api } = createEngine({ overrides: { listRegistered: async () => [] } });

    // 未知識別碼不得被當成「本機已無紀錄」而靜默成功。
    await assert.rejects(() => engine.cancelTarget('NOT_REAL'), /退選失敗/);
    assert.equal(api.calls.cancelLecture.length, 0);
    assert.equal(engine.logs.some((entry) => entry.message.includes('已成功取消報名')), false);
  });

  test('cancelTarget 查無加密代碼時 fail-closed，不呼叫校方也不改本機狀態', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'DEL_FAIL', rescnm: '無法退選', status: 'registered', cnt_10: 1 }],
      overrides: { listRegistered: async () => [] }
    });
    engine.lectures = [{ eid01: 'DEL_FAIL', rescnm: '無法退選', cnt_10: 1 }];
    const beforeLogs = engine.logs.length;

    await assert.rejects(() => engine.cancelTarget('DEL_FAIL'), /退選失敗/);

    assert.equal(api.calls.cancelLecture.length, 0);
    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.lectures[0].cnt_10, 1);
    assert.equal(
      engine.logs.slice(beforeLogs).some((entry) => entry.message.includes('已成功取消報名')),
      false
    );
  });

  test('cancelTarget 命中清冊但無加密代碼時仍 fail-closed', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'PLAIN', rescnm: '無加密碼', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ eid01: 'PLAIN', eid: 'PLAIN_EID', reseid: 'R_PLAIN' }]
      }
    });
    engine.lectures = [{ eid01: 'PLAIN', rescnm: '無加密碼', cnt_10: 1 }];
    const beforeLogs = engine.logs.length;

    await assert.rejects(
      () => engine.cancelTarget('PLAIN'),
      /退選失敗：校方清冊查無此講座之退選加密代碼/
    );

    // 有比對到清冊也不算成功：未取得 ID 開頭加密碼前不得動用校方端點或本機狀態。
    assert.equal(api.calls.cancelLecture.length, 0);
    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.lectures[0].cnt_10, 1);
    assert.equal(
      engine.logs.slice(beforeLogs).some((entry) => entry.message.includes('已成功取消報名')),
      false
    );
  });

  test('cancelTarget 對本機未報名目標亦同樣 fail-closed', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'NOT_REG', rescnm: '未報名' }],
      overrides: { listRegistered: async () => [] }
    });

    await assert.rejects(
      () => engine.cancelTarget('NOT_REG'),
      /退選失敗：校方清冊查無此講座之退選加密代碼/
    );
    assert.equal(api.calls.cancelLecture.length, 0);
    assert.equal(engine.targets[0].status, 'waiting');
  });

  test('cancelTarget 已選清單查詢失敗時於錯誤訊息揭露原因', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'ERR', rescnm: '清單錯誤', status: 'registered' }],
      overrides: {
        listRegistered: async () => {
          throw new Error('連線逾時');
        }
      }
    });

    await assert.rejects(() => engine.cancelTarget('ERR'), /無法連線已選清單（連線逾時）/);
    assert.equal(api.calls.cancelLecture.length, 0);
    assert.equal(engine.targets[0].status, 'registered');
    assert.ok(
      engine.logs.some((entry) => entry.level === 'warn' && entry.message.includes('查詢已報名清單失敗'))
    );
  });

  test('cancelTarget 已選清單回傳非陣列時仍 fail-closed', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'NULL_LIST', rescnm: '清單為空', status: 'registered' }],
      overrides: { listRegistered: async () => null }
    });

    await assert.rejects(() => engine.cancelTarget('NULL_LIST'), /退選失敗：校方清冊查無此講座之退選加密代碼/);

    assert.equal(api.calls.cancelLecture.length, 0);
    assert.equal(engine.targets[0].status, 'registered');
  });

  test('cancelTarget 容錯 null 或非物件 options', async () => {
    const { engine, api } = createEngine({
      overrides: { listRegistered: async () => [], listLectures: async () => [] }
    });

    await assert.rejects(() => engine.cancelTarget('ANY', null), /退選失敗/);
    await assert.rejects(() => engine.cancelTarget('ANY', 'IDNOTOPTION'), /退選失敗/);

    assert.equal(api.calls.cancelLecture.length, 0);
  });

  test('cancelTarget 以已選清單加密代碼成功退選並同步本機狀態', async () => {
    const { engine } = createEngine({
      targets: [{ eid01: 'DEL_OK', rescnm: '退選成功', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ eid01: 'DEL_OK', eid: 'IDMATCH=', rescnm: '退選成功' }],
        cancelLecture: async () => ({ ok: true, message: '已成功取消報名' }),
        listLectures: async () => [
          { eid01: 'DEL_OK', rescnm: '退選成功', canapp: 'Y', cnt_10: 0 }
        ]
      }
    });
    engine.lectures = [{ eid01: 'DEL_OK', rescnm: '退選成功', canapp: 'Y', cnt_10: 1 }];
    let changes = 0;
    engine.onChange = () => {
      changes += 1;
    };

    const title = await engine.cancelTarget('DEL_OK');

    assert.equal(title, '退選成功');
    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.targets[0].note, '已退選');
    assert.equal(engine.targets[0].doneAt, 0);
    assert.equal(changes, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('已成功取消報名：退選成功')));
  });

  test('cancelTarget 成功後即使刷新清單失敗仍完成本機同步', async () => {
    const { engine } = createEngine({
      targets: [{ eid01: 'DEL_R', rescnm: '刷新失敗', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ eid01: 'DEL_R', reseid: 'IDREFRESH=', rescnm: '刷新失敗' }],
        listLectures: async () => {
          throw new Error('刷新失敗');
        }
      }
    });
    engine.lectures = [{ eid01: 'DEL_R', rescnm: '刷新失敗', cnt_10: 1 }];

    await engine.cancelTarget('DEL_R');

    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.lectures[0].cnt_10, 0);
  });

  test('cancelTarget 可從呼叫端指定或原始 id 取得加密代碼', async () => {
    const { engine, api } = createEngine({
      overrides: { listRegistered: async () => [], listLectures: async () => [] }
    });

    await engine.cancelTarget('COURSE1', { eid: 'IDOPT=' });
    await engine.cancelTarget('IDDIRECT');

    assert.deepEqual(
      api.calls.cancelLecture.map((call) => call.cancelEid),
      ['IDOPT=', 'IDDIRECT']
    );
  });

  test('cancelTarget 以 options.eid01 比對已選清單後仍使用加密代碼', async () => {
    const { engine, api } = createEngine({
      overrides: {
        listRegistered: async () => [
          { eid01: 'MATCH_BY_EID01', eid: 'IDEID01=', rescnm: '以代碼比對' }
        ],
        listLectures: async () => []
      }
    });

    const title = await engine.cancelTarget('COURSE_X', { eid01: 'MATCH_BY_EID01' });

    assert.equal(title, '以代碼比對');
    assert.equal(api.calls.cancelLecture[0].cancelEid, 'IDEID01=');
  });

  test('cancelTarget 以目標 reseid 比對已選清單', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'T_RES', reseid: 'R_TARGET', rescnm: '目標比對', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ reseid: 'R_TARGET', eid: 'IDTARGET=', rescnm: '目標比對' }],
        listLectures: async () => []
      }
    });

    await engine.cancelTarget('R_TARGET');

    assert.equal(api.calls.cancelLecture[0].cancelEid, 'IDTARGET=');
  });

  test('cancelTarget 標題回退至目標名稱', async () => {
    const { engine } = createEngine({
      targets: [{ eid01: 'TITLE', rescnm: '目標名稱', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ eid01: 'TITLE', eid: 'IDTITLE=' }],
        listLectures: async () => []
      }
    });

    assert.equal(await engine.cancelTarget('TITLE'), '目標名稱');
  });

  test('cancelTarget 可從講座快取加密代碼退選', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'LEC1', rescnm: '講座快取' }],
      overrides: { listRegistered: async () => [], listLectures: async () => [] }
    });
    engine.lectures = [{ eid01: 'LEC1', eid: 'IDLEC=', rescnm: '講座快取', cnt_10: 1 }];

    await engine.cancelTarget('LEC1');

    assert.equal(api.calls.cancelLecture[0].cancelEid, 'IDLEC=');
    assert.equal(engine.targets[0].status, 'waiting');
    assert.equal(engine.lectures[0].cnt_10, 0);
  });

  test('cancelTarget 以講座快取 eid01 比對已選清單', async () => {
    const { engine, api } = createEngine({
      overrides: {
        listRegistered: async () => [{ eid01: 'LEC_ONLY', eid: 'IDLECONLY=' }],
        listLectures: async () => []
      }
    });
    // 以 reseid 命中講座快取，清冊僅有 eid01，須靠講座快取 eid01 完成比對。
    engine.lectures = [{ eid01: 'LEC_ONLY', reseid: 'R_ONLY', rescnm: '僅代碼', cnt_10: 1 }];

    const title = await engine.cancelTarget('R_ONLY');

    assert.equal(title, '僅代碼');
    assert.equal(api.calls.cancelLecture[0].cancelEid, 'IDLECONLY=');
    assert.equal(engine.lectures[0].cnt_10, 0);
  });

  test('cancelTarget 校方拋出錯誤時不修改本機狀態', async () => {
    const { engine, api } = createEngine({
      targets: [{ eid01: 'DEL_X', rescnm: '校方失敗', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ eid01: 'DEL_X', eid: 'IDX=', rescnm: '校方失敗' }],
        cancelLecture: async () => {
          throw Object.assign(new Error('超過退選時間'), { status: 400 });
        }
      }
    });
    engine.lectures = [{ eid01: 'DEL_X', rescnm: '校方失敗', cnt_10: 1 }];

    await assert.rejects(() => engine.cancelTarget('DEL_X'), /超過退選時間/);

    assert.equal(engine.targets[0].status, 'registered');
    assert.equal(engine.lectures[0].cnt_10, 1);
    assert.equal(engine.logs.some((entry) => entry.message.includes('已成功取消報名')), false);
    assert.equal(api.calls.cancelLecture.length, 1);
  });

  test('cancelTarget 校方回應 ok:false 時同樣 fail-closed', async () => {
    const { engine } = createEngine({
      targets: [{ eid01: 'DEL_FALSE', rescnm: '回應失敗', status: 'registered' }],
      overrides: {
        listRegistered: async () => [{ eid01: 'DEL_FALSE', eid: 'IDFALSE=', rescnm: '回應失敗' }],
        cancelLecture: async () => ({ ok: false, message: '未退選' })
      }
    });

    await assert.rejects(() => engine.cancelTarget('DEL_FALSE'), /退選失敗：校方未確認退選成功/);
    assert.equal(engine.targets[0].status, 'registered');
  });
});

/* ------------------------------ finish 統計與事件 ------------------------------ */

describe('engine.mjs finish 統計與事件', () => {
  test('finish 重複回報 registered 只累加一次統計與事件', () => {
    const { engine } = createEngine({ targets: [{ eid01: 'F1', rescnm: '重複完成' }] });
    let changes = 0;
    let events = 0;
    engine.onChange = () => {
      changes += 1;
    };
    engine.on('registered', () => {
      events += 1;
    });

    engine.finish(engine.targets[0], 'registered', '第一次');
    engine.finish(engine.targets[0], 'registered', '第二次');

    assert.equal(engine.stats.registrations, 1);
    assert.equal(changes, 1);
    assert.equal(events, 1);
    assert.equal(engine.targets[0].note, '第二次');
    assert.equal(
      engine.logs.filter((entry) => entry.message.includes('[報名成功]')).length,
      1
    );
  });

  test('finish 依狀態輸出對應等級日誌', () => {
    const { engine } = createEngine({ session: null });
    engine.finish({ eid01: 'C', rescnm: '截止場', status: 'waiting' }, 'closed', '已截止');
    assert.equal(engine.logs.at(-1).level, 'warn');

    engine.finish({ eid01: 'M', rescnm: '現場場', status: 'waiting' }, 'manual', '需人工');
    assert.equal(engine.logs.at(-1).level, 'info');

    engine.finish({ eid01: 'E', rescnm: '錯誤場', status: 'waiting' }, 'error', '失敗');
    assert.equal(engine.logs.at(-1).level, 'error');
  });

  test('finish 於 stopWhenAllDone 且無其他目標時自動停止', () => {
    const { engine } = createEngine({
      session: null,
      settings: { stopWhenAllDone: true },
      targets: [
        { eid01: 'A', rescnm: '甲' },
        { eid01: 'B', rescnm: '乙' }
      ]
    });
    engine.running = true;

    engine.finish(engine.targets[0], 'registered', '第一場');
    assert.equal(engine.running, true);
    assert.equal(engine.stats.registrations, 1);

    engine.finish(engine.targets[1], 'registered', '第二場');
    assert.equal(engine.running, false);
    assert.equal(engine.stats.registrations, 2);
    assert.ok(engine.logs.some((entry) => entry.message.includes('所有目標已完成')));
  });

  test('finish 在仍有其他目標時不自動停止', () => {
    const { engine } = createEngine({
      session: null,
      settings: { stopWhenAllDone: true },
      targets: [
        { eid01: 'A', rescnm: '甲' },
        { eid01: 'B', rescnm: '乙' }
      ]
    });
    engine.running = true;

    engine.finish(engine.targets[0], 'registered', '第一場');
    assert.equal(engine.running, true);
    engine.stop();
  });
});

/* ------------------------------ 重新登入與錯誤處理 ------------------------------ */

describe('engine.mjs 重新登入與錯誤處理', () => {
  test('relogin 成功後更新憑證與清除驗證快取', async () => {
    const { engine, api } = createEngine();
    await engine.ensureIdentity();
    assert.ok(engine.stdInfo);

    const ok = await engine.relogin();

    assert.equal(ok, true);
    assert.equal(engine.session.token, 'new-token');
    assert.equal(engine.stdInfo, null);
    assert.equal(api.calls.login.length, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('登入憑證已自動更新')));
  });

  test('relogin 缺少帳密或 30 秒內重試時直接返回 false', async () => {
    const { engine, api } = createEngine();
    engine.session.username = '';
    assert.equal(await engine.relogin(), false);

    engine.session.username = 'u';
    engine.session.password = 'p';
    assert.equal(await engine.relogin(), true);
    assert.equal(await engine.relogin(), false);
    assert.equal(api.calls.login.length, 1);
  });

  test('relogin 失敗時記錄錯誤並回傳 false', async () => {
    const { engine } = createEngine({
      overrides: {
        login: async () => {
          throw new Error('帳密錯誤');
        }
      }
    });

    assert.equal(await engine.relogin(), false);
    assert.ok(
      engine.logs.some((entry) => entry.level === 'error' && entry.message.includes('自動重新登入失敗'))
    );
  });

  test('handleError 忽略空值並在 401 時嘗試重新登入', async () => {
    const { engine } = createEngine();

    await engine.handleError(null);
    assert.equal(engine.stats.lastError, '');
    assert.equal(engine._errorStreak, 0);

    await engine.handleError(Object.assign(new Error('登入逾時'), { status: 401 }));
    assert.equal(engine.stats.lastError, '登入逾時');
    assert.equal(engine._errorStreak, 0);
    assert.equal(engine.session.token, 'new-token');
  });

  test('handleError 401 且無法重新登入時停止監控', async () => {
    const { engine } = createEngine();
    engine.running = true;
    engine.session.username = '';

    await engine.handleError(Object.assign(new Error('登入逾時'), { status: 401 }));

    assert.equal(engine.running, false);
    assert.ok(engine.logs.some((entry) => entry.message.includes('登入逾時，請重新登入後再啟動')));
  });

  test('handleError 對相同錯誤去重並每五次重新記錄', async () => {
    const { engine } = createEngine();
    const before = engine.logs.length;
    const err = new Error('伺服器忙碌');

    await engine.handleError(err);
    await engine.handleError(err);
    await engine.handleError(err);
    await engine.handleError(err);
    await engine.handleError(err);

    const logs = engine.logs.slice(before);
    assert.equal(logs.filter((entry) => entry.message.includes('監控請求失敗')).length, 2);
    assert.equal(engine._errorStreak, 5);
    assert.equal(engine.stats.lastError, '伺服器忙碌');

    await engine.handleError(new Error('另一個錯誤'));
    assert.equal(engine.logs.at(-1).message.includes('另一個錯誤'), true);
  });

  test('handleError 對 transient 錯誤使用 warn 等級', async () => {
    const { engine } = createEngine();
    const err = Object.assign(new Error('暫時性錯誤'), { transient: true });

    await engine.handleError(err);

    assert.equal(engine.logs.at(-1).level, 'warn');
  });
});

/* ------------------------------ 目標管理與對外快照 ------------------------------ */

describe('engine.mjs 目標管理與對外快照', () => {
  test('activeTargets 排除所有終止狀態', () => {
    const { engine } = createEngine({
      targets: [
        { eid01: 'A', status: 'waiting' },
        { eid01: 'B', status: 'registered' },
        { eid01: 'C', status: 'closed' },
        { eid01: 'D', status: 'manual' },
        { eid01: 'E', status: 'error' }
      ]
    });

    assert.deepEqual(engine.activeTargets().map((target) => target.eid01), ['A']);
  });

  test('addTargets 尊重上限、去重並補齊預設欄位', () => {
    const { engine } = createEngine({ session: null });
    let changes = 0;
    engine.onChange = () => {
      changes += 1;
    };

    const added = engine.addTargets(
      [
        {
          eid01: 'A1',
          reseid: 'R1',
          rescnm: '講座一',
          canapp: 'Y',
          apptim: '2026/11/01-2026/11/05',
          maxstd: '50',
          selnum: '12',
          chk4_flg: 'Y'
        },
        { eid01: 'A1', reseid: 'R1', rescnm: '重複' },
        { rescnm: '無代碼' },
        { eid01: 'A2', rescnm: '講座二', canapp: 'N1' },
        { eid01: 'A3', rescnm: '講座三' }
      ],
      2
    );

    assert.deepEqual(added, ['A1', 'A2']);
    assert.equal(engine.targets.length, 2);
    assert.equal(engine.targets[0].maxstd, 50);
    assert.equal(engine.targets[0].selnum, 12);
    assert.equal(new Date(engine.targets[0].openAt).getDate(), 1);
    assert.deepEqual(engine.targets[0].literacies, ['健康力']);
    assert.equal(changes, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('已加入目標')));

    const again = engine.addTargets([{ eid01: 'A1' }, { eid01: 'A2' }], 5);
    assert.deepEqual(again, []);
    assert.equal(changes, 1);
    assert.deepEqual(engine.addTargets(null), []);
  });

  test('removeTarget 僅於實際移除時記錄與通知', () => {
    const { engine } = createEngine({ targets: [{ eid01: 'R1' }, { eid01: 'R2' }] });
    let changes = 0;
    engine.onChange = () => {
      changes += 1;
    };

    engine.removeTarget('MISSING');
    assert.equal(engine.targets.length, 2);
    assert.equal(changes, 0);

    engine.removeTarget('R1');
    assert.deepEqual(engine.targets.map((target) => target.eid01), ['R2']);
    assert.equal(changes, 1);
    assert.ok(engine.logs.some((entry) => entry.message.includes('已移除 1 個目標')));
  });

  test('clearFinished 移除終止目標並通知', () => {
    const { engine } = createEngine({
      targets: [
        { eid01: 'WAIT', status: 'waiting' },
        { eid01: 'DONE', status: 'registered' },
        { eid01: 'CLOSED', status: 'closed' },
        { eid01: 'MANUAL', status: 'manual' },
        { eid01: 'ERROR', status: 'error' }
      ]
    });
    let changes = 0;
    engine.onChange = () => {
      changes += 1;
    };

    engine.clearFinished();

    assert.deepEqual(engine.targets.map((target) => target.eid01), ['WAIT']);
    assert.equal(changes, 1);
  });

  test('targetsView 對應所有 canapp 與狀態組合', () => {
    const rows = [
      { eid01: 'Y', canapp: 'Y', cnt_10: 0 },
      { eid01: 'F', canapp: 'F', cnt_10: 0 },
      { eid01: 'N1', canapp: 'N1', cnt_10: 0 },
      { eid01: 'N2', canapp: 'N2', cnt_10: 0 },
      { eid01: 'C', canapp: 'C', cnt_10: 0 },
      { eid01: 'D', canapp: 'D', cnt_10: 0 },
      { eid01: 'COUNT', canapp: 'Y', cnt_10: 1 },
      { eid01: 'UNKNOWN', canapp: '', cnt_10: 0 }
    ];
    const targets = [
      ...rows.map((row) => ({ eid01: row.eid01 })),
      { eid01: 'MISSING', status: 'waiting' },
      { eid01: 'DONE', status: 'registered' },
      { eid01: 'CLOSED', status: 'closed' },
      { eid01: 'MANUAL', status: 'manual' }
    ];
    const { engine } = createEngine({ targets });
    engine.applyRows(rows);

    const view = new Map(engine.targetsView().map((item) => [item.eid01, item]));

    assert.deepEqual([view.get('Y').kind, view.get('Y').statusText], ['ok', '可報名']);
    assert.deepEqual([view.get('F').kind, view.get('F').statusText], ['warn', '已額滿']);
    assert.deepEqual([view.get('N1').kind, view.get('N1').statusText], ['muted', '未開放']);
    assert.deepEqual([view.get('N2').kind, view.get('N2').statusText], ['dead', '已截止']);
    assert.deepEqual([view.get('C').kind, view.get('C').statusText], ['manual', '現場報名']);
    assert.deepEqual([view.get('D').kind, view.get('D').statusText], ['manual', '其他方式']);
    assert.deepEqual([view.get('COUNT').kind, view.get('COUNT').statusText], ['done', '已報名']);
    assert.deepEqual([view.get('UNKNOWN').kind, view.get('UNKNOWN').statusText], ['unknown', '—']);
    assert.deepEqual(
      [view.get('MISSING').kind, view.get('MISSING').statusText],
      ['unknown', '找不到（可能已下架）']
    );
    assert.deepEqual([view.get('DONE').kind, view.get('DONE').statusText], ['done', '已報名']);
    assert.deepEqual([view.get('CLOSED').kind, view.get('CLOSED').statusText], ['dead', '已截止']);
    assert.deepEqual([view.get('MANUAL').kind, view.get('MANUAL').statusText], ['manual', '其他方式']);
    assert.ok(Array.isArray(view.get('Y').literacies));
    assert.equal(view.get('Y').note, '');
    assert.equal(view.get('Y').openAt, 0);
  });

  test('targetsView 帶出清單最新名額與素養欄位', () => {
    const { engine } = createEngine({
      targets: [{ eid01: 'VIEW1', rescnm: '檢視講座', literacies: ['健康力'] }]
    });
    engine.applyRows([
      {
        eid01: 'VIEW1',
        rescnm: '檢視講座',
        canapp: 'Y',
        appnum: '40/60',
        maxstd: 60,
        selnum: 40,
        cnt_10: 0,
        chk4: 'Y',
        chk6: 'Y'
      }
    ]);

    const [view] = engine.targetsView();
    assert.equal(view.appnum, '40/60');
    assert.equal(view.maxstd, 60);
    assert.equal(view.selnum, 40);
    assert.equal(view.canapp, 'Y');
    assert.equal(view.count, 0);
    assert.equal(view.chk4, 'Y');
    assert.equal(view.chk6, 'Y');
    assert.deepEqual(view.literacies, ['健康力', '創新力']);
  });

  test('getState 回傳防寫入副本', () => {
    const { engine } = createEngine({ targets: [{ eid01: 'T1', rescnm: '狀態' }] });
    engine.log('info', '測試');

    const state = engine.getState();

    assert.equal(state.running, false);
    assert.equal(state.stats.ticks, 0);
    assert.notEqual(state.stats, engine.stats);
    assert.notEqual(state.settings, engine.settings);
    assert.equal(state.targets.length, 1);
    assert.equal(state.lectureCount, 0);
    assert.equal(state.logCursor, engine.logSeq);
  });

  test('sessionView 需有 token 才視為已登入', async () => {
    const { engine } = createEngine({ session: null });
    assert.deepEqual(engine.sessionView(), { loggedIn: false });

    engine.setSession({ token: '', emp_id: 'u' });
    assert.deepEqual(engine.sessionView(), { loggedIn: false });

    engine.setSession({ ...STUDENT_SESSION, idLast4: '12' });
    const view = engine.sessionView();
    assert.equal(view.loggedIn, true);
    assert.equal(view.idLast4Set, false);
    assert.equal(view.identityVerified, false);

    engine.session.idLast4 = '1234';
    await engine.ensureIdentity();
    assert.equal(engine.sessionView().identityVerified, true);
  });
});

/* ----------------------------------- 日誌 ----------------------------------- */

describe('engine.mjs 日誌佇列', () => {
  test('log 寫入序號、等級與訊息並限制 400 筆', () => {
    const { engine } = createEngine({ session: null });
    const events = [];
    engine.on('log', (entry) => events.push(entry));

    for (let i = 0; i < 401; i++) engine.log('info', `訊息 ${i}`);

    assert.equal(engine.logSeq, 401);
    assert.equal(engine.logs.length, 400);
    assert.equal(engine.logs[0].id, 2);
    assert.equal(engine.logs.at(-1).id, 401);
    assert.equal(events.length, 401);
    assert.equal(events[0].level, 'info');
  });

  test('logsSince 與 clearLogs 行為正確', () => {
    const { engine } = createEngine({ session: null });
    engine.log('info', '一');
    engine.log('warn', '二');

    assert.equal(engine.logsSince(0).length, 2);
    assert.equal(engine.logsSince(1).length, 1);
    assert.equal(engine.logsSince(2).length, 0);

    let stateEvents = 0;
    engine.on('state', () => {
      stateEvents += 1;
    });
    engine.clearLogs();

    assert.equal(engine.logs.length, 0);
    assert.equal(engine.logsSince(0).length, 0);
    assert.equal(engine.logSeq, 2);
    assert.equal(stateEvents, 1);
  });
});
