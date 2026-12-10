/**
 * 瀏覽器端純領域邏輯（零依賴 ESM）。
 *
 * 本模組只做「輸入 → 輸出」的純計算，不碰 DOM、不碰網路、不讀全域狀態，
 * 因此可以在 Node.js 測試中以 `import` 直接驗證。
 *
 * 三個關鍵不變量：
 * 1. 缺少結束時間、結束時間非法或早於開始時間時，一律以
 *    `MISSING_END_FALLBACK_MS`（來自共用契約）補齊，衝堂判定永遠拿到合法區間。
 * 2. 單場多素養時，各素養指標分別累計，但畢業「總場次」只計算 1 場。
 * 3. iCal 匯出的 UID 為決定性字串且內容行符合 RFC 5545 折行，
 *    同一批事件重複匯出會得到完全相同的位元組。
 */

import { GRADUATION_THRESHOLDS, MISSING_END_FALLBACK_MS } from '../contract.mjs';

/** 四大素養：識別碼、校方欄位基底與中文標籤（標籤即校方資料值）。 */
const LITERACY_DEFS = [
  { id: 'health', field: 'chk4', name: '健康力' },
  { id: 'care', field: 'chk5', name: '關懷力' },
  { id: 'innovation', field: 'chk6', name: '創新力' },
  { id: 'excellence', field: 'chk7', name: '卓越力' }
];

/** 素養中文標籤 → 識別碼，供伺服器已轉換的事件（`literacies` 陣列）反查。 */
const LITERACY_BY_NAME = new Map(LITERACY_DEFS.map((def) => [def.name, def.id]));

/** 素養識別碼 → 中文標籤，供 `extractLiteracies` 轉回 UI 顯示名稱。 */
const LITERACY_NAME_BY_ID = new Map(LITERACY_DEFS.map((def) => [def.id, def.name]));

/** 補零至兩位數。 */
const pad2 = (value) => String(value).padStart(2, '0');

/** 把任意輸入轉為有限數值，失敗時回傳備援值。 */
const toNumber = (value, fallback = 0) => {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
};

/**
 * HTML 跳脫，阻擋 XSS 注入。
 *
 * 一律以字元對照表處理 `& < > " '`，不可使用 `innerHTML` 前務必先經過本函式。
 *
 * @param {unknown} value 任意值；`null`／`undefined` 視為空字串。
 * @returns {string}
 */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

/**
 * 建立日期並嚴格驗證，拒絕 `2026/02/31` 這種會被 JavaScript 自動進位成 3 月 3 日的輸入。
 *
 * @param {number} year 西元年
 * @param {number} month 1..12
 * @param {number} day 1..31
 * @returns {Date|null}
 */
function strictDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return null;
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

/**
 * 解析校方日期字串，支援西元年與民國年。
 *
 * 可辨識 `2026/11/04`、`2026-11-04`、`2026.11.04`、`115/03/15`（民國 115 年）、
 * `99/12/31`（民國 99 年）與只有月日的 `3/15`（以執行當年度補齊）。
 * 日期不存在時回傳 `null`。
 *
 * @param {unknown} value
 * @returns {Date|null}
 */
