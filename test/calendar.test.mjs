import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseYmd,
  parseHm,
  weekdayLabel,
  extractLiteracies,
  toEvent,
  eventFromRow,
  buildCalendar,
  formatIcsDate,
  generateIcs,
  checkConflict,
  findConflicts,
  formatCapacity
} from '../src/calendar.mjs';
import { MISSING_END_FALLBACK_MS } from '../src/contract.mjs';

/** 取回 ICS 中第一個指定欄位值（未折行前的內容）。 */
function icsField(ics, key) {
  const line = ics.split('\r\n').find((item) => item.startsWith(`${key}:`));
  return line ? line.slice(key.length + 1) : '';
}

/** 將 ICS 的折行還原為單一內容行。 */
function unfoldIcs(ics) {
  return ics.replace(/\r\n[ \t]/g, '');
}

/** 取出指定 ICS 欄位的所有實體行（含以空白開頭的續行）。 */
function icsPhysicalLines(ics, key) {
  const lines = ics.split('\r\n');
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start < 0) return [];
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (!lines[i].startsWith(' ')) break;
    out.push(lines[i]);
  }
  return out;
}

/** 解析 ICS UTC 時間戳（YYYYMMDDTHHMMSSZ）為毫秒。 */
function parseIcsStamp(value) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!match) return 0;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6])
  );
}

