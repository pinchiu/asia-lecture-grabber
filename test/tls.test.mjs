/**
 * src/tls.mjs 單元與接縫測試。
 *
 * 測試原則：對外行為以「獨立事實」驗證，而非重複實作細節。
 * 例如 TLS 錯誤分類會實際啟動本機 HTTPS 伺服器，讓 Node/OpenSSL 產生真正的
 * DEPTH_ZERO_SELF_SIGNED_CERT、CERT_HAS_EXPIRED 與 ERR_TLS_CERT_ALTNAME_INVALID，
 * 再比對分類器結果；憑證鏈驗證則使用固定測試 CA 鏈，避免依賴外部網路。
 *
 * 所有測試憑證皆為測試專用、以 openssl 產生，效期刻意落在 2020-01-01 至 2120-01-01，
 * 避開「執行當下才生效」或「未來到期」造成的時鐘敏感問題，嚴禁用於任何正式環境。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  USER_AGENT,
  toPem,
  safeVerify,
  extractAiaUrls,
  extractAiaCaIssuersUrls,
  getPeerLeafCertificate,
  downloadBinary,
  downloadBuffer,
  fetchAndVerifyIntermediateCa,
  isTlsChainError,
  isTlsError,
  createTlsAgent
} from '../src/tls.mjs';

// 測試用自簽伺服器憑證：EC P-256、CN=localhost、SAN 涵蓋 localhost 與 127.0.0.1、
// AIA 指向不會實際連線的 127.0.0.1:9。效期 2020-01-01 至 2120-01-01。
const TEST_SERVER_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg9FDL3rtx3cHnUvPl
XzKMSo+eRIocpBTPo4nTC6poPdmhRANCAAQLEkY2l92ohrZTCwqw2gNVSSGzTnZW
vlPXV1+udpzpYmfG5wFeGS7ooUT5tC82JCSobmXDuz4M9Bj+2MPT7FzE
-----END PRIVATE KEY-----
`;

const TEST_SERVER_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIB2TCCAX6gAwIBAgIUWHMWUW0o4apLXMmMHZrNEjqWJTEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTIwMDEwMTAwMDAwMFoYDzIxMjAwMTAx
MDAwMDAwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQLEkY2l92ohrZTCwqw2gNVSSGzTnZWvlPXV1+udpzpYmfG5wFeGS7o
oUT5tC82JCSobmXDuz4M9Bj+2MPT7FzEo4GrMIGoMB0GA1UdDgQWBBTz1iu2L+BR
DIxPuDu+tDXbx2ZeDjAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwNQYIKwYB
BQUHAQEEKTAnMCUGCCsGAQUFBzAChhlodHRwOi8vMTI3LjAuMC4xOjkvY2EuY3J0
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgKkMBMGA1UdJQQMMAoGCCsG
AQUFBwMBMAoGCCqGSM49BAMCA0kAMEYCIQDCN5sW277qOC4Pct4+Xg9y7xJTAXj9
CLePmIWtEXb5MgIhAI7H9T6tQna1PuuljV+ixnnY9u09diTqFnEwsBc5twzl
-----END CERTIFICATE-----
`;

// 測試用固定 CA 鏈：根 CA -> 中繼 CA -> 葉憑證（localhost）。
// 僅供 fetchAndVerifyIntermediateCa 驗證鏈路，私鑰不參與測試。
const TEST_ROOT_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBfTCCASSgAwIBAgIUKq7002V8bkclHKeVrxSF6y8HKX0wCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRQXNpYSBUZXN0IFJvb3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgP
MjEyMDAxMDEwMDAwMDBaMBwxGjAYBgNVBAMMEUFzaWEgVGVzdCBSb290IENBMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEx2bVXrXTJnlRUCv4J2hVUyt9MIRlngb9
3ZI+b5RRWJptZgaFT2wuWdhWavZPnd0v6H4/uBusG99gIncWDDTslKNCMEAwHQYD
VR0OBBYEFMovOtFYMtfRmMcoIVzhTVifDanrMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgEGMAoGCCqGSM49BAMCA0cAMEQCIFBOjBWDEQXnHiZNZVH21X8Z
kNfmOrEwml1y2U7PBQ9VAiBCXFWs6nuvLXxBfs3AtvmYNhBvDkPR0Wkvixx+3Gs5
Lg==
-----END CERTIFICATE-----
`;

const TEST_INTERMEDIATE_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBljCCAT2gAwIBAgIBAjAKBggqhkjOPQQDAjAcMRowGAYDVQQDDBFBc2lhIFRl
c3QgUm9vdCBDQTAgFw0yMDAxMDEwMDAwMDBaGA8yMTIwMDEwMTAwMDAwMFowJDEi
MCAGA1UEAwwZQXNpYSBUZXN0IEludGVybWVkaWF0ZSBDQTBZMBMGByqGSM49AgEG
CCqGSM49AwEHA0IABKSBuN67ThD7MWTFZZ0oYSaCxAb+B1BGB45MPjEGaMgS4SuA
sIXzfp2WvtSvX+K6nSAyP9O41zrl/QbDvFzWKxSjZjBkMBIGA1UdEwEB/wQIMAYB
Af8CAQAwDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBSt8QIb8sqetgiUUiGd9kQR
FmfGkTAfBgNVHSMEGDAWgBTKLzrRWDLX0ZjHKCFc4U1Ynw2p6zAKBggqhkjOPQQD
AgNHADBEAiB87OdG+O4cQf48Rn574D6rHjMPNM42rK3cofcdaqGXzAIgEn1s2hS2
Dxxl3amqEIuWCzQ43CjK/Z4cXTN8G6NefAI=
-----END CERTIFICATE-----
`;

const TEST_LEAF_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIICCDCCAa2gAwIBAgIBAzAKBggqhkjOPQQDAjAkMSIwIAYDVQQDDBlBc2lhIFRl
c3QgSW50ZXJtZWRpYXRlIENBMCAXDTIwMDEwMTAwMDAwMFoYDzIxMjAwMTAxMDAw
MDAwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMB
BwNCAAQrmKpJpHtwze4uKDSzpUJ+Jc42ErjFJz85Y9AS/WY7/nBJLLnMLGCxm8qE
Pm5gb79B+QAn/OW0895MnnU3bE+Vo4HdMIHaMAwGA1UdEwEB/wQCMAAwDgYDVR0P
AQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGCCWxvY2Fs
aG9zdIcEfwAAATBJBggrBgEFBQcBAQQ9MDswOQYIKwYBBQUHMAKGLWh0dHA6Ly8x
MjcuMC4wLjE6OS9hc2lhLXRlc3QtaW50ZXJtZWRpYXRlLmNydDAdBgNVHQ4EFgQU
Dc9QclUuGvmcOyxj9DuYAwoqP4YwHwYDVR0jBBgwFoAUrfECG/LKnrYIlFIhnfZE
ERZnxpEwCgYIKoZIzj0EAwIDSQAwRgIhAN6esjHUbLxNrQDpETNrbkF0SWqma/XZ
1xKnR5cfYaOBAiEAvvp5Fb9wMPyCbnHMgtKUkphvKRslvsbtKViijd4b2bQ=
-----END CERTIFICATE-----
`;

// 測試用「已過期」葉憑證（2020-01-01 至 2021-01-01），由上面的中繼 CA 簽發。
// 用於證明 CERT_HAS_EXPIRED 不會被誤判為可補鏈錯誤。
const EXPIRED_LEAF_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgKSIkorB+41JzdKCD
ViRRQFrGkQOmGfpFsvSEE6gw1E6hRANCAATvqBhAzyf2fYPRhI9HlJBTjKIGjdfz
m10xNQvyjMdr9qixAKYM78IkjoclYt/M6pEiq1g+9us78x/0qnD1/idY
-----END PRIVATE KEY-----
`;

const EXPIRED_LEAF_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIICBjCCAaugAwIBAgIBBDAKBggqhkjOPQQDAjAkMSIwIAYDVQQDDBlBc2lhIFRl
c3QgSW50ZXJtZWRpYXRlIENBMB4XDTIwMDEwMTAwMDAwMFoXDTIxMDEwMTAwMDAw
MFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD
QgAE76gYQM8n9n2D0YSPR5SQU4yiBo3X85tdMTUL8ozHa/aosQCmDO/CJI6HJWLf
zOqRIqtYPvbrO/Mf9Kpw9f4nWKOB3TCB2jAMBgNVHRMBAf8EAjAAMA4GA1UdDwEB
/wQEAwIHgDATBgNVHSUEDDAKBggrBgEFBQcDATAaBgNVHREEEzARgglsb2NhbGhv
c3SHBH8AAAEwSQYIKwYBBQUHAQEEPTA7MDkGCCsGAQUFBzAChi1odHRwOi8vMTI3
LjAuMC4xOjkvYXNpYS10ZXN0LWludGVybWVkaWF0ZS5jcnQwHQYDVR0OBBYEFKSl
MVGyIQY0WYLgzOuU6P69GeRbMB8GA1UdIwQYMBaAFK3xAhvyyp62CJRSIZ32RBEW
Z8aRMAoGCCqGSM49BAMCA0kAMEYCIQDI/LtqLx3ivTEsfzngNOU78RBoUMwA/UeG
VEH8g3gmAAIhALobItpKHc/AjM2kwu+GwBuFL+RCH22HJc+7Eh19NTQH
-----END CERTIFICATE-----
`;

const SERVER_CERT_DER = new crypto.X509Certificate(TEST_SERVER_CERT_PEM).raw;

/**
 * 啟動僅綁定 127.0.0.1 的 HTTPS 測試伺服器。
 * 明確綁定 IPv4 可避免 localhost 同時解析為 ::1 與 127.0.0.1 造成的連線歧義。
 */
