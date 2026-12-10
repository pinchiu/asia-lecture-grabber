import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ApiError,
  BASE_URL,
  isTransientStatus,
  toApiError,
  STATUS_LABEL,
  setBaseUrl,
  resetBaseUrl,
  getBaseUrl,
  closeAgent,
  repairTlsChain,
  request,
  login,
  listLectures,
  getLecture,
  verifyIdentity,
  registerLecture,
  cancelLecture,
  listRegistered
} from '../src/asia.mjs';

// 測試專用自簽憑證（EC P-256，CN=localhost，SAN 涵蓋 localhost 與 127.0.0.1，AIA 指向不會實際連線的 127.0.0.1:9）。
// 效期固定為 2020-01-01 至 2120-01-01，刻意避開「產生當下才生效」與「即將到期」的時鐘敏感問題；
// 僅供本機 HTTPS 測試伺服器使用，非任何正式環境金鑰。
// 必須使用「未到期」的憑證，TLS 驗證才會落在可修復的 DEPTH_ZERO_SELF_SIGNED_CERT；
// 若使用過期憑證，錯誤會變成不可修復的 CERT_HAS_EXPIRED，掩蓋真正的補鏈行為。
const TEST_TLS_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg9FDL3rtx3cHnUvPl
XzKMSo+eRIocpBTPo4nTC6poPdmhRANCAAQLEkY2l92ohrZTCwqw2gNVSSGzTnZW
vlPXV1+udpzpYmfG5wFeGS7ooUT5tC82JCSobmXDuz4M9Bj+2MPT7FzE
-----END PRIVATE KEY-----
`;

const TEST_TLS_CERT_PEM = `-----BEGIN CERTIFICATE-----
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

// 測試用「已過期」自簽憑證（2020-01-01 至 2021-01-01，仍帶 localhost 與 127.0.0.1 的 SAN）。
// 用於證明 CERT_HAS_EXPIRED 這類時間錯誤不會觸發 AIA 補鏈，但仍必須被歸類為 TLS 錯誤。
const TEST_EXPIRED_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgXOMHOrl/48lVApkd
EMsyob9B4ovAN+q1IWdKkfVliNChRANCAAQOc3VTMXHkTiRdA7wpZ1XMtG+NtZSg
mUe0bZuRkwNGwaXMuhEsaWeiBVtOMKjc1jROI0EFb2FuAGQbofCzGCIE
-----END PRIVATE KEY-----
`;

const TEST_EXPIRED_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIBnjCCAUOgAwIBAgIUbDDXKZDzgGtLEwIuAJXhijYEz2gwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTIwMDEwMTAwMDAwMFoXDTIxMDEwMTAw
MDAwMFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEDnN1UzFx5E4kXQO8KWdVzLRvjbWUoJlHtG2bkZMDRsGlzLoRLGlnogVb
TjCo3NY0TiNBBW9hbgBkG6HwsxgiBKNzMHEwHQYDVR0OBBYEFDbPTUSQ8lhxUtWr
akYzd4RlCgEVMBoGA1UdEQQTMBGCCWxvY2FsaG9zdIcEfwAAATAPBgNVHRMBAf8E
BTADAQH/MA4GA1UdDwEB/wQEAwIChDATBgNVHSUEDDAKBggrBgEFBQcDATAKBggq
hkjOPQQDAgNJADBGAiEA20lzm/jPtjPdi/Y0ZKC8F6Tx0lGExoPeHt2li4Z3pRgC
IQDXx8Frpx8hsv4gDN/7AJOBed+QAvtw00XbyDVfXB9gUg==
-----END CERTIFICATE-----
`;

/** 測試用自簽憑證的 DER 位元組（含 AIA 擴充）。 */
const TEST_TLS_CERT_DER = new crypto.X509Certificate(TEST_TLS_CERT_PEM).raw;

/** 以 X509 剖析後的效期時間（毫秒），供測試守門使用。 */
function certWindow(pem) {
  const cert = new crypto.X509Certificate(pem);
  return { notBefore: Date.parse(cert.validFrom), notAfter: Date.parse(cert.validTo) };
}