describe('calendar.mjs 核心時間與行事曆轉換測試', () => {
  describe('parseYmd 日期解析', () => {
    it('應正確解析標準西元年月日（斜線或橫線分隔）', () => {
      const d1 = parseYmd('2026/11/04');
      assert.ok(d1 instanceof Date);
      assert.equal(d1.getFullYear(), 2026);
      assert.equal(d1.getMonth(), 10);
      assert.equal(d1.getDate(), 4);

      const d2 = parseYmd('2026-10-19');
      assert.equal(d2.getFullYear(), 2026);
      assert.equal(d2.getMonth(), 9);
      assert.equal(d2.getDate(), 19);
    });

    it('應支援民國年轉換（民國 115 年 -> 西元 2026 年）', () => {
      const d = parseYmd('115/10/25');
      assert.ok(d instanceof Date);
      assert.equal(d.getFullYear(), 2026);
      assert.equal(d.getMonth(), 9);
      assert.equal(d.getDate(), 25);
    });

    it('無法解析的字串應回傳 null', () => {
      assert.equal(parseYmd(''), null);
      assert.equal(parseYmd('invalid-date'), null);
      assert.equal(parseYmd(null), null);
    });
  });

  describe('parseHm 時間解析（嚴格 0..23 時、0..59 分）', () => {
    it('應正確提取時與分並補零', () => {
      assert.equal(parseHm('9:30'), '09:30');
      assert.equal(parseHm('18:05'), '18:05');
      assert.equal(parseHm('14：20'), '14:20'); // 全形冒號
      assert.equal(parseHm('00:00'), '00:00');
      assert.equal(parseHm('23:59'), '23:59');
    });

    it('應可自夾帶日期或說明的字串中取出時間', () => {
      assert.equal(parseHm('2026/11/04 18:30'), '18:30');
      assert.equal(parseHm('講座時間 19：05 入場'), '19:05');
    });

    it('格式不符或數值越界一律回傳 null', () => {
      assert.equal(parseHm('無時間'), null);
      assert.equal(parseHm(''), null);
      assert.equal(parseHm(null), null);
      assert.equal(parseHm(undefined), null);
      assert.equal(parseHm('18:99'), null);
      assert.equal(parseHm('24:00'), null);
      assert.equal(parseHm('25:00'), null);
      assert.equal(parseHm('12:60'), null);
      assert.equal(parseHm('18:5'), null);
      assert.equal(parseHm('-1:30'), null);
      assert.equal(parseHm('18:-30'), null);
      // 時間前方緊接數字時不得截斷成合法時間（118:30 不是 18:30）
      assert.equal(parseHm('118:30'), null);
      assert.equal(parseHm('0018:30'), null);
      assert.equal(parseHm('2026/11/0418:30'), null);
      assert.equal(parseHm('2026/11/04T18:30'), '18:30');
    });

    it('分鐘後緊接數字時不得截斷誤判，帶秒數則取時分', () => {
      assert.equal(parseHm('18:005'), null);
      assert.equal(parseHm('18:301'), null);
      assert.equal(parseHm('18:30:00'), '18:30'); // 校方部分欄位會附帶秒數
    });
  });

  describe('weekdayLabel 星期標籤', () => {
    it('應回傳正確的中文星期並支援負數與溢位', () => {
      assert.equal(weekdayLabel(0), '週日');
      assert.equal(weekdayLabel(1), '週一');
      assert.equal(weekdayLabel(6), '週六');
      assert.equal(weekdayLabel(7), '週日');
      assert.equal(weekdayLabel(-1), '週六');
    });
  });

  describe('extractLiteracies 基本素養提取（唯一來源）', () => {
    it('應正確自 chk4~chk7 旗標提取四大基本素養', () => {
      const row = { chk4: 'Y', chk5: 'N', chk6: 'Y', chk7: 'N' };
      const lits = extractLiteracies(row);
      assert.deepEqual(lits, ['健康力', '創新力']);
    });

    it('應相容 chk_flg 數值與布林旗標', () => {
      const row = { chk4_flg: 1, chk5_flg: true, chk6: 'y', chk7_flg: 0 };
      const lits = extractLiteracies(row);
      assert.deepEqual(lits, ['健康力', '關懷力', '創新力']);
    });

    it('chk 與 chk_flg 同時成立時不應重複計入', () => {
      const row = { chk4: 'Y', chk4_flg: 'Y', chk7_flg: '1' };
      assert.deepEqual(extractLiteracies(row), ['健康力', '卓越力']);
    });

    it('chk 為 N 但 chk_flg 為 Y 時仍應計入該素養', () => {
      assert.deepEqual(extractLiteracies({ chk4: 'N', chk4_flg: 'Y' }), ['健康力']);
      assert.deepEqual(extractLiteracies({ chk5: 'N', chk5_flg: 1 }), ['關懷力']);
    });

    it('沒有旗標時應回傳空陣列', () => {
      assert.deepEqual(extractLiteracies({}), []);
      assert.deepEqual(extractLiteracies(null), []);
      assert.deepEqual(extractLiteracies({ chk4: 'N', chk5: 'N', chk6: 'N', chk7: 'N' }), []);
    });
  });

  describe('toEvent 事件正規化與結束時間護欄', () => {
    const baseRow = {
      eid01: '1074',
      reseid: '1151074',
      rescnm: '基因遺傳與現代醫學',
      teachm: '林教授',
      locale: 'A101 教室',
      rescsd: '2026/11/04',
      stime: '18:30',
      etime: '20:30',
      chk4: 'Y'
    };

    it('應正確建立事件物件並計算 startAt／endAt', () => {
      const ev = toEvent(baseRow);
      assert.ok(ev);
      assert.equal(ev.id, '1074');
      assert.equal(ev.eid01, '1074');
      assert.equal(ev.title, '基因遺傳與現代醫學');
      assert.equal(ev.speaker, '林教授');
      assert.equal(ev.place, 'A101 教室');
      assert.equal(ev.time, '18:30');
      assert.equal(ev.end, '20:30');
      assert.equal(ev.timeText, '18:30–20:30');
      assert.equal(ev.date, '2026-11-04');
      assert.equal(ev.weekday, 3);
      assert.equal(ev.weekdayLabel, '週三');
      assert.equal(ev.startAt, new Date(2026, 10, 4, 18, 30).getTime());
      assert.equal(ev.endAt, new Date(2026, 10, 4, 20, 30).getTime());
      assert.deepEqual(ev.literacies, ['健康力']);
    });

    it('缺少 etime 時應以開始時間加 2 小時補齊 endAt', () => {
      const ev = toEvent({ ...baseRow, etime: '' });
      assert.equal(ev.end, '');
      assert.equal(ev.timeText, '18:30');
      assert.equal(MISSING_END_FALLBACK_MS, 7_200_000);
      assert.equal(ev.endAt, ev.startAt + MISSING_END_FALLBACK_MS);
    });

    it('etime 格式不合法時亦應套用 2 小時備援', () => {
      for (const etime of ['18:99', '25:00', 'abc', '18:5']) {
        const ev = toEvent({ ...baseRow, etime });
        assert.equal(ev.end, '', `etime=${etime} 應被視為無效`);
        assert.equal(ev.endAt, ev.startAt + MISSING_END_FALLBACK_MS);
      }
    });

    it('結束時間早於開始時間時應強制補 2 小時，不得產生負區間', () => {
      const ev = toEvent({ ...baseRow, etime: '17:00' });
      assert.equal(ev.end, '17:00');
      assert.equal(ev.endAt, ev.startAt + MISSING_END_FALLBACK_MS);
      assert.ok(ev.endAt > ev.startAt);
    });

    it('結束時間等於開始時間時應補 2 小時', () => {
      const ev = toEvent({ ...baseRow, stime: '18:30', etime: '18:30' });
      assert.equal(ev.endAt, ev.startAt + MISSING_END_FALLBACK_MS);
    });

    it('stime 缺失時應改由 resdat 的時段字串解析', () => {
      const ev = toEvent({
        ...baseRow,
        stime: '',
        etime: '',
        resdat: '115/11/04(三) 18:30-20:30'
      });
      assert.equal(ev.time, '18:30');
      assert.equal(ev.end, '20:30');
      assert.equal(ev.endAt - ev.startAt, 7_200_000);
    });

    it('rescsd 缺失時仍應由 resdat 取得日期與時段', () => {
      const ev = toEvent({
        eid01: '108',
        rescnm: '僅有顯示欄位',
        stime: '',
        etime: '',
        resdat: '115/11/04(三) 18:30-20:30'
      });
      assert.ok(ev);
      assert.equal(ev.date, '2026-11-04');
      assert.equal(ev.weekdayLabel, '週三');
      assert.equal(ev.startAt, new Date(2026, 10, 4, 18, 30).getTime());
      assert.equal(ev.endAt, new Date(2026, 10, 4, 20, 30).getTime());
    });

    it('沒有可解析日期時應回傳 null', () => {
      assert.equal(toEvent(null), null);
      assert.equal(toEvent({ ...baseRow, rescsd: '', resdat: '無日期' }), null);
    });

    it('eventFromRow 應為 toEvent 的相容別名', () => {
      assert.deepEqual(eventFromRow(baseRow), toEvent(baseRow));
    });

    it('素養標籤應同時支援 chk_flg 欄位', () => {
      const ev = toEvent({ ...baseRow, chk4: '', chk4_flg: 'Y', chk6_flg: 1 });
      assert.deepEqual(ev.literacies, ['健康力', '創新力']);
    });
  });

  describe('buildCalendar 清單轉事件', () => {
    it('應排除重複 eid01 並依時間排序', () => {
      const rows = [
        { eid01: '2', rescnm: '晚場', rescsd: '2026/11/04', stime: '19:00' },
        { eid01: '1', rescnm: '早場', rescsd: '2026/11/04', stime: '09:00' },
        { eid01: '2', rescnm: '重複列', rescsd: '2026/11/04', stime: '19:00' }
      ];
      const events = buildCalendar(rows);
      assert.equal(events.length, 2);
      assert.equal(events[0].eid01, '1');
      assert.equal(events[1].eid01, '2');
      assert.equal(events[1].title, '晚場');
    });

    it('應略過無效列並補齊缺少結束時間的事件', () => {
      const events = buildCalendar([
        { eid01: 'A', rescnm: '無日期' },
        { eid01: 'B', rescnm: '有日期', rescsd: '2026/11/04', stime: '10:00' }
      ]);
      assert.equal(events.length, 1);
      assert.equal(events[0].endAt, events[0].startAt + MISSING_END_FALLBACK_MS);
    });

    it('空輸入應回傳空陣列', () => {
      assert.deepEqual(buildCalendar([]), []);
      assert.deepEqual(buildCalendar(null), []);
    });
  });

  describe('generateIcs 行事曆匯出、決定性 UID 與 RFC 5545 折行', () => {
    const fixedNow = new Date(2026, 11, 10, 12, 0, 0).getTime();
    const event = {
      id: '101',
      eid01: '101',
      title: '現代生物技術, 與生活',
      speaker: '林教授; 專家',
      place: 'A101教室',
      startAt: new Date(2026, 10, 5, 13, 0).getTime(),
      endAt: new Date(2026, 10, 5, 15, 0).getTime(),
      literacies: ['創新力']
    };

    it('formatIcsDate 應產出 RFC 5545 標準 UTC 格式', () => {
      const d = new Date(Date.UTC(2026, 9, 21, 14, 30, 0));
      assert.equal(formatIcsDate(d), '20261021T143000Z');
    });

    it('應包含 VCALENDAR 標頭、時區、決定性 UID 與 VEVENT 事件', () => {
      const ics = generateIcs([event], { now: fixedNow });
      assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
      assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
      assert.ok(ics.includes('PRODID:-//Asia University//Lecture Grabber//ZH-TW'));
      assert.ok(ics.includes('X-WR-CALNAME:亞洲大學通識講座'));
      assert.ok(ics.includes('BEGIN:VEVENT'));
      assert.ok(ics.includes('UID:asia-lecture-101@asia.edu.tw'));
      assert.ok(!ics.includes('au-lecture-'));
      // 驗證特殊字元跳脫
      assert.ok(ics.includes('現代生物技術\\, 與生活'));
      assert.ok(ics.includes('林教授\\; 專家'));
      assert.ok(ics.includes('END:VEVENT'));
    });

    it('重複呼叫應產生完全相同的 UID 與內容', () => {
      const first = generateIcs([event], { now: fixedNow });
      const second = generateIcs([event], { now: fixedNow });
      assert.equal(first, second);
      assert.equal(icsField(first, 'UID'), 'asia-lecture-101@asia.edu.tw');
    });

    it('UID 不得隨匯出時間變動，DTSTAMP 才反映匯出時刻', () => {
      const first = generateIcs([event], { now: fixedNow });
      const later = generateIcs([event], { now: fixedNow + 86_400_000 });
      assert.equal(icsField(later, 'UID'), 'asia-lecture-101@asia.edu.tw');
      assert.equal(icsField(later, 'UID'), icsField(first, 'UID'));
      assert.notEqual(icsField(later, 'DTSTAMP'), icsField(first, 'DTSTAMP'));
    });

    it('沒有課程代號時仍應產生穩定且互不相同的 UID', () => {
      const anonymous = { ...event, eid01: '', id: '', reseid: '', eid: '' };
      const first = generateIcs([anonymous], { now: fixedNow });
      const second = generateIcs([anonymous], { now: fixedNow });
      const uid = icsField(first, 'UID');
      assert.match(uid, /^asia-lecture-h[0-9a-z]+@asia\.edu\.tw$/);
      assert.equal(uid, icsField(second, 'UID'));

      const other = generateIcs([{ ...anonymous, title: '另一場講座' }], { now: fixedNow });
      assert.notEqual(uid, icsField(other, 'UID'));
    });

    it('所有內容行應折行至 75 octets 以內且不切斷中文字元', () => {
      const longTitle = '這是一場標題非常非常長的通識講座'.repeat(4);
      const longEvent = {
        ...event,
        title: longTitle,
        speaker: '講者姓名'.repeat(8),
        place: '亞洲大學國際會議廳'.repeat(3)
      };
      const ics = generateIcs([longEvent], { now: fixedNow });
      const physicalLines = ics.split('\r\n').filter((line) => line.length > 0);
      for (const line of physicalLines) {
        assert.ok(
          Buffer.byteLength(line, 'utf8') <= 75,
          `內容行超過 75 octets：${Buffer.byteLength(line, 'utf8')}`
        );
      }
      const folded = physicalLines.filter((line, index) => index > 0 && line.startsWith(' '));
      assert.ok(folded.length > 0, '長標題應產生至少一個續行');

      const unfolded = unfoldIcs(ics);
      assert.ok(unfolded.includes(`SUMMARY:${longTitle} [創新力]`));
      assert.ok(!unfolded.includes('\uFFFD'), '折行不得破壞 UTF-8 中文字元');
    });

    it('內容行剛好 75 octets 不折行，76 octets 應折成兩行', () => {
      // SUMMARY:（8 bytes）＋標題＋「 [一般]」（9 bytes）：58 字元剛好 75，59 字元為 76。
      const exactTitle = 'A'.repeat(58);
      const overTitle = 'A'.repeat(59);

      const exact = generateIcs(
        [{ ...event, eid01: '401', title: exactTitle, literacies: undefined }],
        { now: fixedNow }
      );
      const exactLines = icsPhysicalLines(exact, 'SUMMARY');
      assert.equal(exactLines.length, 1);
      assert.equal(Buffer.byteLength(exactLines[0], 'utf8'), 75);
      assert.equal(exactLines[0], `SUMMARY:${exactTitle} [一般]`);

      const over = generateIcs(
        [{ ...event, eid01: '402', title: overTitle, literacies: undefined }],
        { now: fixedNow }
      );
      const overLines = icsPhysicalLines(over, 'SUMMARY');
      assert.equal(overLines.length, 2);
      assert.ok(overLines.every((line) => Buffer.byteLength(line, 'utf8') <= 75));
      const rebuilt = overLines.map((line, index) => (index === 0 ? line : line.slice(1))).join('');
      assert.equal(rebuilt, `SUMMARY:${overTitle} [一般]`);
    });

    it('缺少 endAt 或區間顛倒時 DTEND 應補 2 小時且晚於 DTSTART', () => {
      const broken = { ...event, eid01: '202', endAt: event.startAt - 60_000 };
      const ics = generateIcs([broken], { now: fixedNow });
      const start = parseIcsStamp(icsField(ics, 'DTSTART'));
      const end = parseIcsStamp(icsField(ics, 'DTEND'));
      assert.ok(start > 0 && end > 0);
      assert.equal(end - start, MISSING_END_FALLBACK_MS);

      const missing = generateIcs([{ ...event, eid01: '203', endAt: 0 }], { now: fixedNow });
      assert.equal(
        parseIcsStamp(icsField(missing, 'DTEND')) - parseIcsStamp(icsField(missing, 'DTSTART')),
        MISSING_END_FALLBACK_MS
      );
    });

    it('應支援自訂行事曆名稱並轉義其中的逗號', () => {
      const ics = generateIcs([event], { calName: '我的講座, 精選', now: fixedNow });
      assert.ok(ics.includes('X-WR-CALNAME:我的講座\\, 精選'));
    });

    it('素養為字串、含空值或缺少欄位時仍應正常匯出', () => {
      const single = generateIcs([{ ...event, eid01: '301', literacies: '關懷力' }], { now: fixedNow });
      assert.equal(icsField(single, 'UID'), 'asia-lecture-301@asia.edu.tw');
      assert.ok(unfoldIcs(single).includes('[關懷力]'));
      assert.ok(unfoldIcs(single).includes('基本素養：關懷力'));

      const mixed = generateIcs([{ ...event, eid01: '302', literacies: ['健康力', '', null] }], { now: fixedNow });
      assert.ok(unfoldIcs(mixed).includes('[健康力]'));

      const none = generateIcs([{ ...event, eid01: '303', literacies: undefined }], { now: fixedNow });
      assert.ok(unfoldIcs(none).includes('[一般]'));
    });

    it('空事件清單仍應輸出合法 VCALENDAR', () => {
      const ics = generateIcs([], { now: fixedNow });
      assert.ok(ics.includes('BEGIN:VCALENDAR'));
      assert.ok(ics.includes('END:VCALENDAR'));
      assert.ok(!ics.includes('BEGIN:VEVENT'));
    });
  });

  describe('checkConflict 與 findConflicts 衝堂判定測試', () => {
    it('相鄰時段（如 10:00~12:00 與 12:00~14:00）不應判定為衝堂', () => {
      const a = { eid01: '101', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' };
      const b = { eid01: '102', rescsd: '2026/11/04', stime: '12:00', etime: '14:00' };
      assert.equal(checkConflict(a, b), false);
    });

    it('重疊時段（如 10:00~12:00 與 11:30~13:30）應判定為衝堂', () => {
      const a = { eid01: '101', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' };
      const b = { eid01: '102', rescsd: '2026/11/04', stime: '11:30', etime: '13:30' };
      assert.equal(checkConflict(a, b), true);
    });

    it('缺少結束時間時應以 2 小時備援判定衝堂', () => {
      const a = { eid01: '101', rescsd: '2026/11/04', stime: '18:30' };
      const b = { eid01: '102', rescsd: '2026/11/04', stime: '19:00', etime: '21:00' };
      assert.equal(checkConflict(a, b), true);
      assert.equal(checkConflict(a, { ...b, stime: '20:30' }), false); // 半開區間
    });

    it('同課程代碼（同場次）不應視為衝堂', () => {
      const a = { eid01: '101', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' };
      const b = { eid01: '101', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' };
      assert.equal(checkConflict(a, b), false);
    });

    it('不同日期之重疊時間不應判定為衝堂', () => {
      const a = { eid01: '101', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' };
      const b = { eid01: '102', rescsd: '2026/11/05', stime: '10:00', etime: '12:00' };
      assert.equal(checkConflict(a, b), false);
    });

    it('無效輸入不應判定為衝堂', () => {
      assert.equal(checkConflict(null, null), false);
      assert.equal(checkConflict({ eid01: 'A' }, { eid01: 'B' }), false);
    });

    it('findConflicts 應回傳所有衝堂之代號集合', () => {
      const list = [
        { eid01: 'A', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' },
        { eid01: 'B', rescsd: '2026/11/04', stime: '11:00', etime: '13:00' },
        { eid01: 'C', rescsd: '2026/11/04', stime: '14:00', etime: '16:00' }
      ];
      const conflicts = findConflicts(list);
      assert.equal(conflicts.size, 2);
      assert.ok(conflicts.has('A'));
      assert.ok(conflicts.has('B'));
      assert.ok(!conflicts.has('C'));
    });

    it('findConflicts 應同時接受原始列與已轉換事件', () => {
      const list = [
        toEvent({ eid01: 'A', rescsd: '2026/11/04', stime: '10:00', etime: '12:00' }),
        { eid01: 'B', rescsd: '2026/11/04', stime: '11:00', etime: '13:00' }
      ];
      const conflicts = findConflicts(list);
      assert.deepEqual([...conflicts].sort(), ['A', 'B']);
    });
  });

  describe('formatCapacity 已選人數與名額格式化測試', () => {
    it('應直接保留並清理 appnum 中的字串與 HTML 標籤', () => {
      assert.equal(formatCapacity({ appnum: '35/50' }), '35/50');
      assert.equal(formatCapacity({ appnum: '<font color=red>120/120</font>' }), '120/120');
      assert.equal(formatCapacity({ appnum: '15<br/>15' }), '15 15');
    });

    it('appnum 為空時應利用 selnum 與 webstd 組合名額比例', () => {
      assert.equal(formatCapacity({ selnum: 45, webstd: 60 }), '45/60');
      assert.equal(formatCapacity({ cnt_10: 1, maxstd: 100 }), '1/100');
    });

    it('無任何名額資料時應回傳橫槓', () => {
      assert.equal(formatCapacity({}), '-');
      assert.equal(formatCapacity(null), '-');
    });
  });
});
