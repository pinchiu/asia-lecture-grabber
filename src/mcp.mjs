/**
 * 亞洲大學「講座自動報名助手」Model Context Protocol (MCP) 伺服器模組。
 *
 * 遵循 2026-07-28 最新 Model Context Protocol (MCP) 無狀態架構規範，支援：
 * 1. 完全無狀態核心（Stateless Request/Response Core）：無需 stateful session，各請求自包含
 * 2. 標頭路由導向（Header-Based Routing）：支援 Mcp-Method 與 Mcp-Name HTTP 標頭
 * 3. 快取中繼標註（Cache Metadata）：tools/list 包含 ttlMs 與 cacheScope
 * 4. 2026-07-28 Tasks 標準擴展原語（tasks/list, tasks/get, tasks/cancel）
 * 5. 雙向通訊介面：
 *    - CLI stdio 管道：啟動時載入本機設定與引擎，供 Claude Desktop、Cursor、Antigravity 等終端 AI Agent 調用
 *    - HTTP 端點：供 Web / 雲端代理透過 POST /api/mcp 調用（僅限本機來源）
 *
 * 核心工具（Tools）：
 *   - asia_list_lectures: 講座清冊查詢與素養篩選
 *   - asia_get_lecture: 單場講座詳細規格
 *   - asia_check_graduation: 四大素養畢業門檻進度評估與缺額推薦
 *   - asia_register_lecture: 手動秒報指定講座
 *   - asia_cancel_lecture: 退選已報名講座
 *   - asia_get_calendar: 個人行程與時段衝堂檢驗
 *   - asia_manage_targets: 搶課引擎監控目標佇列管理
 *   - asia_get_engine_status: 引擎即時監控狀態與日誌
 */

import readline from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as defaultApi from './asia.mjs';
import * as defaultStorage from './storage.mjs';
import { extractLiteracies, buildCalendar, findConflicts } from './calendar.mjs';
import { GRADUATION_THRESHOLDS } from './contract.mjs';
import { autoLoginEngine, bindStatePersistence, createRuntime } from './runtime.mjs';

export const MCP_SERVER_INFO = {
  name: 'asia-lecture-grabber',
  version: '2.0.0'
};

export const MCP_PROTOCOL_VERSION = '2026-07-28';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2026-07-28', '2024-11-05'];

const ENGINE_TASK_ID = 'grab-engine-poller';
const TASK_NOT_FOUND_CODE = -32001;

/**
 * 四大素養的單一來源定義。
 * key 對應 storage 的 health/care/innovation/excellence；
 * label 對應校方欄位與 extractLiteracies 回傳的中文名稱。
 */
const LITERACIES = [
  { key: 'health', label: '健康力', threshold: GRADUATION_THRESHOLDS.health },
  { key: 'care', label: '關懷力', threshold: GRADUATION_THRESHOLDS.care },
  { key: 'innovation', label: '創新力', threshold: GRADUATION_THRESHOLDS.innovation },
  { key: 'excellence', label: '卓越力', threshold: GRADUATION_THRESHOLDS.excellence }
];

/**
 * 篩選器與列舉值的單一來源。
 *
 * 工具 schema 與執行期驗證共用同一組常數，避免說明文件與實際行為各自漂移；
 * 新增素養或狀態碼時只需改這裡。
 */
const LITERACY_FILTERS = [...LITERACIES.map((lit) => lit.label), '一般'];
const STATUS_CODES = ['Y', 'F', 'N1', 'N2', 'C', 'D'];
const BFREE_VALUES = ['Y', 'N'];
const TARGET_ACTIONS = ['add', 'remove', 'clear_finished', 'list'];

/**
 * 參數缺失或格式錯誤。呼叫端會轉為 JSON-RPC -32602。
 */
class InvalidParamError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidParamError';
  }
}

/**
 * 呼叫不存在的工具。屬於 JSON-RPC 協定層錯誤（-32602），
 * 與工具執行失敗（isError: true）明確區分。
 */
