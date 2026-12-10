# 全功能測試計劃（Master Test Plan）

本計劃依據 `using-superpowers`（TDD 與驗證先行）、`codebase-design`（以公開 seam 為測試面，拒絕同義反覆與實作耦合測試）與 `chief-of-code` 制定，目標是讓專案每一個功能都有獨立、可重現、具明確預期值（independent truth）的自動化測試覆蓋。

本文件同時是交付前的驗證紀錄。最後一次完整實測時間為 2026-12-11，環境為 Node.js `v26.13.1`、npm `12.2.3`、Flutter `3.50.1`（stable）。

## 驗證現況

| 驗證項目 | 指令 | 結果 |
| :--- | :--- | :--- |
| Node 後端、MCP、契約與網頁前端 | `npm test` | PASS，579 項，0 失敗（維持 577 項以上） |
| Flutter 行動端 | `cd mobile && flutter test` | PASS，88 項，0 失敗 |
| 契約轉接層零漂移 | `npm run contract && git diff --exit-code -- mobile/lib/config/contract.g.dart public/contract.mjs` | PASS，兩個產出檔無差異 |
| Flutter 靜態分析 | `cd mobile && flutter analyze --no-fatal-infos` | PASS，0 errors（10 項 info 不阻擋） |

合計自動化測試為 667 項：Node 577 項以上（本次 579 項）加上 Flutter 88 項。Node 測試共 13 個檔案；Flutter 測試共 7 個檔案（26 + 30 + 12 + 8 + 4 + 3 + 5 = 88）。數字以 `npm test` 與 `flutter test` 的實際輸出為準，文件不預先寫死未來才會存在的測試。

## 測試策略

1. **以公開 seam 為測試面**：後端以 `createApp`、`Engine`、`Scheduler`、`createStorage`、`handleJsonRpcMessage` 等匯出介面測試；前端以 `public/domain/core.mjs` 的純函式測試；Flutter 以 `AsiaApi`、`GrabEngine`、`CalendarHelper` 的公開方法測試。
2. **獨立預期值**：測試自行提供固定輸入與明確期望結果，不從被測程式碼反推答案，避免同義反覆測試。
3. **注入取代真實環境**：校方 API 以測試替身或本機 loopback HTTP 伺服器模擬；時間、日誌、儲存目錄與 TLS 憑證皆可注入，測試不依賴真實學號、密碼或校外網路。
4. **決定性優先**：iCal UID、推薦路線排序、日誌序號與時間解析皆使用固定輸入驗證；禁止在正式路徑使用 `Math.random` 產生可觀測輸出。
5. **契約零漂移**：`src/contract.mjs` 是唯一來源，Dart 與瀏覽器轉接層由產生器輸出，測試與 CI 同時驗證內容一致。
6. **雙層門禁**：Node 測試守住後端與網頁，Flutter 測試守住行動端；`.github/workflows/ci.yml` 另外執行語法檢查、契約漂移檢查與 `flutter analyze`。

## 覆蓋矩陣（12 大子系統）

