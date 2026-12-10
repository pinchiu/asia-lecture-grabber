# 架構（Architecture）

本專案是一個本機優先（local-first）的單一使用者系統：Node.js 服務負責與校方系統通訊、執行搶課狀態機、提供 JSON API 與 MCP 端點；原生網頁與 Flutter 行動端是兩個獨立介面；三者共用一份校方行為契約。架構刻意保持零第三方執行期依賴，讓整個系統可以在學生自己的電腦上啟動、測試與除錯。

本頁說明模組邊界、資料流、契約 seam、安全邊界與測試架構。測試項數與實測結果請見 [測試計劃](../TEST_PLAN.md)；入門導覽請見 [首頁](Home.md)。

<details><summary>Relevant source files</summary>

- `src/server.mjs`：HTTP 進入點、API 路由、靜態資源、安全檢查與 MCP HTTP 端點。
- `src/runtime.mjs`：`createRuntime`、`bindStatePersistence`、`autoLoginEngine`，供 HTTP 與 stdio MCP 共用。
- `src/engine.mjs`：`Engine` 類別、`tick`、`applyRows`、`tryRegister`、`manualRegister`、`cancelTarget`、`finish` 與日誌。
- `src/asia.mjs`：校方 API 客戶端與 TLS 修復調度。
- `src/tls.mjs`：憑證鏈工具與 KeepAlive agent。
- `src/schedule.mjs`：`Scheduler` 與三種排程模式。
- `src/calendar.mjs`：事件轉換、素養抽取、iCal 與時間解析。
- `src/ai.mjs`：本機規則與 OpenAI 相容代理。
- `src/storage.mjs`：JSON 持久化與寫入佇列。
- `src/contract.mjs`：唯一契約來源。
- `scripts/generate-contract.mjs`：Dart／瀏覽器轉接層產生器。
- `src/mcp.mjs`：MCP 無狀態核心、工具、Tasks、stdio 與 HTTP context。
- `public/index.html`、`public/app.js`、`public/style.css`：網頁介面。
- `public/domain/core.mjs`：瀏覽器端純領域邏輯。
- `public/contract.mjs`：瀏覽器 ESM 契約轉接層。
- `public/sw.js`：PWA Service Worker。
- `mobile/lib/main.dart`、`mobile/lib/screens/`、`mobile/lib/backend/`、`mobile/lib/config/`：Flutter 行動端。
- `test/*.test.mjs`、`mobile/test/**`：Node 與 Flutter 測試。
- `.github/workflows/ci.yml`：CI 門禁。

</details>

## 設計目標

1. **本機優先**：預設只綁定 `127.0.0.1:5199`，資料寫入本機 `data/`，不需要雲端資料庫或第三方服務。
2. **零執行期依賴**：後端只使用 Node.js 內建模組；網頁不使用框架；Flutter 只用官方 SDK 與少數標準套件。
3. **單一契約來源**：校方行為規則只定義一次，透過產生器提供給 Dart 與瀏覽器，避免三份實作各自漂移。
4. **可測試的 seam**：所有外部依賴（校方 API、儲存、時間、HTTP）都可注入；純計算與 I/O 分離。
5. **安全預設**：變更狀態的請求必須通過 Origin 與 Content-Type 檢查；靜態路徑不得逃逸；TLS 不得降級。
6. **可被 AI 代理操作**：MCP 2026-07-28 無狀態協定讓外部代理可直接呼叫工具，不需要預先建立 session。

`Sources: [src/server.mjs:44-46](../../src/server.mjs#L44-L46), [src/storage.mjs:1-19](../../src/storage.mjs#L1-L19), [package.json:1-26](../../package.json#L1-L26), [AGENTS.md:8-31](../../AGENTS.md#L8-L31)`

## 分層總覽

