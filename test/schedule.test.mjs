import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  Scheduler,
  normalizeEntry,
  describeEntry,
  DAY_LABELS
} from '../src/schedule.mjs';

/* ------------------------------------------------------------------ */
/* 測試輔助                                                             */
/* ------------------------------------------------------------------ */

const MONDAY = new Date(2026, 10, 2, 0, 0, 0, 0); // 2026-11-02 週一
const TUESDAY = new Date(2026, 10, 3, 0, 0, 0, 0); // 2026-11-03

/** 以指定日期為基準產生當天某時某分的時間戳。 */
function at(base, hour, minute = 0, second = 0, ms = 0) {
  const d = new Date(base);
  d.setHours(hour, minute, second, ms);
  return d.getTime();
}

/** 建立可觀測的模擬引擎；預設已登入且有一個進行中目標。 */
function createEngine({ session, activeTargets, onStart, onStop } = {}) {
  const calls = { start: 0, stop: [], activeTargets: 0 };
  const engine = {
    running: false,
    session: session === undefined ? { token: 'test-token' } : session,
    activeTargets() {
      calls.activeTargets += 1;
      if (activeTargets) return activeTargets();
      return [{ eid01: 'target-1' }];
    },
    async start() {
      calls.start += 1;
      if (onStart) await onStart(engine, calls);
      engine.running = true;
    },
    stop(reason) {
      calls.stop.push(reason);
      if (onStop) onStop(reason, engine);
      engine.running = false;
    }
  };
  return { engine, calls };
}

/** 建立排程器並收集日誌與持久化內容。 */
function createScheduler(options = {}) {
  const { engine, calls } = createEngine({
    session: options.session,
    activeTargets: options.activeTargets,
    onStart: options.onStart,
    onStop: options.onStop
  });
  const logs = [];
  const saved = [];
  const scheduler = new Scheduler({
    entries: options.entries || [],
    enabled: options.enabled,
    engine,
    onSave: options.onSave || ((config) => saved.push(config)),
    log: (level, message) => logs.push({ level, message })
  });
  return { scheduler, engine, calls, logs, saved };
}

/** 日誌中是否包含指定層級與片段的訊息。 */
function hasLog(logs, level, pattern) {
  return logs.some((item) => item.level === level && pattern.test(item.message));
}

/* ------------------------------------------------------------------ */
/* 測試                                                                */
/* ------------------------------------------------------------------ */

