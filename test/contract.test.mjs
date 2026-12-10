import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import {
  CANCEL_SUCCESS_TEXTS,
  GRADUATION_THRESHOLDS,
  MISSING_END_FALLBACK_MS,
  isCancelSuccessText
} from '../src/contract.mjs';
import {
  DART_CONTRACT_PATH,
  WEB_CONTRACT_PATH,
  buildContractSource,
  generateDartContract,
  generateWebContract
} from '../scripts/generate-contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 以檔案 URL 動態載入瀏覽器端契約模組。
 * @returns {Promise<object>}
 */
function importWebContract() {
  return import(pathToFileURL(WEB_CONTRACT_PATH).href);
}

describe('Node、Flutter 與瀏覽器共用契約', () => {
  test('Dart 契約檔與產生器輸出一致（零漂移）', async () => {
    const actual = await readFile(DART_CONTRACT_PATH, 'utf8');
    assert.equal(actual, generateDartContract());
  });

  test('瀏覽器契約檔與產生器輸出一致（零漂移）', async () => {
    const actual = await readFile(WEB_CONTRACT_PATH, 'utf8');
    assert.equal(actual, generateWebContract());
  });

  test('既有 buildContractSource 相容別名仍產生相同 Dart 內容', () => {
    assert.equal(buildContractSource(), generateDartContract());
  });

  test('兩個產生器皆為決定性輸出', () => {
    assert.equal(generateDartContract(), generateDartContract());
    assert.equal(generateWebContract(), generateWebContract());
  });

  test('瀏覽器契約可動態匯入，資料與 Node 契約來源一致', async () => {
    const web = await importWebContract();
    assert.deepEqual(web.CANCEL_SUCCESS_TEXTS, CANCEL_SUCCESS_TEXTS);
    assert.equal(web.MISSING_END_FALLBACK_MS, MISSING_END_FALLBACK_MS);
    assert.deepEqual(web.GRADUATION_THRESHOLDS, GRADUATION_THRESHOLDS);
  });

  test('退選成功字串契約與兩端判斷行為一致', async () => {
    const web = await importWebContract();
    assert.deepEqual(CANCEL_SUCCESS_TEXTS, ['', '""']);
    assert.equal(MISSING_END_FALLBACK_MS, 7_200_000);

    for (const value of ['', '""', '   ', ' "" ', '退選失敗', '0', null, undefined]) {
      assert.equal(
        web.isCancelSuccessText(value),
        isCancelSuccessText(value),
        `瀏覽器與 Node 對 ${JSON.stringify(value)} 的判斷必須一致`
      );
    }
    assert.equal(isCancelSuccessText(''), true);
    assert.equal(isCancelSuccessText('""'), true);
    assert.equal(isCancelSuccessText('   '), true);
    assert.equal(isCancelSuccessText('退選失敗'), false);
  });

  test('畢業門檻契約與 AGENTS.md 一致', async () => {
    const web = await importWebContract();
    const expected = {
      total: 8,
      health: 2,
      care: 2,
      innovation: 2,
      excellence: 2
    };
    assert.deepEqual(GRADUATION_THRESHOLDS, expected);
    assert.deepEqual(web.GRADUATION_THRESHOLDS, expected);

    // 四大素養門檻必須一致，才能摘要為單一 perLiteracy 值。
    const { total, health, care, innovation, excellence } = web.GRADUATION_THRESHOLDS;
    assert.equal(new Set([health, care, innovation, excellence]).size, 1);
    assert.deepEqual({ total, perLiteracy: health }, { total: 8, perLiteracy: 2 });
  });

  test('產生器接受自訂契約並同時反映於兩個目標格式', () => {
    const contract = {
      CANCEL_SUCCESS_TEXTS: [''],
      MISSING_END_FALLBACK_MS: 1000,
      GRADUATION_THRESHOLDS: {
        total: 9,
        health: 3,
        care: 3,
        innovation: 3,
        excellence: 3
      }
    };

    const dart = generateDartContract(contract);
    assert.match(dart, /const int missingEndFallbackMs = 1000;/);
    assert.match(dart, /const int graduationTotalThreshold = 9;/);
    assert.match(dart, /const int graduationHealthThreshold = 3;/);

    const web = generateWebContract(contract);
    assert.match(web, /MISSING_END_FALLBACK_MS = 1000;/);
    assert.match(web, /"total": 9/);
    assert.match(web, /"excellence": 3/);
  });

  test('產生器拒絕非數值的畢業門檻', () => {
    assert.throws(
      () => generateDartContract({ GRADUATION_THRESHOLDS: { total: '八場' } }),
      /GRADUATION_THRESHOLDS\.total 必須是數值/
    );
    assert.throws(
      () => generateWebContract({ MISSING_END_FALLBACK_MS: -1 }),
      /MISSING_END_FALLBACK_MS 必須是非負數值/
    );
  });

  test('瀏覽器契約檔為零依賴 ESM', async () => {
    const source = await readFile(WEB_CONTRACT_PATH, 'utf8');
    assert.doesNotMatch(source, /^\s*import\s/m);
    assert.doesNotMatch(source, /\brequire\s*\(/);
    assert.match(source, /^export const CANCEL_SUCCESS_TEXTS/m);
    assert.match(source, /^export const MISSING_END_FALLBACK_MS/m);
    assert.match(source, /^export const GRADUATION_THRESHOLDS/m);
  });

  test('Flutter 端固定之中繼憑證仍由 USERTrust 根憑證簽發', async () => {
    const dart = await readFile(path.join(ROOT, 'mobile/lib/config/school_certs.dart'), 'utf8');
    const match = dart.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
    assert.ok(match, 'school_certs.dart 應包含 PEM 憑證');

    const cert = new crypto.X509Certificate(match[0]);
    assert.match(cert.subject, /Sectigo RSA Organization Validation Secure Server CA/);
    assert.match(cert.issuer, /USERTrust RSA Certification Authority/);
    assert.ok(new Date(cert.validTo).getUTCFullYear() >= 2030, '憑證有效期不應早於 2030 年');
  });

  test('Flutter API 客戶端不得使用 badCertificateCallback 放行網域', async () => {
    const dart = await readFile(path.join(ROOT, 'mobile/lib/backend/asia_api.dart'), 'utf8');
    assert.doesNotMatch(dart, /badCertificateCallback\s*=/);
    assert.match(dart, /buildSchoolSecurityContext\(\)/);
  });
});