| # | 子系統 | 涵蓋功能與必測情境 | 測試檔案 | Node 項數 | Flutter 項數 |
| :--- | :--- | :--- | :--- | ---: | ---: |
| 1 | **TLS 與校方 API**（`tls.mjs`, `asia.mjs`） | `isTlsChainError`／`isTlsError` 單一分類器；`createTlsAgent`（空 CA、附掛 PEM、KeepAlive）；DER／PEM 轉換；AIA 提取與下載驗鏈；`extra-ca.pem` 寫入與錯誤恢復；動態憑證自動修復與併發 `repairPromise` 共用；重導向、逾時、BOM／IIS HTML 錯誤過濾；`login`、`listLectures`、`getLecture`、`verifyIdentity`、`registerLecture`、`cancelLecture`（空字串與 `""` 雙引號相容）。 | `test/tls.test.mjs`（28）<br>`test/asia.test.mjs`（22） | 50 | 0 |
| 2 | **搶課引擎**（`engine.mjs`） | `parseOpenAt`、`normalizeSettings`、`setSession`、`relogin`（401 自動重登）；`addTargets`／`removeTarget`／`clearFinished`；`tick` 成功、額滿 `F`、截止 `N2`、現場 `C`、重試退避；`start`／`stop`／`scheduleTick` 生命週期；`paced` 600ms 節流；`manualRegister`（含快取未命中重拉）；`cancelTarget`（具 `ID...` 成功、無加密代碼強制拒絕不可偽造成功、`listRegistered` 失敗）；`finish` 重複呼叫不重複累加 `stats.registrations`；爆速與禮貌間隔切換；日誌佇列與清除。 | `test/engine.test.mjs` | 90 | 0 |
| 3 | **排程器**（`schedule.mjs`） | `open`／`at`／`window` 三種模式正規化與描述；`tick`、`shouldStart`／`shouldStop` 邊緣觸發；`startRun`／`stopRun`；跨午夜（23:00-02:00）邊界點（22:59、23:00、01:30、02:00）；`ensureOpenSchedule` 不覆寫全域停用；CRUD（`add`／`replace`／`remove`／`setEnabled`）；`onSave` 持久化失敗容錯；`earliestOpenAt`／`nextStartAt`。 | `test/schedule.test.mjs` | 65 | 0 |
| 4 | **行事曆與畢業門檻**（`calendar.mjs`） | 民國年／西元年解析；`parseHm` 嚴格分鐘界線（拒絕 `18:99`）；缺結束時間補 2 小時預設（引用契約）；`endAt < startAt` 保護；`extractLiteracies`（`chk4..7` 與 `chk4_flg..chk7_flg`）；去重排序；衝堂偵測；RFC 5545 ICS 跳脫、確定性 UID（無 `Math.random`）、折行；容量解析。 | `test/calendar.test.mjs` | 48 | 0 |
| 5 | **智慧選課 AI**（`ai.mjs`） | 本機規則解析（中文條件、四大素養含 `_flg`、時間／相對日期、數字、額滿／截止過濾）；`parseJsonObject` 成功與失敗；OpenAI 相容遠端代理（真實 loopback HTTP 測試：Base URL 正規化含 `/chat/completions` 與缺協定、逾時、非 JSON、HTTP 500、`ok:false` 降級、100% 清單存在性防幻覺過濾、`aiSummary`／`isAiReady`）。 | `test/ai.test.mjs` | 44 | 0 |
| 6 | **本機儲存**（`storage.mjs`） | 預設設定與空目標載入；`clampNumber`／`merge` 邊界；設定存取與密碼清除；排程設定正規化；並行寫入串列佇列順序與失敗後恢復；損毀 JSON 優雅恢復。 | `test/storage.test.mjs` | 17 | 0 |
| 7 | **執行期組裝**（`runtime.mjs`） | `createRuntime` 載入設定／目標並建立引擎；`bindStatePersistence` 去抖動合併、立即 flush 與儲存錯誤容錯；`autoLoginEngine` 成功、無帳密跳過、登入失敗、取得身分失敗與預先拉取清單。 | `test/runtime.test.mjs` | 16 | 0 |
| 8 | **HTTP 伺服器與安全**（`server.mjs`） | 全數 API 端點（`/api/state`、`/api/login`、`/api/logout`、`/api/identity`、`/api/lectures`、`/api/registered`、`/api/targets` POST／DELETE／remove／clear、`/api/engine/start`、`/api/engine/stop`、`/api/register`、`/api/cancel`、`/api/ai/plan`、`/api/ai/agent`、`/api/ai/agent/apply`、`/api/schedule` GET／POST／PUT、`GET /api/config` 的 API Key 遮罩與 `POST／PUT /api/config` 寫入、`/api/logs`、`/api/logs/clear`、`/api/calendar`、`/api/calendar.ics`、`GET/POST /api/mcp`）；`GET /api/mcp` 保留 `Cache-Control: public, max-age=60`；MCP 通知回 `202` 且無內容；Origin CSRF 403、Content-Type 415、畸形 JSON 400、超大 body、URL 編碼 `%2e%2e` 與 symlink 路徑穿透防護 403。 | `test/server.test.mjs` | 81 | 0 |
| 9 | **MCP 2026-07-28 協定**（`mcp.mjs`） | 無狀態直接呼叫與握手；`tools/list` 8 項工具結構完整性；全部 8 項工具（含 `asia_cancel_lecture` 成功與無加密代碼拒絕、未登入保護）；`tasks/list`、`tasks/get`、`tasks/cancel`（驗證引擎確實停止）；HTTP 標頭導向（`Mcp-Method`／`Mcp-Name`）；快取中繼（`ttlMs`／`cacheScope`）；stdio JSON-RPC 串流迴圈與解析錯誤 `-32700`。 | `test/mcp.test.mjs` | 29 | 0 |
| 10 | **共用契約與生成器**（`contract.mjs`, `generate-contract.mjs`） | `src/contract.mjs` 與產出之 `mobile/lib/config/contract.g.dart` 及 `public/contract.mjs` 零漂移驗證；畢業門檻與退選字串一致性；校方中繼憑證 pin 與禁用 `badCertificateCallback` 守門。 | `test/contract.test.mjs`（12）<br>`mobile/test/config/contract_test.dart`（3） | 12 | 3 |
| 11 | **網頁前端與 PWA**（`public/*`） | `public/domain/core.mjs` 全純函式測試（時間解析、倒數、衝堂偵測、畢業進度多素養單場計次不變量、最速畢業推薦演算法、確定性 ICS 匯出、XSS `esc`、行事曆資料來源選擇）；`public/index.html` 所有 `data-action` 與 `public/app.js` 處理器配對檢查；中英文 i18n 鍵值對齊檢查；`public/sw.js` `ignoreSearch: true` 與離線 503／504 邏輯驗證；`app.js` 以最小 DOM 替身載入並完成中英文渲染。 | `test/web.test.mjs` | 113 | 0 |
| 12 | **腳本、Flutter 行動端與 CI**（`scripts/`, `mobile/`, `.github/`） | `desktop-launcher.mjs` 參數組裝、`manifest.webmanifest` 與圖示完整性、`SKILL.md` 存在性；Flutter `AsiaApi` 真實本機 HTTP 伺服器端對端測試（登入、清單、報名、退選空字串與雙引號）、`GrabEngine` 狀態機、`CalendarHelper` 時間與素養計算、更新服務、常數與 i18n；GitHub Actions `ci.yml` 自動執行 Node 與 Flutter 門禁。 | `test/scripts.test.mjs`（14）<br>`mobile/test/**`（85；契約 3 項列於第 10 列） | 14 | 85 |
| **合計** |  |  |  | **579** | **88** |