```mermaid
flowchart TB
    subgraph Presentation["呈現層"]
        WebUI["網頁介面<br/>index.html + app.js"]
        FlutterUI["Flutter Cupertino<br/>screens + main.dart"]
        MCPClient["外部 AI 代理<br/>stdio 或 HTTP"]
    end

    subgraph Application["應用層"]
        HTTPServer["HTTP 伺服器<br/>server.mjs"]
        MCPTransport["MCP 傳輸<br/>mcp.mjs"]
        Runtime["執行期組裝<br/>runtime.mjs"]
        Scheduler["排程器<br/>schedule.mjs"]
    end

    subgraph Domain["領域層"]
        Engine["搶課引擎<br/>engine.mjs"]
        Calendar["行事曆與素養<br/>calendar.mjs"]
        AI["選課代理<br/>ai.mjs"]
        Contract["共用契約<br/>contract.mjs"]
        WebCore["瀏覽器純領域<br/>public/domain/core.mjs"]
    end

    subgraph Infrastructure["基礎設施層"]
        AsiaAPI["校方 API 客戶端<br/>asia.mjs"]
        TLS["TLS 憑證鏈<br/>tls.mjs"]
        Storage["JSON 儲存<br/>storage.mjs"]
    end

    School["亞洲大學 IIS API"]

    WebUI --> HTTPServer
    FlutterUI --> AsiaAPI
    MCPClient --> MCPTransport
    HTTPServer --> Runtime
    HTTPServer --> Engine
    HTTPServer --> Scheduler
    HTTPServer --> MCPTransport
    MCPTransport --> Engine
    Runtime --> Engine
    Runtime --> Storage
    Engine --> AsiaAPI
    Engine --> Calendar
    Engine --> Storage
    Calendar --> Contract
    AI --> Contract
    HTTPServer --> AI
    HTTPServer --> Calendar
    WebUI --> WebCore
    WebCore --> Contract
    AsiaAPI --> TLS
    AsiaAPI --> School
    Contract -.-> Engine
    Contract -.-> WebCore
    Contract -.-> FlutterUI
```

分層的關鍵在於「領域層不碰 HTTP，呈現層不做領域計算」。`public/app.js` 只負責 DOM 與輪詢，所有時間、衝堂、素養與推薦計算都委派給 `public/domain/core.mjs`；Flutter 的 `GrabEngine` 與 `CalendarHelper` 同理，不把規則散落在畫面元件中。

`Sources: [public/app.js:1-20](../../public/app.js#L1-L20), [public/domain/core.mjs:1-15](../../public/domain/core.mjs#L1-L15), [src/engine.mjs:19-57](../../src/engine.mjs#L19-L57), [mobile/lib/backend/grab_engine.dart:1-60](../../mobile/lib/backend/grab_engine.dart#L1-L60)`

## 三轉接層契約 seam

這是全專案最重要的架構接縫。`src/contract.mjs` 定義三組跨環境常數與一個統一判斷函式：

- `CANCEL_SUCCESS_TEXTS`：退選成功可能是空字串或 JSON 雙引號字串。
- `MISSING_END_FALLBACK_MS`：缺少結束時間時補 2 小時（7,200,000 毫秒）。
- `GRADUATION_THRESHOLDS`：總場次 8、四大素養各 2。
- `isCancelSuccessText`：統一的退選成功判斷。

```mermaid
flowchart TB
    SRC["src/contract.mjs<br/>唯一契約來源<br/>CANCEL_SUCCESS_TEXTS<br/>MISSING_END_FALLBACK_MS<br/>GRADUATION_THRESHOLDS"]
    GEN["scripts/generate-contract.mjs<br/>npm run contract"]
    NODE["Node 轉接層<br/>src/asia.mjs / engine.mjs<br/>calendar.mjs / mcp.mjs"]
    DART["mobile/lib/config/contract.g.dart<br/>Dart 轉接層<br/>const + isCancelSuccessText()"]
    WEB["public/contract.mjs<br/>瀏覽器 ESM 轉接層"]
    CORE["public/domain/core.mjs<br/>parseYmd / parseHm<br/>lectureTimeRange / findConflict<br/>computeGraduationStats / pickOptimalPlan / buildIcs"]
    APP["public/app.js<br/>DOM 綁定與輪詢"]
    FLUTTER["mobile/lib/backend/*.dart<br/>asia_api / grab_engine / calendar_helper"]

    SRC -->|直接 import| NODE
    SRC --> GEN
    GEN -->|產生| DART
    GEN -->|產生| WEB
    WEB -->|import| CORE
    CORE -->|純函式| APP
    DART -->|import| FLUTTER
```

三個轉接層的角色：

