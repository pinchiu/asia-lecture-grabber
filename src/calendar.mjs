/**
 * 已報名講座 → 行事曆事件。
 *
 * 校方清單列同時帶有：
 *   rescsd  課程日期（如 2026/11/04）
 *   stime / etime  開始／結束時間（如 18:30）
 *   resdat  顯示用字串（可能夾雜 HTML 與週幾）
 * 這裡以 rescsd + stime/etime 為主、字串解析為輔，
 * 產出「日期＋週幾＋時間」都齊全的事件，供前端月曆與清單使用。
 *
 * 本模組是「素養標籤」與「時間區間」的單一來源：
 *   - 素養一律經 extractLiteracies 判讀 chk4..chk7 與 chk4_flg..chk7_flg；
 *   - 缺少結束時間時，一律以共用契約 MISSING_END_FALLBACK_MS（2 小時）補齊；
 *   - iCal 匯出採決定性 UID 與 RFC 5545 折行，重複匯出不會產生重複事件。
 */

import { MISSING_END_FALLBACK_MS } from './contract.mjs';

const WEEKDAY = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
const ICS_UID_PREFIX = 'asia-lecture-';
const ICS_UID_SUFFIX = '@asia.edu.tw';
const ICS_MAX_OCTETS = 75; // RFC 5545：內容行不含 CRLF 最多 75 octets
const pad = (n) => String(n).padStart(2, '0');