## Node 測試分佈

下表為 2026-12-11 以 `npm test` 實測的單檔項數，13 個檔案合計 579 項。數字必須與 `test/*.test.mjs` 的實際輸出一致；新增測試後請同步更新本表與上方矩陣。

| 測試檔案 | 項數 | 主要守備範圍 |
| :--- | ---: | :--- |
| `test/tls.test.mjs` | 28 | 憑證鏈分類、DER／PEM 轉換、AIA 下載與 KeepAlive agent。 |
| `test/asia.test.mjs` | 22 | 登入、清單、報名、退選、BOM／IIS 錯誤清洗與重導向。 |
| `test/engine.test.mjs` | 90 | 搶課狀態機、輪詢節流、手動報名與退選安全交易。 |
| `test/schedule.test.mjs` | 65 | 三種排程模式、邊緣觸發、跨午夜與持久化回呼。 |
| `test/calendar.test.mjs` | 48 | 民國年、時間區間、素養抽取、衝堂與 ICS。 |
| `test/ai.test.mjs` | 44 | 本機規則解析、OpenAI 相容代理與防幻覺過濾。 |
| `test/storage.test.mjs` | 17 | 設定合併、寫入佇列與損毀 JSON 恢復。 |
| `test/runtime.test.mjs` | 16 | 執行期組裝、狀態去抖動與自動登入。 |
| `test/server.test.mjs` | 81 | 全數 HTTP 路由、Origin／Content-Type／路徑穿透防護與 MCP 端點。 |
| `test/mcp.test.mjs` | 29 | 8 項工具、Tasks 原語、標頭路由、快取與 stdio 迴圈。 |
| `test/contract.test.mjs` | 12 | 三轉接層零漂移、契約一致性與 TLS 不降級守門。 |
| `test/web.test.mjs` | 113 | `public/domain/core.mjs` 純函式、DOM 接線、i18n 與 Service Worker。 |
| `test/scripts.test.mjs` | 14 | 桌面啟動器、PWA manifest、圖示與 Skill 檔存在性。 |
| **合計** | **579** | 13 個檔案。 |