| 轉接層 | 檔案 | 取得方式 | 消費者 |
| :--- | :--- | :--- | :--- |
| Node | `src/contract.mjs` | 直接匯入 | `asia.mjs`、`engine.mjs`、`calendar.mjs`、`mcp.mjs`、`server.mjs` |
| Dart | `mobile/lib/config/contract.g.dart` | `npm run contract` 產生 | `asia_api.dart`、`calendar_helper.dart`、Flutter 測試 |
| 瀏覽器 | `public/contract.mjs` | `npm run contract` 產生 | `public/domain/core.mjs`、`public/app.js` |

`scripts/generate-contract.mjs` 會先正規化契約（檢查數值與必要欄位），再輸出兩個帶「請勿手動編輯」標頭的檔案。`public/domain/core.mjs` 只從 `../contract.mjs` 匯入，不自行複製門檻或 2 小時常數。CI 在 `npm test` 後重新產生契約，若 `git status --porcelain` 顯示兩個產出檔有變更就失敗。

`Sources: [src/contract.mjs:1-34](../../src/contract.mjs#L1-L34), [scripts/generate-contract.mjs:1-70](../../scripts/generate-contract.mjs#L1-L70), [public/contract.mjs:1-30](../../public/contract.mjs#L1-L30), [mobile/lib/config/contract.g.dart:1-27](../../mobile/lib/config/contract.g.dart#L1-L27), [public/domain/core.mjs:15-15](../../public/domain/core.mjs#L15-L15), [.github/workflows/ci.yml:32-49](../../.github/workflows/ci.yml#L32-L49)`

## Node.js 執行期

### 組合根（composition root）

`startServer()` 是唯一的正式 HTTP 組合根，流程如下：

1. `createRuntime()` 載入 `config.json` 與 `state.json`，建立 `Engine`。
2. `bindStatePersistence()` 攔截 `engine.onChange`，以 800ms 去抖動寫回目標清單。
3. 建立 `Scheduler`，每 10 秒執行一次 `scheduler.tick()`。
4. `createApp()` 注入 engine、scheduler、storage、config 與 API 客戶端。
5. 監聽指定埠，啟動背景自動登入；若有既有目標，呼叫 `scheduler.ensureOpenSchedule()`。
6. `SIGINT`／`SIGTERM` 時停止引擎、清除排程計時器、flush 狀態後關閉伺服器。

`Sources: [src/server.mjs:764-846](../../src/server.mjs#L764-L846), [src/runtime.mjs:24-37](../../src/runtime.mjs#L24-L37), [src/runtime.mjs:45-70](../../src/runtime.mjs#L45-L70), [src/runtime.mjs:72-113](../../src/runtime.mjs#L72-L113)`

stdio MCP 使用同一個 `createRuntime()` 與 `bindStatePersistence()`，但不需要 HTTP 伺服器。`createStdioContext()` 會建立 engine 與動態 `getToken`，因此 HTTP 與 stdio 的工具行為不會各自實作一套。

`Sources: [src/mcp.mjs:843-890](../../src/mcp.mjs#L843-L890), [src/runtime.mjs:1-11](../../src/runtime.mjs#L1-L11)`

### 搶課引擎狀態機

`Engine` 是 EventEmitter，持有 session、目標、講座快取、日誌與統計。每一輪 `tick()` 先以 `paced()` 取得講座清單，再對每個 active target 判斷：

```mermaid
flowchart TD
    Tick["tick()"] --> List["paced(listLectures)"]
    List --> Apply["applyRows()<br/>保留空清單快取"]
    Apply --> Each["逐一檢查 active targets"]
    Each --> Count{"cnt_10 > 0 ?"}
    Count -->|是| Registered["finish(target, registered)"]
    Count -->|否| Closed{"canapp = N2 ?"}
    Closed -->|是| ClosedState["finish(target, closed)"]
    Closed -->|否| Manual{"canapp = C 或 D ?"}
    Manual -->|是| ManualState["finish(target, manual)"]
    Manual -->|否| Open{"canapp = Y ?"}
    Open -->|否| Wait["等待下一輪"]
    Open -->|是| Gap{"距上次嘗試 >= retryGapMs ?"}
    Gap -->|否| Wait
    Gap -->|是| Register["tryRegister()"]
    Register -->|成功| Registered
    Register -->|401| Relogin["relogin()"]
    Register -->|其他錯誤| Note["記錄錯誤與備註"]
```

