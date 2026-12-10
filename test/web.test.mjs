/**
 * 瀏覽器端純領域邏輯（public/domain/core.mjs）與前端接線的接縫測試。
 *
 * 測試策略：
 * 1. 純函式一律直接 import，驗證輸入到輸出的真實結果（不模擬實作）。
 * 2. public/app.js 高度依賴 DOM，主要先以原始碼掃描驗證匯入來源、事件處理器、
 *    DOM id 與簽名快取欄位；另以子行程搭配最小 DOM 替身實際載入，確認模組
 *    能完成首次輪詢與中英文渲染。
 * 3. public/sw.js 以 node:vm 沙箱執行，實際觸發 install / activate / fetch
 *    事件，驗證離線 503、504 與 ignoreSearch 行為。
 * 4. 所有預期值皆為獨立計算（固定時間戳、明確字串），不從被測程式回讀。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  buildIcs,
  computeGraduationStats,
  countdown,
  esc,
  extractLiteracies,
  findConflict,
  lectureTimeRange,
  parseHm,
  parseYmd,
  pickOptimalPlan,
  selectCalendarSource
} from '../public/domain/core.mjs';
import {
  GRADUATION_THRESHOLDS,
  MISSING_END_FALLBACK_MS
} from '../public/contract.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFileSync(join(ROOT, relativePath), 'utf8');

const coreSource = read('public/domain/core.mjs');
const appSource = read('public/app.js');
const htmlSource = read('public/index.html');
const swSource = read('public/sw.js');

/** 建立本地時區的固定時間戳，讓日期断言不受 UTC 位移影響。 */
function at(year, month, day, hour = 0, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

/** 與 iCalendar 相同的 UTC 時間格式，供預期值使用。 */
function icsStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

/** 從原始碼取出 `const XXX = { ... }` 的物件字面量（跳過字串與註解）。 */
function extractObjectLiteral(source, marker) {
  const markerAt = source.indexOf(marker);
  assert.notEqual(markerAt, -1, `找不到 ${marker}`);
  const open = source.indexOf('{', markerAt);
  assert.notEqual(open, -1, `找不到 ${marker} 的物件起點`);

  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i = source.indexOf('\n', i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i = source.indexOf('*/', i) + 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`無法解析 ${marker} 的物件字面量`);
}

/** 取出指定輪詢簽名的建構區塊（從 const sig 到 ]);）。 */
function signatureBlock(source, key) {
  const marker = `unchanged('${key}'`;
  const markerAt = source.indexOf(marker);
  assert.notEqual(markerAt, -1, `找不到 ${key} 的 unchanged 呼叫`);
  const start = source.lastIndexOf('const sig = JSON.stringify([', markerAt);
  assert.notEqual(start, -1, `找不到 ${key} 的簽名建構`);
  const end = source.indexOf(']);', start);
  assert.notEqual(end, -1, `找不到 ${key} 的簽名結尾`);
  return source.slice(start, end + 3);
}

/** 建立測試用講座列，素養以中文標籤指定。 */
function lectureRow(id, literacies, options = {}) {
  const map = { 健康力: 'chk4', 關懷力: 'chk5', 創新力: 'chk6', 卓越力: 'chk7' };
  const row = {
    eid01: id,
    rescnm: `講座 ${id}`,
    rescsd: options.date || '2026/11/04',
    stime: options.start || '18:00',
    etime: options.end || '20:00',
    canapp: options.canapp || 'Y',
    cnt_10: options.cnt ?? 0
  };
  for (const [label, field] of Object.entries(map)) {
    row[field] = literacies.includes(label) ? 'Y' : 'N';
  }
  return row;
}

/* -------------------------------------------------------------------------- */
/* 共用契約                                                                    */
/* -------------------------------------------------------------------------- */

describe('web 共用契約與零硬編碼', () => {
  it('public/domain/core.mjs 直接匯入 public/contract.mjs', () => {
    assert.match(coreSource, /from '\.\.\/contract\.mjs'/);
  });

  it('契約常數與校方規範一致', () => {
    assert.equal(MISSING_END_FALLBACK_MS, 7_200_000);
    assert.deepEqual(GRADUATION_THRESHOLDS, {
      total: 8,
      health: 2,
      care: 2,
      innovation: 2,
      excellence: 2
    });
  });

  it('領域模組不重複硬編碼 2 小時預設長度', () => {
    assert.ok(!/7200_?000/.test(coreSource), 'core.mjs 不應出現 7200000 字面量');
    assert.match(coreSource, /MISSING_END_FALLBACK_MS/);
  });

  it('匯出計畫約定的 11 個純函式，且不含 Node 專屬 API', async () => {
    const mod = await import('../public/domain/core.mjs');
    assert.deepEqual(Object.keys(mod).sort(), [
      'buildIcs',
      'computeGraduationStats',
      'countdown',
      'esc',
      'extractLiteracies',
      'findConflict',
      'lectureTimeRange',
      'parseHm',
      'parseYmd',
      'pickOptimalPlan',
      'selectCalendarSource'
    ]);
    assert.ok(!/from 'node:|Buffer\.|process\./.test(coreSource), 'core.mjs 必須能在瀏覽器直接載入');
  });

  it('public/contract.mjs 與 src/contract.mjs 匯出值一致', async () => {
    const webContract = await import('../public/contract.mjs');
    assert.deepEqual(webContract.GRADUATION_THRESHOLDS, GRADUATION_THRESHOLDS);
    assert.equal(webContract.MISSING_END_FALLBACK_MS, MISSING_END_FALLBACK_MS);
    assert.deepEqual(webContract.CANCEL_SUCCESS_TEXTS, ['', '""']);
  });
});

/* -------------------------------------------------------------------------- */
/* esc                                                                         */
/* -------------------------------------------------------------------------- */

describe('esc HTML 跳脫與 XSS 防護', () => {
  it('跳脫五個 HTML 關鍵字元', () => {
    assert.equal(esc('&'), '&amp;');
    assert.equal(esc('<'), '&lt;');
    assert.equal(esc('>'), '&gt;');
    assert.equal(esc('"'), '&quot;');
    assert.equal(esc("'"), '&#39;');
  });

  it('攔阻常見 XSS 向量', () => {
    const output = esc('<img src=x onerror="alert(1)">');
    assert.equal(output, '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    assert.ok(!output.includes('<'));
    assert.ok(!output.includes('>'));

    const attr = esc('"\x20onmouseover="alert(1)');
    assert.ok(!attr.includes('"'));
    assert.ok(attr.includes('&quot;'));
  });

  it('null 與 undefined 視為空字串，數字會轉字串', () => {
    assert.equal(esc(null), '');
    assert.equal(esc(undefined), '');
    assert.equal(esc(0), '0');
    assert.equal(esc(false), 'false');
  });

  it('中文與一般文字不受影響', () => {
    assert.equal(esc('亞洲大學 通識講座'), '亞洲大學 通識講座');
  });
});

/* -------------------------------------------------------------------------- */
/* parseYmd                                                                    */
/* -------------------------------------------------------------------------- */

describe('parseYmd 日期解析（西元與民國）', () => {
  it('解析斜線、破折號與點號格式', () => {
    assert.equal(parseYmd('2026/11/04').getTime(), at(2026, 11, 4));
    assert.equal(parseYmd('2026-11-04').getTime(), at(2026, 11, 4));
    assert.equal(parseYmd('2026.11.04').getTime(), at(2026, 11, 4));
  });

  it('民國年兩位數與三位數皆自動換算為西元', () => {
    const date = parseYmd('115/03/15');
    assert.equal(date.getFullYear(), 2026);
    assert.equal(date.getMonth(), 2);
    assert.equal(date.getDate(), 15);

    const old = parseYmd('99/12/31');
    assert.equal(old.getFullYear(), 2010);
    assert.equal(old.getMonth(), 11);
    assert.equal(old.getDate(), 31);

    const padded = parseYmd('099/12/31');
    assert.equal(padded.getFullYear(), 2010);
    assert.equal(padded.getDate(), 31);
  });

  it('只有月日時以執行當年度補齊', () => {
    const date = parseYmd('3/15');
    assert.equal(date.getFullYear(), new Date().getFullYear());
    assert.equal(date.getMonth(), 2);
    assert.equal(date.getDate(), 15);
  });

  it('拒絕不存在的日期，不讓 JavaScript 自動進位', () => {
    assert.equal(parseYmd('2026/02/29'), null);
    assert.equal(parseYmd('2026/13/01'), null);
    assert.equal(parseYmd('2026/00/10'), null);
    assert.equal(parseYmd('2026/01/32'), null);
    assert.equal(parseYmd('2026/04/31'), null);
  });

  it('接受閏年 2 月 29 日', () => {
    const leap = parseYmd('2024/02/29');
    assert.equal(leap.getFullYear(), 2024);
    assert.equal(leap.getMonth(), 1);
    assert.equal(leap.getDate(), 29);
  });

  it('無日期資訊回傳 null', () => {
    assert.equal(parseYmd(''), null);
    assert.equal(parseYmd(null), null);
    assert.equal(parseYmd(undefined), null);
    assert.equal(parseYmd('無日期'), null);
    assert.equal(parseYmd('18:30'), null);
  });
});

/* -------------------------------------------------------------------------- */
/* parseHm                                                                     */
/* -------------------------------------------------------------------------- */

describe('parseHm 時間解析（嚴格 0..23 時、0..59 分）', () => {
  it('合法時間正規化為兩位數', () => {
    assert.equal(parseHm('18:30'), '18:30');
    assert.equal(parseHm('9:05'), '09:05');
    assert.equal(parseHm('00:00'), '00:00');
    assert.equal(parseHm('23:59'), '23:59');
    assert.equal(parseHm(' 18:30 '), '18:30');
  });

  it('支援全形冒號', () => {
    assert.equal(parseHm('09：05'), '09:05');
  });

  it('18:99 這類越界分鐘回傳 null', () => {
    assert.equal(parseHm('18:99'), null);
    assert.equal(parseHm('24:00'), null);
    assert.equal(parseHm('23:60'), null);
  });

  it('拒絕殘缺或緊黏數字的格式', () => {
    assert.equal(parseHm('18:5'), null);
    assert.equal(parseHm('18:005'), null);
    assert.equal(parseHm('118:30'), null);
    assert.equal(parseHm('-1:30'), null);
    assert.equal(parseHm('abc'), null);
    assert.equal(parseHm(''), null);
    assert.equal(parseHm(null), null);
  });
});

/* -------------------------------------------------------------------------- */
/* lectureTimeRange                                                            */
/* -------------------------------------------------------------------------- */

describe('lectureTimeRange 講座時間區間', () => {
  it('以 rescsd 與 stime 建立開始時間', () => {
    const range = lectureTimeRange({ rescsd: '2026/11/04', stime: '18:30' });
    assert.equal(range.startAt, at(2026, 11, 4, 18, 30));
  });

  it('缺少結束時間時以契約的 2 小時補齊', () => {
    const range = lectureTimeRange({ rescsd: '2026/11/04', stime: '18:30' });
    assert.equal(range.endAt - range.startAt, MISSING_END_FALLBACK_MS);
    assert.equal(range.endAt, at(2026, 11, 4, 20, 30));
  });

  it('結束時間早於開始時間時改用 2 小時補齊', () => {
    const range = lectureTimeRange({
      rescsd: '2026/11/04',
      stime: '19:00',
      etime: '18:00'
    });
    assert.equal(range.endAt - range.startAt, MISSING_END_FALLBACK_MS);
  });

  it('結束時間非法時改用 2 小時補齊', () => {
    const range = lectureTimeRange({
      rescsd: '2026/11/04',
      stime: '19:00',
      etime: '18:99'
    });
    assert.equal(range.endAt - range.startAt, MISSING_END_FALLBACK_MS);
  });

  it('可從 resdat 的區間字串解析開始與結束時間', () => {
    const range = lectureTimeRange({
      resdat: '2026/11/04（三） 19:00-21:00'
    });
    assert.equal(range.startAt, at(2026, 11, 4, 19, 0));
    assert.equal(range.endAt, at(2026, 11, 4, 21, 0));
  });

  it('支援波浪號與全形波浪號區間', () => {
    const tilde = lectureTimeRange({ resdat: '2026/11/04 10:00~11:30' });
    assert.equal(tilde.startAt, at(2026, 11, 4, 10, 0));
    assert.equal(tilde.endAt, at(2026, 11, 4, 11, 30));

    const full = lectureTimeRange({ resdat: '2026/11/04 10:00～11:30' });
    assert.equal(full.endAt, at(2026, 11, 4, 11, 30));
  });

  it('沒有可解析日期時回傳 null', () => {
    assert.equal(lectureTimeRange({ stime: '18:30' }), null);
    assert.equal(lectureTimeRange(null), null);
    assert.equal(lectureTimeRange({ rescsd: '無' }), null);
  });
});

/* -------------------------------------------------------------------------- */
/* countdown                                                                   */
/* -------------------------------------------------------------------------- */

describe('countdown 倒數文字與單位國際化', () => {
  const now = at(2026, 11, 4, 12, 0);

  it('未開始時回傳空字串', () => {
    assert.equal(countdown(now, now), '');
    assert.equal(countdown(now - 1, now), '');
  });

  it('以天與小時顯示長倒數', () => {
    const target = now + 86_400_000 + 3 * 3_600_000;
    assert.equal(countdown(target, now), '1 天 3 小時');
  });

  it('以小時與分鐘顯示中短倒數', () => {
    assert.equal(countdown(now + 2 * 3_600_000, now), '2 小時 0 分');
    assert.equal(countdown(now + 3_600_000 + 25 * 60_000, now), '1 小時 25 分');
  });

  it('不足一分鐘仍顯示 1 分，避免空白', () => {
    assert.equal(countdown(now + 30_000, now), '1 分');
  });

  it('英文介面可傳入英文單位，不洩漏中文', () => {
    const units = { day: 'd', hour: 'h', minute: 'm' };
    assert.equal(countdown(now + 2 * 3_600_000, now, units), '2h 0m');
    assert.equal(countdown(now + 86_400_000 + 3 * 3_600_000, now, units), '1d 3h');
  });

  it('接受 Date 物件與非法輸入', () => {
    assert.equal(countdown(new Date(now + 3_600_000), new Date(now)), '1 小時 0 分');
    assert.equal(countdown('not-a-number', now), '');
    assert.equal(countdown(now + 3_600_000, 'bad'), '');
  });
});

/* -------------------------------------------------------------------------- */
/* findConflict                                                                */
/* -------------------------------------------------------------------------- */

describe('findConflict 衝堂判定（半開區間）', () => {
  const day = '2026/11/04';
  const booked = {
    eid01: 'A001',
    title: '已報名講座',
    startAt: at(2026, 11, 4, 18, 0),
    endAt: at(2026, 11, 4, 20, 0),
    timeText: '18:00–20:00'
  };

  it('重疊時段回傳衝突與對方標題', () => {
    const row = lectureRow('B001', [], { date: day, start: '19:00', end: '21:00' });
    const conflict = findConflict(row, [booked]);
    assert.ok(conflict);
    assert.equal(conflict.withTitle, '已報名講座');
    assert.equal(conflict.timeText, '18:00–20:00');
  });

  it('相鄰時段不算衝堂', () => {
    const before = lectureRow('B002', [], { date: day, start: '16:00', end: '18:00' });
    const after = lectureRow('B003', [], { date: day, start: '20:00', end: '22:00' });
    assert.equal(findConflict(before, [booked]), null);
    assert.equal(findConflict(after, [booked]), null);
  });

  it('同一課程代碼不視為衝堂', () => {
    const same = lectureRow('A001', [], { date: day, start: '18:30', end: '19:30' });
    assert.equal(findConflict(same, [booked]), null);
  });

  it('事件缺少 endAt 時以契約預設 2 小時補齊', () => {
    const noEnd = { eid01: 'C001', title: '無結束時間', startAt: at(2026, 11, 4, 18, 0) };
    const row = lectureRow('B004', [], { date: day, start: '19:00', end: '19:30' });
    assert.ok(findConflict(row, [noEnd]));
  });

  it('可覆寫 fallbackMs 縮短預設長度', () => {
    const noEnd = { eid01: 'C002', title: '無結束時間', startAt: at(2026, 11, 4, 18, 0) };
    const row = lectureRow('B005', [], { date: day, start: '19:00', end: '19:30' });
    assert.equal(findConflict(row, [noEnd], 30 * 60_000), null);
  });

  it('忽略缺少 startAt 的事件與非法輸入', () => {
    const row = lectureRow('B006', [], { date: day, start: '19:00', end: '19:30' });
    assert.equal(findConflict(row, [{ eid01: 'D001', title: '壞資料' }]), null);
    assert.equal(findConflict(row, null), null);
    assert.equal(findConflict(row, [null, 'x']), null);
  });

  it('候選講座沒有日期時不判定衝堂', () => {
    assert.equal(findConflict({ eid01: 'E001', stime: '19:00' }, [booked]), null);
  });
});

/* -------------------------------------------------------------------------- */
/* selectCalendarSource                                                        */
/* -------------------------------------------------------------------------- */

describe('selectCalendarSource 行事曆來源語意', () => {
  const snapshot = [{ eid01: 'SNAP', title: '伺服器快照' }];

  it('空陣列代表確實沒有行程，必須勝過伺服器快照', () => {
    const empty = [];
    const selected = selectCalendarSource(empty, snapshot);
    assert.equal(selected, empty);
    assert.equal(selected.length, 0);
  });

  it('null 或 undefined 才回退伺服器快照', () => {
    assert.equal(selectCalendarSource(null, snapshot), snapshot);
    assert.equal(selectCalendarSource(undefined, snapshot), snapshot);
  });

  it('兩邊都不是陣列時回傳空陣列', () => {
    assert.deepEqual(selectCalendarSource(null, null), []);
    assert.deepEqual(selectCalendarSource('x', { length: 1 }), []);
  });

  it('前端快取有資料時優先使用', () => {
    const local = [{ eid01: 'LOCAL' }];
    assert.equal(selectCalendarSource(local, snapshot), local);
  });
});

/* -------------------------------------------------------------------------- */
/* extractLiteracies                                                          */
/* -------------------------------------------------------------------------- */

describe('extractLiteracies 素養標籤提取', () => {
  it('同時辨識 chk4..chk7 與 chk4_flg..chk7_flg，並回傳中文素養名稱', () => {
    assert.deepEqual(extractLiteracies({ chk4_flg: 'Y', chk6: 'Y' }), ['健康力', '創新力']);
  });

  it('前端直接使用領域模組，不再自行硬編碼旗標對應', () => {
    assert.match(appSource, /extractLiteracies/);
    assert.ok(!appSource.includes('getLectureLiteracies'), 'app.js 不應保留重複的素養解析實作');
  });
});

/* -------------------------------------------------------------------------- */
/* computeGraduationStats                                                      */
/* -------------------------------------------------------------------------- */

describe('computeGraduationStats 畢業素養統計', () => {
  it('單場多素養各別累計，但總場次只算 1 場', () => {
    const events = [
      { literacies: ['健康力', '關懷力', '創新力', '卓越力'] },
      { literacies: ['健康力', '關懷力'] },
      { chk4: 'Y', chk4_flg: 'N' }
    ];
    const stats = computeGraduationStats({ events, history: {}, thresholds: GRADUATION_THRESHOLDS });
    assert.equal(stats.current.total, 3);
    assert.equal(stats.current.health, 3);
    assert.equal(stats.current.care, 2);
    assert.equal(stats.current.innovation, 1);
    assert.equal(stats.current.excellence, 1);
    assert.equal(stats.totalCompleted, 3);
  });

  it('同時辨識 chk4..chk7 與 chk4_flg..chk7_flg 兩組旗標', () => {
    const events = [
      { chk4: 'Y', chk5_flg: 'Y', chk6_flg: 1, chk7: 'N' },
      { chk4_flg: true, chk5: 'y', chk6: 'Y', chk7_flg: 'Y' }
    ];
    const stats = computeGraduationStats({ events });
    assert.equal(stats.current.health, 2);
    assert.equal(stats.current.care, 2);
    assert.equal(stats.current.innovation, 2);
    assert.equal(stats.current.excellence, 1);
  });

  it('合併歷年補登場次並計算缺額', () => {
    const events = [
      { literacies: ['健康力', '關懷力'] },
      { literacies: ['健康力'] }
    ];
    const stats = computeGraduationStats({
      events,
      history: { health: 0, care: 1, innovation: 0, excellence: 2, total: 5 }
    });
    assert.equal(stats.history.total, 5);
    assert.equal(stats.totals.health, 2);
    assert.equal(stats.totals.care, 2);
    assert.equal(stats.totals.innovation, 0);
    assert.equal(stats.totals.excellence, 2);
    assert.equal(stats.totalCompleted, 7);
    assert.deepEqual(stats.deficiencies, [
      { id: 'innovation', name: '創新力', need: 2 }
    ]);
    assert.equal(stats.isTotalMet, false);
    assert.equal(stats.isAllMet, false);
  });

  it('總場次已達標但素養不足時，isAllMet 仍為 false', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 2, innovation: 2, excellence: 0, total: 8 }
    });
    assert.equal(stats.isTotalMet, true);
    assert.equal(stats.isAllMet, false);
    assert.deepEqual(stats.deficiencies, [
      { id: 'excellence', name: '卓越力', need: 2 }
    ]);
  });

  it('全部達標時 isAllMet 為 true 且沒有缺額', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 2, innovation: 2, excellence: 2, total: 8 }
    });
    assert.equal(stats.isTotalMet, true);
    assert.equal(stats.isAllMet, true);
    assert.deepEqual(stats.deficiencies, []);
  });

  it('伺服器可覆寫門檻，非法值回退共用契約', () => {
    const stats = computeGraduationStats({
      thresholds: { total: 12, health: 5, care: 0, innovation: -1 }
    });
    assert.equal(stats.threshold.total, 12);
    assert.equal(stats.threshold.health, 5);
    assert.equal(stats.threshold.care, GRADUATION_THRESHOLDS.care);
    assert.equal(stats.threshold.innovation, GRADUATION_THRESHOLDS.innovation);
  });

  it('歷年總場次未填時以各素養加總推算', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 1, innovation: 0, excellence: 3 }
    });
    assert.equal(stats.history.total, 6);
    assert.equal(stats.totalCompleted, 6);
  });

  it('忽略非法事件與負數歷年場次', () => {
    const stats = computeGraduationStats({
      events: [null, 'x', {}, { literacies: ['健康力'] }],
      history: { health: -3, care: 'bad', total: -1 }
    });
    assert.equal(stats.current.total, 2);
    assert.equal(stats.current.health, 1);
    assert.equal(stats.history.health, 0);
    assert.equal(stats.history.care, 0);
    assert.equal(stats.history.total, 0);
  });

  it('完全缺少任何輸入時仍回傳完整結構', () => {
    const stats = computeGraduationStats();
    assert.equal(stats.totalCompleted, 0);
    assert.equal(stats.isAllMet, false);
    assert.deepEqual(stats.current, { health: 0, care: 0, innovation: 0, excellence: 0, total: 0 });
  });
});