class UnknownToolError extends Error {
  constructor(name, knownNames = []) {
    super(`未知的工具名稱：${name}`);
    this.name = 'UnknownToolError';
    this.knownNames = knownNames;
  }
}

/**
 * 以不分大小寫方式讀取 HTTP 標頭。
 *
 * Node 的 IncomingHttpHeaders 會轉小寫，但 stdio 或測試可傳入任意大小寫之物件，
 * 因此統一在這裡正規化，避免 `Mcp-Method` 與 `mcp-method` 行為不一致。
 *
 * @param {object|undefined} headers
 * @param {string} name
 */
function readHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  if (headers[name] !== undefined) return headers[name];
  const lower = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return undefined;
}

/**
 * 判斷是否為 JSON-RPC 2.0 通知（合法請求但缺少 id 欄位）。
 * 通知只執行副作用，伺服器不得回傳任何內容（含錯誤）。
 *
 * @param {unknown} message
 */
function isJsonRpcNotification(message) {
  return (
    Boolean(message) &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    typeof message.method === 'string' &&
    !Object.prototype.hasOwnProperty.call(message, 'id')
  );
}

/**
 * 將使用者輸入轉為受限整數；非數字一律視為參數錯誤，避免 NaN 靜默截斷結果。
 *
 * @param {unknown} value
 * @param {{ fallback: number, min: number, max: number, field: string }} options
 */
function clampInteger(value, { fallback, min, max, field }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new InvalidParamError(`${field} 必須是整數`);
  return Math.max(min, Math.min(Math.trunc(n), max));
}

export const MCP_TOOLS = [
  {
    name: 'asia_list_lectures',
    description:
      '查詢亞洲大學當期通識講座清單，支援依四大素養（健康力、關懷力、創新力、卓越力）、報名狀態（可報名、已額滿等）與關鍵字篩選。未登入時僅能取得公開清單；需要個人報名狀態時請先登入。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description: '搜尋關鍵字（課程名稱、講者或地點）'
        },
        literacy: {
          type: 'string',
          enum: LITERACY_FILTERS,
          description: '篩選特定素養類別'
        },
        status: {
          type: 'string',
          enum: STATUS_CODES,
          description: '篩選報名狀態：Y(可報名)、F(已額滿)、N1(未開放)、N2(已截止)、C(現場報名)'
        },
        refresh: {
          type: 'boolean',
          description: '設為 true 時強制重新向校方取得清單，不使用本機快取'
        },
        limit: {
          type: 'integer',
          description: '回傳筆數上限，預設 50 筆'
        }
      }
    }
  },
  {
    name: 'asia_get_lecture',
    description: '以講座識別碼（eid01）查詢單場講座之完整規格資訊（含主辦單位、時間、地點、名額、四大素養與報名起訖時間）。',
    inputSchema: {
      type: 'object',
      properties: {
        eid01: {
          type: 'string',
          description: '講座唯一識別碼（如 L01）'
        }
      },
      required: ['eid01']
    }
  },
  {
    name: 'asia_check_graduation',
    description:
      '分析目前已報名場次與歷年補登紀錄，計算四大基本素養（健康力、關懷力、創新力、卓越力各需 >= 2 次，總場合計需 >= 8 場）之畢業門檻達成率與尚缺場次。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'asia_register_lecture',
    description: '直接向校方系統送出指定講座之報名請求。需先於本機完成登入。具備零延遲直報特性，支援無障礙空間需求設定。',
    inputSchema: {
      type: 'object',
      properties: {
        eid01: {
          type: 'string',
          description: '要報名的講座識別碼（eid01）'
        },
        bfree: {
          type: 'string',
          enum: BFREE_VALUES,
          description: '本次報名的無障礙空間需求（預設沿用本機設定）'
        }
      },
      required: ['eid01']
    }
  },
  {
    name: 'asia_cancel_lecture',
    description: '取消已報名之講座（退選）。需先於本機完成登入。系統會自動比對校方伺服器核發之加密流水代號並完成退選。',
    inputSchema: {
      type: 'object',
      properties: {
        eid01: {
          type: 'string',
          description: '要取消報名的講座代號或識別碼'
        }
      },
      required: ['eid01']
    }
  },
  {
    name: 'asia_get_calendar',
    description: '取得個人已報名講座之時間行程清冊，並自動交叉檢驗各場次之間是否存在時段重疊衝堂。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'asia_manage_targets',
    description: '操作本機搶課引擎的監控目標清單（加入目標、移除目標、或清除已完成目標）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: TARGET_ACTIONS,
          description: '操作類型'
        },
        eid01: {
          type: 'string',
          description: '講座識別碼（action 為 add 或 remove 時必填）'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'asia_get_engine_status',
    description: '取得目前搶課引擎的即時運作狀態（待命、輪詢中、爆速模式）、登入 Session 資訊、已執行輪詢次數與最近日誌。',
    inputSchema: {
      type: 'object',
      properties: {
        logLimit: {
          type: 'integer',
          description: '回傳最新日誌筆數，預設 20 筆'
        }
      }
    }
  }
];