輪詢間隔由 `interval()` 決定：基礎值為 `intervalMs`（預設 2500ms）；若在開放前 `burstLeadMs` 內或開放後 180 秒內，降到 `burstIntervalMs`（預設 800ms）；若剛觀察到 `canapp` 變成 `Y`，`postOpenBurstMs` 內也維持爆速。錯誤連續發生時以指數退避，最多 30 秒。`paced()` 另外保證任何請求之間至少間隔 `minRequestGapMs`（預設 600ms）。

`Sources: [src/engine.mjs:19-57](../../src/engine.mjs#L19-L57), [src/engine.mjs:122-174](../../src/engine.mjs#L122-L174), [src/engine.mjs:176-242](../../src/engine.mjs#L176-L242), [src/storage.mjs:21-51](../../src/storage.mjs#L21-L51)`

### 報名與退選交易

報名時，引擎先確保身分驗證資料存在，將 `bfree` 併入 `std_info`，再呼叫 `registerLecture`。成功時 `finish(target, 'registered')`；401 會觸發 `relogin()` 後重試。退選則需要先從已報名清冊找到校方核發的加密流水碼（`ID...`），再呼叫 `DeleteData`。若找不到加密代碼，交易必須失敗，不能只把本機狀態改成退選成功。

`Sources: [src/engine.mjs:246-279](../../src/engine.mjs#L246-L279), [src/engine.mjs:319-383](../../src/engine.mjs#L319-L383), [src/engine.mjs:701-718](../../src/engine.mjs#L701-L718)`

### 持久化

`createStorage()` 維護兩個獨立的 Promise 寫入佇列：`configWriteQueue` 與 `stateWriteQueue`。每次寫入前會先 `.catch(() => {})`，讓前一次失敗不會毒化後續佇列；`saveConfig` 先讀取現有設定、合併 patch、正規化後再寫入，避免並行請求互相覆蓋。損毀的 JSON 會回退到預設值，不讓服務無法啟動。

`config.json` 可能包含明文帳密（使用者勾選記住密碼時）；`data/` 已被 `.gitignore` 排除，不得同步到雲端或提交到版本庫。

`Sources: [src/storage.mjs:104-164](../../src/storage.mjs#L104-L164), [src/storage.mjs:69-98](../../src/storage.mjs#L69-L98), [AGENTS.md:96-106](../../AGENTS.md#L96-L106)`

### 排程器

`Scheduler` 支援三種模式：

- `open`：在講座開放時間前 N 秒啟動。
- `at`：在指定時刻啟動。
- `window`：每週指定時段內啟動。

`tick()` 以邊緣觸發避免重複啟動；`shouldStart`／`shouldStop` 由目前時間、模式與跨午夜區間計算。`ensureOpenSchedule()` 只建立「開放瞬間」排程，不會覆寫使用者的全域停用開關。排程器由伺服器內部的 10 秒計時器驅動，因此伺服器未執行或電腦睡眠時不會觸發。

`Sources: [src/schedule.mjs:1-80](../../src/schedule.mjs#L1-L80), [src/server.mjs:774-805](../../src/server.mjs#L774-L805), [AGENTS.md:48-48](../../AGENTS.md#L48-L48)`

### 智慧選課

`src/ai.mjs` 提供兩個引擎：

1. **本機規則解析**：解析中文條件、素養名稱（含 `_flg`）、時間、相對日期、數字與狀態過濾，適合離線或未設定 API Key 的情境。
2. **OpenAI 相容代理**：接受自訂 Base URL（可帶或不帶 `/chat/completions`），以 `fetch` 呼叫；回應必須是 JSON 物件，且最終推薦必須存在於原始講座清單中，否則過濾掉，避免模型幻覺出不存在的課程。

`Sources: [src/ai.mjs:58-113](../../src/ai.mjs#L58-L113), [src/ai.mjs:401-470](../../src/ai.mjs#L401-L470), [src/server.mjs:509-525](../../src/server.mjs#L509-L525)`

## HTTP API 與安全邊界

### 路由目錄

