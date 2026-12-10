# Asia Lecture Grabber 專案知識庫

亞洲大學「講座自動報名助手與素養門檻追蹤系統」是一個以本機為優先（local-first）的校園工具：Node.js 後端負責登入校方系統、搶課狀態機、排程、行事曆與 MCP 協定；原生網頁與 Flutter 行動端提供兩種介面；外部 AI 代理可透過 MCP 2026-07-28 無狀態協定操作同一組能力。

本頁是專案知識庫的入口，適合第一次接觸專案的人、要修改行為的開發者，以及需要理解系統邊界的外部代理。深入的模組關係、契約 seam、安全邊界與部署方式請見 [架構頁](architecture.md)；測試範圍、實測數字與驗證指令請見 [測試計劃](../TEST_PLAN.md)。

<details><summary>Relevant source files</summary>

- `src/server.mjs`：HTTP 服務、JSON API、靜態資源、Origin／Content-Type／路徑穿透防護、MCP HTTP 端點。
- `src/engine.mjs`：搶課狀態機、爆速與禮貌輪詢、報名／退選交易、日誌。
- `src/asia.mjs`：校方 API 客戶端、TLS 鏈修復調度、回應清洗。
- `src/tls.mjs`：DER／PEM 轉換、AIA 中繼憑證下載與鏈路驗證。
- `src/schedule.mjs`：三種排程模式、邊緣觸發與跨午夜運算。
- `src/calendar.mjs`：行事曆事件、素養抽取、民國年轉換、iCal 產生。
- `src/ai.mjs`：OpenAI 相容代理與本機規則解析雙引擎。
- `src/storage.mjs`：`config.json`／`state.json` 持久化與串列化寫入。
- `src/runtime.mjs`：伺服器與 stdio MCP 共用的執行期組裝。
- `src/contract.mjs`：Node／Dart／瀏覽器共用的校方行為契約。
- `src/mcp.mjs`：MCP 2026-07-28 無狀態伺服器、8 項工具、Tasks 原語、stdio 與 HTTP。
- `scripts/generate-contract.mjs`：將契約產生為 Dart 與瀏覽器轉接層。
- `public/index.html`、`public/app.js`、`public/style.css`：曜石黑磨砂玻璃網頁介面。
- `public/domain/core.mjs`：瀏覽器端純領域邏輯，供前端與 Node 測試共用。
- `public/contract.mjs`：由 `src/contract.mjs` 產生的瀏覽器 ESM 契約。
- `public/sw.js`：PWA Service Worker 與離線快取。
- `mobile/lib/main.dart`：Flutter 純 Cupertino App 根元件。
- `mobile/lib/backend/`：Dart 版校方 API、搶課引擎、行事曆與更新服務。
- `mobile/lib/config/contract.g.dart`：由 `src/contract.mjs` 產生的 Dart 契約。
- `test/*.test.mjs`：Node 測試套件；`mobile/test/**`：Flutter 測試套件。
- `.github/workflows/ci.yml`：Node、契約漂移與 Flutter 的 CI 門禁。

</details>

## 專案定位

系統解決三個實際問題：

1. **熱門講座開放瞬間的報名競爭**：校方端點在開放瞬間才從「未開放」變成「可報名」，手動刷新容易錯過。後端以狀態機持續輪詢，在狀態轉換時切換高速模式並送出報名。
2. **四大素養與畢業門檻的追蹤**：健康力、關懷力、創新力、卓越力各需 2 次，總場次需 8 場；單場多素養時各指標累計，但總場次只算 1 場。
3. **同一份行為規則跨三個執行環境**：Node 後端、Flutter 行動端與瀏覽器前端都必須對「退選成功字串」、「缺少結束時間的預設長度」與「畢業門檻」有一致答案，因此以單一契約來源加上產生器避免漂移。

`Sources: [README.md:1-60](../../README.md#L1-L60), [src/contract.mjs:1-34](../../src/contract.mjs#L1-L34), [AGENTS.md:1-6](../../AGENTS.md#L1-L6)`

## 系統全貌