async function withHttpsServer(options, fn) {
  const server = https.createServer(options, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** 對本機 HTTPS 伺服器發起握手，回傳成功狀態或 Node 產生的原始 TLS 錯誤。 */
function httpsProbe({ port, ca, servername, agent = false }) {
  return new Promise((resolve) => {
    const req = https.get(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        ca,
        servername,
        agent,
        rejectUnauthorized: true,
        timeout: 5_000
      },
      (res) => {
        res.resume();
        resolve({ ok: true, status: res.statusCode });
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: err }));
    req.on('timeout', () => {
      const err = new Error('測試握手逾時');
      err.code = 'ETIMEDOUT';
      req.destroy(err);
    });
  });
}

/** 取得一個「已關閉」的 127.0.0.1 埠號，用於驗證連線被拒。 */
async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 啟動本機 HTTP 伺服器，用於下載與重導向測試。 */
async function withHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('tls.mjs 憑證編碼與 AIA 網址提取', () => {
  test('toPem 空值防護與 PEM 直通', () => {
    assert.equal(toPem(null), '');
    assert.equal(toPem(undefined), '');
    assert.equal(toPem(''), '');
    assert.equal(toPem(Buffer.alloc(0)), '');

    // 原生 PEM（字串或 Buffer）必須原樣保留，不得重複包裝
    assert.equal(toPem(TEST_SERVER_CERT_PEM), TEST_SERVER_CERT_PEM);
    assert.equal(toPem(Buffer.from(TEST_SERVER_CERT_PEM, 'utf8')), TEST_SERVER_CERT_PEM);
  });

  test('toPem 將 DER 轉為可重新解析的 PEM', () => {
    const pem = toPem(SERVER_CERT_DER);
    assert.ok(pem.startsWith('-----BEGIN CERTIFICATE-----\n'));
    assert.ok(pem.endsWith('\n-----END CERTIFICATE-----\n'));

    // RFC 7468：base64 內容每行不得超過 64 字元
    const bodyLines = pem
      .replace(/-----BEGIN CERTIFICATE-----|-----END CERTIFICATE-----/g, '')
      .split('\n')
      .filter((line) => line.length > 0);
    assert.ok(bodyLines.length > 0);
    assert.ok(bodyLines.every((line) => line.length <= 64));

    // 轉換結果必須能再解析回同一張憑證（DER 位元組完全相等）
    const reparsed = new crypto.X509Certificate(pem);
    assert.equal(reparsed.raw.toString('base64'), SERVER_CERT_DER.toString('base64'));
  });

  test('extractAiaCaIssuersUrls 提取、去重與去除尾端井號', () => {
    assert.deepEqual(extractAiaCaIssuersUrls(null), []);
    assert.deepEqual(extractAiaCaIssuersUrls(undefined), []);
    assert.deepEqual(extractAiaCaIssuersUrls(Buffer.alloc(0)), []);

    const raw = Buffer.from(
      'binary-prefix http://cacerts.geotrust.com/ca.crt# ' +
        'http://pki.asia.edu.tw/subca.cer?ver=1 ' +
        'http://cacerts.geotrust.com/ca.crt ' +
        'https://example.com/not-a-certificate text'
    );
    const urls = extractAiaCaIssuersUrls(raw);
    assert.equal(urls.length, 2);
    assert.ok(urls.includes('http://cacerts.geotrust.com/ca.crt'));
    assert.ok(urls.includes('http://pki.asia.edu.tw/subca.cer?ver=1'));
  });

  test('extractAiaCaIssuersUrls 能從真實 DER 憑證讀出 AIA 網址', () => {
    assert.deepEqual(extractAiaCaIssuersUrls(SERVER_CERT_DER), ['http://127.0.0.1:9/ca.crt']);

    const leaf = new crypto.X509Certificate(TEST_LEAF_CERT_PEM);
    assert.deepEqual(extractAiaCaIssuersUrls(leaf.raw), [
      'http://127.0.0.1:9/asia-test-intermediate.crt'
    ]);
  });

  test('extractAiaUrls 與 extractAiaCaIssuersUrls 為同一個函式（語意別名）', () => {
    assert.equal(extractAiaCaIssuersUrls, extractAiaUrls);
  });
});