| 方法與路徑 | 行為 | 備註 |
| :--- | :--- | :--- |
| `GET /api/state` | 回傳 UI 輪詢所需的狀態快照 | 包含 session、engine、統計、目標、排程、日曆與 AI 摘要。 |
| `POST /api/login` | 登入校方系統，可選擇記住帳密 | 成功後設定 engine session。 |
| `POST /api/logout` | 登出並停止引擎 | |
| `POST /api/identity` | 只做身分驗證 | |
| `GET /api/lectures` | 取得講座清單 | 必要時向校方重新拉取。 |
| `GET /api/registered` | 取得已報名清單 | 包含加密流水碼。 |
| `POST /api/targets` | 加入搶課目標 | |
| `POST /api/targets/remove` | 以表單式路徑移除目標 | 保留給舊前端。 |
| `DELETE /api/targets/:id` | 以 REST 形式移除目標 | 解碼 `eid01` 後呼叫 `engine.removeTarget`。 |
| `POST /api/targets/clear` | 清除已完成目標 | |
| `POST /api/engine/start` | 開始搶課 | |
| `POST /api/engine/stop` | 停止搶課 | |
| `GET /api/config` | 讀取設定 | API Key 遮罩，只保留末四碼。 |
| `POST`／`PUT /api/config` | 儲存設定 | 合併 engine、notify、AI、graduation 等 patch。 |
| `GET /api/schedule` | 讀取排程視圖 | 回傳 `{ schedule: scheduler.view() }`。 |
| `POST`／`PUT /api/schedule` | 排程管理 | 可設定 enabled、replace entries、add、remove。 |
| `POST /api/ai/plan` | 以規則或 AI 挑課 | |
| `POST /api/ai/agent` | AI 代理對話 | |
| `POST /api/ai/agent/apply` | 套用代理建議 | |
| `POST /api/register` | 手動報名 | |
| `POST /api/cancel` | 退選 | 必須有加密流水碼。 |
| `GET /api/calendar` | 行事曆 JSON | |
| `GET /api/calendar.ics` | iCal 匯出／訂閱 | `text/calendar`，`no-cache`。 |
| `GET /api/logs?since=N` | 增量日誌 | |
| `POST /api/logs/clear` | 清空日誌 | |
| `GET /api/mcp` | MCP 探索 | 執行 `tools/list`，回 `Cache-Control: public, max-age=60`。 |
| `POST /api/mcp` | MCP JSON-RPC | 通知回 `202` 且無內容；解析錯誤回 `-32700`。 |

`Sources: [src/server.mjs:1-28](../../src/server.mjs#L1-L28), [src/server.mjs:280-306](../../src/server.mjs#L280-L306), [src/server.mjs:444-467](../../src/server.mjs#L444-L467), [src/server.mjs:558-571](../../src/server.mjs#L558-L571), [src/server.mjs:631-666](../../src/server.mjs#L631-L666)`

### 請求安全

所有變更狀態的請求（POST、PUT、PATCH、DELETE）先檢查 Origin；POST、PUT、PATCH 另外要求 `Content-Type: application/json`。Origin 檢查允許：

- 沒有 Origin 的非瀏覽器客戶端（curl、AI 代理）。
- 同源且主機為 loopback 的請求。
- 同源且主機為 IP 的區網請求（`HOST=0.0.0.0` 時的手機 PWA）。

主機名稱必須是 loopback 或 IP，避免 DNS rebinding 把攻擊者網域解析到 `127.0.0.1`。請求 body 上限為 2MB；畸形 JSON 回 400，MCP 端點則回 JSON-RPC `-32700`。

`Sources: [src/server.mjs:121-172](../../src/server.mjs#L121-L172), [src/server.mjs:280-293](../../src/server.mjs#L280-L293), [src/server.mjs:84-108](../../src/server.mjs#L84-L108)`

### 靜態資源與路徑隔離

靜態路由先檢查原始 URL 中是否有解碼後仍為 `..` 的片段，再以 `path.resolve` 與 `realpath` 雙重確認目標仍在 `public/` 內。這同時阻擋 `%2e%2e` 編碼穿透與 `public/` 內的 symlink 逃逸；錯誤一律回 403 或 404，不洩漏檔案系統結構。靜態檔案以 `Cache-Control: no-store` 提供，前端修改不需要重啟伺服器。