## Flutter 測試分佈

| 測試檔案 | 項數 | 主要守備範圍 |
| :--- | ---: | :--- |
| `mobile/test/backend/asia_api_test.dart` | 26 | 以本機 `HttpServer` 驗證登入、講座清單、單場查詢、身分驗證、報名、退選（空字串與 `""`）、錯誤頁與非 JSON 回應。 |
| `mobile/test/backend/calendar_helper_test.dart` | 30 | 民國年、時間解析、缺結束時間的 2 小時預設、衝堂判定、素養抽取與畢業統計。 |
| `mobile/test/backend/grab_engine_test.dart` | 12 | 會話生命週期、目標佇列、設定正規化與狀態轉換。 |
| `mobile/test/backend/update_service_test.dart` | 8 | 版本比較、下載資訊解析與失敗回退。 |
| `mobile/test/config/constants_test.dart` | 4 | 曜石黑主題、狀態燈與四大素養配色常數。 |
| `mobile/test/config/contract_test.dart` | 3 | Dart 契約與 Node 契約的退選字串、2 小時預設與畢業門檻一致。 |
| `mobile/test/config/i18n_test.dart` | 5 | 中文、英文、跟隨系統、參數替換與缺鍵回退。 |
| **合計** | **88** |  |

## 子系統執行指令速查

需單獨重現某個子系統時，使用下列指令；完整交付驗證仍以「標準驗證指令」一節為準。

| # | 子系統 | 指令 |
| ---: | :--- | :--- |
| 1 | TLS 與校方 API | `node --test test/tls.test.mjs test/asia.test.mjs` |
| 2 | 搶課引擎 | `node --test test/engine.test.mjs` |
| 3 | 排程器 | `node --test test/schedule.test.mjs` |
| 4 | 行事曆與畢業門檻 | `node --test test/calendar.test.mjs` |
| 5 | 智慧選課 AI | `node --test test/ai.test.mjs` |
| 6 | 本機儲存 | `node --test test/storage.test.mjs` |
| 7 | 執行期組裝 | `node --test test/runtime.test.mjs` |
| 8 | HTTP 伺服器與安全 | `node --test test/server.test.mjs` |
| 9 | MCP 協定 | `node --test test/mcp.test.mjs` |
| 10 | 共用契約與生成器 | `node --test test/contract.test.mjs`，另於 `mobile/` 執行 `flutter test test/config/contract_test.dart` |
| 11 | 網頁前端與 PWA | `node --test test/web.test.mjs` |
| 12 | 腳本、Flutter 與 CI | `node --test test/scripts.test.mjs`，另於 `mobile/` 執行 `flutter test` |

## 契約 seam 專項驗證

契約 seam 是本專案唯一的跨執行環境行為來源，測試必須證明三個轉接層沒有各自漂移：

1. `src/contract.mjs` 定義 `CANCEL_SUCCESS_TEXTS`、`MISSING_END_FALLBACK_MS`、`GRADUATION_THRESHOLDS` 與 `isCancelSuccessText`。
2. `scripts/generate-contract.mjs` 產生 `mobile/lib/config/contract.g.dart` 與 `public/contract.mjs`。
3. `public/domain/core.mjs` 只從 `public/contract.mjs` 匯入契約，不自行複製常數。
4. `mobile/lib/backend/*.dart` 只從 `contract.g.dart` 取得退選成功字串與時間預設。
5. `test/contract.test.mjs` 與 `mobile/test/config/contract_test.dart` 分別從 Node 與 Dart 兩側驗證內容一致；CI 另外執行 `npm run contract` 後以 `git status --porcelain` 檢查兩個產出檔，任何未重新產生的變更都會讓管線失敗。

驗證指令：

```bash
npm run contract
git diff --exit-code -- mobile/lib/config/contract.g.dart public/contract.mjs
```

預期結果：兩個產出檔沒有差異，指令退出碼為 0。

## 測試替身與環境邊界