/**
 * 建立引擎任務的統一視圖，供 tasks/list 與 tasks/get 共用，避免同一任務出現兩種欄位形狀。
 * @param {object} engine
 */
function engineTaskView(engine) {
  const state = engine.getState();
  const targets = state.targets || engine.targetsView();
  return {
    taskId: ENGINE_TASK_ID,
    name: '亞洲大學通識搶課輪詢器',
    status: state.running ? 'running' : 'idle',
    targetsCount: targets.length,
    targets,
    stats: state.stats,
    _meta: {
      protocolVersion: MCP_PROTOCOL_VERSION
    }
  };
}

/**
 * 處理單一 JSON-RPC 2.0 請求（符合 MCP 2026-07-28 無狀態協定規範）。
 *
 * 通知（notification）只執行副作用並回傳 null，符合 JSON-RPC 2.0
 * 「伺服器不得回應通知」之規定；其餘請求一律回傳對應 id 的結果或錯誤。
 */
export async function handleJsonRpcMessage(message, context = {}) {
  const response = await dispatchJsonRpcMessage(message, context);

  if (response !== null && isJsonRpcNotification(message)) {
    return null;
  }

  return response;
}

/**
 * 實際分派 JSON-RPC 方法。與對外介面分離，讓通知語意可統一在單一出口處理。
 */