/* -------------------------------------------------------------------------- */
/* pickOptimalPlan                                                             */
/* -------------------------------------------------------------------------- */

describe('pickOptimalPlan 最速畢業選課路線', () => {
  it('以最少場次補齊四大素養與總場次', () => {
    const stats = computeGraduationStats({});
    const candidates = [
      lectureRow('1151001', ['健康力', '關懷力'], { date: '2026/11/04' }),
      lectureRow('1151002', ['健康力'], { date: '2026/11/05' }),
      lectureRow('1151003', ['關懷力'], { date: '2026/11/06' }),
      lectureRow('1151004', ['創新力'], { date: '2026/11/07' }),
      lectureRow('1151005', ['創新力'], { date: '2026/11/08' }),
      lectureRow('1151006', ['卓越力'], { date: '2026/11/09' }),
      lectureRow('1151007', ['卓越力'], { date: '2026/11/10' }),
      lectureRow('1151008', ['健康力'], { date: '2026/11/11' }),
      lectureRow('1151009', ['創新力'], { date: '2026/11/12' })
    ];

    const plan = pickOptimalPlan({ stats, candidates, calendar: [] });
    assert.equal(plan.picks.length, 8);
    assert.equal(plan.complete, true);
    assert.equal(plan.remainingTotal, 0);
    assert.deepEqual(plan.remaining, { health: 0, care: 0, innovation: 0, excellence: 0 });
    assert.deepEqual(
      plan.picks.map((row) => row.eid01),
      ['1151001', '1151002', '1151003', '1151004', '1151005', '1151006', '1151007', '1151008']
    );
  });

  it('多素養講座優先於單素養講座', () => {
    const stats = computeGraduationStats({});
    const candidates = [
      lectureRow('1152001', ['健康力'], { date: '2026/11/04', start: '09:00', end: '10:00' }),
      lectureRow('1152002', ['健康力', '關懷力'], { date: '2026/11/04' })
    ];
    const plan = pickOptimalPlan({ stats, candidates, calendar: [] });
    assert.equal(plan.picks[0].eid01, '1152002');
  });

  it('排除已報名、已額滿、已截止與現場報名場次', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 2, innovation: 2, excellence: 2, total: 7 }
    });
    const candidates = [
      lectureRow('1153001', ['健康力'], { date: '2026/11/04', cnt: 1 }),
      lectureRow('1153002', ['健康力'], { date: '2026/11/05', canapp: 'N2' }),
      lectureRow('1153003', ['健康力'], { date: '2026/11/06', canapp: 'C' }),
      lectureRow('1153004', ['健康力'], { date: '2026/11/07', canapp: 'D' }),
      lectureRow('1153005', ['健康力'], { date: '2026/11/08' })
    ];
    const calendar = [
      { eid01: '1153006', title: '已報名', startAt: at(2026, 11, 9, 9, 0), endAt: at(2026, 11, 9, 10, 0) }
    ];
    candidates.push(lectureRow('1153006', ['健康力'], { date: '2026/11/09', start: '09:00', end: '10:00' }));

    const plan = pickOptimalPlan({ stats, candidates, calendar });
    assert.deepEqual(plan.picks.map((row) => row.eid01), ['1153005']);
    assert.equal(plan.complete, true);
  });

  it('避開與已報名行程衝堂的場次', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 2, innovation: 2, excellence: 2, total: 7 }
    });
    const candidates = [
      lectureRow('1154001', ['健康力'], { date: '2026/11/04', start: '18:00', end: '20:00' }),
      lectureRow('1154002', ['健康力'], { date: '2026/11/05', start: '18:00', end: '20:00' })
    ];
    const calendar = [
      { eid01: 'X001', title: '既有行程', startAt: at(2026, 11, 4, 18, 0), endAt: at(2026, 11, 4, 20, 0) }
    ];
    const plan = pickOptimalPlan({ stats, candidates, calendar });
    assert.deepEqual(plan.picks.map((row) => row.eid01), ['1154002']);
  });

  it('推薦組合彼此不衝堂，衝突時寧可不足也不硬塞', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 2, innovation: 2, excellence: 2, total: 6 }
    });
    const candidates = [
      lectureRow('1155001', [], { date: '2026/11/04', start: '18:00', end: '20:00' }),
      lectureRow('1155002', [], { date: '2026/11/04', start: '19:00', end: '21:00' })
    ];
    const plan = pickOptimalPlan({ stats, candidates, calendar: [] });
    assert.equal(plan.picks.length, 1);
    assert.equal(plan.picks[0].eid01, '1155001');
    assert.equal(plan.remainingTotal, 1);
    assert.equal(plan.complete, false);
  });

  it('同一輸入永遠得到同一組推薦（決定性）', () => {
    const stats = computeGraduationStats({});
    const candidates = [
      lectureRow('1156003', ['創新力'], { date: '2026/11/06' }),
      lectureRow('1156001', ['健康力'], { date: '2026/11/04' }),
      lectureRow('1156002', ['關懷力'], { date: '2026/11/05' }),
      lectureRow('1156004', ['卓越力'], { date: '2026/11/07' })
    ];
    const first = pickOptimalPlan({ stats, candidates, calendar: [] });
    const second = pickOptimalPlan({ stats, candidates, calendar: [] });
    assert.deepEqual(first, second);
  });

  it('套用呼叫端提供的 filter', () => {
    const stats = computeGraduationStats({
      history: { health: 2, care: 2, innovation: 2, excellence: 2, total: 7 }
    });
    const candidates = [
      lectureRow('1157001', ['健康力'], { date: '2026/11/04' }),
      lectureRow('1157002', ['健康力'], { date: '2026/11/05' })
    ];
    const plan = pickOptimalPlan({
      stats,
      candidates,
      calendar: [],
      filter: (row) => row.eid01 !== '1157001'
    });
    assert.deepEqual(plan.picks.map((row) => row.eid01), ['1157002']);
  });

  it('缺少統計資料時回傳空計畫而非拋錯', () => {
    const plan = pickOptimalPlan();
    assert.deepEqual(plan.picks, []);
    assert.equal(plan.remainingTotal, 0);
    assert.equal(plan.complete, false);
    assert.deepEqual(plan.remaining, { health: 0, care: 0, innovation: 0, excellence: 0 });
  });
});