export function parseYmd(value) {
  const text = String(value ?? '');
  // 年份允許 2~4 位數：2~3 位數視為民國年，4 位數視為西元年。
  const full = /(\d{2,4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/.exec(text);
  if (full) {
    const rawYear = Number(full[1]);
    // 民國年轉西元：三位數年分必定小於 1900，換算後才不會被 Date 誤判為 19xx 年。
    const year = rawYear < 1900 ? rawYear + 1911 : rawYear;
    return strictDate(year, Number(full[2]), Number(full[3]));
  }
  const short = /(\d{1,2})[\/.\-](\d{1,2})/.exec(text);
  if (short) {
    return strictDate(new Date().getFullYear(), Number(short[1]), Number(short[2]));
  }
  return null;
}

/**
 * 解析 `HH:MM` 時間字串。
 *
 * 嚴格驗證小時 0..23、分鐘 0..59；支援全形冒號。以下情形一律視為非法：
 * 只有一位數的分鐘（`18:5`）、分鐘後緊接數字（`18:005`）、
 * 前面緊接數字或負號（`118:30`、`-1:30`）。合法時回傳正規化後的 `HH:MM`。
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function parseHm(value) {
  const text = String(value ?? '');
  const match = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(text);
  if (!match) return null;
  const before = match.index > 0 ? text[match.index - 1] : '';
  if (before && (/\d/.test(before) || before === '-')) return null;
  const rest = text.slice(match.index + match[0].length);
  if (/^\d/.test(rest)) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return `${pad2(hour)}:${pad2(minute)}`;
}

/**
 * 把校方清單列轉成時間區間（毫秒時間戳）。
 *
 * 日期優先取自 `rescsd`，其次 `resdat` 內文；開始時間依序取 `stime`、
 * `resdat` 內的區間字串、`resdat` 內文。結束時間缺失、非法或早於等於開始時間時，
 * 一律以開始時間加 `MISSING_END_FALLBACK_MS` 補齊。無可解析日期時回傳 `null`。
 *
 * @param {Record<string, unknown>} row
 * @returns {{startAt: number, endAt: number}|null}
 */
export function lectureTimeRange(row) {
  if (!row || typeof row !== 'object') return null;
  const date = parseYmd(row.rescsd) || parseYmd(row.resdat) || parseYmd(row.date);
  if (!date) return null;

  const span = /(\d{1,2}:\d{2})\s*[-–~～]\s*(\d{1,2}:\d{2})/.exec(String(row.resdat || ''));
  const start = parseHm(row.stime) || parseHm(span?.[1]) || parseHm(row.resdat);
  const end = parseHm(row.etime) || parseHm(span?.[2]);

  const [startHour, startMinute] = start ? start.split(':').map(Number) : [0, 0];
  const startAt = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    startHour,
    startMinute
  ).getTime();

  let endAt = 0;
  if (end) {
    const [endHour, endMinute] = end.split(':').map(Number);
    endAt = new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      endHour,
      endMinute
    ).getTime();
  }
  if (!endAt || endAt <= startAt) endAt = startAt + MISSING_END_FALLBACK_MS;

  return { startAt, endAt };
}

/**
 * 倒數計時文字；`now` 可注入以便測試。
 *
 * 未開始或已過期回傳空字串。單位字串由呼叫端提供，預設為繁體中文，
 * 前端英文介面應傳入英文單位，避免中文單位洩漏到英文介面。
 *
 * @param {number|string|Date} ts 目標時間
 * @param {number} [now] 基準時間（毫秒）
 * @param {{day?: string, hour?: string, minute?: string}} [units]
 * @returns {string}
 */
export function countdown(ts, now = Date.now(), units = { day: ' 天', hour: ' 小時', minute: ' 分' }) {
  const target = ts instanceof Date ? ts.getTime() : Number(ts);
  const base = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(target) || !Number.isFinite(base)) return '';
  const diff = target - base;
  if (diff <= 0) return '';
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.floor((diff % 86_400_000) / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  const dayUnit = units?.day ?? ' 天';
  const hourUnit = units?.hour ?? ' 小時';
  const minuteUnit = units?.minute ?? ' 分';
  if (days > 0) return `${days}${dayUnit} ${hours}${hourUnit}`;
  if (hours > 0) return `${hours}${hourUnit} ${minutes}${minuteUnit}`;
  return `${Math.max(1, minutes)}${minuteUnit}`;
}