async function dispatchJsonRpcMessage(message, context = {}) {
  if (!message || typeof message !== 'object') {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: '無效的請求：內容必須是 JSON 物件' }
    };
  }

  const headers = context.headers || {};
  const headerMethod = readHeader(headers, 'mcp-method');
  const headerName = readHeader(headers, 'mcp-name');

  const id = message.id ?? null;
  const method = String(message.method || headerMethod || '').trim();
  const params = message.params || {};

  // 2026-07-28 規範：支援請求中傳遞 _meta 協議資料
  const clientMeta = params._meta || {};

  switch (method) {
    case 'initialize': {
      const requestedVersion = String(params.protocolVersion || clientMeta.protocolVersion || '');
      const chosenVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;

      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: chosenVersion,
          capabilities: {
            tools: {
              listChanged: false
            },
            tasks: {
              list: true,
              get: true,
              cancel: true
            }
          },
          serverInfo: MCP_SERVER_INFO,
          _meta: {
            stateless: true,
            specDate: '2026-07-28'
          }
        }
      };
    }

    case 'notifications/initialized': {
      return null;
    }

    case 'ping': {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          status: 'ok',
          _meta: {
            protocolVersion: MCP_PROTOCOL_VERSION
          }
        }
      };
    }

    case 'tools/list': {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS,
          _meta: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            ttlMs: 60000,
            cacheScope: 'global'
          }
        }
      };
    }

    case 'tools/call': {
      const toolName = params?.name || headerName;
      const args = params?.arguments || {};

      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: '參數錯誤：需在 params.name 或 Mcp-Name 標頭提供工具名稱'
          }
        };
      }

      try {
        const toolResult = await executeTool(toolName, args, context);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult, null, 2)
              }
            ],
            _meta: {
              protocolVersion: MCP_PROTOCOL_VERSION
            }
          }
        };
      } catch (err) {
        if (err?.name === 'InvalidParamError') {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `參數錯誤：${err.message}`
            }
          };
        }

        if (err?.name === 'UnknownToolError') {
          // 未知工具屬協定層錯誤（-32602），不可偽裝成一般工具執行失敗，
          // 否則代理會誤以為工具存在但暫時失效而反覆重試。
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: err.message,
              data: { knownTools: err.knownNames }
            }
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: `執行工具「${toolName}」失敗：${err?.message || err}`
              }
            ],
            _meta: {
              protocolVersion: MCP_PROTOCOL_VERSION
            }
          }
        };
      }
    }

    // 2026-07-28 Tasks Primitive 原語擴展
    case 'tasks/list': {
      const engine = context.engine;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tasks: engine ? [engineTaskView(engine)] : [],
          _meta: {
            protocolVersion: MCP_PROTOCOL_VERSION
          }
        }
      };
    }

    case 'tasks/get': {
      const taskId = params.taskId;
      if (!taskId) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: '參數錯誤：缺少 taskId'
          }
        };
      }

      const engine = context.engine;
      if (taskId === ENGINE_TASK_ID) {
        if (!engine) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: TASK_NOT_FOUND_CODE, message: '本機引擎尚未就緒' }
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: engineTaskView(engine)
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: TASK_NOT_FOUND_CODE,
          message: `找不到任務：${taskId}`
        }
      };
    }

    case 'tasks/cancel': {
      const taskId = params.taskId;
      if (!taskId) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: '參數錯誤：缺少 taskId'
          }
        };
      }

      const engine = context.engine;
      if (taskId === ENGINE_TASK_ID) {
        if (!engine) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: TASK_NOT_FOUND_CODE, message: '本機引擎尚未就緒' }
          };
        }
        const wasRunning = Boolean(engine.running);
        engine.stop('MCP 任務取消');
        return {
          jsonrpc: '2.0',
          id,
          result: {
            taskId,
            cancelled: true,
            wasRunning,
            status: 'cancelled',
            message: '搶課輪詢器已成功停止',
            _meta: {
              protocolVersion: MCP_PROTOCOL_VERSION
            }
          }
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: TASK_NOT_FOUND_CODE,
          message: `找不到任務：${taskId}`
        }
      };
    }

    default: {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `找不到方法：${method || '<空白>'}`
        }
      };
    }
  }
}

/**
 * 取得已報名清單；未登入或查詢失敗時回傳空陣列。
 * @param {object} api
 * @param {string|null} token
 */
async function fetchRegistered(api, token) {
  if (!token) {
    return { rows: [], warning: '尚未登入，無法取得校方已報名清單' };
  }
  try {
    return { rows: await api.listRegistered(token), warning: null };
  } catch (err) {
    return { rows: [], warning: `查詢已報名清單失敗：${err?.message || err}` };
  }
}

/**
 * 取得講座清冊：預設使用引擎快取，refresh 或快取為空時才向校方重取。
 * @param {object} api
 * @param {object|undefined} engine
 * @param {string|null} token
 * @param {object} options
 * @param {boolean} [options.refresh]
 */
async function ensureLectureRows(api, engine, token, { refresh = false } = {}) {
  let rows = engine?.lectures || [];
  if (refresh || !rows.length) {
    rows = await api.listLectures(token);
    if (engine) engine.applyRows(rows);
  }
  return rows;
}

/**
 * 執行特定 MCP 工具呼叫。
 */