// 第二組測試憑證：專門驗證「未受信任的鏈路錯誤會觸發修復」。
// 必須與上一組不同，否則前一個修補測試寫入的全域信任會讓這裡的握手直接成功，
// 導致 repairCalls 永遠為 0，失去回歸測試意義。
const TEST_TLS_ALT_KEY_PEM = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIHMZqM5c4b2mv0q/ZC/iQjUUiiaBMknggWHnB07BVdY7oAoGCCqGSM49
AwEHoUQDQgAERVLD2yA1rioGwnErd+kAVe8IE8AiDno0DFMc9HtS+Tf4Uzg+/k6Y
LXdAJ9jS0fxCOw6/FDGkD58kNrJwknLu2A==
-----END EC PRIVATE KEY-----
`;

const TEST_TLS_ALT_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIB3DCCAYKgAwIBAgIUDQ0+jNqEYxZS6mOEbl7SSTz9bhwwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTIwMDEwMTAwMDAwMFoYDzIxMjAwMTAx
MDAwMDAwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARFUsPbIDWuKgbCcSt36QBV7wgTwCIOejQMUxz0e1L5N/hTOD7+Tpgt
d0An2NLR/EI7Dr8UMaQPnyQ2snCScu7Yo4GvMIGsMB0GA1UdDgQWBBTpowiMHOpu
uxwDZNbzGqcSPMmSjTAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIChDAT
BgNVHSUEDDAKBggrBgEFBQcDATAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEw
OQYIKwYBBQUHAQEELTArMCkGCCsGAQUFBzAChh1odHRwOi8vMTI3LjAuMC4xOjkv
YWx0LWNhLmNydDAKBggqhkjOPQQDAgNIADBFAiEA0Buw7ILTcIIS/obKEZTLJTix
9So1bXkQxIRplU/ViRQCIBI0gJVbZhGF7MdEJkgMskQxWnkSLcTuYrFuCpF4pMdN
-----END CERTIFICATE-----
`;

const TEST_TLS_ALT_CERT_DER = new crypto.X509Certificate(TEST_TLS_ALT_CERT_PEM).raw;

function createMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const url = `http://127.0.0.1:${port}/cfd2020/`;
      resolve({
        server,
        port,
        url,
        close: () => new Promise((res) => server.close(res))
      });
    });
  });
}

function createHttpsServer(handler, { key = TEST_TLS_KEY_PEM, cert = TEST_TLS_CERT_PEM } = {}) {
  return new Promise((resolve) => {
    const server = https.createServer({ key, cert }, handler);
    server.listen(0, () => {
      const port = server.address().port;
      resolve({
        server,
        port,
        url: `https://localhost:${port}/cfd2020/`,
        close: () =>
          new Promise((res) => {
            closeAgent();
            server.close(res);
          })
      });
    });
  });
}