/* -------------------------------------------------------------------------- */
/* buildIcs                                                                    */
/* -------------------------------------------------------------------------- */

describe('buildIcs iCalendar 匯出', () => {
  const now = at(2026, 11, 4, 12, 0);
  const event = {
    eid01: '1151074',
    title: '生成式 AI 與人文',
    speaker: '王小明',
    place: '圖書館 3F 演講廳',
    startAt: at(2026, 11, 4, 18, 0),
    endAt: at(2026, 11, 4, 20, 0),
    literacies: ['健康力', '創新力']
  };

  it('相同事件與 now 產生完全相同的位元組', () => {
    assert.equal(buildIcs([event], now), buildIcs([event], now));
  });

  it('UID 為決定性格式 asia-lecture-<key>@asia.edu.tw', () => {
    const ics = buildIcs([event], now);
    assert.ok(ics.includes('UID:asia-lecture-1151074@asia.edu.tw'));
    assert.equal(ics.match(/^UID:/gm).length, 1);
  });

  it('缺少課程代號時以固定欄位雜湊，重複呼叫仍一致', () => {
    const noId = { ...event, eid01: '' };
    const first = buildIcs([noId], now);
    const second = buildIcs([noId], now);
    assert.equal(first, second);
    const uid = first.match(/^UID:asia-lecture-(h[0-9a-z]+)@asia\.edu\.tw$/m);
    assert.ok(uid, '應產生雜湊 UID');
    assert.ok(uid[1].length > 1);
  });

  it('不同標題在無課程代號時產生不同 UID', () => {
    const a = buildIcs([{ ...event, eid01: '', title: '講座 A' }], now);
    const b = buildIcs([{ ...event, eid01: '', title: '講座 B' }], now);
    const uid = (ics) => ics.match(/^UID:(.+)$/m)[1];
    assert.notEqual(uid(a), uid(b));
  });

  it('DTSTAMP、DTSTART、DTEND 使用 UTC 格式', () => {
    const ics = buildIcs([event], now);
    assert.ok(ics.includes(`DTSTAMP:${icsStamp(now)}`));
    assert.ok(ics.includes(`DTSTART:${icsStamp(event.startAt)}`));
    assert.ok(ics.includes(`DTEND:${icsStamp(event.endAt)}`));
  });

  it('缺少結束時間時以契約 2 小時補齊', () => {
    const ics = buildIcs([{ ...event, endAt: 0 }], now);
    assert.ok(ics.includes(`DTEND:${icsStamp(event.startAt + MISSING_END_FALLBACK_MS)}`));
  });

  it('結束時間早於開始時間時同樣補齊 2 小時', () => {
    const ics = buildIcs([{ ...event, endAt: event.startAt - 1000 }], now);
    assert.ok(ics.includes(`DTEND:${icsStamp(event.startAt + MISSING_END_FALLBACK_MS)}`));
  });

  it('所有內容行不超過 75 octets，續行以空白開頭', () => {
    const long = {
      ...event,
      title: '這是一場標題非常非常長的通識講座，用來驗證 RFC 5545 的折行規則是否正確處理中文多位元組字元',
      place: '亞洲大學圖書館三樓國際會議廳與資訊大樓演講廳'
    };
    const ics = buildIcs([long], now);
    const lines = ics.split('\r\n').filter((line) => line.length > 0);
    for (const line of lines) {
      assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `行超過 75 octets：${line}`);
    }
    assert.ok(lines.some((line) => line.startsWith(' ')), '長行應該出現續行');
    assert.ok(ics.includes('SUMMARY:'), '折行後仍應可還原 SUMMARY');
  });

  it('折行還原後可取得完整標題', () => {
    const longTitle = '通識講座'.repeat(20);
    const ics = buildIcs([{ ...event, title: longTitle }], now);
    const unfolded = ics.replace(/\r\n[ \t]/g, '');
    assert.ok(unfolded.includes(`SUMMARY:${longTitle} [健康力、創新力]`));
  });

  it('跳脫逗號、分號、反斜線與換行', () => {
    const tricky = {
      ...event,
      title: 'A, B; C\\D',
      speaker: '講者\n第二行',
      place: '地點; 分館'
    };
    const ics = buildIcs([tricky], now).replace(/\r\n[ \t]/g, '');
    assert.ok(ics.includes('SUMMARY:A\\, B\\; C\\\\D [健康力、創新力]'));
    assert.ok(ics.includes('LOCATION:地點\\; 分館'));
    assert.ok(ics.includes('講者\\n第二行'));
  });

  it('空事件或非法事件仍產生合法 VCALENDAR', () => {
    for (const input of [[], [null, 'x'], null]) {
      const ics = buildIcs(input, now);
      assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
      assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
      assert.ok(!ics.includes('BEGIN:VEVENT'));
    }
  });
});