/** 解析 YYYY/MM/DD、YYYY-MM-DD 或 M/D，亦支援民國年；失敗回傳 null。 */
export function parseYmd(value) {
  const text = String(value || '');
  const full = /(\d{3,4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/.exec(text);
  if (full) {
    let year = Number(full[1]);
    if (year < 1900) year += 1911; // 支援民國年轉換
    const date = new Date(year, Number(full[2]) - 1, Number(full[3]));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const short = /(\d{1,2})[\/.\-](\d{1,2})/.exec(text);
  if (short) {
    const month = Number(short[1]);
    const day = Number(short[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const date = new Date(new Date().getFullYear(), month - 1, day);
      return Number.isNaN(date.getTime()) ? null : date;
    }
  }
  return null;
}

/**
 * 解析 HH:MM。
 *
 * 嚴格驗證：小時必須落在 0..23、分鐘必須落在 0..59；
 * 格式不符（含只有一位數的分鐘、分鐘後緊接數字如 18:005）
 * 或數值越界一律回傳 null，避免把殘缺字串誤讀成合法時間。
 * 時間前方不得緊接數字，避免把 118:30 這類三位數小時截斷成 18:30。
 * 支援半形與全形冒號。
 */
export function parseHm(value) {
  const match = /(?<!\d)(-?\d{1,2})\s*[:：]\s*(-?\d{2})(?!\d)/.exec(String(value ?? ''));
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

export function weekdayLabel(index) {
  return WEEKDAY[((index % 7) + 7) % 7];
}

/**
 * 格式化已選人數與名額上限字串（如 35/50、120/120），過濾校方 HTML 標籤。
 */
export function formatCapacity(row) {
  if (!row || typeof row !== 'object') return '-';
  const rawAppnum = String(row.appnum || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (rawAppnum && rawAppnum !== '-') {
    return rawAppnum;
  }

  const selnum = String(row.selnum ?? row.cnt_10 ?? '').trim();
  const total = String(row.webstd ?? row.maxstd ?? row.appmax ?? '').trim();
  if (total && total !== '0') {
    return `${selnum || '0'}/${total}`;
  }

  if (selnum && selnum !== '0') {
    return `${selnum} 人`;
  }

  return '-';
}

const isChecked = (val) => val === 'Y' || val === 'y' || val === true || val === 1 || val === '1';

/** 四大素養：標籤與校方欄位基底名稱。 */
const LITERACY_FIELDS = [
  ['健康力', 'chk4'],
  ['關懷力', 'chk5'],
  ['創新力', 'chk6'],
  ['卓越力', 'chk7']
];

/**
 * 由校方列提取四大基本素養標籤。
 *
 * 校方在不同端點會回傳 chk4..chk7（字串 'Y'）或 chk4_flg..chk7_flg（可能為數值或布林），
 * 兩者皆視為已勾選；同一個素養只回傳一次。
 */
export function extractLiteracies(row) {
  const list = [];
  for (const [label, field] of LITERACY_FIELDS) {
    if (isChecked(row?.[field]) || isChecked(row?.[`${field}_flg`])) {
      list.push(label);
    }
  }
  return list;
}

/**
 * 把一列清單轉成事件；沒有可解析日期就回傳 null。
 *
 * 結束時間缺失、格式不合法或早於／等於開始時間時，
 * 一律以開始時間加 MISSING_END_FALLBACK_MS 作為結束時間，
 * 確保下游行事曆與衝堂判定永遠拿到合法區間。
 */
export function toEvent(row) {
  if (!row) return null;
  const date = parseYmd(row.rescsd) || parseYmd(row.resdat);
  if (!date) return null;

  const range = /(\d{1,2}:\d{2})\s*[-–~～]\s*(\d{1,2}:\d{2})/.exec(String(row.resdat || ''));
  const start = parseHm(row.stime) || parseHm(range?.[1]) || parseHm(row.resdat);
  const end = parseHm(row.etime) || parseHm(range?.[2]);

  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const weekday = date.getDay();

  const [sh, sm] = start ? start.split(':').map(Number) : [0, 0];
  const startAt = new Date(year, month - 1, day, sh, sm).getTime();
  let endAt = 0;
  if (end) {
    const [eh, em] = end.split(':').map(Number);
    endAt = new Date(year, month - 1, day, eh, em).getTime();
  }
  if (!endAt || endAt <= startAt) {
    endAt = startAt + MISSING_END_FALLBACK_MS;
  }

  const literacies = extractLiteracies(row);

  return {
    id: String(row.eid01 || ''),
    eid01: String(row.eid01 || ''),
    reseid: String(row.reseid || ''),
    eid: String(row.eid || ''),
    title: String(row.rescnm || ''),
    speaker: String(row.teachm || ''),
    place: String(row.locale || ''),
    date: `${year}-${pad(month)}-${pad(day)}`,
    year,
    month,
    day,
    time: start || '',
    end: end || '',
    timeText: start ? (end ? `${start}–${end}` : start) : '全天',
    weekday,
    weekdayLabel: weekdayLabel(weekday),
    dateLabel: `${month}/${day}`,
    startAt,
    endAt,
    chk4: String(row.chk4 || ''),
    chk5: String(row.chk5 || ''),
    chk6: String(row.chk6 || ''),
    chk7: String(row.chk7 || ''),
    literacies
  };
}

/** 舊名稱別名；新程式請使用 toEvent。 */
export function eventFromRow(row) {
  return toEvent(row);
}

/** 去除重複（同 eid01 只留一筆）並依開始時間排序。 */
export function buildCalendar(rows) {
  const byId = new Map();
  for (const row of rows || []) {
    const event = toEvent(row);
    if (!event) continue;
    const key = event.eid01 || `${event.date}-${event.title}`;
    if (!byId.has(key)) byId.set(key, event);
  }
  return [...byId.values()].sort((a, b) => a.startAt - b.startAt);
}

/**
 * 判定兩筆講座事件是否存在時間衝突（半開區間 [start, end) 判定）。
 * 同一課程代碼（同場次）不視為衝堂；相鄰時段（前堂結束時間等於後堂開始時間）不視為衝堂。
 */
export function checkConflict(a, b) {
  if (!a || !b) return false;
  const idA = String(a.eid01 || a.eid || '');
  const idB = String(b.eid01 || b.eid || '');
  if (idA && idB && idA === idB) return false;

  const eventA = a.startAt !== undefined ? a : toEvent(a);
  const eventB = b.startAt !== undefined ? b : toEvent(b);
  if (!eventA || !eventB || !eventA.startAt || !eventB.startAt) return false;

  const endA = eventA.endAt || eventA.startAt + MISSING_END_FALLBACK_MS;
  const endB = eventB.endAt || eventB.startAt + MISSING_END_FALLBACK_MS;

  return Math.max(eventA.startAt, eventB.startAt) < Math.min(endA, endB);
}

/**
 * 找出列表中所有衝堂之課程代號（eid01）。
 */
export function findConflicts(events = []) {
  const conflictSet = new Set();
  const list = (events || [])
    .map((item) => (item?.startAt !== undefined ? item : toEvent(item)))
    .filter((item) => item && item.startAt);

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (checkConflict(list[i], list[j])) {
        if (list[i].eid01) conflictSet.add(String(list[i].eid01));
        if (list[j].eid01) conflictSet.add(String(list[j].eid01));
      }
    }
  }
  return conflictSet;
}

export function formatIcsDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

function escapeIcsText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

/** FNV-1a 32 位元雜湊；用於沒有課程代號時產生穩定的 UID 後綴。 */
function fnv1a(text) {
  const src = String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < src.length; i += 1) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * 產生穩定且可放入 UID 的鍵值。
 * 優先使用課程代號；沒有代號時以日期／標題／講者等固定欄位雜湊，
 * 保證同一場次重複匯出得到相同 UID，且不依賴 Math.random。
 */
function stableEventKey(event) {
  const raw = String(event?.eid01 || event?.id || event?.reseid || event?.eid || '').trim();
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (safe && /[A-Za-z0-9]/.test(safe)) return safe;
  const seed = [event?.date || '', event?.title || '', event?.speaker || '', event?.place || ''].join('|');
  return `h${fnv1a(seed).toString(36)}`;
}

/**
 * 依 RFC 5545 折行：每行最多 75 octets，續行以一個空白開頭。
 * 折行位置以 UTF-8 位元組計算，並避免切斷多位元組中文字元。
 */
function foldIcsLine(line) {
  const text = String(line ?? '');
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= ICS_MAX_OCTETS) return text;

  const parts = [];
  let start = 0;
  let limit = ICS_MAX_OCTETS;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    while (end > start && (bytes[end] & 0xc0) === 0x80) {
      end -= 1; // 避免落在 UTF-8 接續位元組
    }
    if (end === start) end = Math.min(start + limit, bytes.length);
    parts.push(bytes.subarray(start, end).toString('utf8'));
    start = end;
    limit = ICS_MAX_OCTETS - 1; // 續行開頭固定一個空白，可用內容少 1 octet
  }
  return parts.join('\r\n ');
}

/**
 * 依 RFC 5545 產生標準 iCalendar (.ics) 字串，供日曆訂閱與檔案匯出。
 *
 * - UID 格式固定為 asia-lecture-<stableKey>@asia.edu.tw，重複呼叫結果一致。
 * - 所有內容行皆折行至 75 octets 以內，符合 RFC 5545 3.1 節。
 * - 傳入 now 可固定 DTSTAMP 與缺少 startAt 時的基準時間，方便測試與重現。
 */
export function generateIcs(events = [], { calName = '亞洲大學通識講座', now = Date.now() } = {}) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Asia University//Lecture Grabber//ZH-TW',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calName)}`,
    'X-WR-TIMEZONE:Asia/Taipei'
  ];

  const nowStamp = formatIcsDate(new Date(now));

  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue;
    const startMs = Number(ev.startAt) > 0 ? Number(ev.startAt) : now;
    let endMs = Number(ev.endAt) > 0 ? Number(ev.endAt) : 0;
    if (!endMs || endMs <= startMs) endMs = startMs + MISSING_END_FALLBACK_MS;

    const start = new Date(startMs);
    const end = new Date(endMs);
    // 素養允許字串或陣列；一律正規化為標籤陣列，避免非陣列輸入導致匯出中斷
    const literacies = (Array.isArray(ev.literacies) ? ev.literacies : ev.literacies ? [ev.literacies] : [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
    const lits = literacies.join('、') || '一般';
    const summary = `${ev.title || '校園講座'} [${lits}]`;
    const desc = `講者：${ev.speaker || '校方講師'}\n地點：${ev.place || '亞大校園'}\n基本素養：${lits}\n課程代號：${ev.eid01 || ''}`;

    lines.push(
      'BEGIN:VEVENT',
      `UID:${ICS_UID_PREFIX}${stableEventKey(ev)}${ICS_UID_SUFFIX}`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART:${formatIcsDate(start)}`,
      `DTEND:${formatIcsDate(end)}`,
      `SUMMARY:${escapeIcsText(summary)}`,
      `LOCATION:${escapeIcsText(ev.place || '亞洲大學')}`,
      `DESCRIPTION:${escapeIcsText(desc)}`,
      'STATUS:CONFIRMED',
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}
