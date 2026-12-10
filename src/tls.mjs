/**
 * TLS 憑證鏈輔助模組。
 *
 * 校方 IIS 只回傳葉憑證、未附中繼 CA，Node 預設信任庫無法補鏈。本模組提供：
 * 1. 憑證編碼轉換與 AIA 網址提取（toPem、extractAiaCaIssuersUrls）
 * 2. 葉憑證讀取與憑證下載（getPeerLeafCertificate、downloadBuffer）
 * 3. 中繼憑證下載與鏈路驗證（fetchAndVerifyIntermediateCa）
 * 4. TLS 錯誤分類（isTlsChainError、isTlsError）與 KeepAlive 連線池建立
 *
 * 所有函式皆以明確參數操作，不依賴模組全域狀態，方便獨立測試與重用。
 * 訊息分類語意為單一來源：isTlsChainError 只涵蓋「可透過 AIA 補鏈修復」的錯誤，
 * isTlsError 則涵蓋所有 TLS 憑證與協定錯誤（含不可修復的到期、尚未生效）。
 */

import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';
import crypto from 'node:crypto';

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 將 DER 或 PEM 憑證轉為標準 PEM 字串。
 * @param {Buffer|string|null|undefined} buffer
 * @returns {string}
 */
export function toPem(buffer) {
  if (!buffer) return '';
  const text = Buffer.isBuffer(buffer) ? buffer.toString('latin1') : String(buffer);
  if (text.includes('-----BEGIN CERTIFICATE-----')) return text;
  const rawBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer));
  if (rawBuf.length === 0) return '';
  const base64 = rawBuf.toString('base64');
  const lines = base64.match(/.{1,64}/g);
  if (!lines || lines.length === 0) return '';
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/**
 * 安全驗證憑證簽章；任何例外皆視為驗證失敗。
 * @param {object} cert
 * @param {object} publicKey
 * @returns {boolean}
 */
export function safeVerify(cert, publicKey) {
  try {
    return cert.verify(publicKey);
  } catch {
    return false;
  }
}

/**
 * 從 DER 憑證中提取 AIA（Authority Information Access）中繼憑證網址。
 * @param {Buffer|string|null|undefined} rawDer
 * @returns {string[]}
 */