`Sources: [src/server.mjs:132-149](../../src/server.mjs#L132-L149), [src/server.mjs:679-744](../../src/server.mjs#L679-L744), [src/server.mjs:729-744](../../src/server.mjs#L729-L744)`

### TLS 信賴鏈修復

校方 IIS 只提供葉憑證，缺少中繼 CA。Node 端的流程是：

1. `asia.mjs` 偵測 TLS 鏈錯誤。
2. `tls.mjs` 從葉憑證的 AIA 擴充取得中繼憑證網址。
3. 下載、解析並驗證中繼憑證鏈。
4. 成功後寫入 `data/extra-ca.pem`，建立帶自訂 CA 的 KeepAlive agent。
5. 併發請求共用同一個 `repairPromise`，避免重複下載。

Flutter 端不執行 AIA 下載，而是把已驗證的中繼憑證放在 `school_certs.dart`，以 `SecurityContext(withTrustedRoots: true)` 加上額外信任錨點。兩端都維持完整 TLS 驗證；禁用 `badCertificateCallback` 或關閉驗證。

`Sources: [src/asia.mjs:1-80](../../src/asia.mjs#L1-L80), [src/tls.mjs:1-60](../../src/tls.mjs#L1-L60), [mobile/lib/config/school_certs.dart:1-40](../../mobile/lib/config/school_certs.dart#L1-L40), [mobile/lib/backend/asia_api.dart:32-49](../../mobile/lib/backend/asia_api.dart#L32-L49)`

## MCP 2026-07-28 無狀態架構

MCP 模組的設計重點：

- **無狀態核心**：每個請求自包含，不需要先 `initialize` 或建立 session；`initialize` 仍支援，用於回報協定版本與 capabilities。
- **標頭路由**：HTTP 模式可從 `Mcp-Method` 與 `Mcp-Name` 取得方法與工具名稱，適合無法把方法放進 body 的代理。
- **快取中繼**：`tools/list` 回傳 `ttlMs: 60000` 與 `cacheScope: 'global'`。
- **8 項工具**：`asia_list_lectures`、`asia_get_lecture`、`asia_check_graduation`、`asia_register_lecture`、`asia_cancel_lecture`、`asia_get_calendar`、`asia_manage_targets`、`asia_get_engine_status`。
- **Tasks 原語**：`tasks/list`、`tasks/get`、`tasks/cancel` 對應 `grab-engine-poller` 任務；`tasks/cancel` 會實際停止引擎。
- **通知語意**：JSON-RPC 通知只執行副作用，`handleJsonRpcMessage` 回傳 `null`；HTTP 端點據此回 `202 Accepted` 且不帶 body。
- **stdio 序列化**：`createStdioLineHandler` 以 Promise 佇列逐行處理，避免工具副作用交錯；解析錯誤回 `-32700`，分派例外回 `-32603`。
- **動態憑證**：`createMcpContext` 的 `getToken` 每次讀取 `engine.session.token`，登入狀態改變後不會沿用舊 token。

```mermaid
sequenceDiagram
    participant Client as MCP Client
    participant Server as POST /api/mcp
    participant MCP as handleJsonRpcMessage
    participant Engine as Engine
    Client->>Server: JSON-RPC request 或 notification
    Server->>MCP: createMcpContext + body
    MCP->>Engine: executeTool 或 tasks 操作
    Engine-->>MCP: 結果
    MCP-->>Server: response 或 null
    alt notification
        Server-->>Client: 202 Accepted，無 body
    else request
        Server-->>Client: 200 JSON-RPC result
    end
```

`Sources: [src/mcp.mjs:1-36](../../src/mcp.mjs#L1-L36), [src/mcp.mjs:137-266](../../src/mcp.mjs#L137-L266), [src/mcp.mjs:288-356](../../src/mcp.mjs#L288-L356), [src/mcp.mjs:467-560](../../src/mcp.mjs#L467-L560), [src/mcp.mjs:843-930](../../src/mcp.mjs#L843-L930), [src/server.mjs:631-666](../../src/server.mjs#L631-L666)`

## 網頁前端與 PWA

`public/app.js` 只做四件事：DOM 查詢與事件綁定、輪詢 JSON API、呼叫純領域函式、渲染畫面。純計算全部來自 `public/domain/core.mjs`：

