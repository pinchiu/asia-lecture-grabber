// 本檔由 scripts/generate-contract.mjs 從 src/contract.mjs 產生，請勿手動編輯。
// 修改契約後請執行：npm run contract

/** 校方退選成功時可能回傳的字串。 */
export const CANCEL_SUCCESS_TEXTS = ["","\"\""];

/** 缺少結束時間時的預設長度（毫秒）。 */
export const MISSING_END_FALLBACK_MS = 7200000;

/**
 * 四大素養與總場次畢業門檻。
 * 單場多素養時，各素養指標累計，但總場次僅計算 1 場。
 */
export const GRADUATION_THRESHOLDS = {
  "total": 8,
  "health": 2,
  "care": 2,
  "innovation": 2,
  "excellence": 2
};

/**
 * 判斷校方退選回應是否代表成功。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCancelSuccessText(value) {
  return CANCEL_SUCCESS_TEXTS.includes(String(value ?? '').trim());
}