/**
 * 判斷候選講座是否與已報名行程衝堂（半開區間 `[start, end)`）。
 *
 * 同一課程代碼不視為衝堂；相鄰時段（前堂結束等於後堂開始）不視為衝堂。
 * 事件缺少 `endAt` 時以 `fallbackMs` 補齊，缺少 `startAt` 的事件直接忽略。
 *
 * @param {Record<string, unknown>} row 候選講座列
 * @param {Array<Record<string, unknown>>} events 已報名事件
 * @param {number} [fallbackMs] 缺少結束時間時的預設長度
 * @returns {{conflict: true, withTitle: string, timeText: string}|null}
 */
export function findConflict(row, events, fallbackMs = MISSING_END_FALLBACK_MS) {
  const range = lectureTimeRange(row);
  if (!range) return null;

  const list = Array.isArray(events) ? events : [];
  const rowId = String(row?.eid01 ?? row?.eid ?? '');
  const fallback = Number.isFinite(Number(fallbackMs)) && Number(fallbackMs) > 0
    ? Number(fallbackMs)
    : MISSING_END_FALLBACK_MS;

  for (const event of list) {
    if (!event || typeof event !== 'object') continue;
    const eventId = String(event.eid01 ?? event.eid ?? '');
    if (rowId && eventId && rowId === eventId) continue;

    const startAt = Number(event.startAt);
    if (!Number.isFinite(startAt) || startAt <= 0) continue;

    const rawEnd = Number(event.endAt);
    const endAt = Number.isFinite(rawEnd) && rawEnd > startAt ? rawEnd : startAt + fallback;

    if (Math.max(range.startAt, startAt) < Math.min(range.endAt, endAt)) {
      return {
        conflict: true,
        withTitle: String(event.title ?? ''),
        timeText: String(event.timeText ?? '')
      };
    }
  }
  return null;
}

/**
 * 選擇行事曆資料來源。
 *
 * 語意刻意區分「尚未載入」（`null`／`undefined`，改用伺服器快照）
 * 與「已載入但為空陣列」（使用者剛重新整理，確實沒有行程）：
 * 空陣列必須勝出，否則畫面會一直顯示上一次的過期行程。
 *
 * @param {unknown} calEvents 前端自行快取的行程
 * @param {unknown} snapCalendar 伺服器快照中的行程
 * @returns {Array<Record<string, unknown>>}
 */
export function selectCalendarSource(calEvents, snapCalendar) {
  if (Array.isArray(calEvents)) return calEvents;
  if (Array.isArray(snapCalendar)) return snapCalendar;
  return [];
}

/** 校方旗標欄位是否代表已勾選。 */
const isChecked = (value) => value === 'Y' || value === 'y' || value === true || value === 1 || value === '1';

/**
 * 由事件或校方列取出素養識別碼（去重）。
 *
 * 事件若已由伺服器轉換，直接採用 `literacies` 陣列；否則讀取
 * `chk4..chk7` 與 `chk4_flg..chk7_flg` 兩組旗標。
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
function literacyIds(row) {
  const ids = new Set();
  const provided = Array.isArray(row?.literacies)
    ? row.literacies
    : row?.literacies
      ? [row.literacies]
      : [];
  for (const item of provided) {
    const id = LITERACY_BY_NAME.get(String(item ?? '').trim());
    if (id) ids.add(id);
  }
  if (!ids.size) {
    for (const def of LITERACY_DEFS) {
      if (isChecked(row?.[def.field]) || isChecked(row?.[`${def.field}_flg`])) ids.add(def.id);
    }
  }
  return [...ids];
}

/**
 * 由事件或校方列取出素養中文名稱（去重）。
 *
 * 辨識 `chk4..chk7` 與 `chk4_flg..chk7_flg` 兩組旗標；若事件已由伺服器轉換，
 * 則直接採用 `literacies` 陣列。回傳值一律為 `LITERACY_DEFS` 定義的中文標籤，
 * 前端不可再自行硬編碼欄位與標籤的對應關係。
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
export function extractLiteracies(row) {
  return literacyIds(row)
    .map((id) => LITERACY_NAME_BY_ID.get(id))
    .filter(Boolean);
}

/**
 * 計算四大素養畢業門檻進度。
 *
 * 門檻預設取自共用契約 `GRADUATION_THRESHOLDS`，可被伺服器回傳的
 * `thresholds` 覆寫（只接受正數值）。單場多素養時各指標分別累計，
 * 但 `totalCompleted` 只加 1，確保總場次不會被灌水。
 *
 * @param {{events?: unknown, history?: unknown, thresholds?: unknown}} [input]
 * @returns {{
 *   current: Record<string, number>,
 *   history: Record<string, number>,
 *   totals: Record<string, number>,
 *   threshold: Record<string, number>,
 *   totalCompleted: number,
 *   deficiencies: Array<{id: string, name: string, need: number}>,
 *   isTotalMet: boolean,
 *   isAllMet: boolean
 * }}
 */