- `parseYmd`／`parseHm`／`lectureTimeRange`：日期、時間與區間解析。
- `findConflict`：半開區間衝堂判定。
- `selectCalendarSource`：區分「尚未載入」與「已載入但為空」。
- `computeGraduationStats`：四大素養與總場次統計。
- `pickOptimalPlan`：最少場次畢業路線。
- `extractLiteracies`：素養中文標籤。
- `buildIcs`：RFC 5545 匯出，UID 決定性且內容行折行。
- `esc`：HTML 跳脫，避免 XSS。

前端以 1.2 秒輪詢 `/api/state`，並用 DOM signature 快取避免每次輪詢都重建節點、打斷使用者點擊。i18n 字典以獨立鍵提供中英文文案，禁止依賴中文全形標點拆字串。Service Worker 採 Network-First，API 不快取；離線時 API 回 503 JSON，靜態資源回快取或 504。`/contract.mjs` 與 `/domain/core.mjs` 必須列入預先快取，否則離線載入 ES module 會失敗。

```mermaid
flowchart LR
    Poll["poll() 每 1.2 秒"] --> API["GET /api/state"]
    API --> Snapshot["狀態快照"]
    Snapshot --> Render["render()"]
    Render --> Core["public/domain/core.mjs<br/>純函式"]
    Core --> Contract["public/contract.mjs"]
    Render --> DOM["DOM signature 快取"]
    DOM --> UI["曜石黑磨砂玻璃介面"]
```

`Sources: [public/app.js:1-20](../../public/app.js#L1-L20), [public/domain/core.mjs:37-133](../../public/domain/core.mjs#L37-L133), [public/domain/core.mjs:195-305](../../public/domain/core.mjs#L195-L305), [public/domain/core.mjs:500-636](../../public/domain/core.mjs#L500-L636), [public/sw.js:1-70](../../public/sw.js#L1-L70)`

## Flutter 行動端

Flutter 版是純 Cupertino 原生 App，不使用 WebView，也不經過本機 Node 伺服器。分層如下：

- `mobile/lib/main.dart`：`CupertinoApp`、曜石黑主題、`CupertinoTabScaffold`、在線更新管線。
- `mobile/lib/screens/`：`lectures`、`targets`、`calendar`、`settings` 四個畫面；非同步操作後使用 `if (!mounted) return;` 保護生命週期。
- `mobile/lib/backend/asia_api.dart`：直接呼叫校方 API，TLS 驗證開啟並以 `school_certs.dart` 的中繼憑證作為額外錨點。
- `mobile/lib/backend/grab_engine.dart`：Dart 版搶課狀態機，手動報名快取未命中時會重新拉取清單。
- `mobile/lib/backend/calendar_helper.dart`：民國年、時間區間、衝堂與素養計算，使用 `contract.g.dart` 的 2 小時預設。
- `mobile/lib/config/i18n.dart`：依系統語言自動適配，支援中文／英文／跟隨系統三段切換。
- `mobile/lib/backend/update_service.dart`：版本檢查與 APK 更新資訊。

```mermaid
flowchart LR
    UI["Cupertino Screens"] --> Grab["GrabEngine"]
    UI --> Helper["CalendarHelper"]
    Grab --> API["AsiaApi"]
    Helper --> Contract["contract.g.dart"]
    API --> Certs["school_certs.dart<br/>中繼憑證信任錨點"]
    API --> School["亞洲大學 API"]
    Grab --> Prefs["SharedPreferences"]
```

`Sources: [mobile/lib/main.dart:1-60](../../mobile/lib/main.dart#L1-L60), [mobile/lib/backend/asia_api.dart:32-70](../../mobile/lib/backend/asia_api.dart#L32-L70), [mobile/lib/backend/grab_engine.dart:1-80](../../mobile/lib/backend/grab_engine.dart#L1-L80), [mobile/lib/backend/calendar_helper.dart:1-40](../../mobile/lib/backend/calendar_helper.dart#L1-L40), [mobile/lib/config/i18n.dart:1-40](../../mobile/lib/config/i18n.dart#L1-L40)`

## 測試架構

測試面與正式 seam 對齊：