```mermaid
flowchart LR
    subgraph Clients["使用者介面"]
        Web["網頁 PWA<br/>public/index.html + app.js"]
        Mobile["Flutter Cupertino<br/>mobile/lib"]
    end

    subgraph Local["本機 Node.js 執行期"]
        Server["src/server.mjs<br/>HTTP 與靜態資源"]
        Runtime["src/runtime.mjs<br/>設定、引擎、自動登入"]
        Engine["src/engine.mjs<br/>搶課狀態機"]
        Scheduler["src/schedule.mjs<br/>10 秒排程 tick"]
        MCP["src/mcp.mjs<br/>MCP 2026-07-28"]
        Storage["src/storage.mjs<br/>data/config.json + state.json"]
    end

    subgraph Seam["共用契約"]
        Contract["src/contract.mjs"]
    end

    School["亞洲大學 IIS API"]
    Agent["外部 AI Agent<br/>stdio 或 HTTP"]

    Web -->|JSON API| Server
    Mobile -->|HTTPS| School
    Server --> Runtime
    Server --> Engine
    Server --> Scheduler
    Server --> MCP
    Server --> Storage
    Runtime --> Engine
    Runtime --> Storage
    Agent --> MCP
    MCP --> Engine
    Engine -->|HTTPS| School
    Contract -.-> Engine
    Contract -.-> Web
    Contract -.-> Mobile
```

網頁版的所有狀態變更都經過本機伺服器；Flutter 版是獨立的純 Dart 客戶端，直接與校方 API 通訊，不經過本機伺服器。兩者共用同一份行為契約與相同的素養規則。

`Sources: [src/server.mjs:1-40](../../src/server.mjs#L1-L40), [src/runtime.mjs:1-33](../../src/runtime.mjs#L1-L33), [mobile/lib/backend/asia_api.dart:32-49](../../mobile/lib/backend/asia_api.dart#L32-L49), [public/domain/core.mjs:1-15](../../public/domain/core.mjs#L1-L15)`

## 三個執行介面

| 介面 | 進入點 | 特性 | 適合情境 |
| :--- | :--- | :--- | :--- |
| 網頁版 | `npm start`，開啟 `http://127.0.0.1:5199` | 零框架原生 JavaScript、PWA、可安裝、離線殼層、中英文切換 | 電腦操作、快速檢視與手動報名 |
| Flutter 行動端 | `cd mobile && flutter run` | 純 Cupertino、原生滾動阻尼、直接連校方 API、無 WebView | 手機隨身監控與報名 |
| MCP 代理 | `npm run mcp` 或 `POST /api/mcp` | 8 項工具、Tasks 生命週期、stdio 與 HTTP 雙模式 | Claude Desktop、Cursor、Antigravity 等 AI 代理 |

`Sources: [package.json:1-26](../../package.json#L1-L26), [src/mcp.mjs:1-36](../../src/mcp.mjs#L1-L36), [mobile/lib/main.dart:1-40](../../mobile/lib/main.dart#L1-L40)`

## 核心能力

### 搶課狀態機

引擎每 2.5 秒抓取一次講座清單，追蹤每個目標的 `canapp` 與 `cnt_10`。當 `canapp` 從非 `Y` 變成 `Y` 且自己尚未報名時，立刻送出報名；`F`（額滿）不會停手，因為名額可能因他人退選而釋出。開放前 120 秒與開放後 180 秒會切換到 0.8 秒的爆速輪詢；若觀察到狀態轉為可報名，另在 20 秒內維持爆速，其餘時間維持禮貌間隔。所有請求仍受 600ms 最小間隔與錯誤退避保護。

`Sources: [src/engine.mjs:1-18](../../src/engine.mjs#L1-L18), [src/engine.mjs:132-174](../../src/engine.mjs#L132-L174), [src/engine.mjs:218-244](../../src/engine.mjs#L218-L244), [src/storage.mjs:21-51](../../src/storage.mjs#L21-L51)`

### 退選安全交易

退選必須使用校方清冊中的加密流水碼（`ID...`）呼叫 `DeleteData?reseid=`。成功回應可能是空字串或 JSON 雙引號字串，因此判斷一律透過契約的 `isCancelSuccessText`，且在尚未取得加密代碼前不得把本機狀態標記為成功。

`Sources: [src/contract.mjs:15-34](../../src/contract.mjs#L15-L34), [src/engine.mjs:319-383](../../src/engine.mjs#L319-L383), [mobile/lib/backend/asia_api.dart:237-280](../../mobile/lib/backend/asia_api.dart#L237-L280)`

### 畢業素養計算

四大素養來自校方 `chk4..chk7` 與 `chk4_flg..chk7_flg` 旗標。單場多素養時，各素養指標各加 1，但總場次只加 1；歷年補登與當期行程分開累計，缺額以契約門檻計算。網頁端的最速路線推薦會先剔除已報名、已額滿、截止與現場報名場次，再用半開區間 `[start, end)` 檢查衝堂，最後以決定性排序產生最少場次組合。

`Sources: [src/calendar.mjs:99-127](../../src/calendar.mjs#L99-L127), [public/domain/core.mjs:299-397](../../public/domain/core.mjs#L299-L397), [public/domain/core.mjs:408-498](../../public/domain/core.mjs#L408-L498)`

### 三轉接層契約 seam