export function computeGraduationStats({ events, history, thresholds } = {}) {
  const list = Array.isArray(events) ? events : [];
  const rawHistory = history && typeof history === 'object' ? history : {};
  const rawThresholds = thresholds && typeof thresholds === 'object' ? thresholds : {};

  const historyCounts = {};
  for (const def of LITERACY_DEFS) {
    historyCounts[def.id] = Math.max(0, toNumber(rawHistory[def.id], 0));
  }
  const historySum = LITERACY_DEFS.reduce((sum, def) => sum + historyCounts[def.id], 0);
  const rawTotal = toNumber(rawHistory.total, Number.NaN);
  // 歷年總場次可能小於各素養總和（例如單場多素養），因此只在使用者未填總場次時才由素養加總推算。
  const historyTotal = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : historySum;

  const current = { health: 0, care: 0, innovation: 0, excellence: 0, total: 0 };
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    current.total += 1;
    for (const id of literacyIds(row)) current[id] += 1;
  }

  const totals = {};
  for (const def of LITERACY_DEFS) {
    totals[def.id] = historyCounts[def.id] + current[def.id];
  }

  const threshold = {};
  for (const def of LITERACY_DEFS) {
    const custom = toNumber(rawThresholds[def.id], 0);
    threshold[def.id] = custom > 0 ? custom : GRADUATION_THRESHOLDS[def.id];
  }
  const customTotal = toNumber(rawThresholds.total, 0);
  threshold.total = customTotal > 0 ? customTotal : GRADUATION_THRESHOLDS.total;

  const totalCompleted = historyTotal + current.total;
  const deficiencies = [];
  for (const def of LITERACY_DEFS) {
    const need = threshold[def.id] - totals[def.id];
    if (need > 0) deficiencies.push({ id: def.id, name: def.name, need });
  }

  const isTotalMet = totalCompleted >= threshold.total;
  return {
    current,
    history: { ...historyCounts, total: historyTotal },
    totals,
    threshold,
    totalCompleted,
    deficiencies,
    isTotalMet,
    isAllMet: isTotalMet && deficiencies.length === 0
  };
}

/** 校方狀態碼的排序權重：可報名優先，其次候補，再其次未開放。 */
function canappRank(canapp) {
  if (canapp === 'Y') return 0;
  if (canapp === 'F') return 1;
  if (canapp === 'N1') return 2;
  return 3;
}

/**
 * 依目前缺額挑出「最少場次達標」的候選講座組合。
 *
 * 演算法：
 * 1. 先剔除已報名、已有名額（`cnt_10 > 0`）、已截止或現場報名的場次。
 * 2. 依「可補足的缺額數」由多到少排序，其次可報名優先、開始時間較早、
 *    最後以課程代號排序，保證同一輸入永遠得到同一組推薦（決定性）。
 * 3. 逐場加入，加入前先用 `findConflict` 對照既有行程與已選場次，避免推薦衝堂組合。
 *
 * @param {{
 *   stats?: ReturnType<typeof computeGraduationStats>,
 *   candidates?: unknown,
 *   calendar?: unknown,
 *   filter?: (row: Record<string, unknown>) => boolean
 * }} [input]
 * @returns {{
 *   picks: Array<Record<string, unknown>>,
 *   remaining: Record<string, number>,
 *   remainingTotal: number,
 *   complete: boolean
 * }}
 */