async function executeTool(name, args = {}, context = {}) {
  const api = context.api || defaultApi;
  const storage = context.storage || defaultStorage;
  const engine = context.engine;
  const token = typeof context.getToken === 'function' ? context.getToken() : null;

  switch (name) {
    case 'asia_list_lectures': {
      if (args.literacy !== undefined && !LITERACY_FILTERS.includes(args.literacy)) {
        throw new InvalidParamError(`literacy 必須是 ${LITERACY_FILTERS.join('、')} 之一`);
      }
      if (args.status !== undefined && !STATUS_CODES.includes(args.status)) {
        throw new InvalidParamError(`status 必須是 ${STATUS_CODES.join('、')} 之一`);
      }

      const rows = await ensureLectureRows(api, engine, token, { refresh: args.refresh === true });

      let filtered = rows;
      if (args.keyword) {
        const kw = String(args.keyword).toLowerCase();
        filtered = filtered.filter(
          (r) =>
            String(r.rescnm || '').toLowerCase().includes(kw) ||
            String(r.teachm || '').toLowerCase().includes(kw) ||
            String(r.locale || '').toLowerCase().includes(kw) ||
            String(r.reseid || '').toLowerCase().includes(kw)
        );
      }

      if (args.status) {
        filtered = filtered.filter((r) => String(r.canapp || '') === args.status);
      }

      if (args.literacy) {
        filtered = filtered.filter((r) => {
          const lits = extractLiteracies(r);
          if (args.literacy === '一般') return lits.length === 0;
          return lits.includes(args.literacy);
        });
      }

      const limit = clampInteger(args.limit, { fallback: 50, min: 1, max: 200, field: 'limit' });
      const result = filtered.slice(0, limit).map((r) => ({
        eid01: r.eid01,
        code: r.reseid,
        title: r.rescnm,
        speaker: r.teachm || '-',
        time: `${r.stime || ''}-${r.etime || ''}`,
        date: r.rescsd || r.resdat || '-',
        place: r.locale || '-',
        status: r.canapp,
        statusText: api.STATUS_LABEL[r.canapp] || '未知',
        capacity: `${r.selnum || 0}/${r.maxstd || r.webstd || '-'}`,
        registered: Number(r.cnt_10 || 0) > 0,
        literacies: extractLiteracies(r)
      }));

      return {
        totalMatches: filtered.length,
        returned: result.length,
        lectures: result
      };
    }

    case 'asia_get_lecture': {
      if (!args.eid01) throw new InvalidParamError('缺少必要參數：eid01');
      const detail = await api.getLecture(token, String(args.eid01));
      if (!detail) throw new Error(`找不到代號為 ${args.eid01} 的講座`);
      return {
        ...detail,
        statusText: api.STATUS_LABEL[detail.canapp] || '未知',
        literacies: extractLiteracies(detail)
      };
    }

    case 'asia_check_graduation': {
      const config = await storage.loadConfig();
      const hist = config?.graduation?.history || {};
      const { rows: registeredList, warning } = await fetchRegistered(api, token);

      const current = Object.fromEntries(LITERACIES.map((lit) => [lit.key, Number(hist[lit.key] || 0)]));
      const keyByLabel = new Map(LITERACIES.map((lit) => [lit.label, lit.key]));

      const countedEids = new Set();
      for (const row of registeredList) {
        if (countedEids.has(row.eid01)) continue;
        countedEids.add(row.eid01);
        for (const label of extractLiteracies(row)) {
          const key = keyByLabel.get(label);
          if (key) current[key] += 1;
        }
      }

      const currentTotal = Number(hist.total || 0) + countedEids.size;
      const deficiencies = LITERACIES.filter((lit) => current[lit.key] < lit.threshold).map((lit) => ({
        literacy: lit.label,
        need: lit.threshold - current[lit.key]
      }));

      const totalNeed = Math.max(0, GRADUATION_THRESHOLDS.total - currentTotal);
      const progress = {
        total: {
          current: currentTotal,
          threshold: GRADUATION_THRESHOLDS.total,
          fulfilled: currentTotal >= GRADUATION_THRESHOLDS.total
        }
      };
      for (const lit of LITERACIES) {
        progress[lit.key] = {
          current: current[lit.key],
          threshold: lit.threshold,
          fulfilled: current[lit.key] >= lit.threshold
        };
      }

      return {
        isGraduationReady: deficiencies.length === 0 && totalNeed === 0,
        progress,
        deficiencies,
        totalNeed,
        ...(warning ? { warning } : {})
      };
    }

    case 'asia_register_lecture': {
      if (!args.eid01) throw new InvalidParamError('缺少必要參數：eid01');
      if (args.bfree !== undefined && !BFREE_VALUES.includes(args.bfree)) {
        throw new InvalidParamError(`bfree 必須為 ${BFREE_VALUES.join(' 或 ')}`);
      }
      if (!engine) throw new Error('本機引擎尚未就緒');
      if (!token) throw new Error('請先於搶課助手登入帳號');
      const message = await engine.manualRegister(String(args.eid01), { bfree: args.bfree });
      return { ok: true, message, eid01: args.eid01 };
    }

    case 'asia_cancel_lecture': {
      if (!args.eid01) throw new InvalidParamError('缺少必要參數：eid01');
      if (!engine) throw new Error('本機引擎尚未就緒');
      if (!token) throw new Error('請先於搶課助手登入帳號');
      const title = await engine.cancelTarget(String(args.eid01));
      return { ok: true, message: `已成功取消報名：${title}` };
    }

    case 'asia_get_calendar': {
      const { rows: registered, warning } = await fetchRegistered(api, token);
      const allRows = [...(engine?.lectures || []).filter((r) => Number(r.cnt_10 || 0) > 0), ...registered];
      const events = buildCalendar(allRows);
      const conflictIds = findConflicts(events);

      const items = events.map((ev) => ({
        eid01: ev.eid01,
        title: ev.title,
        date: ev.dateText,
        time: ev.timeText,
        place: ev.place,
        literacies: ev.literacies,
        hasConflict: conflictIds.has(ev.eid01)
      }));

      return {
        totalEvents: items.length,
        conflictCount: conflictIds.size,
        events: items,
        ...(warning ? { warning } : {})
      };
    }

    case 'asia_manage_targets': {
      if (!engine) throw new Error('搶課引擎尚未就緒');
      const action = args.action;
      if (!TARGET_ACTIONS.includes(action)) {
        throw new InvalidParamError(`不支援的 action：${action}`);
      }

      if (action === 'list') {
        return { targets: engine.targetsView() };
      }
      if (action === 'clear_finished') {
        engine.clearFinished();
        return { ok: true, message: '已清除已完成目標', targets: engine.targetsView() };
      }
      if (action === 'remove') {
        if (!args.eid01) throw new InvalidParamError('缺少必要參數：eid01');
        engine.removeTarget(String(args.eid01));
        return { ok: true, message: `已移除目標 ${args.eid01}`, targets: engine.targetsView() };
      }
      if (action === 'add') {
        if (!args.eid01) throw new InvalidParamError('缺少必要參數：eid01');
        const lectures = await ensureLectureRows(api, engine, token);
        const row = lectures.find((r) => String(r.eid01) === String(args.eid01));
        if (!row) throw new Error(`在講座清冊中找不到代號為 ${args.eid01} 的講座`);
        const added = engine.addTargets([row], 1);
        return { ok: true, addedCount: added.length, targets: engine.targetsView() };
      }
      throw new InvalidParamError(`不支援的 action：${action}`);
    }

    case 'asia_get_engine_status': {
      if (!engine) throw new Error('搶課引擎尚未就緒');
      const limit = clampInteger(args.logLimit, { fallback: 20, min: 1, max: 100, field: 'logLimit' });
      const logs = engine.logs.slice(-limit);
      return {
        session: engine.sessionView(),
        state: engine.getState(),
        recentLogs: logs
      };
    }

    default:
      throw new UnknownToolError(name, MCP_TOOLS.map((tool) => tool.name));
  }
}