describe('schedule.mjs 定時排程器測試', () => {
  describe('normalizeEntry 正規化', () => {
    it('預設值應正確套用', () => {
      const entry = normalizeEntry({});
      assert.equal(entry.mode, 'at');
      assert.equal(entry.enabled, true);
      assert.equal(entry.startTime, '09:00');
      assert.equal(entry.stopTime, '18:00');
      assert.equal(entry.leadSec, 15);
      assert.equal(entry.startAt, 0);
      assert.equal(entry.stopAt, 0);
      assert.equal(entry.lastStartAt, 0);
      assert.ok(entry.id.startsWith('s_'));
    });

    it('window 模式之 days 應排序且去重', () => {
      const entry = normalizeEntry({ mode: 'window', days: [5, 1, 3, 1] });
      assert.deepEqual(entry.days, [1, 3, 5]);
    });

    it('無效模式應回退為 at，無效星期應被過濾', () => {
      assert.equal(normalizeEntry({ mode: 'unknown' }).mode, 'at');
      const entry = normalizeEntry({ mode: 'window', days: [0, 7, -1, 'x', 3] });
      assert.deepEqual(entry.days, [0, 3]);
    });

    it('window 模式無有效星期時應套用平日上午九點到下午六點', () => {
      const entry = normalizeEntry({ mode: 'window', days: [] });
      assert.deepEqual(entry.days, [1, 2, 3, 4, 5]);
      assert.equal(entry.startTime, '09:00');
      assert.equal(entry.stopTime, '18:00');
    });

    it('leadSec 應夾限在 0..600 並四捨五入', () => {
      assert.equal(normalizeEntry({ leadSec: 700 }).leadSec, 600);
      assert.equal(normalizeEntry({ leadSec: -3 }).leadSec, 0);
      assert.equal(normalizeEntry({ leadSec: 3.6 }).leadSec, 4);
      assert.equal(normalizeEntry({ leadSec: 'abc' }).leadSec, 15);
    });

    it('時間字串應正規化，越界或格式錯誤應回退預設', () => {
      assert.equal(normalizeEntry({ startTime: '9:05' }).startTime, '09:05');
      assert.equal(normalizeEntry({ startTime: '25:00' }).startTime, '09:00');
      assert.equal(normalizeEntry({ stopTime: '12:60' }).stopTime, '18:00');
      assert.equal(normalizeEntry({ stopTime: '23:59' }).stopTime, '23:59');
    });

    it('應保留既有 id、停用狀態，並夾限負數時間戳', () => {
      const entry = normalizeEntry({
        id: 'fixed-id',
        enabled: false,
        startAt: -100,
        stopAt: -200,
        lastStartAt: -300
      });
      assert.equal(entry.id, 'fixed-id');
      assert.equal(entry.enabled, false);
      assert.equal(entry.startAt, 0);
      assert.equal(entry.stopAt, 0);
      assert.equal(entry.lastStartAt, 0);
    });
  });

  describe('describeEntry 描述文字', () => {
    it('應產生易讀的中文排程摘要', () => {
      assert.equal(describeEntry({ mode: 'open', leadSec: 20 }), '開放前 20 秒自動啟動');
      assert.equal(
        describeEntry({ mode: 'open', leadSec: 20, label: '開搶' }),
        '開搶｜開放前 20 秒自動啟動'
      );

      const winDesc = describeEntry({
        mode: 'window',
        days: [1, 2, 3, 4, 5],
        startTime: '10:00',
        stopTime: '12:00'
      });
      assert.equal(winDesc, '週一、週二、週三、週四、週五 10:00–12:00');
    });

    it('window 七天應顯示每天，at 應顯示本地時間', () => {
      assert.ok(
        describeEntry({
          mode: 'window',
          days: [0, 1, 2, 3, 4, 5, 6],
          startTime: '08:00',
          stopTime: '09:00'
        }).startsWith('每天 08:00–09:00')
      );
      assert.equal(
        describeEntry({ mode: 'at', startAt: at(MONDAY, 14, 30) }),
        '2026/11/02 14:30 自動啟動'
      );
      assert.equal(describeEntry({ mode: 'at', startAt: 0 }), '（未設定） 自動啟動');
    });

    it('DAY_LABELS 應為週日到週六', () => {
      assert.deepEqual(DAY_LABELS, ['週日', '週一', '週二', '週三', '週四', '週五', '週六']);
    });
  });

  describe('view 與 toConfig', () => {
    it('view 應包含全域開關、排程副本與下次啟動資訊', () => {
      const startAt = at(MONDAY, 14, 0);
      const { scheduler } = createScheduler({
        entries: [{ id: 'a', mode: 'at', startAt }]
      });
      const view = scheduler.view();
      assert.equal(view.enabled, true);
      assert.equal(view.entries.length, 1);
      assert.equal(view.nextStartAt, scheduler.nextStartAt());
      assert.equal(view.nextStartLabel, scheduler.nextStartLabel());

      view.entries[0].label = '被外部修改';
      assert.equal(scheduler.entries[0].label, '');
    });

    it('toConfig 應輸出可序列化的副本', () => {
      const { scheduler } = createScheduler({ entries: [{ id: 'a', mode: 'at', startAt: 1 }] });
      const config = scheduler.toConfig();
      assert.deepEqual(Object.keys(config).sort(), ['enabled', 'entries']);
      assert.notEqual(config.entries, scheduler.entries);
      assert.notEqual(config.entries[0], scheduler.entries[0]);
    });
  });

  describe('add、replace、remove 與 setEnabled CRUD', () => {
    it('add 應正規化並附加新排程', () => {
      const { scheduler } = createScheduler({ entries: [] });
      const entry = scheduler.add({ mode: 'window', days: [3], startTime: '14:00', stopTime: '16:00' });
      assert.ok(entry.id.startsWith('s_'));
      assert.equal(scheduler.entries.length, 1);
      assert.equal(scheduler.entries[0].mode, 'window');
    });

    it('replace 應完整替換並清除執行期邊緣觸發狀態', () => {
      const startAt = at(MONDAY, 14, 0);
      const raw = { id: 'keep', mode: 'at', startAt };
      const { scheduler } = createScheduler({ entries: [raw] });
      assert.equal(scheduler.shouldStart(scheduler.entries[0], startAt), true);
      assert.equal(scheduler.shouldStart(scheduler.entries[0], startAt), false);

      scheduler.replace([raw]);
      assert.equal(scheduler.entries.length, 1);
      assert.equal(scheduler.shouldStart(scheduler.entries[0], startAt), true);
    });

    it('replace 後若駕駛中的排程已不存在，應解除駕駛權', () => {
      const { scheduler } = createScheduler({ entries: [{ id: 'old', mode: 'at', startAt: 1 }] });
      scheduler.driverId = 'old';
      scheduler.replace([{ id: 'new', mode: 'at', startAt: 2 }]);
      assert.equal(scheduler.driverId, '');
    });

    it('remove 應移除排程、執行期狀態與駕駛權', () => {
      const { scheduler } = createScheduler({ entries: [{ id: 'a', mode: 'at', startAt: 1 }] });
      scheduler.driverId = 'a';
      scheduler.runtime(scheduler.entries[0]).atFired = true;
      scheduler.remove('a');
      assert.equal(scheduler.entries.length, 0);
      assert.equal(scheduler.driverId, '');
      assert.equal(scheduler._runtime.has('a'), false);
    });

    it('setEnabled(false) 應立即解除駕駛權，重新啟用後可再運作', () => {
      const { scheduler } = createScheduler({ entries: [] });
      scheduler.driverId = 'anything';
      scheduler.setEnabled(false);
      assert.equal(scheduler.enabled, false);
      assert.equal(scheduler.driverId, '');
      scheduler.setEnabled(true);
      assert.equal(scheduler.enabled, true);
    });

    it('ensureOpenSchedule 應建立預設開放瞬間排程並持久化', () => {
      const { scheduler, saved, logs } = createScheduler({ entries: [] });
      const entry = scheduler.ensureOpenSchedule();
      assert.equal(entry.mode, 'open');
      assert.equal(entry.leadSec, 15);
      assert.equal(entry.enabled, true);
      assert.equal(scheduler.entries.length, 1);
      assert.equal(saved.length, 1);
      assert.ok(hasLog(logs, 'info', /已自動為搶課目標建立/));
    });

    it('ensureOpenSchedule 應重新啟用既有但停用的排程，不建立重複項', () => {
      const { scheduler, saved } = createScheduler({
        entries: [{ id: 'open', mode: 'open', leadSec: 30, enabled: false }]
      });
      const entry = scheduler.ensureOpenSchedule();
      assert.equal(entry.id, 'open');
      assert.equal(entry.enabled, true);
      assert.equal(scheduler.entries.length, 1);
      assert.equal(entry.leadSec, 30);
      assert.equal(saved.length, 1);
    });

    it('當使用者手動停用全域排程時，加入目標不應強制將全域開關改為啟用', () => {
      const { scheduler } = createScheduler({ enabled: false, entries: [] });
      const entry = scheduler.ensureOpenSchedule();
      assert.equal(entry.enabled, true);
      assert.equal(scheduler.enabled, false);
    });

    it('onSave 拋出錯誤時應記錄錯誤且不影響排程建立', () => {
      const { scheduler, logs } = createScheduler({
        entries: [],
        onSave: () => {
          throw new Error('save boom');
        }
      });
      const entry = scheduler.ensureOpenSchedule();
      assert.equal(entry.mode, 'open');
      assert.equal(scheduler.entries.length, 1);
      assert.ok(hasLog(logs, 'error', /排程儲存失敗：save boom/));
    });
  });

  describe('inWindow 跨日與時段判定', () => {
    it('標準日間時段判定', () => {
      const { scheduler } = createScheduler();
      const entry = normalizeEntry({
        mode: 'window',
        days: [1], // 週一
        startTime: '14:00',
        stopTime: '16:00'
      });
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 15, 0)), true);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 17, 0)), false);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 14, 0)), true);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 16, 0)), false);
    });

    it('跨午夜時段邊界（23:00 至 02:00）', () => {
      const { scheduler } = createScheduler();
      const entry = normalizeEntry({
        mode: 'window',
        days: [1], // 週一
        startTime: '23:00',
        stopTime: '02:00'
      });
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 22, 59)), false);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 23, 0)), true);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 1, 30)), true);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 2, 0)), false);
      assert.equal(scheduler.inWindow(entry, at(MONDAY, 12, 0)), false);
    });

    it('不在排程星期時一律為 false', () => {
      const { scheduler } = createScheduler();
      const entry = normalizeEntry({
        mode: 'window',
        days: [1],
        startTime: '23:00',
        stopTime: '02:00'
      });
      assert.equal(scheduler.inWindow(entry, at(TUESDAY, 23, 30)), false);
      assert.equal(scheduler.inWindow(entry, at(TUESDAY, 15, 0)), false);
    });

    it('無星期或無效時間字串時應回傳 false', () => {
      const { scheduler } = createScheduler();
      assert.equal(scheduler.inWindow({ days: [], startTime: '10:00', stopTime: '12:00' }, at(MONDAY, 11, 0)), false);
      assert.equal(scheduler.inWindow({ days: [1], startTime: '25:00', stopTime: '26:00' }, at(MONDAY, 11, 0)), false);
      assert.equal(scheduler.inWindow({ days: [1], startTime: 'abc', stopTime: '12:00' }, at(MONDAY, 11, 0)), false);
    });
  });

  describe('shouldStart 與 shouldStop 邊緣觸發', () => {
    it('at 模式：到達時間啟動一次，重複呼叫不再啟動', () => {
      const startAt = at(MONDAY, 14, 0);
      const { scheduler } = createScheduler({ entries: [{ mode: 'at', startAt }] });
      const entry = scheduler.entries[0];
      assert.equal(scheduler.shouldStart(entry, startAt - 1), false);
      assert.equal(scheduler.shouldStart(entry, startAt), true);
      assert.equal(scheduler.shouldStart(entry, startAt + 1000), false);
    });

    it('at 模式：起點後 10 分鐘內仍可啟動，超過則記錄警告並略過', () => {
      const startAt = at(MONDAY, 14, 0);
      const within = createScheduler({ entries: [{ mode: 'at', startAt }] });
      assert.equal(within.scheduler.shouldStart(within.scheduler.entries[0], startAt + 600_000), true);
      assert.equal(hasLog(within.logs, 'warn', /已錯過/), false);

      const beyond = createScheduler({ entries: [{ mode: 'at', startAt }] });
      assert.equal(beyond.scheduler.shouldStart(beyond.scheduler.entries[0], startAt + 600_001), false);
      assert.ok(hasLog(beyond.logs, 'warn', /已錯過（超過 10 分鐘），略過/));
    });

    it('at 模式：沒有 startAt 時永不啟動', () => {
      const { scheduler } = createScheduler({ entries: [{ mode: 'at', startAt: 0 }] });
      assert.equal(scheduler.shouldStart(scheduler.entries[0], at(MONDAY, 14, 0)), false);
    });

    it('open 模式：應在開放前 leadSec 秒觸發，且同一開放時刻僅一次', () => {
      const openAt = at(MONDAY, 14, 0);
      const { scheduler } = createScheduler({
        entries: [{ mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't', openAt }]
      });
      const entry = scheduler.entries[0];
      assert.equal(scheduler.shouldStart(entry, openAt - 15_001), false);
      assert.equal(scheduler.shouldStart(entry, openAt - 15_000), true);
      assert.equal(scheduler.shouldStart(entry, openAt - 14_000), false);
    });

    it('open 模式：開放後 3 分鐘內仍可啟動，超過寬限則不再啟動', () => {
      const openAt = at(MONDAY, 14, 0);
      const tail = createScheduler({
        entries: [{ mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't', openAt }]
      });
      assert.equal(tail.scheduler.shouldStart(tail.scheduler.entries[0], openAt + 180_000), true);

      const expired = createScheduler({
        entries: [{ mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't', openAt }]
      });
      assert.equal(expired.scheduler.shouldStart(expired.scheduler.entries[0], openAt + 180_001), false);
    });

    it('open 模式：沒有目標開放時間時不啟動', () => {
      const { scheduler } = createScheduler({
        entries: [{ mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't' }]
      });
      assert.equal(scheduler.shouldStart(scheduler.entries[0], at(MONDAY, 14, 0)), false);
    });

    it('window 模式：進入時段啟動一次，離開後可再次進入', () => {
      const { scheduler } = createScheduler({
        entries: [{ mode: 'window', days: [1], startTime: '14:00', stopTime: '16:00' }]
      });
      const entry = scheduler.entries[0];
      assert.equal(scheduler.shouldStart(entry, at(MONDAY, 13, 59)), false);
      assert.equal(scheduler.shouldStart(entry, at(MONDAY, 14, 0)), true);
      assert.equal(scheduler.shouldStart(entry, at(MONDAY, 15, 0)), false);
      assert.equal(scheduler.shouldStart(entry, at(MONDAY, 16, 0)), false);
      assert.equal(scheduler.shouldStart(entry, at(MONDAY, 16, 1)), false);
      assert.equal(scheduler.shouldStart(entry, at(MONDAY, 17, 0)), false);
      // 下週一再次進入
      const nextMonday = new Date(2026, 10, 9, 0, 0, 0, 0);
      assert.equal(scheduler.shouldStart(entry, at(nextMonday, 14, 0)), true);
    });

    it('shouldStop：window 離開時段、at 到達停止時間、open 永不自動停止', () => {
      const { scheduler } = createScheduler();
      const win = normalizeEntry({ mode: 'window', days: [1], startTime: '14:00', stopTime: '16:00' });
      assert.equal(scheduler.shouldStop(win, at(MONDAY, 15, 0)), false);
      assert.equal(scheduler.shouldStop(win, at(MONDAY, 16, 0)), true);

      const atEntry = normalizeEntry({ mode: 'at', startAt: at(MONDAY, 14, 0), stopAt: at(MONDAY, 15, 0) });
      assert.equal(scheduler.shouldStop(atEntry, at(MONDAY, 14, 59)), false);
      assert.equal(scheduler.shouldStop(atEntry, at(MONDAY, 15, 0)), true);
      assert.equal(scheduler.shouldStop({ ...atEntry, stopAt: 0 }, at(MONDAY, 15, 0)), false);

      const open = normalizeEntry({ mode: 'open', leadSec: 15 });
      assert.equal(scheduler.shouldStop(open, at(MONDAY, 15, 0)), false);
    });
  });

  describe('tick 主迴圈', () => {
    it('全域停用時不得啟動引擎', async () => {
      const { scheduler, calls } = createScheduler({
        enabled: false,
        entries: [{ mode: 'at', startAt: at(MONDAY, 14, 0) }]
      });
      await scheduler.tick(at(MONDAY, 14, 0));
      assert.equal(calls.start, 0);
      assert.equal(scheduler.driverId, '');
    });

    it('at 排程未到點時不得啟動', async () => {
      const startAt = at(MONDAY, 14, 0);
      const { scheduler, calls } = createScheduler({
        entries: [{ mode: 'at', startAt }]
      });
      await scheduler.tick(startAt - 1);
      assert.equal(calls.start, 0);
      assert.equal(scheduler.driverId, '');
    });

    it('at 排程超過寬限後 tick 應警告且不啟動', async () => {
      const startAt = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        entries: [{ mode: 'at', startAt }]
      });
      await scheduler.tick(startAt + 600_001);
      assert.equal(calls.start, 0);
      assert.ok(hasLog(logs, 'warn', /已錯過（超過 10 分鐘），略過/));
    });

    it('at 排程到點應啟動引擎、記錄駕駛並持久化', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, engine, calls, saved, logs } = createScheduler({
        entries: [{ id: 'at-1', mode: 'at', startAt: now }]
      });
      await scheduler.tick(now);
      assert.equal(calls.start, 1);
      assert.equal(engine.running, true);
      assert.equal(scheduler.driverId, 'at-1');
      assert.equal(scheduler.entries[0].lastStartAt, now);
      assert.equal(saved.length, 1);
      assert.equal(saved[0].entries[0].lastStartAt, now);
      assert.ok(hasLog(logs, 'success', /排程啟動：/));
    });

    it('引擎已在執行時 tick 不得重複啟動', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls } = createScheduler({
        entries: [{ mode: 'at', startAt: now }]
      });
      await scheduler.tick(now);
      await scheduler.tick(at(MONDAY, 14, 1));
      await scheduler.tick(at(MONDAY, 14, 2));
      assert.equal(calls.start, 1);
    });

    it('at 排程到達停止時間應停止引擎並解除駕駛', async () => {
      const startAt = at(MONDAY, 14, 0);
      const stopAt = at(MONDAY, 15, 0);
      const { scheduler, engine, calls, logs } = createScheduler({
        entries: [{ id: 'at-1', mode: 'at', startAt, stopAt }]
      });
      await scheduler.tick(startAt);
      assert.equal(engine.running, true);
      await scheduler.tick(stopAt);
      assert.equal(engine.running, false);
      assert.equal(calls.stop.length, 1);
      assert.match(calls.stop[0], /排程結束：2026\/11\/02 14:00 自動啟動/);
      assert.equal(scheduler.driverId, '');
      assert.ok(hasLog(logs, 'success', /排程啟動：/));
    });

    it('window 排程應在時段開始啟動、時段結束停止', async () => {
      const { scheduler, engine, calls } = createScheduler({
        entries: [{ id: 'win-1', mode: 'window', days: [1], startTime: '10:00', stopTime: '12:00' }]
      });
      await scheduler.tick(at(MONDAY, 9, 59));
      assert.equal(calls.start, 0);

      await scheduler.tick(at(MONDAY, 10, 0));
      assert.equal(calls.start, 1);
      assert.equal(engine.running, true);

      await scheduler.tick(at(MONDAY, 11, 0));
      assert.equal(calls.start, 1);
      assert.equal(calls.stop.length, 0);

      await scheduler.tick(at(MONDAY, 12, 0));
      assert.equal(engine.running, false);
      assert.equal(calls.stop.length, 1);
      assert.equal(scheduler.driverId, '');
    });

    it('window 排程跨午夜時段應連續執行並在結束邊界停止', async () => {
      const { scheduler, engine, calls } = createScheduler({
        entries: [
          { id: 'midnight', mode: 'window', days: [1, 2], startTime: '23:00', stopTime: '02:00' }
        ]
      });
      await scheduler.tick(at(MONDAY, 22, 59));
      assert.equal(calls.start, 0);

      await scheduler.tick(at(MONDAY, 23, 0));
      assert.equal(calls.start, 1);
      assert.equal(engine.running, true);

      await scheduler.tick(at(TUESDAY, 1, 30));
      assert.equal(calls.start, 1);
      assert.equal(calls.stop.length, 0);
      assert.equal(engine.running, true);

      await scheduler.tick(at(TUESDAY, 2, 0));
      assert.equal(engine.running, false);
      assert.equal(calls.stop.length, 1);
      assert.equal(scheduler.driverId, '');
    });

    it('open 排程應在開放前 leadSec 秒啟動且同一開放時刻僅一次', async () => {
      const openAt = at(MONDAY, 14, 0);
      const { scheduler, engine, calls, saved } = createScheduler({
        entries: [{ id: 'open-1', mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't', openAt }]
      });
      await scheduler.tick(openAt - 15_001);
      assert.equal(calls.start, 0);

      await scheduler.tick(openAt - 15_000);
      assert.equal(calls.start, 1);
      assert.equal(engine.running, true);
      assert.equal(scheduler.driverId, 'open-1');
      assert.equal(saved.length, 1);

      await scheduler.tick(openAt - 14_000);
      assert.equal(calls.start, 1);
    });

    it('open 排程沒有目標開放時間時不得啟動', async () => {
      const { scheduler, calls } = createScheduler({
        entries: [{ mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't' }]
      });
      await scheduler.tick(at(MONDAY, 14, 0));
      assert.equal(calls.start, 0);
      assert.equal(scheduler.driverId, '');
    });

    it('尚未登入時應記錄警告且不啟動', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        session: null,
        entries: [{ mode: 'at', startAt: now }]
      });
      await scheduler.tick(now);
      assert.equal(calls.start, 0);
      assert.ok(hasLog(logs, 'warn', /尚未登入，略過自動啟動/));
    });

    it('沒有進行中目標時應記錄警告且不啟動', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        entries: [{ mode: 'at', startAt: now }],
        activeTargets: () => []
      });
      await scheduler.tick(now);
      assert.equal(calls.start, 0);
      assert.ok(hasLog(logs, 'warn', /沒有進行中的目標，略過自動啟動/));
    });

    it('引擎啟動失敗時應記錄錯誤且不取得駕駛權', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        entries: [{ mode: 'at', startAt: now }],
        onStart: () => {
          throw new Error('start boom');
        }
      });
      await scheduler.tick(now);
      assert.equal(calls.start, 1);
      assert.equal(scheduler.driverId, '');
      assert.ok(hasLog(logs, 'error', /排程啟動失敗：start boom/));
    });

    it('啟動後若持久化失敗，仍應保留駕駛權並記錄錯誤', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, engine, logs } = createScheduler({
        entries: [{ id: 'at-1', mode: 'at', startAt: now }],
        onSave: () => {
          throw new Error('save boom');
        }
      });
      await scheduler.tick(now);
      assert.equal(engine.running, true);
      assert.equal(scheduler.driverId, 'at-1');
      assert.ok(hasLog(logs, 'error', /排程儲存失敗：save boom/));
    });

    it('引擎執行中但駕駛排程已被移除時應安全返回', async () => {
      const { scheduler, engine, calls } = createScheduler({ entries: [] });
      engine.running = true;
      scheduler.driverId = 'missing';
      await scheduler.tick(at(MONDAY, 14, 0));
      assert.equal(calls.stop.length, 0);
      assert.equal(engine.running, true);
    });

    it('tick 內部異常應被捕捉並記錄', async () => {
      const brokenEngine = {
        get running() {
          throw new Error('running boom');
        },
        activeTargets: () => []
      };
      const logs = [];
      const scheduler = new Scheduler({
        entries: [{ mode: 'at', startAt: at(MONDAY, 14, 0) }],
        engine: brokenEngine,
        log: (level, message) => logs.push({ level, message })
      });
      await scheduler.tick(at(MONDAY, 14, 0));
      assert.ok(hasLog(logs, 'error', /排程處理失敗：running boom/));
    });

    it('並行 tick 應由 _busy 保護，只啟動一次', async () => {
      const now = at(MONDAY, 14, 0);
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const { scheduler, calls } = createScheduler({
        entries: [{ mode: 'at', startAt: now }],
        onStart: () => gate
      });
      const first = scheduler.tick(now);
      const second = scheduler.tick(now);
      await second;
      release();
      await first;
      assert.equal(calls.start, 1);
    });
  });

  describe('startRun 與 stopRun 直接呼叫', () => {
    it('startRun 成功時應啟動引擎、記錄 lastStartAt、取得駕駛權並持久化', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, engine, calls, saved, logs } = createScheduler({
        entries: [{ id: 'run-1', mode: 'at', startAt: now }]
      });
      await scheduler.startRun(scheduler.entries[0], now);
      assert.equal(calls.start, 1);
      assert.equal(engine.running, true);
      assert.equal(scheduler.entries[0].lastStartAt, now);
      assert.equal(scheduler.driverId, 'run-1');
      assert.equal(saved.length, 1);
      assert.equal(saved[0].entries[0].lastStartAt, now);
      assert.ok(hasLog(logs, 'success', /排程啟動：/));
    });

    it('尚未登入時 startRun 應警告、不啟動且不取得駕駛權', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        session: null,
        entries: [{ id: 'run-1', mode: 'at', startAt: now }]
      });
      await scheduler.startRun(scheduler.entries[0], now);
      assert.equal(calls.start, 0);
      assert.equal(scheduler.driverId, '');
      assert.equal(scheduler.entries[0].lastStartAt, 0);
      assert.ok(hasLog(logs, 'warn', /尚未登入，略過自動啟動/));
    });

    it('沒有進行中目標時 startRun 應警告且不啟動', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        entries: [{ id: 'run-1', mode: 'at', startAt: now }],
        activeTargets: () => []
      });
      await scheduler.startRun(scheduler.entries[0], now);
      assert.equal(calls.start, 0);
      assert.equal(scheduler.driverId, '');
      assert.ok(hasLog(logs, 'warn', /沒有進行中的目標，略過自動啟動/));
    });

    it('引擎啟動拋出錯誤時 startRun 應記錄錯誤且不取得駕駛權', async () => {
      const now = at(MONDAY, 14, 0);
      const { scheduler, calls, logs } = createScheduler({
        entries: [{ id: 'run-1', mode: 'at', startAt: now }],
        onStart: () => {
          throw new Error('start boom');
        }
      });
      await scheduler.startRun(scheduler.entries[0], now);
      assert.equal(calls.start, 1);
      assert.equal(scheduler.driverId, '');
      assert.ok(hasLog(logs, 'error', /排程啟動失敗：start boom/));
    });

    it('stopRun 應以排程描述停止引擎並解除駕駛權', () => {
      const { scheduler, engine, calls } = createScheduler({
        entries: [{ id: 'at-1', mode: 'at', startAt: at(MONDAY, 14, 0) }]
      });
      const entry = scheduler.entries[0];
      engine.running = true;
      scheduler.driverId = entry.id;
      scheduler.stopRun(entry);
      assert.deepEqual(calls.stop, ['排程結束：2026/11/02 14:00 自動啟動']);
      assert.equal(engine.running, false);
      assert.equal(scheduler.driverId, '');
    });
  });

  describe('earliestOpenAt 目標開放時間', () => {
    it('應忽略已超過寬限的目標並選擇最近的開放時間', () => {
      const now = at(MONDAY, 12, 0);
      const { scheduler } = createScheduler({
        activeTargets: () => [
          { eid01: 'old', openAt: now - 4 * 60 * 1000 },
          { eid01: 'later', openAt: now + 120_000 },
          { eid01: 'soon', openAt: now + 60_000 },
          { eid01: 'none' }
        ]
      });
      assert.equal(scheduler.earliestOpenAt(now), now + 60_000);
    });

    it('剛好等於寬限邊界仍應納入，沒有目標時回傳 0', () => {
      const now = at(MONDAY, 12, 0);
      const boundary = createScheduler({
        activeTargets: () => [{ eid01: 'edge', openAt: now - 3 * 60 * 1000 }]
      });
      assert.equal(boundary.scheduler.earliestOpenAt(now), now - 180_000);

      const empty = createScheduler({ activeTargets: () => [] });
      assert.equal(empty.scheduler.earliestOpenAt(now), 0);
    });
  });

  describe('nextStartAt 與 nextStartLabel 下次啟動推算', () => {
    it('at 模式：只回報未來時間，停用或已過期不計入', () => {
      const now = at(MONDAY, 12, 0);
      const future = at(MONDAY, 14, 0);
      const { scheduler } = createScheduler({
        entries: [
          { id: 'future', mode: 'at', startAt: future },
          { id: 'past', mode: 'at', startAt: now - 1 },
          { id: 'disabled', mode: 'at', startAt: now + 1000, enabled: false }
        ]
      });
      assert.equal(scheduler.nextStartAt(now), future);
    });

    it('window 模式：同日尚未到點回報今天，已過則回報下週', () => {
      const now = at(MONDAY, 12, 0);
      const sameDay = createScheduler({
        entries: [{ mode: 'window', days: [1], startTime: '14:00', stopTime: '16:00' }]
      });
      assert.equal(sameDay.scheduler.nextStartAt(now), at(MONDAY, 14, 0));

      const nextWeek = createScheduler({
        entries: [{ mode: 'window', days: [1], startTime: '10:00', stopTime: '12:00' }]
      });
      const nextMonday = new Date(2026, 10, 9, 0, 0, 0, 0);
      assert.equal(nextWeek.scheduler.nextStartAt(now), at(nextMonday, 10, 0));
    });

    it('window 模式：應找到下一個不同星期的時段', () => {
      const now = at(MONDAY, 12, 0);
      const { scheduler } = createScheduler({
        entries: [{ mode: 'window', days: [2], startTime: '09:00', stopTime: '10:00' }]
      });
      assert.equal(scheduler.nextStartAt(now), at(TUESDAY, 9, 0));
    });

    it('window 模式：跨午夜且已進入時段時應推算下一次開啟', () => {
      const now = at(MONDAY, 23, 30);
      const { scheduler } = createScheduler({
        entries: [{ mode: 'window', days: [1], startTime: '23:00', stopTime: '02:00' }]
      });
      const nextMonday = new Date(2026, 10, 9, 0, 0, 0, 0);
      assert.equal(scheduler.nextStartAt(now), at(nextMonday, 23, 0));
    });

    it('open 模式：應回報開放時間減去 leadSec', () => {
      const now = at(MONDAY, 12, 0);
      const openAt = now + 60_000;
      const { scheduler } = createScheduler({
        entries: [{ mode: 'open', leadSec: 15 }],
        activeTargets: () => [{ eid01: 't', openAt }]
      });
      assert.equal(scheduler.nextStartAt(now), openAt - 15_000);
    });

    it('多筆排程應取最近的時間；沒有排程回傳 0', () => {
      const now = at(MONDAY, 12, 0);
      const { scheduler } = createScheduler({
        entries: [
          { mode: 'at', startAt: now + 3_600_000 },
          { mode: 'at', startAt: now + 1_800_000 }
        ]
      });
      assert.equal(scheduler.nextStartAt(now), now + 1_800_000);
      assert.equal(createScheduler({ entries: [] }).scheduler.nextStartAt(now), 0);
    });

    it('nextStartLabel 應提供無排程、分鐘與天數格式', () => {
      const now = at(MONDAY, 12, 0);
      assert.equal(createScheduler({ entries: [] }).scheduler.nextStartLabel(now), '無排程');

      const minutes = createScheduler({ entries: [{ mode: 'at', startAt: now + 30 * 60_000 }] });
      assert.match(minutes.scheduler.nextStartLabel(now), /・還有 30 分$/);

      const days = createScheduler({ entries: [{ mode: 'at', startAt: now + 26 * 3_600_000 }] });
      assert.match(days.scheduler.nextStartLabel(now), /・還有 1 天 2 小時$/);
    });
  });

  describe('warnOnce 警告冷卻', () => {
    it('同一排程 60 秒內只警告一次，冷卻後可再次警告', () => {
      const { scheduler, logs } = createScheduler();
      const entry = normalizeEntry({ mode: 'at', startAt: 1 });
      scheduler.warnOnce(entry, 100_000, '第一次警告');
      scheduler.warnOnce(entry, 130_000, '冷卻中');
      assert.deepEqual(logs, [{ level: 'warn', message: '第一次警告' }]);
      scheduler.warnOnce(entry, 160_001, '冷卻結束');
      assert.deepEqual(logs.map((item) => item.message), ['第一次警告', '冷卻結束']);
    });
  });
});