describe('tls.mjs TLS 錯誤分類單一來源', () => {
  test('isTlsChainError 只接受可透過 AIA 補鏈修復的錯誤', () => {
    const chainCodes = [
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'CERT_UNTRUSTED'
    ];
    for (const code of chainCodes) {
      assert.equal(isTlsChainError({ code }), true, code);
    }

    const chainMessages = [
      'unable to verify the first certificate',
      'unable to get issuer certificate',
      'unable to get local issuer certificate',
      'broken certificate chain',
      'self signed certificate in certificate chain'
    ];
    for (const message of chainMessages) {
      assert.equal(isTlsChainError({ message }), true, message);
    }
  });

  test('isTlsChainError 不得把到期、尚未生效與主機名稱不符視為可補鏈', () => {
    // 這些錯誤無法靠下載中繼憑證修復，必須維持 false 才不會浪費修補流程
    assert.equal(isTlsChainError({ code: 'CERT_HAS_EXPIRED' }), false);
    assert.equal(isTlsChainError({ code: 'CERT_NOT_YET_VALID' }), false);
    assert.equal(isTlsChainError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), false);
    assert.equal(isTlsChainError({ code: 'CERT_REVOKED' }), false);

    assert.equal(isTlsChainError({ code: 'ECONNREFUSED' }), false);
    assert.equal(isTlsChainError({ code: 'ETIMEDOUT' }), false);
    assert.equal(isTlsChainError(new Error('一般錯誤')), false);
    assert.equal(isTlsChainError(null), false);
    assert.equal(isTlsChainError(undefined), false);
    assert.equal(isTlsChainError({}), false);
  });

  test('isTlsError 涵蓋所有憑證與協定錯誤', () => {
    const tlsCodes = [
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'CERT_HAS_EXPIRED',
      'CERT_NOT_YET_VALID',
      'CERT_REVOKED',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'ERR_TLS_HANDSHAKE_TIMEOUT',
      'ERR_SSL_WRONG_VERSION_NUMBER'
    ];
    for (const code of tlsCodes) {
      assert.equal(isTlsError({ code }), true, code);
    }

    assert.equal(isTlsError({ message: 'certificate has expired' }), true);
    assert.equal(isTlsError(new Error('SSL routines: ssl3_get_record: wrong version number')), true);
    assert.equal(isTlsError(new Error('TLS handshake failure')), true);
  });

  test('isTlsError 不得把網路層錯誤誤判為 TLS 錯誤', () => {
    assert.equal(isTlsError({ code: 'ECONNREFUSED' }), false);
    assert.equal(isTlsError({ code: 'ECONNRESET' }), false);
    assert.equal(isTlsError({ code: 'ENOTFOUND' }), false);
    assert.equal(isTlsError({ code: 'ETIMEDOUT' }), false);
    assert.equal(isTlsError(new Error('請求逾時')), false);
    assert.equal(isTlsError(null), false);
    assert.equal(isTlsError(undefined), false);
    assert.equal(isTlsError({}), false);
  });

  test('真實握手：自簽憑證落在 DEPTH_ZERO_SELF_SIGNED_CERT（可補鏈）', async () => {
    await withHttpsServer({ key: TEST_SERVER_KEY_PEM, cert: TEST_SERVER_CERT_PEM }, async (port) => {
      const result = await httpsProbe({ port });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
      assert.equal(isTlsChainError(result.error), true);
      assert.equal(isTlsError(result.error), true);
    });
  });

  test('真實握手：過期憑證落在 CERT_HAS_EXPIRED（不可補鏈但仍是 TLS 錯誤）', async () => {
    await withHttpsServer(
      { key: EXPIRED_LEAF_KEY_PEM, cert: EXPIRED_LEAF_CERT_PEM },
      async (port) => {
        // 明確信任簽發者，讓鏈路只剩「效期」問題，避免被自簽錯誤掩蓋
        const result = await httpsProbe({ port, ca: [TEST_INTERMEDIATE_CA_PEM] });
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'CERT_HAS_EXPIRED');
        assert.equal(isTlsChainError(result.error), false);
        assert.equal(isTlsError(result.error), true);
      }
    );
  });

  test('真實握手：主機名稱不符落在 ERR_TLS_CERT_ALTNAME_INVALID', async () => {
    await withHttpsServer({ key: TEST_SERVER_KEY_PEM, cert: TEST_SERVER_CERT_PEM }, async (port) => {
      const result = await httpsProbe({
        port,
        ca: [TEST_SERVER_CERT_PEM],
        servername: 'mismatch.example'
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
      assert.equal(isTlsChainError(result.error), false);
      assert.equal(isTlsError(result.error), true);
    });
  });
});

