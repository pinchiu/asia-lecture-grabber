/**
 * 將 src/contract.mjs 的共用契約產生為 Flutter 與瀏覽器端常數檔。
 *
 * 使用方式：`npm run contract`
 * 測試會比對產生結果與已提交的 `mobile/lib/config/contract.g.dart` 及
 * `public/contract.mjs`；若忘記重新產生，`npm test` 會失敗。
 *
 * 三個轉接層（Node 契約來源、Flutter、瀏覽器）必須保持零漂移，
 * 因此本檔僅依賴 Node 內建模組，且不引入任何第三方套件。
 */

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  CANCEL_SUCCESS_TEXTS,
  MISSING_END_FALLBACK_MS,
  GRADUATION_THRESHOLDS
} from '../src/contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** Flutter 契約常數檔位置。 */
export const DART_CONTRACT_PATH = path.join(ROOT, 'mobile', 'lib', 'config', 'contract.g.dart');

/** 瀏覽器契約模組位置（由 public/ 靜態提供，不得引用 src/）。 */
export const WEB_CONTRACT_PATH = path.join(ROOT, 'public', 'contract.mjs');

/** 未指定契約參數時所採用的來源。 */
const DEFAULT_CONTRACT = {
  CANCEL_SUCCESS_TEXTS,
  MISSING_END_FALLBACK_MS,
  GRADUATION_THRESHOLDS
};

/**
 * 正規化契約輸入，讓兩個產生器對缺漏欄位具備一致的回退行為。
 * @param {object} [contract]
 * @returns {{CANCEL_SUCCESS_TEXTS: string[], MISSING_END_FALLBACK_MS: number, GRADUATION_THRESHOLDS: object}}
 */
function normalizeContract(contract) {
  const source = contract && typeof contract === 'object' ? contract : {};
  const texts = Array.isArray(source.CANCEL_SUCCESS_TEXTS)
    ? source.CANCEL_SUCCESS_TEXTS.map(String)
    : DEFAULT_CONTRACT.CANCEL_SUCCESS_TEXTS.map(String);
  const fallbackMs = Number(source.MISSING_END_FALLBACK_MS ?? DEFAULT_CONTRACT.MISSING_END_FALLBACK_MS);
  const thresholds = {
    ...DEFAULT_CONTRACT.GRADUATION_THRESHOLDS,
    ...(source.GRADUATION_THRESHOLDS && typeof source.GRADUATION_THRESHOLDS === 'object'
      ? source.GRADUATION_THRESHOLDS
      : {})
  };

  if (!Number.isFinite(fallbackMs) || fallbackMs < 0) {
    throw new TypeError('MISSING_END_FALLBACK_MS 必須是非負數值');
  }
  for (const key of ['total', 'health', 'care', 'innovation', 'excellence']) {
    if (!Number.isFinite(Number(thresholds[key]))) {
      throw new TypeError(`GRADUATION_THRESHOLDS.${key} 必須是數值`);
    }
    thresholds[key] = Number(thresholds[key]);
  }

  return {
    CANCEL_SUCCESS_TEXTS: texts,
    MISSING_END_FALLBACK_MS: fallbackMs,
    GRADUATION_THRESHOLDS: thresholds
  };
}

/**
 * 產生 Dart 契約常數內容。
 * @param {object} [contract] 契約來源；省略時使用 src/contract.mjs。
 * @returns {string}
 */
export function generateDartContract(contract = DEFAULT_CONTRACT) {
  const resolved = normalizeContract(contract);
  const thresholds = resolved.GRADUATION_THRESHOLDS;

  return `// 本檔由 scripts/generate-contract.mjs 從 src/contract.mjs 產生，請勿手動編輯。
// 修改契約後請執行：npm run contract
library;

/// 校方退選成功時可能回傳的字串。
const List<String> cancelSuccessTexts = ${JSON.stringify(resolved.CANCEL_SUCCESS_TEXTS)};

/// 缺少結束時間時的預設長度（毫秒）。
const int missingEndFallbackMs = ${resolved.MISSING_END_FALLBACK_MS};

/// 畢業總場次門檻。
const int graduationTotalThreshold = ${thresholds.total};

/// 健康力畢業門檻。
const int graduationHealthThreshold = ${thresholds.health};

/// 關懷力畢業門檻。
const int graduationCareThreshold = ${thresholds.care};

/// 創新力畢業門檻。
const int graduationInnovationThreshold = ${thresholds.innovation};

/// 卓越力畢業門檻。
const int graduationExcellenceThreshold = ${thresholds.excellence};

/// 判斷校方退選回應是否代表成功。
bool isCancelSuccessText(String text) => cancelSuccessTexts.contains(text.trim());
`;
}

/**
 * 產生瀏覽器端契約模組內容（零依賴 ESM，可直接由 public/ 靜態提供）。
 * @param {object} [contract] 契約來源；省略時使用 src/contract.mjs。
 * @returns {string}
 */
export function generateWebContract(contract = DEFAULT_CONTRACT) {
  const resolved = normalizeContract(contract);
  const thresholds = JSON.stringify(resolved.GRADUATION_THRESHOLDS, null, 2);

  return `// 本檔由 scripts/generate-contract.mjs 從 src/contract.mjs 產生，請勿手動編輯。
// 修改契約後請執行：npm run contract

/** 校方退選成功時可能回傳的字串。 */
export const CANCEL_SUCCESS_TEXTS = ${JSON.stringify(resolved.CANCEL_SUCCESS_TEXTS)};

/** 缺少結束時間時的預設長度（毫秒）。 */
export const MISSING_END_FALLBACK_MS = ${resolved.MISSING_END_FALLBACK_MS};

/**
 * 四大素養與總場次畢業門檻。
 * 單場多素養時，各素養指標累計，但總場次僅計算 1 場。
 */
export const GRADUATION_THRESHOLDS = ${thresholds};

/**
 * 判斷校方退選回應是否代表成功。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCancelSuccessText(value) {
  return CANCEL_SUCCESS_TEXTS.includes(String(value ?? '').trim());
}
`;
}

/**
 * 產生 Dart 契約內容（相容既有呼叫端）。
 * @returns {string}
 */
export function buildContractSource() {
  return generateDartContract();
}

/**
 * 一次產生並寫入兩個目標檔。
 * @returns {Promise<{dartPath: string, webPath: string}>}
 */
export async function writeContractFiles() {
  await writeFile(DART_CONTRACT_PATH, generateDartContract(), 'utf8');
  await writeFile(WEB_CONTRACT_PATH, generateWebContract(), 'utf8');
  return { dartPath: DART_CONTRACT_PATH, webPath: WEB_CONTRACT_PATH };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { dartPath, webPath } = await writeContractFiles();
  console.log(`已產生 ${dartPath}`);
  console.log(`已產生 ${webPath}`);
}