export function pickOptimalPlan({ stats, candidates, calendar, filter } = {}) {
  const remaining = {};
  for (const def of LITERACY_DEFS) remaining[def.id] = 0;

  if (!stats || typeof stats !== 'object') {
    return { picks: [], remaining, remainingTotal: 0, complete: false };
  }

  for (const deficiency of Array.isArray(stats.deficiencies) ? stats.deficiencies : []) {
    if (deficiency && remaining[deficiency.id] !== undefined) {
      remaining[deficiency.id] = Math.max(0, toNumber(deficiency.need, 0));
    }
  }

  const thresholdTotal = toNumber(stats.threshold?.total, GRADUATION_THRESHOLDS.total) || GRADUATION_THRESHOLDS.total;
  let neededTotal = Math.max(0, thresholdTotal - toNumber(stats.totalCompleted, 0));
  const calendarEvents = Array.isArray(calendar) ? calendar : [];
  const registered = new Set(
    calendarEvents
      .map((event) => String(event?.eid01 ?? event?.eid ?? ''))
      .filter(Boolean)
  );

  const ranked = [];
  for (const row of Array.isArray(candidates) ? candidates : []) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.eid01 ?? row.eid ?? '');
    if (id && registered.has(id)) continue;
    if (toNumber(row.cnt_10, 0) > 0) continue;
    const canapp = String(row.canapp ?? '');
    if (canapp === 'N2' || canapp === 'C' || canapp === 'D') continue;
    if (typeof filter === 'function' && !filter(row)) continue;

    const ids = literacyIds(row);
    const range = lectureTimeRange(row);
    ranked.push({
      row,
      ids,
      startAt: range ? range.startAt : Number.POSITIVE_INFINITY,
      id,
      canapp
    });
  }

  const coverage = (item) => item.ids.filter((id) => (remaining[id] || 0) > 0).length;
  ranked.sort((a, b) => {
    const coveredA = coverage(a);
    const coveredB = coverage(b);
    if (coveredB !== coveredA) return coveredB - coveredA;
    const rankDiff = canappRank(a.canapp) - canappRank(b.canapp);
    if (rankDiff !== 0) return rankDiff;
    if (a.startAt !== b.startAt) {
      // 沒有可解析日期的場次排到最後，避免 Infinity 相減產生 NaN 而失去決定性。
      if (a.startAt === Number.POSITIVE_INFINITY) return 1;
      if (b.startAt === Number.POSITIVE_INFINITY) return -1;
      return a.startAt - b.startAt;
    }
    // 以字串碼元排序而非 localeCompare，保證跨語系環境得到完全相同的推薦順序。
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });

  const allCovered = () => LITERACY_DEFS.every((def) => (remaining[def.id] || 0) <= 0);
  const picks = [];
  const pickedEvents = [];

  for (const item of ranked) {
    if (neededTotal <= 0 && allCovered()) break;
    const helps = item.ids.filter((id) => (remaining[id] || 0) > 0);
    if (!helps.length && neededTotal <= 0) continue;

    const conflict = findConflict(item.row, [...calendarEvents, ...pickedEvents]);
    if (conflict) continue;

    picks.push(item.row);
    for (const id of helps) remaining[id] = Math.max(0, remaining[id] - 1);
    if (neededTotal > 0) neededTotal -= 1;

    const range = lectureTimeRange(item.row);
    pickedEvents.push({
      eid01: String(item.row.eid01 ?? ''),
      title: String(item.row.rescnm ?? ''),
      startAt: range ? range.startAt : 0,
      endAt: range ? range.endAt : 0
    });
  }

  return { picks, remaining, remainingTotal: neededTotal, complete: neededTotal <= 0 && allCovered() };
}