- **校方 API**：Node 測試以注入的 `api` 替身控制 `listLectures`、`registerLecture`、`cancelLecture` 等回應；Flutter `AsiaApi` 測試啟動本機 `HttpServer`，以真實 HTTP 走完請求與解析流程。
- **TLS**：憑證鏈測試使用測試憑證與區域檔案，不連線真實校方主機；正式路徑維持完整 TLS 驗證。
- **時間**：倒數、排程邊界與 ICS 測試注入固定時間或固定事件，避免依賴執行時刻。
- **DOM 與 Service Worker**：`test/web.test.mjs` 以最小 DOM 替身載入 `public/app.js`，並以假事件驗證 `public/sw.js` 的快取與離線分支。
- **真實帳號**：任何測試都不得使用真實學號、密碼或身分證末四碼；`data/` 不進版本控制。
- **未自動化的部分**：真實校方主機的憑證輪替、手機實機手勢與推播、商店送審流程仍須人工驗證；自動化測試只保證程式契約與本機行為。

## CI 門禁

`.github/workflows/ci.yml` 定義兩個工作：

1. **Node backend, MCP and shared contract**：`node --check` 掃過 `src`、`public`、`scripts`、`test` 的 JavaScript；執行 `npm test`；執行 `npm run contract`；以 `git status --porcelain` 檢查 `mobile/lib/config/contract.g.dart` 或 `public/contract.mjs`，有漂移則直接失敗。
2. **Flutter mobile app**：`flutter pub get`、`flutter test`、`flutter analyze --no-fatal-infos`。

另有一個獨立的 APK 建置工作流程，負責行動端打包，不取代測試門禁。

## 執行方式

```bash
# 全部 Node 測試
npm test

# 單一子系統（範例）
node --test test/engine.test.mjs

# Flutter 行動端
cd mobile && flutter test

# Flutter 靜態分析
cd mobile && flutter analyze --no-fatal-infos

# 契約重新產生與零漂移檢查
npm run contract
git diff --exit-code -- mobile/lib/config/contract.g.dart public/contract.mjs
```

## 標準驗證指令

交付前請執行下列完整驗證；任何一步失敗即視為 FAIL，不得只回報部分通過：

```bash
npm test \
  && npm run contract \
  && git diff --exit-code -- mobile/lib/config/contract.g.dart public/contract.mjs \
  && (cd mobile && flutter test) \
  && (cd mobile && flutter analyze --no-fatal-infos)
```

若系統的 Flutter 不在 `PATH`，請以實際 SDK 路徑取代 `flutter`，例如 `/path/to/flutter/bin/flutter test`；這只影響執行方式，不改變測試內容。

## 最近一次驗證紀錄

實測環境：Node.js `v26.13.1`、npm `12.2.3`、Flutter `3.50.1`（stable）、Dart `3.14.0`。本次以 SDK 完整路徑 `/home/scott/flutter/bin/flutter` 執行 Flutter 指令，不改變測試內容。

| 步驟 | 實際輸出 | 判定 |
| :--- | :--- | :--- |
| `npm test` | `tests 579`、`pass 579`、`fail 0`、`skipped 0`，共 13 個測試檔 | PASS |
| `npm run contract` | 產生 `mobile/lib/config/contract.g.dart` 與 `public/contract.mjs` | PASS |
| 契約零漂移 | `git diff --exit-code` 退出碼 0 | PASS |
| `flutter test` | `+88: All tests passed!`，共 7 個測試檔 | PASS |
| `flutter analyze --no-fatal-infos` | `10 issues found`，全部為 info，0 errors，退出碼 0 | PASS |

## 維護規則

- 新增或修改行為時，先補測試再改實作；至少覆蓋成功、失敗與邊界三類情境。
- 新增 API 路由時，同步更新 `test/server.test.mjs` 與本文件的覆蓋矩陣。
- 新增契約常數時，只改 `src/contract.mjs`，再執行 `npm run contract`；禁止手改產出檔。
- 新增 Flutter 功能時，同步更新對應的 `mobile/test/**` 與本文件項數。
- 測試項數變動時，更新「驗證現況」與「最近一次驗證紀錄」，但不得把未實測的數字寫成已通過。