/* -------------------------------------------------------------------------- */
/* app.js / index.html 接線                                                    */
/* -------------------------------------------------------------------------- */

describe('index.html 與 app.js 接線', () => {
  const htmlActions = new Set(
    [...htmlSource.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1])
  );
  const appActions = new Set(
    [...appSource.matchAll(/data-action="([^"]+)"/g)].map((match) => match[1])
  );
  const handlers = new Set(
    [...appSource.matchAll(/action === '([^']+)'/g)].map((match) => match[1])
  );

  it('index.html 以 type=module 載入 app.js v5.2', () => {
    assert.match(htmlSource, /<script type="module" src="\.\/app\.js\?v=5\.2"><\/script>/);
    assert.ok(!htmlSource.includes('app.js?v=5.1'));
  });

  it('index.html 的每個 data-action 都有對應處理器', () => {
    for (const action of htmlActions) {
      assert.ok(handlers.has(action), `index.html 的 data-action="${action}" 沒有處理器`);
    }
  });

  it('app.js 動態產生的每個 data-action 都有對應處理器', () => {
    for (const action of appActions) {
      assert.ok(handlers.has(action), `app.js 產生的 data-action="${action}" 沒有處理器`);
    }
  });

  it('app.js 使用的靜態 DOM id 全部存在於 index.html', () => {
    const htmlIds = new Set(
      [...htmlSource.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1])
    );
    const usedIds = new Set(
      [...appSource.matchAll(/\$\(\s*'#([A-Za-z][A-Za-z0-9_-]*)'\s*\)/g)].map((match) => match[1])
    );
    assert.ok(usedIds.size > 0);
    for (const id of usedIds) {
      assert.ok(htmlIds.has(id), `app.js 使用的 #${id} 不存在於 index.html`);
    }
  });

  it('index.html 沒有重複 id', () => {
    const ids = [...htmlSource.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('app.js 從 domain/core.mjs 匯入所有純計算', () => {
    assert.match(appSource, /from '\.\/domain\/core\.mjs'/);
    for (const name of [
      'buildIcs',
      'computeGraduationStats',
      'countdown',
      'esc',
      'findConflict',
      'pickOptimalPlan',
      'selectCalendarSource'
    ]) {
      assert.match(appSource, new RegExp(`\\b${name}\\b`), `app.js 應使用 ${name}`);
    }
  });

  it('app.js 從 contract.mjs 匯入門檻與結束時間預設值', () => {
    assert.match(appSource, /from '\.\/contract\.mjs'/);
    assert.match(appSource, /\bGRADUATION_THRESHOLDS\b/);
    assert.match(appSource, /\bMISSING_END_FALLBACK_MS\b/);
  });

  it('前端不再自帶 parseYmd / parseHm 等重複邏輯', () => {
    assert.ok(!/function\s+parseYmd/.test(appSource));
    assert.ok(!/function\s+parseHm/.test(appSource));
    assert.ok(!appSource.includes('DAY_SHORT'));
    assert.ok(!/7200_?000/.test(appSource), 'app.js 不應出現 7200000 字面量');
  });

  it('畢業門檻文案的數字全部來自共用契約', () => {
    assert.match(appSource, /GRADUATION_THRESHOLDS\.total/);
    assert.match(appSource, /applyThresholdCopy\(\);/);
    assert.ok(!appSource.includes('≥8'));
    assert.ok(!appSource.includes('底限 8 場'));
  });

  it('衝堂判定明確傳入契約的 2 小時預設值', () => {
    assert.match(appSource, /findConflict\(row, currentCalendar\(\), MISSING_END_FALLBACK_MS\)/);
  });

  it('行事曆來源一律經 selectCalendarSource，空陣列不會回退舊快照', () => {
    const matches = [...appSource.matchAll(/selectCalendarSource\(S\.calEvents, snap\?\.calendar\)/g)];
    assert.ok(matches.length >= 2, '畢業統計與目前行程都應使用同一來源選擇器');
    assert.ok(!appSource.includes('S.calEvents.length ? S.calEvents'));
  });

  it('複製課表以複本排序，不就地改動 S.calEvents', () => {
    assert.ok(!appSource.includes('S.calEvents.sort('));
    assert.ok(appSource.includes('[...events]'));
    assert.match(appSource, /\.sort\(\(a, b\) => a\.startAt - b\.startAt\)/);
  });

  it('輪詢簽名涵蓋課程名稱、時間、地點與講者', () => {
    const lectures = signatureBlock(appSource, 'lectures');
    for (const field of ['rescnm', 'resdat', 'locale', 'teachm', 'reseid', 'eid']) {
      assert.ok(lectures.includes(field), `講座簽名缺少 ${field}`);
    }
    assert.ok(lectures.includes('calendarSignature(currentCalendar(snap))'), '講座簽名缺少行程指紋');

    const targets = signatureBlock(appSource, 'targets');
    for (const field of ['rescnm', 'resdat', 'locale', 'teachm', 'reseid', 'eid']) {
      assert.ok(targets.includes(field), `目標簽名缺少 ${field}`);
    }
    assert.ok(targets.includes('Math.floor(Date.now() / 60_000)'), '目標簽名缺少倒數分鐘桶');

    const calendar = signatureBlock(appSource, 'calendar');
    for (const field of ['title', 'place', 'startAt', 'endAt', 'literacies', 'hasConflict']) {
      assert.ok(calendar.includes(field), `行事曆簽名缺少 ${field}`);
    }

    const schedule = signatureBlock(appSource, 'schedule');
    for (const field of ['id', 'mode', 'enabled', 'lastStartAt']) {
      assert.ok(schedule.includes(field), `排程簽名缺少 ${field}`);
    }
  });

  it('iCal 匯出使用 core.buildIcs', () => {
    assert.match(appSource, /buildIcs\(events\)/);
  });

  it('排程時間不直接顯示伺服器回傳的中文標籤', () => {
    assert.match(appSource, /nextScheduleText\(schedule\.nextStartAt\)/);
    assert.ok(!appSource.includes('nextStartLabel'));
    assert.ok(!appSource.includes(".split('・')"));
  });

  it('星期文字由 startAt 換算，不直接顯示中文 weekdayLabel', () => {
    assert.match(appSource, /const weekdayText = \(event\)/);
    const usages = [...appSource.matchAll(/weekdayText\(ev\)/g)];
    assert.ok(usages.length >= 3, '日曆、近期行程與複製課表都應使用 weekdayText');
  });

  it('純文字課表與日曆標題的素養標籤會依語言轉換', () => {
    assert.match(appSource, /function literacyText\(label\)/);
    const usages = [...appSource.matchAll(/\.map\(literacyText\)/g)];
    assert.ok(usages.length >= 3, '複製課表、日曆標題與提示訊息都應轉換素養標籤');
  });

  it('搶課目標狀態由 kind 轉換語言，不直接顯示引擎中文 statusText', () => {
    assert.match(appSource, /function targetStatusText\(target\)/);
    assert.match(appSource, /targetStatusText\(target\)/);
    assert.ok(!appSource.includes('esc(target.statusText)'));
  });

  it('全專案前端檔案沒有表情符號', () => {
    for (const [name, source] of [
      ['public/domain/core.mjs', coreSource],
      ['public/app.js', appSource],
      ['public/index.html', htmlSource],
      ['public/sw.js', swSource]
    ]) {
      assert.ok(!/\p{Extended_Pictographic}/u.test(source), `${name} 不應包含表情符號`);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* I18N                                                                        */
/* -------------------------------------------------------------------------- */

describe('I18N 雙語字典完整性', () => {
  const I18N = new Function(`return (${extractObjectLiteral(appSource, 'const I18N = {')});`)();
  const zhKeys = Object.keys(I18N.zh);
  const enKeys = Object.keys(I18N.en);

  it('中文與英文鍵數一致且沒有缺漏', () => {
    assert.equal(zhKeys.length, enKeys.length);
    assert.deepEqual([...zhKeys].sort(), [...enKeys].sort());
  });

  it('每個文案的佔位符在兩種語言完全相同', () => {
    const placeholders = (text) =>
      [...String(text).matchAll(/\{([A-Za-z0-9_]+)\}/g)]
        .map((match) => match[1])
        .sort();
    for (const key of zhKeys) {
      assert.deepEqual(
        placeholders(I18N.zh[key]),
        placeholders(I18N.en[key]),
        `${key} 的中英文佔位符不一致`
      );
    }
  });

  it('index.html 的 data-i18n 鍵全部存在', () => {
    const keys = new Set(
      [...htmlSource.matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1])
    );
    for (const key of keys) {
      assert.ok(key in I18N.zh, `index.html 的 data-i18n="${key}" 不存在於字典`);
    }
  });

  it('index.html 的 data-i18n-placeholder 與 data-i18n-title 鍵全部存在', () => {
    const keys = [
      ...[...htmlSource.matchAll(/data-i18n-placeholder="([^"]+)"/g)].map((match) => match[1]),
      ...[...htmlSource.matchAll(/data-i18n-title="([^"]+)"/g)].map((match) => match[1])
    ];
    for (const key of keys) {
      assert.ok(key in I18N.zh, `index.html 的 ${key} 不存在於字典`);
    }
  });

  it('app.js 使用的 t() 與 tf() 鍵全部存在', () => {
    const tKeys = new Set(
      [...appSource.matchAll(/\bt\(\s*'([^']+)'/g)].map((match) => match[1])
    );
    const tfKeys = new Set(
      [...appSource.matchAll(/\btf\(\s*'([^']+)'/g)].map((match) => match[1])
    );
    for (const key of [...tKeys, ...tfKeys]) {
      if (key === 'st_') continue; // 動態組鍵：t('st_' + code)
      assert.ok(key in I18N.zh, `app.js 使用的文案鍵 ${key} 不存在`);
    }
  });

  it('英文介面沒有洩漏中文字元（語言切換按鈕除外）', () => {
    for (const [key, value] of Object.entries(I18N.en)) {
      if (key === 'lang_btn') continue;
      assert.ok(!/[\u4e00-\u9fff]/.test(value), `英文文案 ${key} 洩漏中文：${value}`);
    }
  });

  it('畢業門檻文案使用契約變數而不是固定數字', () => {
    assert.ok(I18N.zh.grad_desc.includes('{total}'));
    assert.ok(I18N.zh.grad_desc.includes('{per}'));
    assert.ok(I18N.en.grad_desc.includes('{total}'));
    assert.ok(I18N.en.grad_desc.includes('{per}'));
    assert.ok(I18N.zh.grad_threshold_sub.includes('{total}'));
    assert.ok(I18N.en.grad_threshold_sub.includes('{total}'));
    assert.ok(I18N.zh.grad_met_total.includes('{n}'));
    assert.ok(I18N.en.grad_met_total.includes('{n}'));
  });

  it('英文介面不得用中文全形標點拆字串', () => {
    assert.ok(!appSource.includes(".split('・')"));
    assert.ok(!appSource.includes('.split("，")'));
    assert.ok(!appSource.includes(".split('、')"));
  });
});

/* -------------------------------------------------------------------------- */
/* Service Worker                                                              */
/* -------------------------------------------------------------------------- */

describe('public/sw.js 離線快取行為', () => {
  const CACHE_NAME = 'asia-lecture-grabber-v12';

  /** 建立可實際觸發 install / activate / fetch 的 Service Worker 沙箱。 */
  function createHarness() {
    const handlers = new Map();
    const calls = {
      addAll: [],
      put: [],
      match: [],
      deleted: [],
      opened: [],
      skipWaiting: 0,
      claim: 0
    };
    const stores = new Map();
    const state = {
      cacheNames: [],
      fetchImpl: async () => {
        throw new Error('offline');
      }
    };

    const normalize = (input) => {
      const raw = typeof input === 'string' ? input : String(input?.url ?? '');
      return raw.replace(/^https?:\/\/[^/]+/, '') || '/';
    };
    const lookupKey = (input, options) => {
      const key = normalize(input);
      return options && options.ignoreSearch ? key.split('?')[0] : key;
    };

    const makeCache = (name) => ({
      addAll: async (urls) => {
        calls.addAll.push({ name, urls: [...urls] });
        for (const url of urls) {
          stores.set(normalize(url), new Response(`cached:${url}`, { status: 200 }));
        }
      },
      put: async (request, response) => {
        calls.put.push({ name, url: normalize(request) });
        stores.set(normalize(request), response);
      },
      match: async (request, options = {}) => stores.get(lookupKey(request, options))
    });

    const caches = {
      open: async (name) => {
        calls.opened.push(name);
        return makeCache(name);
      },
      keys: async () => [...state.cacheNames],
      delete: async (name) => {
        calls.deleted.push(name);
        return true;
      },
      match: async (request, options = {}) => {
        calls.match.push({ key: normalize(request), options });
        return stores.get(lookupKey(request, options));
      }
    };

    const self = {
      addEventListener: (type, handler) => handlers.set(type, handler),
      skipWaiting: () => {
        calls.skipWaiting += 1;
        return Promise.resolve();
      },
      clients: {
        claim: () => {
          calls.claim += 1;
          return Promise.resolve();
        }
      }
    };

    const sandbox = {
      self,
      caches,
      fetch: (...args) => state.fetchImpl(...args),
      Response,
      URL,
      console,
      setTimeout,
      clearTimeout
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(swSource, sandbox, { filename: 'public/sw.js' });

    const fire = (type, event) => {
      const handler = handlers.get(type);
      assert.ok(handler, `Service Worker 缺少 ${type} 事件`);
      handler(event);
      return event;
    };

    return {
      calls,
      stores,
      state,
      self,
      handlers,
      fire,
      cached(url, body = `cached:${url}`) {
        stores.set(normalize(url), new Response(body, { status: 200 }));
      }
    };
  }

  /** 建立 fetch 事件；respondWith 的值由 promise 取得。 */
  function makeFetchEvent(request) {
    const event = {
      request,
      response: undefined,
      waits: [],
      waitUntil(value) {
        event.waits.push(value);
      },
      respondWith(value) {
        event.response = value;
      }
    };
    return event;
  }

  function request(url, options = {}) {
    return {
      url,
      method: options.method || 'GET',
      mode: options.mode || 'cors'
    };
  }

  it('CACHE_NAME 升級為 v12 並預先快取契約與領域模組', () => {
    assert.match(swSource, /const CACHE_NAME = 'asia-lecture-grabber-v12'/);
    for (const asset of ['/contract.mjs', '/domain/core.mjs', '/app.js', '/index.html']) {
      assert.ok(swSource.includes(`'${asset}'`), `PRECACHE 缺少 ${asset}`);
    }
  });

  it('install 會預先快取所有資產並立即接手', async () => {
    const harness = createHarness();
    let pending;
    harness.fire('install', {
      waitUntil: (value) => {
        pending = value;
      }
    });
    await pending;

    assert.equal(harness.calls.addAll.length, 1);
    assert.equal(harness.calls.addAll[0].name, CACHE_NAME);
    assert.deepEqual(harness.calls.addAll[0].urls, [
      '/',
      '/index.html',
      '/style.css',
      '/app.js',
      '/contract.mjs',
      '/domain/core.mjs',
      '/icon.svg',
      '/icon-192.png',
      '/icon-512.png',
      '/manifest.webmanifest'
    ]);
    assert.equal(harness.calls.skipWaiting, 1);
  });

  it('activate 刪除舊版快取並接管頁面', async () => {
    const harness = createHarness();
    harness.state.cacheNames = ['asia-lecture-grabber-v11', CACHE_NAME, 'other-cache'];
    let pending;
    harness.fire('activate', {
      waitUntil: (value) => {
        pending = value;
      }
    });
    await pending;

    assert.deepEqual(harness.calls.deleted, ['asia-lecture-grabber-v11', 'other-cache']);
    assert.equal(harness.calls.claim, 1);
  });

  it('API 離線時回傳 503 JSON', async () => {
    const harness = createHarness();
    const event = makeFetchEvent(request('http://127.0.0.1:5199/api/state'));
    harness.fire('fetch', event);
    const response = await event.response;

    assert.equal(response.status, 503);
    assert.match(response.headers.get('Content-Type'), /application\/json/);
    const body = await response.json();
    assert.match(body.error, /離線/);
  });

  it('靜態資源離線時以 ignoreSearch 命中預先快取', async () => {
    const harness = createHarness();
    harness.cached('/app.js');
    const event = makeFetchEvent(request('http://127.0.0.1:5199/app.js?v=5.2'));
    harness.fire('fetch', event);
    const response = await event.response;

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'cached:/app.js');
    const match = harness.calls.match.find((item) => item.key === '/app.js?v=5.2');
    assert.ok(match, '應該嘗試比對帶查詢字串的請求');
    assert.equal(match.options.ignoreSearch, true);
  });

  it('導覽請求離線時回退預先快取的 index.html', async () => {
    const harness = createHarness();
    harness.cached('/index.html');
    const event = makeFetchEvent(request('http://127.0.0.1:5199/calendar', { mode: 'navigate' }));
    harness.fire('fetch', event);
    const response = await event.response;

    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'cached:/index.html');
    const indexMatch = harness.calls.match.find((item) => item.key === '/index.html');
    assert.ok(indexMatch);
    assert.equal(indexMatch.options.ignoreSearch, true);
  });

  it('離線且無快取的非導覽請求回傳 504', async () => {
    const harness = createHarness();
    const event = makeFetchEvent(request('http://127.0.0.1:5199/missing.js'));
    harness.fire('fetch', event);
    const response = await event.response;

    assert.equal(response.status, 504);
    assert.match(await response.text(), /離線/);
  });

  it('導覽請求且 index.html 也未快取時回傳 504', async () => {
    const harness = createHarness();
    const event = makeFetchEvent(request('http://127.0.0.1:5199/calendar', { mode: 'navigate' }));
    harness.fire('fetch', event);
    const response = await event.response;

    assert.equal(response.status, 504);
    assert.match(await response.text(), /離線/);
  });

  it('網路成功時回寫快取', async () => {
    const harness = createHarness();
    const network = {
      status: 200,
      type: 'basic',
      clone() {
        return this;
      }
    };
    harness.state.fetchImpl = async () => network;
    const event = makeFetchEvent(request('http://127.0.0.1:5199/style.css'));
    harness.fire('fetch', event);
    const response = await event.response;
    assert.equal(response, network);

    await Promise.all(event.waits);
    assert.equal(harness.calls.put.length, 1);
    assert.equal(harness.calls.put[0].name, CACHE_NAME);
    assert.equal(harness.calls.put[0].url, '/style.css');
  });

  it('非 GET 請求直接放行，不呼叫 respondWith', () => {
    const harness = createHarness();
    const event = makeFetchEvent(request('http://127.0.0.1:5199/api/login', { method: 'POST' }));
    harness.fire('fetch', event);
    assert.equal(event.response, undefined);
  });
});

/* -------------------------------------------------------------------------- */
/* 瀏覽器煙霧測試                                                              */
/* -------------------------------------------------------------------------- */

/**
 * 最小 DOM 替身：於子行程載入 public/app.js，實際跑完一次輪詢與渲染。
 *
 * 原始碼掃描只能證明「有接線」，無法證明模組載入後不會在 render 階段拋錯；
 * 這裡以可拋棄的暫存檔建立假 DOM，任何未捕捉例外都會讓子行程以非零狀態結束。
 * 夾具不進版控，也不屬於正式程式碼。
 */
const DOM_HARNESS_SOURCE = String.raw`
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const mode = process.env.WEB_SMOKE_MODE || 'basic';
const elements = new Map();

function makeElement(selector) {
  const element = {
    selector,
    dataset: {},
    style: {},
    children: [null],
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      }
    },
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    innerHTML: '',
    placeholder: '',
    className: '',
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    appendChild() {},
    removeChild() {},
    remove() {},
    focus() {},
    blur() {},
    select() {},
    scrollIntoView() {},
    closest() {
      return element;
    },
    querySelector() {
      return makeElement(selector + ' > *');
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 120, height: 24, right: 120, bottom: 24 };
    }
  };
  return element;
}

function query(selector) {
  if (!elements.has(selector)) {
    const element = makeElement(selector);
    if (selector === '#loginForm') {
      element.username = makeElement('#loginForm.username');
      element.password = makeElement('#loginForm.password');
      element.remember = makeElement('#loginForm.remember');
    }
    elements.set(selector, element);
  }
  return elements.get(selector);
}

const define = (name, value) =>
  Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });

define('document', {
  activeElement: null,
  documentElement: makeElement('html'),
  body: makeElement('body'),
  addEventListener() {},
  querySelector: query,
  querySelectorAll() {
    return [];
  },
  createElement: () => makeElement('created'),
  execCommand() {
    return true;
  }
});

define('window', {
  addEventListener() {},
  scrollTo() {},
  matchMedia: () => ({ matches: false }),
  confirm: () => false,
  location: { origin: 'http://127.0.0.1:5199', hash: '' },
  navigator: { standalone: false }
});

define('localStorage', {
  store: new Map(mode.startsWith('en') ? [['au_lang', 'en']] : []),
  getItem(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  },
  setItem(key, value) {
    this.store.set(key, String(value));
  }
});

define('navigator', { language: 'zh-TW', vibrate() {} });
define('history', { replaceState() {} });
define('requestAnimationFrame', (callback) => {
  callback(0);
  return 1;
});
define('cancelAnimationFrame', () => {});

const day = new Date(2026, 10, 4, 18, 30, 0, 0).getTime();
const dayEnd = new Date(2026, 10, 4, 20, 30, 0, 0).getTime();

const base = {
  baseUrl: 'http://127.0.0.1:5199',
  session: { loggedIn: false },
  account: { saved: false, username: '' },
  engine: {
    running: false,
    settings: { intervalMs: 2500, bfree: 'N' },
    targets: [],
    stats: { registrations: 0 },
    logCursor: 0
  },
  schedule: { entries: [], enabled: true },
  calendar: [],
  graduation: {
    history: { health: 0, care: 0, innovation: 0, excellence: 0 },
    threshold: { total: 8, health: 2, care: 2, innovation: 2, excellence: 2 }
  },
  ai: { ready: false },
  notify: { sound: true, desktop: true }
};

const rich = {
  ...base,
  session: { loggedIn: true, emp_nm: '測試員', emp_id: '1151074', emp_rl: '學生', identityVerified: true },
  account: { saved: true, username: '1151074' },
  engine: {
    running: true,
    settings: { intervalMs: 800, bfree: 'Y', stopWhenAllDone: true },
    stats: { registrations: 1 },
    logCursor: 0,
    targets: [
      {
        eid01: '1151074',
        reseid: 'R1',
        eid: 'E1',
        rescnm: '通識講座：人工智慧',
        resdat: '2026/11/04 18:30-20:30',
        locale: '國際會議廳',
        teachm: '王小明',
        literacies: ['健康力', '關懷力'],
        status: 'registered',
        statusText: '已報名',
        kind: 'ok',
        appnum: '35/50',
        note: '',
        openAt: day + 86_400_000
      }
    ]
  },
  schedule: {
    enabled: true,
    driverId: 's1',
    nextStartAt: day + 3_600_000,
    nextStartLabel: '伺服器中文標籤（前端應忽略）',
    entries: [
      { id: 's1', mode: 'open', label: '晚間', leadSec: 15, enabled: true, lastStartAt: day },
      { id: 's2', mode: 'at', startAt: day, stopAt: dayEnd, enabled: false },
      { id: 's3', mode: 'window', days: [1, 2, 3], startTime: '20:00', stopTime: '22:00', enabled: true }
    ]
  },
  calendar: [
    {
      eid01: '1151074',
      eid: 'E1',
      reseid: 'R1',
      title: '通識講座：人工智慧',
      place: '國際會議廳',
      date: '2026-11-04',
      dateText: '2026/11/04',
      time: '18:30',
      timeText: '18:30–20:30',
      startAt: day,
      endAt: dayEnd,
      literacies: ['健康力', '關懷力'],
      dateLabel: '11/4',
      weekdayLabel: '週三',
      hasConflict: false
    }
  ],
  ai: { ready: true, model: 'test-model' }
};

const lectures = [
  {
    eid01: '1151074',
    reseid: 'R1',
    eid: 'E1',
    rescnm: '通識講座：人工智慧',
    sponsr: '通識中心',
    teachm: '王小明',
    resdat: '2026/11/04 18:30-20:30',
    rescsd: '2026/11/04',
    stime: '18:30',
    etime: '20:30',
    locale: '國際會議廳',
    canapp: 'Y',
    appnum: '35/50',
    apptim: '10/01-11/01',
    cnt_10: 0,
    chk4: 'Y',
    chk4_flg: 'Y'
  }
];

const snapshot = mode === 'rich' || mode === 'en-rich' ? rich : base;
const lecturePayload = mode === 'rich' || mode === 'en-rich' ? lectures : [];

define('fetch', async (url) => {
  const target = String(url);
  if (target.startsWith('/api/state')) {
    return new Response(JSON.stringify(snapshot), { status: 200 });
  }
  if (target.startsWith('/api/lectures')) {
    return new Response(JSON.stringify({ lectures: lecturePayload }), { status: 200 });
  }
  if (target.startsWith('/api/logs')) {
    return new Response(JSON.stringify({ logs: [], cursor: 0 }), { status: 200 });
  }
  return new Response(JSON.stringify({}), { status: 200 });
});

process.on('uncaughtException', (error) => {
  console.error('UNCAUGHT', error && error.stack ? error.stack : String(error));
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  console.error('UNHANDLED', error && error.stack ? error.stack : String(error));
  process.exit(1);
});

await import(pathToFileURL(path.join(process.cwd(), 'public/app.js')).href);

await new Promise((resolve) => setTimeout(resolve, 200));

console.log(
  JSON.stringify({
    serverInfo: query('#serverInfo').textContent,
    lectureCount: query('#lectureCount').textContent,
    calMonth: query('#calMonth').textContent,
    interval: query('#telemInterval').textContent,
    totalCount: query('#gradTotalCount').textContent,
    state: document.body.dataset.view || '',
    scheduleNext: query('#scheduleNext').textContent,
    targetHtml: query('#targetBody').innerHTML.slice(0, 80)
  })
);
process.exit(0);`;

const smokeDir = await mkdtemp(join(tmpdir(), 'asia-web-smoke-'));
const smokeHarness = join(smokeDir, 'dom-harness.mjs');
await writeFile(smokeHarness, DOM_HARNESS_SOURCE, 'utf8');
process.on('exit', () => rmSync(smokeDir, { recursive: true, force: true }));

/** 以子行程執行煙霧測試並解析最後一行 JSON 結果。 */
function runDomSmoke(mode) {
  const result = spawnSync(process.execPath, [smokeHarness], {
    cwd: ROOT,
    env: { ...process.env, WEB_SMOKE_MODE: mode },
    encoding: 'utf8',
    timeout: 30_000
  });
  assert.equal(result.status, 0, `煙霧測試失敗（${mode}）：${result.stderr}`);
  const line = result.stdout.trim().split('\n').pop();
  return JSON.parse(line);
}

describe('public/app.js 以最小 DOM 替身載入', () => {
  it('完成首次輪詢並渲染中文介面', () => {
    const output = runDomSmoke('basic');
    assert.equal(output.serverInfo, '本機服務 · http://127.0.0.1:5199');
    assert.equal(output.interval, '2.5s / 次');
    assert.equal(output.totalCount, '0');
    assert.equal(output.state, 'lectures');
    assert.match(output.calMonth, /^\d{4} 年 \d{1,2} 月$/);
  });

  it('英文介面不洩漏中文單位與年月格式', () => {
    const output = runDomSmoke('en');
    assert.equal(output.serverInfo, 'Local Service · http://127.0.0.1:5199');
    assert.equal(output.interval, '2.5s / cycle');
    assert.equal(output.scheduleNext, 'No Schedule');
    assert.match(output.calMonth, /^\d{1,2}\/\d{4}$/);
  });

  it('有行程、目標與排程時仍可完整渲染，排程時間依語言組裝', () => {
    const output = runDomSmoke('en-rich');
    assert.equal(output.lectureCount, '1/1');
    assert.equal(output.interval, '0.8s / cycle');
    assert.equal(output.totalCount, '1');
    assert.match(output.scheduleNext, /^11\/4 \(Wed\) 19:30$/);
    assert.match(output.targetHtml, /通識講座：人工智慧/);
  });
});