/* ------------------------------ iCalendar 匯出 ------------------------------ */

const ICS_MAX_OCTETS = 75; // RFC 5545 3.1：內容行不含 CRLF 最多 75 octets
const ICS_UID_PREFIX = 'asia-lecture-';
const ICS_UID_SUFFIX = '@asia.edu.tw';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

/** 依 RFC 5545 跳脫 TEXT 內容（反斜線、分號、逗號、換行）。 */
function escapeIcsText(text) {
  return String(text ?? '')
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
 * 保證同一場次重複匯出得到相同 UID，且不依賴 `Math.random()`。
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
 * 折行位置以 UTF-8 位元組計算，且不切斷多位元組中文字元。
 */
function foldIcsLine(line) {
  const text = String(line ?? '');
  const bytes = textEncoder.encode(text);
  if (bytes.length <= ICS_MAX_OCTETS) return text;

  const parts = [];
  let start = 0;
  let limit = ICS_MAX_OCTETS;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    while (end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
    if (end === start) end = Math.min(start + limit, bytes.length);
    parts.push(textDecoder.decode(bytes.subarray(start, end)));
    start = end;
    limit = ICS_MAX_OCTETS - 1; // 續行開頭固定一個空白，可用內容少 1 octet
  }
  return parts.join('\r\n ');
}

/** 轉為 iCalendar 的 UTC 時間格式（`YYYYMMDDTHHMMSSZ`）。 */
function formatIcsDate(date) {
  const value = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(value.getTime())) return '19700101T000000Z';
  return value.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
}

/**
 * 產生標準 iCalendar (.ics) 字串。
 *
 * - UID 固定為 `asia-lecture-<stableKey>@asia.edu.tw`，重複呼叫結果一致。
 * - 所有內容行折行至 75 octets 以內，並以 CRLF 分隔。
 * - 傳入 `now` 可固定 DTSTAMP 與缺少 `startAt` 時的基準時間，方便測試與重現。
 *
 * @param {Array<Record<string, unknown>>} events
 * @param {number} [now]
 * @returns {string}
 */
export function buildIcs(events = [], now = Date.now()) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Asia University//Lecture Grabber//ZH-TW',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText('亞洲大學通識講座')}`,
    'X-WR-TIMEZONE:Asia/Taipei'
  ];

  const base = Number(now);
  const nowMs = Number.isFinite(base) && base > 0 ? base : Date.now();
  const nowStamp = formatIcsDate(new Date(nowMs));

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    const rawStart = Number(event.startAt);
    const startMs = Number.isFinite(rawStart) && rawStart > 0 ? rawStart : nowMs;
    let endMs = Number(event.endAt);
    if (!Number.isFinite(endMs) || endMs <= startMs) endMs = startMs + MISSING_END_FALLBACK_MS;

    const literacies = (Array.isArray(event.literacies)
      ? event.literacies
      : event.literacies
        ? [event.literacies]
        : []
    )
      .map((item) => String(item ?? '').trim())
      .filter(Boolean);
    const labels = literacies.join('、') || '一般';
    const summary = `${event.title || '校園講座'} [${labels}]`;
    const description = [
      `講者：${event.speaker || '校方講師'}`,
      `地點：${event.place || '亞大校園'}`,
      `基本素養：${labels}`,
      `課程代號：${event.eid01 || ''}`
    ].join('\n');

    lines.push(
      'BEGIN:VEVENT',
      `UID:${ICS_UID_PREFIX}${stableEventKey(event)}${ICS_UID_SUFFIX}`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART:${formatIcsDate(new Date(startMs))}`,
      `DTEND:${formatIcsDate(new Date(endMs))}`,
      `SUMMARY:${escapeIcsText(summary)}`,
      `LOCATION:${escapeIcsText(event.place || '亞洲大學')}`,
      `DESCRIPTION:${escapeIcsText(description)}`,
      'STATUS:CONFIRMED',
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}