describe('asia.mjs 校方通訊錯誤與狀態測試', () => {
  after(() => {
    closeAgent();
    resetBaseUrl();
  });

  test('ApiError 應完整記錄狀態碼與暫態標記', () => {
    const err500 = new ApiError('伺服器錯誤', { status: 500, payload: { detail: 'crash' } });
    assert.equal(err500.name, 'ApiError');
    assert.equal(err500.message, '伺服器錯誤');
    assert.equal(err500.status, 500);
    assert.equal(err500.transient, true);
    assert.deepEqual(err500.payload, { detail: 'crash' });

    const err400 = new ApiError('參數不合法', { status: 400, transient: false });
    assert.equal(err400.status, 400);
    assert.equal(err400.transient, false);
  });

  test('isTransientStatus 暫態 HTTP 狀態判定', () => {
    assert.equal(isTransientStatus(0), true);
    assert.equal(isTransientStatus(408), true);
    assert.equal(isTransientStatus(425), true);
    assert.equal(isTransientStatus(429), true);
    assert.equal(isTransientStatus(500), true);
    assert.equal(isTransientStatus(502), true);
    assert.equal(isTransientStatus(503), true);

    assert.equal(isTransientStatus(200), false);
    assert.equal(isTransientStatus(400), false);
    assert.equal(isTransientStatus(401), false);
    assert.equal(isTransientStatus(404), false);
  });

  test('toApiError 應能將系統錯誤轉為友善的 ApiError', () => {
    const timeoutErr = new Error('connect ETIMEDOUT');
    timeoutErr.code = 'ETIMEDOUT';
    const apiTimeout = toApiError(timeoutErr);
    assert.equal(apiTimeout.status, 0);
    assert.equal(apiTimeout.transient, true);
    assert.ok(apiTimeout.message.includes('請求逾時'));

    const notFoundErr = new Error('getaddrinfo ENOTFOUND webap.asia.edu.tw');
    notFoundErr.code = 'ENOTFOUND';
    const apiNotFound = toApiError(notFoundErr);
    assert.equal(apiNotFound.status, 0);
    assert.equal(apiNotFound.transient, true);
    assert.ok(apiNotFound.message.includes('找不到主機'));

    const connRefused = new Error('connect ECONNREFUSED');
    connRefused.code = 'ECONNREFUSED';
    const apiRefused = toApiError(connRefused);
    assert.ok(apiRefused.message.includes('網路連線失敗（ECONNREFUSED）'));

    const dnsAgain = new Error('getaddrinfo EAI_AGAIN');
    dnsAgain.code = 'EAI_AGAIN';
    const apiDnsAgain = toApiError(dnsAgain);
    assert.ok(apiDnsAgain.message.includes('DNS 查詢失敗'));

    const connReset = new Error('read ECONNRESET');
    connReset.code = 'ECONNRESET';
    const apiReset = toApiError(connReset);
    assert.ok(apiReset.message.includes('ECONNRESET'));

    const hostUnreach = new Error('connect EHOSTUNREACH');
    hostUnreach.code = 'EHOSTUNREACH';
    assert.ok(toApiError(hostUnreach).message.includes('EHOSTUNREACH'));

    const tlsCertErr = new Error('CERT_HAS_EXPIRED');
    assert.ok(toApiError(tlsCertErr).message.includes('TLS 憑證驗證失敗'));

    // 原本即為 ApiError 應直接原樣回傳
    const original = new ApiError('原本的錯誤', { status: 403 });
    assert.equal(toApiError(original), original);

    // 未知錯誤與空錯誤防護
    assert.ok(toApiError(null).message.includes('網路連線失敗'));
    assert.ok(toApiError(new Error('特殊異常')).message.includes('特殊異常'));
  });

  test('toApiError 透過 isTlsError 統一分類所有 TLS 憑證與協定錯誤', () => {
    const tlsCodes = [
      'CERT_HAS_EXPIRED',
      'CERT_NOT_YET_VALID',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'ERR_SSL_WRONG_VERSION_NUMBER'
    ];
    for (const code of tlsCodes) {
      const err = new Error(`handshake failed (${code})`);
      err.code = code;
      const api = toApiError(err);
      assert.equal(api.status, 0, code);
      assert.equal(api.transient, true, code);
      assert.ok(api.message.startsWith('TLS 憑證驗證失敗'), code);
      assert.ok(api.message.includes(code), code);
    }

    // 訊息帶有 TLS 字樣但無代碼者，同樣歸類為 TLS 錯誤
    assert.ok(toApiError(new Error('SSL routines: ssl3_get_record: wrong version number')).message.includes('TLS 憑證驗證失敗'));
    assert.ok(toApiError(new Error('unable to verify the first certificate')).message.includes('TLS 憑證驗證失敗'));

    // 網路層錯誤不得被誤判為 TLS 錯誤
    const refused = new Error('connect ECONNREFUSED 127.0.0.1:443');
    refused.code = 'ECONNREFUSED';
    assert.ok(toApiError(refused).message.startsWith('網路連線失敗'));
  });

  test('STATUS_LABEL 狀態代碼對照表', () => {
    assert.equal(STATUS_LABEL.Y, '可報名');
    assert.equal(STATUS_LABEL.F, '已額滿');
    assert.equal(STATUS_LABEL.N1, '未開放');
    assert.equal(STATUS_LABEL.N2, '已截止');
    assert.equal(STATUS_LABEL.C, '現場報名');
    assert.equal(STATUS_LABEL.D, '其他方式');
  });

  test('getBaseUrl 回報目前位址並將結尾斜線正規化', () => {
    resetBaseUrl();
    assert.equal(getBaseUrl(), BASE_URL);

    setBaseUrl('http://127.0.0.1:5199/cfd2020');
    assert.equal(getBaseUrl(), 'http://127.0.0.1:5199/cfd2020/');

    setBaseUrl('https://example.test/cfd2020/');
    assert.equal(getBaseUrl(), 'https://example.test/cfd2020/');

    // 空白字串不得覆寫目前位址
    setBaseUrl('   ');
    assert.equal(getBaseUrl(), 'https://example.test/cfd2020/');

    resetBaseUrl();
    assert.equal(getBaseUrl(), BASE_URL);
  });

  test('closeAgent 可重複呼叫，且不影響後續 HTTP 請求', async () => {
    const mockServer = await createMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    });

    try {
      setBaseUrl(mockServer.url);
      closeAgent();
      closeAgent();
      const res = await request('GET', 'api/ping');
      assert.equal(res.success, true);
      assert.equal(getBaseUrl(), mockServer.url);
    } finally {
      await mockServer.close();
      closeAgent();
      resetBaseUrl();
    }
  });

  test('repairTlsChain 憑證修補邏輯分支覆蓋', async () => {
    const rootCert = new crypto.X509Certificate(tls.rootCertificates[0]);

    // 1) 非 TLS 協議直接回傳 false
    setBaseUrl('http://127.0.0.1:8080/cfd2020/');
    const noTlsResult = await repairTlsChain();
    assert.equal(noTlsResult, false);

    // 切換回 HTTPS 測試內部修補邏輯
    setBaseUrl('https://webap.asia.edu.tw/cfd2020/');

    // 2) getLeaf 讀取失敗
    const failedLeaf = await repairTlsChain({
      getLeaf: async () => {
        throw new Error('socket timeout');
      }
    });
    assert.equal(failedLeaf, false);

    // 3) getLeaf 回傳空值
    const emptyLeaf = await repairTlsChain({
      getLeaf: async () => null
    });
    assert.equal(emptyLeaf, false);

    // 4) 葉憑證無 AIA 網址
    const noAiaLeaf = await repairTlsChain({
      getLeaf: async () => rootCert.raw
    });
    assert.equal(noAiaLeaf, false);

    // 5) 下載中繼憑證失敗（拋出例外）
    const downloadFail = await repairTlsChain({
      getLeaf: async () => TEST_TLS_CERT_DER,
      download: async () => {
        throw new Error('download failed');
      }
    });
    assert.equal(downloadFail, false);

    // 6) 下載之中繼憑證非合法 X509 格式
    const badCert = await repairTlsChain({
      getLeaf: async () => TEST_TLS_CERT_DER,
      download: async () => Buffer.from('not-a-certificate')
    });
    assert.equal(badCert, false);

    // 7) 中繼憑證之 subject 與葉憑證之 issuer 不吻合
    const rootCert2 = new crypto.X509Certificate(tls.rootCertificates[1]);
    const mismatchSubject = await repairTlsChain({
      getLeaf: async () => TEST_TLS_CERT_DER,
      download: async () => Buffer.from(rootCert2.toString()),
      rootCerts: [rootCert, rootCert2]
    });
    assert.equal(mismatchSubject, false);

    // 8) 中繼憑證非由本機受信任之根憑證簽署
    const untrustedRoot = await repairTlsChain({
      getLeaf: async () => TEST_TLS_CERT_DER,
      download: async () => Buffer.from(TEST_TLS_CERT_PEM),
      rootCerts: [rootCert]
    });
    assert.equal(untrustedRoot, false);

    // 9) 完整驗證通過並將中繼憑證寫入快取
    const tempDir = await mkdtemp(path.join(tmpdir(), 'asia-test-ca-'));
    const tempCaPath = path.join(tempDir, 'sub-dir', 'extra-ca.pem');
    try {
      const success = await repairTlsChain({
        getLeaf: async () => TEST_TLS_CERT_DER,
        download: async () => Buffer.from(TEST_TLS_CERT_PEM),
        rootCerts: [TEST_TLS_CERT_PEM],
        caFilePath: tempCaPath
      });
      assert.equal(success, true);
      const savedPem = await readFile(tempCaPath, 'utf8');
      assert.equal(savedPem, TEST_TLS_CERT_PEM);

      // 第二次修補應可重複執行，結果一致
      const second = await repairTlsChain({
        getLeaf: async () => TEST_TLS_CERT_DER,
        download: async () => Buffer.from(TEST_TLS_CERT_PEM),
        rootCerts: [TEST_TLS_CERT_PEM],
        caFilePath: tempCaPath
      });
      assert.equal(second, true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('repairTlsChain 快取寫入失敗時仍視為修補成功', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'asia-test-ca-blocked-'));
    const blocker = path.join(tempDir, 'blocker');
    try {
      // 讓快取檔的父路徑是一個普通檔案，mkdir 必定失敗
      await writeFile(blocker, 'not a directory', 'utf8');
      const success = await repairTlsChain({
        getLeaf: async () => TEST_TLS_CERT_DER,
        download: async () => Buffer.from(TEST_TLS_CERT_PEM),
        rootCerts: [TEST_TLS_CERT_PEM],
        caFilePath: path.join(blocker, 'extra-ca.pem')
      });
      assert.equal(success, true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('request 請求方法、標頭、UTF-8 BOM 與錯誤狀態碼解析', async () => {
    let capturedMethod = '';
    let capturedHeaders = null;
    let capturedBody = '';

    const mockServer = await createMockServer((req, res) => {
      capturedMethod = req.method;
      capturedHeaders = req.headers;

      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedBody = Buffer.concat(chunks).toString('utf8');

        if (req.url.includes('/api/test/bom')) {
          // 附帶 UTF-8 BOM 字符
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('\uFEFF{"success":true,"val":123}');
        } else if (req.url.includes('/api/test/raw')) {
          res.writeHead(200);
          res.end('raw-plain-text');
        } else if (req.url.includes('/api/test/html500')) {
          res.writeHead(500, { 'Content-Type': 'text/html' });
          res.end('<html><head><title>校務系統維護中</title></head><body>500 Internal Error</body></html>');
        } else if (req.url.includes('/api/test/bizfail')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: '名額已滿無法報名' }));
        } else if (req.url.includes('/api/test/nonjson')) {
          res.writeHead(200);
          res.end('Database Timeout Error in plain text');
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, echo: capturedBody }));
        }
      });
    });

    try {
      setBaseUrl(mockServer.url);

      // 1) POST 請求與 Bearer Token 標頭校驗
      const postRes = await request('POST', 'api/test/echo', {
        token: 'secret-token-xyz',
        body: { test: 'value' }
      });
      assert.equal(capturedMethod, 'POST');
      assert.equal(capturedHeaders.authorization, 'Bearer secret-token-xyz');
      assert.equal(capturedHeaders['content-type'], 'application/json;charset=UTF-8');
      assert.equal(postRes.success, true);

      // 2) 自動濾除 UTF-8 BOM
      const bomRes = await request('GET', 'api/test/bom');
      assert.equal(bomRes.val, 123);

      // 3) rawText: true 模式直接回傳字串
      const rawRes = await request('GET', 'api/test/raw', { rawText: true });
      assert.equal(rawRes.text, 'raw-plain-text');
      assert.equal(rawRes.status, 200);

      // 4) IIS HTML 500 錯誤擷取 title 標籤為錯誤訊息
      await assert.rejects(
        () => request('GET', 'api/test/html500'),
        (err) => {
          assert.equal(err.status, 500);
          assert.equal(err.transient, true);
          assert.equal(err.message, '校務系統維護中');
          return true;
        }
      );

      // 5) HTTP 200 回應非 JSON 格式
      await assert.rejects(
        () => request('GET', 'api/test/nonjson'),
        (err) => {
          assert.equal(err.status, 200);
          assert.equal(err.transient, true);
          assert.ok(err.message.includes('非 JSON 格式'));
          return true;
        }
      );

      // 6) HTTP 200 且 success: false 拋出業務異常
      await assert.rejects(
        () => request('POST', 'api/test/bizfail'),
        (err) => {
          assert.equal(err.status, 200);
          assert.equal(err.message, '名額已滿無法報名');
          return true;
        }
      );
    } finally {
      await mockServer.close();
      resetBaseUrl();
    }
  });

  test('request 連線逾時與伺服器無回應處理', async () => {
    const mockServer = await createMockServer((req, res) => {
      // 刻意不結束連線
    });

    try {
      setBaseUrl(mockServer.url);
      await assert.rejects(
        () => request('GET', 'api/stalling', { timeoutMs: 80 }),
        (err) => {
          assert.equal(err.status, 0);
          assert.equal(err.transient, true);
          assert.ok(err.message.includes('請求逾時'));
          return true;
        }
      );
    } finally {
      await mockServer.close();
      resetBaseUrl();
    }
  });

  test('TLS 測試憑證效期必須符合預期，避免時鐘偏移重演過期誤判', () => {
    const now = Date.now();
    const oneYear = 365 * 24 * 60 * 60 * 1000;

    for (const [label, pem] of [
      ['自簽伺服器憑證', TEST_TLS_CERT_PEM],
      ['第二組自簽伺服器憑證', TEST_TLS_ALT_CERT_PEM]
    ]) {
      const { notBefore, notAfter } = certWindow(pem);
      assert.ok(notBefore < now, `${label} 尚未生效`);
      assert.ok(notAfter - now > oneYear, `${label} 距到期不足一年`);
    }

    // 過期測試憑證必須維持過期，否則「不得觸發修復」的測試會失去意義
    const expired = certWindow(TEST_EXPIRED_CERT_PEM);
    assert.ok(expired.notBefore < expired.notAfter);
    assert.ok(expired.notAfter < now, '過期測試憑證必須維持過期狀態');
  });

  test('request 遇到憑證過期時不得觸發 AIA 修復', async () => {
    const httpsServer = await createHttpsServer(
      (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      },
      { key: TEST_EXPIRED_KEY_PEM, cert: TEST_EXPIRED_CERT_PEM }
    );
    let repairCalls = 0;

    try {
      setBaseUrl(httpsServer.url);

      // 時間類錯誤無法靠補鏈修復：必須直接以 TLS 錯誤結束，不得浪費一次 AIA 下載。
      await assert.rejects(
        () =>
          request('GET', 'api/test/expired', {
            repair: async () => {
              repairCalls++;
              return true;
            }
          }),
        (err) => {
          assert.equal(err.status, 0);
          assert.equal(err.transient, true);
          assert.ok(err.message.includes('TLS 憑證驗證失敗'));
          assert.ok(err.message.includes('CERT_HAS_EXPIRED'));
          return true;
        }
      );
      assert.equal(repairCalls, 0);
    } finally {
      closeAgent();
      await httpsServer.close();
      resetBaseUrl();
    }
  });

  test('request 遭遇 TLS 憑證鏈錯誤時自動觸發修復並無感重試', async () => {
    let requestCount = 0;
    const httpsServer = await createHttpsServer(
      (req, res) => {
        requestCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, count: requestCount }));
      },
      { key: TEST_TLS_ALT_KEY_PEM, cert: TEST_TLS_ALT_CERT_PEM }
    );
    const tempDir = await mkdtemp(path.join(tmpdir(), 'asia-test-repair-'));
    let repairCalls = 0;

    try {
      setBaseUrl(httpsServer.url);

      // 1) 未到期的自簽憑證會產生可修復的 DEPTH_ZERO_SELF_SIGNED_CERT；
      //    修復失敗時應拋出 TLS 錯誤，且只嘗試修復一次。
      const failRepair = async () => {
        repairCalls++;
        return false;
      };

      await assert.rejects(
        () => request('GET', 'api/test/tls-fail', { repair: failRepair }),
        (err) => {
          assert.equal(err.status, 0);
          assert.equal(err.transient, true);
          assert.ok(err.message.includes('TLS 憑證驗證失敗'));
          return true;
        }
      );
      assert.equal(repairCalls, 1);
      assert.equal(requestCount, 0);

      // 1b) 修補失敗後 repairPromise 必須歸零，下一次鏈路錯誤要能重新嘗試修補
      await assert.rejects(
        () => request('GET', 'api/test/tls-fail-again', { repair: failRepair }),
        (err) => err.message.includes('TLS 憑證驗證失敗')
      );
      assert.equal(repairCalls, 2);
      assert.equal(requestCount, 0);

      // 1c) 修補回報成功但信任仍未生效時，最多只能重試一次，不得無限迴圈
      let falseSuccessRepairs = 0;
      await assert.rejects(
        () =>
          request('GET', 'api/test/tls-false-success', {
            repair: async () => {
              falseSuccessRepairs++;
              return true;
            }
          }),
        (err) => err.message.includes('TLS 憑證驗證失敗')
      );
      assert.equal(falseSuccessRepairs, 1);
      assert.equal(requestCount, 0);

      // 2) 修復成功時應自動重試並成功取得結果；並行請求共享同一個 repairPromise。
      let sharedRepairCount = 0;
      const sharedRepair = async () => {
        sharedRepairCount++;
        const repaired = await repairTlsChain({
          getLeaf: async () => TEST_TLS_ALT_CERT_DER,
          download: async () => Buffer.from(TEST_TLS_ALT_CERT_PEM),
          rootCerts: [TEST_TLS_ALT_CERT_PEM],
          caFilePath: path.join(tempDir, 'extra-ca.pem')
        });
        assert.equal(repaired, true);
        return repaired;
      };

      const [res1, res2] = await Promise.all([
        request('GET', 'api/test/retry-1', { repair: sharedRepair }),
        request('GET', 'api/test/retry-2', { repair: sharedRepair })
      ]);

      assert.equal(res1.success, true);
      assert.equal(res2.success, true);
      assert.equal(sharedRepairCount, 1);
      assert.equal(requestCount, 2);

      // 修補結果必須實際落地快取，供下次啟動載入
      const cachedPem = await readFile(path.join(tempDir, 'extra-ca.pem'), 'utf8');
      assert.equal(cachedPem, TEST_TLS_ALT_CERT_PEM);
    } finally {
      closeAgent();
      await httpsServer.close();
      resetBaseUrl();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test('closeAgent 之後會以記憶體快取的中繼憑證重建信任', async () => {
    const httpsServer = await createHttpsServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    });
    const tempDir = await mkdtemp(path.join(tmpdir(), 'asia-test-agent-'));
    try {
      setBaseUrl(httpsServer.url);

      // 使用預設 getLeaf（實際讀取本機 HTTPS 伺服器葉憑證），只注入下載與根憑證
      const repaired = await repairTlsChain({
        download: async () => Buffer.from(TEST_TLS_CERT_PEM),
        rootCerts: [TEST_TLS_CERT_PEM],
        caFilePath: path.join(tempDir, 'extra-ca.pem')
      });
      assert.equal(repaired, true);

      const first = await request('GET', 'api/agent-check');
      assert.equal(first.success, true);

      // 關閉連線池後，下一次請求必須以同一份快取憑證重建 agent 並維持信任
      closeAgent();
      const second = await request('GET', 'api/agent-check');
      assert.equal(second.success, true);
    } finally {
      closeAgent();
      await httpsServer.close();
      resetBaseUrl();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  describe('業務 API 功能測試', () => {
    let mockServer;

    before(async () => {
      mockServer = await createMockServer((req, res) => {
        const url = req.url;
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const bodyStr = Buffer.concat(chunks).toString('utf8');
          let body = null;
          try {
            body = JSON.parse(bodyStr);
          } catch {}

          if (url.includes('api/Login/Auth')) {
            if (body?.username === '11000001' && body?.password === 'correct') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  success: true,
                  res: { token: 'jwt-token-123', emp_id: '11000001', emp_nm: '王小明', emp_rl: 'Student' }
                })
              );
            } else if (body?.password === 'notoken') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, res: {} }));
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, message: '帳號或密碼錯誤' }));
            }
          } else if (url.includes('api/Cfd01/Load?op=X01F00')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                data: [
                  { eid01: 'L01', rescnm: '人工智慧倫理講座', canapp: 'Y' },
                  { eid01: 'L02', rescnm: '創新創業實務講座', canapp: 'N1' }
                ]
              })
            );
          } else if (url.includes('api/Cfd01/GetRes?eid01=')) {
            const eid = new URL(url, 'http://localhost').searchParams.get('eid01');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (eid === 'L01') {
              res.end(JSON.stringify({ data: [{ eid01: 'L01', rescnm: '人工智慧倫理講座', canapp: 'Y' }] }));
            } else {
              res.end(JSON.stringify({ data: [] }));
            }
          } else if (url.includes('api/PersonInfo/GetPInfo')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (body?.p_id === '5678') {
              res.end(
                JSON.stringify({
                  data: [{ chi_name: '王小明', dept_name_s: '資工系', email: 'test@asia.edu.tw' }]
                })
              );
            } else if (body?.p_id === 'err') {
              res.end(JSON.stringify({ data: [{ errmsg: '查無學生身分資料' }] }));
            } else {
              res.end(JSON.stringify({ data: [] }));
            }
          } else if (url.includes('api/Cfd10/Save')) {
            if (body?.eid01 === 'ERR500') {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ message: '資料庫寫入超時' }));
            } else if (body?.eid01 === 'L01') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, message: '報名成功' }));
            } else if (body?.eid01 === 'FULL') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: true, message: '該場次名額已額滿' }));
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ success: false, message: '此講座已截止或非開放時段' }));
            }
          } else if (url.includes('api/cfd10/DeleteData')) {
            const reseid = new URL(url, 'http://localhost').searchParams.get('reseid');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (reseid === 'REG01') {
              // 成功取消時回傳空字串
              res.end('');
            } else if (reseid === 'REG_QUOTED') {
              // ASP.NET JSON 格式回傳空字串 ""
              res.end('""');
            } else if (reseid === 'REG_JSON_ERR') {
              res.end(JSON.stringify({ Message: '超過退選期限' }));
            } else {
              res.end('超過退選截止時間或非本人報名');
            }
          } else if (url.includes('api/Cfd01/Load_del?op=X01F00DEL')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ reseid: 'REG01', rescnm: '已報名講座' }] }));
          } else {
            res.writeHead(404);
            res.end();
          }
        });
      });
      setBaseUrl(mockServer.url);
    });

    after(async () => {
      await mockServer.close();
      resetBaseUrl();
    });

    test('login 登入驗證與例外處理', async () => {
      // 缺少帳號密碼拋出 400
      await assert.rejects(() => login('', ''), (err) => err.status === 400);

      // 密碼錯誤回傳 200 且 success: false，轉為 ApiError
      await assert.rejects(
        () => login('11000001', 'wrong'),
        (err) => err.message.includes('帳號或密碼錯誤')
      );

      // 登入成功取得 token
      const user = await login('11000001', 'correct');
      assert.equal(user.emp_id, '11000001');
      assert.equal(user.token, 'jwt-token-123');

      // 伺服器未回傳 token
      await assert.rejects(
        () => login('11000001', 'notoken'),
        (err) => err.status === 401 && err.message.includes('未取得憑證')
      );
    });

    test('listLectures 講座清單查詢', async () => {
      const lectures = await listLectures('token-123');
      assert.equal(lectures.length, 2);
      assert.equal(lectures[0].eid01, 'L01');
    });

    test('getLecture 單場講座查詢', async () => {
      const lecture = await getLecture('token-123', 'L01');
      assert.equal(lecture.eid01, 'L01');
      assert.equal(lecture.rescnm, '人工智慧倫理講座');

      const notFound = await getLecture('token-123', 'NOT_EXIST');
      assert.equal(notFound, null);
    });

    test('verifyIdentity 身分驗證換取學生資訊', async () => {
      const info = await verifyIdentity('token-123', { p_no: '11000001', p_id: '5678' });
      assert.equal(info.chi_name, '王小明');
      assert.equal(info.dept_name_s, '資工系');

      // 伺服器回傳 errmsg
      await assert.rejects(
        () => verifyIdentity('token-123', { p_no: '11000001', p_id: 'err' }),
        (err) => err.status === 400 && err.message.includes('查無學生身分資料')
      );

      // 查無資料
      await assert.rejects(
        () => verifyIdentity('token-123', { p_no: '11000001', p_id: 'none' }),
        (err) => err.status === 400 && err.message.includes('沒有回應')
      );
    });

    test('registerLecture 送出報名與結果判定', async () => {
      const std = { chi_name: '王小明' };

      // 1) 報名成功
      const successRes = await registerLecture('token-123', { std_info: std, eid01: 'L01', reseid: 'RES01' });
      assert.equal(successRes.ok, true);
      assert.equal(successRes.message, '報名成功');

      // 2) 額滿字樣判定為失敗
      const fullRes = await registerLecture('token-123', { std_info: std, eid01: 'FULL', reseid: 'RES02' });
      assert.equal(fullRes.ok, false);
      assert.ok(fullRes.message.includes('額滿'));

      // 3) 伺服器 success: false
      const bizFailRes = await registerLecture('token-123', { std_info: std, eid01: 'CLOSED', reseid: 'RES03' });
      assert.equal(bizFailRes.ok, false);
      assert.ok(bizFailRes.message.includes('已截止'));

      // 4) 伺服器 500 內部錯誤應原樣向外拋出
      await assert.rejects(
        () => registerLecture('token-123', { std_info: std, eid01: 'ERR500', reseid: 'RES04' }),
        (err) => err.status === 500 && err.message.includes('資料庫寫入超時')
      );
    });

    test('cancelLecture 退選處理與空字串回應判定', async () => {
      // 缺少 token
      await assert.rejects(() => cancelLecture('', 'REG01'), (err) => err.status === 401);
      // 缺少代號
      await assert.rejects(() => cancelLecture('token-123', ''), (err) => err.status === 400);

      // 校方成功回傳空字串
      const res1 = await cancelLecture('token-123', 'REG01');
      assert.equal(res1.ok, true);
      assert.equal(res1.message, '已成功取消報名');

      // 校方回傳 JSON 引號空字串
      const res2 = await cancelLecture('token-123', 'REG_QUOTED');
      assert.equal(res2.ok, true);
      assert.equal(res2.message, '已成功取消報名');

      // 退選失敗錯誤訊息
      await assert.rejects(
        () => cancelLecture('token-123', 'EXPIRED'),
        (err) => err.status === 400 && err.message.includes('超過退選截止時間')
      );

      // 校方回傳 JSON 格式錯誤訊息
      await assert.rejects(
        () => cancelLecture('token-123', 'REG_JSON_ERR'),
        (err) => err.status === 400 && err.message.includes('超過退選期限')
      );
    });

    test('listRegistered 已報名與已退選清單查詢', async () => {
      const list = await listRegistered('token-123');
      assert.equal(list.length, 1);
      assert.equal(list[0].reseid, 'REG01');
    });
  });
});