describe('tls.mjs 信任庫與 extra-ca.pem 快取', () => {
  test('createTlsAgent 保留原生信任庫並只追加中繼憑證', () => {
    const baseline = tls.rootCertificates.length;

    const plain = createTlsAgent();
    assert.ok(plain instanceof https.Agent);
    assert.equal(plain.options.keepAlive, true);
    assert.equal(plain.options.maxSockets, 6);
    assert.equal(plain.options.rejectUnauthorized, true);
    assert.equal(plain.options.ca.length, baseline);
    plain.destroy();

    const withExtra = createTlsAgent(TEST_SERVER_CERT_PEM);
    assert.equal(withExtra.options.ca.length, baseline + 1);
    assert.equal(withExtra.options.ca[baseline], TEST_SERVER_CERT_PEM);
    // 追加憑證不得改變「維持完整驗證」的設定
    assert.equal(withExtra.options.rejectUnauthorized, true);
    withExtra.destroy();
  });

  test('extra-ca.pem 快取內容可讓 agent 信任補充憑證，未快取時必然失敗', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'tls-extra-ca-'));
    const caFile = path.join(dir, 'extra-ca.pem');
    try {
      // 模擬 asia.mjs 啟動時載入 data/extra-ca.pem 的行為
      await writeFile(caFile, TEST_SERVER_CERT_PEM, 'utf8');
      const cachedPem = (await readFile(caFile, 'utf8')).trim();
      assert.equal(cachedPem, TEST_SERVER_CERT_PEM.trim());

      await withHttpsServer({ key: TEST_SERVER_KEY_PEM, cert: TEST_SERVER_CERT_PEM }, async (port) => {
        const agent = createTlsAgent(cachedPem);
        try {
          const trusted = await httpsProbe({ port, agent });
          assert.deepEqual(trusted, { ok: true, status: 200 });
        } finally {
          agent.destroy();
        }

        // 獨立事實：沒有快取時同一伺服器必須驗證失敗，證明成功來自快取而非放行驗證
        const untrusted = await httpsProbe({ port });
        assert.equal(untrusted.ok, false);
        assert.equal(untrusted.error.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('tls.mjs fetchAndVerifyIntermediateCa 鏈路驗證', () => {
  test('缺少或無法解析葉憑證時回傳 null', async () => {
    assert.equal(await fetchAndVerifyIntermediateCa(), null);
    assert.equal(await fetchAndVerifyIntermediateCa({ leaf: null }), null);
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: Buffer.from('not-a-certificate'),
        urls: ['http://127.0.0.1:9/ca.crt'],
        download: async () => TEST_INTERMEDIATE_CA_PEM,
        rootCerts: [TEST_ROOT_CA_PEM]
      }),
      null
    );
  });

  test('葉憑證沒有 AIA 且未提供候選網址時回傳 null', async () => {
    // 根憑證本身沒有 AIA 擴充，因此自動提取結果為空
    assert.deepEqual(extractAiaCaIssuersUrls(new crypto.X509Certificate(TEST_ROOT_CA_PEM).raw), []);
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_ROOT_CA_PEM,
        download: async () => TEST_INTERMEDIATE_CA_PEM,
        rootCerts: [TEST_ROOT_CA_PEM]
      }),
      null
    );

    // 明確給空陣列時不得退回自動提取
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_LEAF_CERT_PEM,
        urls: [],
        download: async () => TEST_INTERMEDIATE_CA_PEM,
        rootCerts: [TEST_ROOT_CA_PEM]
      }),
      null
    );
  });

  test('通過完整鏈路驗證時回傳中繼憑證 PEM（PEM、DER、X509 三種葉憑證輸入）', async () => {
    const leafInputs = [
      TEST_LEAF_CERT_PEM,
      Buffer.from(TEST_LEAF_CERT_PEM, 'utf8'),
      new crypto.X509Certificate(TEST_LEAF_CERT_PEM).raw,
      new crypto.X509Certificate(TEST_LEAF_CERT_PEM)
    ];

    for (const leaf of leafInputs) {
      const candidate = await fetchAndVerifyIntermediateCa({
        leaf,
        download: async () => TEST_INTERMEDIATE_CA_PEM,
        rootCerts: [TEST_ROOT_CA_PEM]
      });
      assert.equal(candidate, TEST_INTERMEDIATE_CA_PEM);
    }
  });

  test('rootCerts 亦可接受已解析的 X509Certificate 物件', async () => {
    const candidate = await fetchAndVerifyIntermediateCa({
      leaf: new crypto.X509Certificate(TEST_LEAF_CERT_PEM),
      download: async () => TEST_INTERMEDIATE_CA_PEM,
      rootCerts: [new crypto.X509Certificate(TEST_ROOT_CA_PEM)]
    });
    assert.equal(candidate, TEST_INTERMEDIATE_CA_PEM);
  });

  test('候選下載失敗、非憑證或憑證主體不符時一律回傳 null', async () => {
    // 下載函式拋出例外
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_LEAF_CERT_PEM,
        urls: ['http://127.0.0.1:9/ca.crt'],
        download: async () => {
          throw new Error('下載失敗');
        },
        rootCerts: [TEST_ROOT_CA_PEM]
      }),
      null
    );

    // 下載內容不是合法 X509
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_LEAF_CERT_PEM,
        urls: ['http://127.0.0.1:9/ca.crt'],
        download: async () => Buffer.from('garbage'),
        rootCerts: [TEST_ROOT_CA_PEM]
      }),
      null
    );

    // 候選主體與葉憑證的簽發者不符（拿根憑證冒充中繼憑證）
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_LEAF_CERT_PEM,
        urls: ['http://127.0.0.1:9/ca.crt'],
        download: async () => TEST_ROOT_CA_PEM,
        rootCerts: [TEST_ROOT_CA_PEM]
      }),
      null
    );
  });

  test('候選中繼憑證未被受信任根簽發時回傳 null', async () => {
    // 鏈路本身正確，但改以無關的自簽憑證作為唯一信任根
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_LEAF_CERT_PEM,
        download: async () => TEST_INTERMEDIATE_CA_PEM,
        rootCerts: [TEST_SERVER_CERT_PEM]
      }),
      null
    );

    // 完全不提供受信任根時，預設使用 Node 內建信任庫，自簽測試鏈不得通過
    assert.equal(
      await fetchAndVerifyIntermediateCa({
        leaf: TEST_LEAF_CERT_PEM,
        download: async () => TEST_INTERMEDIATE_CA_PEM
      }),
      null
    );
  });

  test('多個候選網址依序嘗試，第一個失敗後仍可成功', async () => {
    const attempted = [];
    const candidate = await fetchAndVerifyIntermediateCa({
      leaf: TEST_LEAF_CERT_PEM,
      urls: ['http://127.0.0.1:9/first.crt', 'http://127.0.0.1:9/second.cer'],
      download: async (url) => {
        attempted.push(url);
        if (url.endsWith('first.crt')) throw new Error('下載失敗');
        return TEST_INTERMEDIATE_CA_PEM;
      },
      rootCerts: [TEST_ROOT_CA_PEM]
    });

    assert.equal(candidate, TEST_INTERMEDIATE_CA_PEM);
    assert.deepEqual(attempted, [
      'http://127.0.0.1:9/first.crt',
      'http://127.0.0.1:9/second.cer'
    ]);
  });

  test('葉憑證本身沒有 AIA 時，仍可從原始輸入的明文提示取得候選網址', async () => {
    const attempted = [];
    const candidate = await fetchAndVerifyIntermediateCa({
      // 根憑證沒有 AIA 擴充，候選網址以明文附加在 PEM 之後（憑證檔註解的同類情境）
      leaf: Buffer.from(`${TEST_ROOT_CA_PEM}\nhttp://candidates.test/root-copy.crt`, 'utf8'),
      download: async (url) => {
        attempted.push(url);
        return TEST_ROOT_CA_PEM;
      },
      rootCerts: [TEST_ROOT_CA_PEM]
    });

    assert.equal(candidate, TEST_ROOT_CA_PEM);
    assert.deepEqual(attempted, ['http://candidates.test/root-copy.crt']);
  });

  test('safeVerify 對非法公鑰一律回傳 false，不得拋出例外', () => {
    const cert = new crypto.X509Certificate(TEST_SERVER_CERT_PEM);
    assert.equal(safeVerify(cert, {}), false);
    assert.equal(safeVerify(cert, null), false);
    assert.equal(safeVerify(cert, undefined), false);
    // 自簽憑證以自身公鑰驗證必須成立
    assert.equal(safeVerify(cert, cert.publicKey), true);
  });
});