/**
 * 建立 MCP 呼叫情境。stdio 與 HTTP 共用同一組欄位，
 * 授權憑證一律以 getToken 動態取得，避免登入狀態改變後沿用舊 token。
 *
 * @param {object} options
 * @param {object} [options.api]
 * @param {object} [options.storage]
 * @param {object} [options.engine]
 * @param {object} [options.headers]
 */
export function createMcpContext({
  api = defaultApi,
  storage = defaultStorage,
  engine,
  headers
} = {}) {
  return {
    api,
    storage,
    engine,
    headers,
    getToken: () => engine?.session?.token || null
  };
}

/**
 * 建立 stdio 模式所需的引擎情境。
 *
 * 呼叫端只需提供 api / storage，即可取得含 engine 與動態 token 的 context；
 * 不再出現「stdio 有工具但沒有引擎」的半殘狀態。
 *
 * @param {object} options
 * @param {object} [options.api]
 * @param {object} [options.storage]
 */
export async function createStdioContext({ api = defaultApi, storage = defaultStorage } = {}) {
  const { engine, config } = await createRuntime({ storage, api });
  const flushState = bindStatePersistence(engine, storage);

  return {
    ...createMcpContext({ api, storage, engine }),
    config,
    flushState
  };
}

/**
 * 啟動基於標準輸入輸出的 stdio JSON-RPC MCP 伺服器。
 */