| 層級 | 測試方式 | 代表檔案 |
| :--- | :--- | :--- |
| 純領域 | 直接匯入函式，固定輸入與期望值 | `test/calendar.test.mjs`、`test/web.test.mjs`、`mobile/test/backend/calendar_helper_test.dart` |
| 狀態機 | 注入假 API，驗證狀態轉換與副作用 | `test/engine.test.mjs`、`mobile/test/backend/grab_engine_test.dart` |
| HTTP | 以 `createApp` 啟動真實伺服器，使用 loopback 請求 | `test/server.test.mjs`、`mobile/test/backend/asia_api_test.dart` |
| 協定 | 直接呼叫 `handleJsonRpcMessage` 與 stdio handler | `test/mcp.test.mjs` |
| 契約 | 比對 Node、Dart、瀏覽器三份常數與行為 | `test/contract.test.mjs`、`mobile/test/config/contract_test.dart` |
| PWA | 以最小 DOM 替身載入 `app.js`，以假事件驗證 `sw.js` | `test/web.test.mjs` |
| CI | 語法檢查、測試、契約漂移、Flutter analyze | `.github/workflows/ci.yml` |

目前 Node 測試 579 項（維持 577 項以上），Flutter 測試 88 項。測試不連線真實校方主機，也不使用真實帳密；Flutter 的 `AsiaApi` 測試以本機 `HttpServer` 走真實 HTTP 解析流程。

`Sources: [test/](../../test), [mobile/test/](../../mobile/test), [.github/workflows/ci.yml:1-78](../../.github/workflows/ci.yml#L1-L78), [docs/TEST_PLAN.md:1-30](../TEST_PLAN.md#L1-L30)`

## 設計取捨與失敗模式

| 決策 | 理由 | 代價 |
| :--- | :--- | :--- |
| 單機 JSON 儲存，不用資料庫 | 零依賴、容易備份與除錯 | 只適合單使用者；不支援多程序同時寫入 |
| Flutter 直連校方 API | 手機不需要開電腦或區網伺服器 | TLS 信任錨點必須隨憑證輪替更新 |
| 契約用產生器而非執行期抓取 | 型別安全、Dart 端可編譯期檢查、離線可用 | 修改契約後必須重新產生並提交 |
| MCP 無狀態 | 代理可直接呼叫，不需 session 握手 | 每次請求都要自帶完整參數 |
| 靜態檔案即時讀取 | 前端修改免重啟 | 每次請求都有磁碟 I/O，但本機可接受 |

常見失敗模式：

- **校方回傳空清單**：`applyRows` 保留既有快取，避免把暫時性空回應當成「全部額滿」。
- **401**：引擎自動重登一次；若仍失敗則記錄錯誤並等待下一輪。
- **TLS 鏈錯誤**：AIA 修復失敗時請求失敗，不降級驗證。
- **找不到加密流水碼**：退選直接拒絕，不偽造成功。
- **磁碟寫入失敗**：寫入佇列繼續運作，下一次儲存會再嘗試；伺服器關閉時會 flush。
- **電腦睡眠或伺服器未啟動**：排程與背景輪詢不會執行，這是本機架構的已知限制。
- **MCP 通知**：伺服器回 202 且不帶 body，客戶端不得等待 JSON-RPC 回應。
- **契約漂移**：CI 重新產生後以 `git status --porcelain` 比對兩個產出檔，直接失敗。

`Sources: [src/engine.mjs:176-215](../../src/engine.mjs#L176-L215), [src/engine.mjs:417-455](../../src/engine.mjs#L417-L455), [src/engine.mjs:319-383](../../src/engine.mjs#L319-L383), [src/storage.mjs:123-153](../../src/storage.mjs#L123-L153), [src/server.mjs:642-666](../../src/server.mjs#L642-L666), [.github/workflows/ci.yml:32-49](../../.github/workflows/ci.yml#L32-L49)`

## 延伸閱讀

- [首頁](Home.md)：專案定位、三個介面、核心能力與文件導覽。
- [測試計劃](../TEST_PLAN.md)：12 子系統覆蓋矩陣、Flutter 分佈、CI 與標準驗證指令。
- [AGENTS.md](../../AGENTS.md)：指令、架構規範與容易踩雷的核心事實。
- [README.md](../../README.md)：功能、校方 API 逆向表格與建置手冊。