describe('tls.mjs getPeerLeafCertificate 葉憑證讀取', () => {
  test('可讀取本機 HTTPS 伺服器葉憑證並保留 AIA 擴充', async () => {
    await withHttpsServer({ key: TEST_SERVER_KEY_PEM, cert: TEST_SERVER_CERT_PEM }, async (port) => {
      const der = await getPeerLeafCertificate(`https://127.0.0.1:${port}/cfd2020/`);
      assert.ok(Buffer.isBuffer(der));
      assert.equal(der.toString('base64'), SERVER_CERT_DER.toString('base64'));

      const parsed = new crypto.X509Certificate(toPem(der));
      assert.equal(parsed.subject, 'CN=localhost');
      // 讀回的 DER 必須能直接餵給 AIA 提取，這是補鏈流程的前提
      assert.deepEqual(extractAiaCaIssuersUrls(der), ['http://127.0.0.1:9/ca.crt']);
    });
  });

  test('非法網址與連線被拒時應拒絕', async () => {
    await assert.rejects(() => getPeerLeafCertificate('not-a-url'), (err) => err instanceof Error);

    const port = await closedPort();
    await assert.rejects(
      () => getPeerLeafCertificate(`https://127.0.0.1:${port}/cfd2020/`),
      (err) => err.code === 'ECONNREFUSED'
    );
  });
});

