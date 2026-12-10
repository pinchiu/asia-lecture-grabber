/*
 * Service Worker：靜態資源網路優先、API 純網路。
 *
 * 重要約束：
 * 1. `app.js` 載入時帶有版本查詢字串（例如 `app.js?v=5.2`），而預先快取的鍵
 *    是不帶查詢字串的 `/app.js`；因此所有 `caches.match` 都必須帶
 *    `{ ignoreSearch: true }`，否則離線時永遠比對不到預先快取的資源。
 * 2. 領域邏輯已拆分為 `/domain/core.mjs`，共用契約為 `/contract.mjs`，
 *    兩者都必須列入預先快取，否則離線開啟時 ES module 匯入會失敗。
 * 3. API 請求不快取；離線時回傳 503 JSON，靜態資源離線且無快取時回傳 504。
 */

const CACHE_NAME = 'asia-lecture-grabber-v12';
const PRECACHE = [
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
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) return caches.delete(key);
        })
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  // 僅處理 GET 請求，POST / PUT / DELETE 交由瀏覽器自然傳輸
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // API 請求走純網路，若離線回傳 503
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(event.request).catch(() => {
        return new Response(JSON.stringify({ error: '離線狀態，無法連線本機服務' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json; charset=utf-8' }
        });
      })
    );
    return;
  }

  // 靜態資源走 Network-First（網路優先），離線時優雅降級回快取
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          // 以 waitUntil 延長事件壽命，避免 Service Worker 在寫入完成前被瀏覽器回收。
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)));
        }
        return response;
      })
      .catch(() => {
        // 查詢字串只是版本戳記，比對快取時必須忽略，才能命中預先快取的檔案。
        return caches.match(event.request, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            return caches.match('/index.html', { ignoreSearch: true }).then((page) => {
              if (page) return page;
              return new Response('離線模式，資源無法載入', { status: 504, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
            });
          }
          return new Response('離線模式，資源無法載入', { status: 504, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        });
      })
  );
});