export function extractAiaUrls(rawDer) {
  if (!rawDer) return [];
  const buf = Buffer.isBuffer(rawDer) ? rawDer : Buffer.from(rawDer);
  const text = buf.toString('latin1');
  const matches = text.match(/https?:\/\/[^\x00-\x20\x80-\xff]+?\.(?:crt|cer)(?:\?[^\x00-\x20\x80-\xff]*)?/gi) || [];
  return [...new Set(matches.map((url) => url.replace(/#+$/, '')))];
}

/** AIA caIssuers 網址提取的語意別名，供外部代理以 RFC 5280 詞彙呼叫。 */
export const extractAiaCaIssuersUrls = extractAiaUrls;

/**
 * 讀取指定 HTTPS 伺服器的葉憑證（DER）。
 * 僅用於取得憑證以進行 AIA 補鏈，不涉及任何應用程式資料。
 * @param {string} baseUrl
 * @returns {Promise<Buffer>}
 */
export function getPeerLeafCertificate(baseUrl) {
  return new Promise((resolve, reject) => {
    const base = new URL(baseUrl);
    let timer = null;
    const isIp = net.isIP(base.hostname);
    const socket = tls.connect(
      {
        host: base.hostname,
        port: Number(base.port || 443),
        servername: isIp ? undefined : base.hostname,
        rejectUnauthorized: false
      },
      () => {
        try {
          if (timer) clearTimeout(timer);
          const cert = socket.getPeerCertificate(true);
          socket.end();
          if (!cert || !cert.raw) reject(new Error('無法取得伺服器憑證'));
          else resolve(cert.raw);
        } catch (err) {
          if (timer) clearTimeout(timer);
          socket.destroy();
          reject(err);
        }
      }
    );
    socket.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    timer = setTimeout(() => {
      socket.destroy(new Error('讀取憑證逾時'));
    }, 15_000);
  });
}

/**
 * 下載二進位憑證內容，支援有限次數重導向。
 * @param {string} url
 * @param {number} maxRedirects
 * @returns {Promise<Buffer>}
 */
export function downloadBinary(url, maxRedirects = 3) {
  return new Promise((resolve, reject) => {
    if (maxRedirects < 0) {
      reject(new Error('下載中繼憑證失敗：重導向次數過多'));
      return;
    }
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 15_000, headers: { 'User-Agent': USER_AGENT } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const redirectUrl = new URL(res.headers.location, url).toString();
        downloadBinary(redirectUrl, maxRedirects - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`下載中繼憑證失敗：HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('下載中繼憑證逾時')));
    req.on('error', reject);
  });
}

/** 二進位內容下載的語意別名，回應內容可能是 DER 或 PEM 憑證。 */
export const downloadBuffer = downloadBinary;

/**
 * 下載並驗證 AIA 中繼憑證。
 *
 * 驗證條件（兩者皆必須成立，缺一即視為不合格候選）：
 * 1. 中繼憑證的 subject 等於葉憑證的 issuer，且能以中繼憑證公鑰驗證葉憑證簽章。
 * 2. 中繼憑證本身由傳入的受信任根憑證簽發。
 *
 * 依序嘗試所有候選網址，第一個通過驗證者即回傳其 PEM；全部失敗回傳 null。
 * 本函式不寫入檔案、不修改任何模組全域狀態，快取與信任庫更新由呼叫端負責。
 *
 * @param {object} [options]
 * @param {Buffer|string|import('node:crypto').X509Certificate|null} [options.leaf] 葉憑證（DER、PEM 或已解析物件）
 * @param {string[]|null} [options.urls] 候選中繼憑證網址；省略時由葉憑證內的 AIA 自動提取（合併原始輸入與解析後 DER）
 * @param {(url: string) => Promise<Buffer|string>} [options.download] 下載函式
 * @param {Array<string|import('node:crypto').X509Certificate>} [options.rootCerts] 受信任根憑證
 * @returns {Promise<string|null>} 通過驗證的中繼憑證 PEM，失敗為 null
 */
export async function fetchAndVerifyIntermediateCa({
  leaf = null,
  urls = null,
  download = downloadBuffer,
  rootCerts = tls.rootCertificates
} = {}) {
  if (!leaf) return null;

  let leafCert;
  try {
    leafCert = leaf instanceof crypto.X509Certificate ? leaf : new crypto.X509Certificate(toPem(leaf));
  } catch {
    return null;
  }

  let candidates = urls;
  if (!candidates) {
    // 葉憑證可能是 DER、PEM 或已解析物件，因此合併兩個來源後去重：
    // 1. 解析後的 DER 為權威來源（PEM 的 base64 內容不會出現可讀的 AIA 網址）。
    // 2. 原始輸入再掃描一次，涵蓋 DER 尾端附加明文提示或 PEM 註解的情境。
    // 候選網址稍後仍須通過「簽發關係」與「受信任根」雙重驗證，多收集不會降低安全性。
    const collected = [];
    const collect = (source) => {
      for (const url of extractAiaCaIssuersUrls(source)) {
        if (!collected.includes(url)) collected.push(url);
      }
    };
    try {
      collect(leafCert.raw);
    } catch {
      // 解析後的 DER 無法讀取時，僅採用原始輸入掃描結果。
    }
    if (typeof leaf === 'string' || Buffer.isBuffer(leaf)) collect(leaf);
    candidates = collected;
  }
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  let roots;
  try {
    roots = rootCerts.map((pem) =>
      pem instanceof crypto.X509Certificate ? pem : new crypto.X509Certificate(pem)
    );
  } catch {
    return null;
  }

  for (const url of candidates) {
    let candidate;
    try {
      candidate = toPem(await download(url));
    } catch {
      continue;
    }
    if (!candidate) continue;

    let interCert;
    try {
      interCert = new crypto.X509Certificate(candidate);
    } catch {
      continue;
    }

    // 1) 中繼憑證必須確實簽發了這張葉憑證
    if (leafCert.issuer !== interCert.subject) continue;
    if (!safeVerify(leafCert, interCert.publicKey)) continue;

    // 2) 中繼憑證本身必須由受信任根憑證簽發
    const trustedRoot = roots.some(
      (root) => root.subject === interCert.issuer && safeVerify(interCert, root.publicKey)
    );
    if (!trustedRoot) continue;

    return candidate;
  }

  return null;
}

/**
 * 判斷錯誤是否屬於 TLS 憑證鏈問題（可透過 AIA 補鏈修復）。
 * @param {Error|null|undefined} err
 * @returns {boolean}
 */
export function isTlsChainError(err) {
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return (
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'CERT_UNTRUSTED' ||
    /unable to verify the first certificate|unable to get (?:local )?issuer|certificate chain|self[- ]signed certificate/i.test(message)
  );
}

/**
 * 判斷錯誤是否屬於 TLS 相關錯誤（用於錯誤分類與使用者訊息）。
 *
 * 與 isTlsChainError 的差異：本函式涵蓋所有憑證與 TLS 協定錯誤，
 * 包含無法靠 AIA 補鏈修復的時間類錯誤（CERT_HAS_EXPIRED、CERT_NOT_YET_VALID）
 * 與主機名稱不符（ERR_TLS_CERT_ALTNAME_INVALID）。
 * 因此 `isTlsChainError(err) === false` 不代表「不是 TLS 錯誤」。
 *
 * @param {Error|null|undefined} err
 * @returns {boolean}
 */
export function isTlsError(err) {
  if (isTlsChainError(err)) return true;
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return /CERT|SSL|TLS/i.test(code + message);
}

/**
 * 建立帶有額外中繼憑證的 KeepAlive 連線池。
 * 根憑證仍使用 Node 內建信任庫，額外憑證只作為補充，不取代原始驗證。
 * `rejectUnauthorized` 明確維持 true：本專案嚴禁以關閉 TLS 驗證的方式規避補鏈問題。
 * @param {string} caPem
 * @returns {https.Agent}
 */
export function createTlsAgent(caPem = '') {
  const ca = [...tls.rootCertificates];
  if (caPem) ca.push(caPem);
  return new https.Agent({ keepAlive: true, maxSockets: 6, timeout: 30_000, ca, rejectUnauthorized: true });
}