`src/contract.mjs` 是唯一來源。`scripts/generate-contract.mjs` 將它產生為 `mobile/lib/config/contract.g.dart` 與 `public/contract.mjs`；Node 直接匯入來源，Dart 與瀏覽器只使用產出檔。`public/domain/core.mjs` 從 `public/contract.mjs` 取得門檻與 2 小時預設，不自行複製常數。CI 會重新產生後以 `git status --porcelain` 檢查兩個產出檔，任何漂移都會失敗。

```mermaid
flowchart LR
    SRC["src/contract.mjs<br/>唯一契約來源"]
    GEN["scripts/generate-contract.mjs<br/>npm run contract"]
    DART["mobile/lib/config/contract.g.dart<br/>Dart 轉接層"]
    WEB["public/contract.mjs<br/>瀏覽器 ESM 轉接層"]
    CORE["public/domain/core.mjs<br/>時間、衝堂、素養、推薦、ICS"]
    NODE["Node 模組<br/>asia / engine / calendar / mcp"]
    FLUTTER["Flutter backend<br/>asia_api / calendar_helper"]
    APP["public/app.js<br/>DOM 與輪詢"]

    SRC -->|直接 import| NODE
    SRC --> GEN
    GEN -->|產生| DART
    GEN -->|產生| WEB
    WEB -->|import| CORE
    CORE -->|純函式| APP
    DART -->|import| FLUTTER
```

`Sources: [src/contract.mjs:9-34](../../src/contract.mjs#L9-L34), [scripts/generate-contract.mjs:1-28](../../scripts/generate-contract.mjs#L1-L28), [public/domain/core.mjs:15-15](../../public/domain/core.mjs#L15-L15), [.github/workflows/ci.yml:32-49](../../.github/workflows/ci.yml#L32-L49)`

### MCP 2026-07-28 無狀態協定

MCP 模組支援 stdio 與 HTTP 雙模式，提供 8 項工具：清單查詢、單場查詢、畢業檢查、報名、退選、行事曆、目標管理與引擎狀態。`tasks/list`、`tasks/get`、`tasks/cancel` 對應同一個搶課輪詢任務；HTTP 模式支援 `Mcp-Method` 與 `Mcp-Name` 標頭路由，通知（notification）回 `202 Accepted` 且不帶內容。

`Sources: [src/mcp.mjs:1-36](../../src/mcp.mjs#L1-L36), [src/mcp.mjs:137-266](../../src/mcp.mjs#L137-L266), [src/mcp.mjs:467-560](../../src/mcp.mjs#L467-L560), [src/server.mjs:642-666](../../src/server.mjs#L642-L666)`

### 校方 TLS 信賴鏈修復

校方 IIS 只送葉憑證，缺少中繼 CA。Node 端依 AIA 擴充下載並驗證中繼憑證，成功後快取至 `data/extra-ca.pem`；Flutter 端把同一份已驗證的中繼憑證放入 `school_certs.dart` 作為額外信任錨點。兩端都維持完整 TLS 驗證，禁用 `badCertificateCallback` 或關閉驗證。

`Sources: [src/tls.mjs:1-40](../../src/tls.mjs#L1-L40), [src/asia.mjs:1-60](../../src/asia.mjs#L1-L60), [mobile/lib/config/school_certs.dart:1-40](../../mobile/lib/config/school_certs.dart#L1-L40)`

## 12 大子系統導覽

| # | 子系統 | 程式位置 | 測試檔 | 測試數（Node + Flutter） |
| :--- | :--- | :--- | :--- | ---: |
| 1 | TLS 與校方 API | `src/tls.mjs`, `src/asia.mjs` | `test/tls.test.mjs`, `test/asia.test.mjs` | 50 |
| 2 | 搶課引擎 | `src/engine.mjs` | `test/engine.test.mjs` | 90 |
| 3 | 排程器 | `src/schedule.mjs` | `test/schedule.test.mjs` | 65 |
| 4 | 行事曆與畢業門檻 | `src/calendar.mjs` | `test/calendar.test.mjs` | 48 |
| 5 | 智慧選課 AI | `src/ai.mjs` | `test/ai.test.mjs` | 44 |
| 6 | 本機儲存 | `src/storage.mjs` | `test/storage.test.mjs` | 17 |
| 7 | 執行期組裝 | `src/runtime.mjs` | `test/runtime.test.mjs` | 16 |
| 8 | HTTP 伺服器與安全 | `src/server.mjs` | `test/server.test.mjs` | 81 |
| 9 | MCP 協定 | `src/mcp.mjs` | `test/mcp.test.mjs` | 29 |
| 10 | 共用契約與生成器 | `src/contract.mjs`, `scripts/generate-contract.mjs` | `test/contract.test.mjs`, `mobile/test/config/contract_test.dart` | 15 |
| 11 | 網頁前端與 PWA | `public/*`, `public/domain/core.mjs` | `test/web.test.mjs` | 113 |
| 12 | 腳本、Flutter 與 CI | `scripts/`, `mobile/`, `.github/` | `test/scripts.test.mjs`, `mobile/test/**` | 99 |