/**
 * 建立逐行 JSON-RPC 處理器。
 *
 * JSON-RPC 回應以 id 配對，但逐行序列化處理可避免工具副作用交錯執行。
 * 將 write 參數化後，測試可越過 process.stdin/stdout 直接驗證佇列與解析錯誤。
 *
 * @param {object} context
 * @param {(text: string) => void} [write]
 * @returns {(line: string) => Promise<void>}
 */
export function createStdioLineHandler(context, write = (text) => process.stdout.write(text)) {
  let queue = Promise.resolve();

  async function handleLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      // 只有真正的 JSON 解析失敗才回報 -32700。
      write(JSON.stringify(parseErrorResponse()) + '\n');
      return;
    }

    try {
      const response = await handleJsonRpcMessage(message, context);
      if (response !== null) {
        write(JSON.stringify(response) + '\n');
      }
    } catch (err) {
      // 解析成功但分派過程意外拋錯，屬內部錯誤 -32603，
      // 不可誤標為解析錯誤，否則呼叫端會反覆修正格式而無法排查。
      write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message?.id ?? null,
          error: { code: -32603, message: `內部錯誤：${err?.message || err}` }
        }) + '\n'
      );
    }
  }

  return (line) => {
    queue = queue.then(() => handleLine(line)).catch(() => {});
    return queue;
  };
}

/** JSON-RPC 2.0 解析錯誤回應；文字與 HTTP 端點保持一致。 */
function parseErrorResponse() {
  return {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: '解析錯誤：JSON 格式不正確' }
  };
}

export function runStdioMcpServer(context) {
  if (!context?.engine) {
    throw new Error('stdio MCP 必須提供引擎情境，請使用 createStdioContext()');
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  rl.on('line', createStdioLineHandler(context));

  process.stderr.write(
    '[asia-mcp] 亞洲大學講座助手 MCP 伺服器已透過 stdio 啟動（規格 2026-07-28）。\n'
  );
}

/**
 * stdio 進入點：先載入本機引擎與已記住帳號，再開始處理 JSON-RPC。
 */
export async function startStdioServer() {
  const context = await createStdioContext();

  // 先開始處理 JSON-RPC，再於背景自動登入，避免校方網路較慢時拖垮 MCP 初始化。
  autoLoginEngine({ engine: context.engine, api: context.api, config: context.config }).catch(() => {});

  const shutdown = async () => {
    try {
      await context.flushState();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  runStdioMcpServer(context);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  startStdioServer().catch((err) => {
    process.stderr.write(`[asia-mcp] 啟動失敗：${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