describe('tls.mjs downloadBuffer 二進位下載', () => {
  test('下載二進位內容並帶上自訂 User-Agent', async () => {
    const payload = Buffer.from([0x30, 0x82, 0x01, 0x00, 0x02, 0x01, 0x01]);
    let receivedUserAgent = '';
    await withHttpServer(
      (req, res) => {
        receivedUserAgent = req.headers['user-agent'] || '';
        res.writeHead(200, { 'Content-Type': 'application/pkix-cert' });
        res.end(payload);
      },
      async (base) => {
        const data = await downloadBuffer(`${base}/ca.crt`);
        assert.equal(Buffer.compare(data, payload), 0);
        assert.equal(receivedUserAgent, USER_AGENT);
      }
    );

    assert.ok(USER_AGENT.includes('Mozilla/5.0'));
    assert.ok(USER_AGENT.includes('Chrome/'));
  });

  test('支援相對路徑的 302 重導向', async () => {
    let redirectCount = 0;
    const payload = Buffer.from('binary-certificate-content');
    await withHttpServer(
      (req, res) => {
        if (req.url === '/redirect') {
          redirectCount++;
          res.writeHead(302, { Location: '/target.crt' });
          res.end();
          return;
        }
        if (req.url === '/target.crt') {
          res.writeHead(200, { 'Content-Type': 'application/pkix-cert' });
          res.end(payload);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (base) => {
        const data = await downloadBinary(`${base}/redirect`);
        assert.equal(data.toString('utf8'), 'binary-certificate-content');
        assert.equal(redirectCount, 1);
      }
    );
  });

  test('HTTP 非 200 與重導向次數過多時應拒絕', async () => {
    await withHttpServer(
      (req, res) => {
        if (req.url === '/loop') {
          res.writeHead(302, { Location: '/loop' });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (base) => {
        await assert.rejects(
          () => downloadBuffer(`${base}/missing.crt`),
          (err) => err.message.includes('HTTP 404')
        );
        await assert.rejects(
          () => downloadBuffer(`${base}/loop`, 2),
          (err) => err.message.includes('重導向次數過多')
        );
      }
    );
  });
});