第 10 列為 Node 12 項加 Dart 契約 3 項；第 12 列為 Node 14 項加其餘 Flutter 85 項，Dart 契約 3 項不重複計入。Node 測試目前 579 項（維持 577 項以上），Flutter 測試 88 項，合計 667 項。完整情境、指令與最近一次實測輸出請見 [測試計劃](../TEST_PLAN.md)。

`Sources: [package.json:8-12](../../package.json#L8-L12), [.github/workflows/ci.yml:1-78](../../.github/workflows/ci.yml#L1-L78), [test/](../../test), [mobile/test/](../../mobile/test)`

## 關鍵不變量

1. **契約唯一來源**：畢業門檻、退選成功字串與缺少結束時間的 2 小時預設只能定義在 `src/contract.mjs`；其他層使用產出檔或直接匯入。
2. **不可偽造退選成功**：沒有校方加密流水碼就沒有成功交易；`cancelTarget` 必須先從清冊匹配 `ID...`。
3. **總場次不灌水**：單場多素養時，各素養加 1、總場次只加 1。
4. **衝堂一律使用數值時間戳**：缺少結束時間時以開始時間加 2 小時補齊；非法或早於開始的結束時間也走同一條回退。
5. **ICS 決定性**：UID 不使用隨機值，同一批事件重複匯出應得到相同位元組。
6. **TLS 不降級**：任何情況都不得關閉憑證驗證或放行任意網域。
7. **變更狀態的 API 必須通過 Origin 與 JSON 檢查**：DELETE 只檢查 Origin，POST／PUT／PATCH 另外要求 `application/json`。
8. **靜態路徑不得逃逸**：原始 URL 的 `%2e%2e` 與 `public/` 內的 symlink 都要被阻擋。

`Sources: [src/contract.mjs:1-34](../../src/contract.mjs#L1-L34), [src/engine.mjs:319-383](../../src/engine.mjs#L319-L383), [public/domain/core.mjs:7-13](../../public/domain/core.mjs#L7-L13), [src/server.mjs:132-149](../../src/server.mjs#L132-L149), [src/server.mjs:679-744](../../src/server.mjs#L679-L744)`

## 快速開始

```bash
# 安裝與啟動網頁版（Node.js 20 以上）
npm start

# 開發模式
npm run dev

# 全部 Node 測試
npm test

# Flutter 行動端
cd mobile && flutter pub get && flutter test

# MCP stdio 伺服器
npm run mcp

# 重新產生共用契約
npm run contract
```

服務預設只綁定 `127.0.0.1:5199`；需要區網或手機連線時才設定 `HOST=0.0.0.0`，並自行評估同網段存取風險。

`Sources: [AGENTS.md:8-31](../../AGENTS.md#L8-L31), [src/server.mjs:44-46](../../src/server.mjs#L44-L46), [package.json:6-26](../../package.json#L6-L26)`

## 驗證狀態

最後一次完整驗證為 2026-12-11：

| 項目 | 結果 |
| :--- | :--- |
| `npm test` | PASS，579 項，0 失敗 |
| `cd mobile && flutter test` | PASS，88 項，0 失敗 |
| `npm run contract` 後零漂移 | PASS |
| `cd mobile && flutter analyze --no-fatal-infos` | PASS |

標準驗證指令與完整紀錄位於 [測試計劃](../TEST_PLAN.md)。任何文件或程式變更都應以該頁的驗證指令重新確認。

## 文件導覽

| 文件 | 內容 |
| :--- | :--- |
| [架構頁](architecture.md) | 分層架構、三轉接層契約 seam、請求生命週期、MCP、安全邊界與測試架構。 |
| [測試計劃](../TEST_PLAN.md) | 12 子系統覆蓋矩陣、Flutter 分佈、CI 門禁與標準驗證指令。 |
| [AGENTS.md](../../AGENTS.md) | 專案指令、架構規範、容易踩雷的核心事實與維護規則。 |
| [README.md](../../README.md) | 功能介紹、校方 API 逆向成果、建置與使用手冊。 |
| [README.en.md](../../README.en.md) | 英文版功能與建置說明。 |
| [Agent Skill](../../skills/asia-lecture-assistant/SKILL.md) | 提供外部 AI 代理的決策樹、選課演算法與防幻覺護欄。 |
