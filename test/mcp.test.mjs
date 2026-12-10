/**
 * MCP 2026-07-28 伺服器模組測試。
 *
 * 驗證重點：
 * 1. 八項工具的 schema 與執行期列舉值共用同一組來源，且結構完整。
 * 2. JSON-RPC 2.0 通知只執行副作用，伺服器不得回傳任何內容（含錯誤）。
 * 3. asia_cancel_lecture 在校方加密代碼缺失或校方拒絕時 fail-closed，
 *    絕不回報成功，也不得變更本機目標狀態。
 * 4. tasks/cancel 會真正停止執行中的搶課引擎。
 * 5. stdio 逐行處理器與真實 stdin/stdout 管線（含 -32700 解析錯誤）。
 * 6. Mcp-Method / Mcp-Name 標頭路由、大小寫不敏感與 params.name 優先序。
 * 7. 未登入、缺少引擎、未知工具與非法參數的錯誤分類。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  handleJsonRpcMessage,
  createMcpContext,
  createStdioContext,
  createStdioLineHandler,
  runStdioMcpServer,
  MCP_TOOLS,
  MCP_SERVER_INFO,
  MCP_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS
} from '../src/mcp.mjs';
import { createApp } from '../src/server.mjs';
import { createStorage } from '../src/storage.mjs';
import { Engine } from '../src/engine.mjs';
import { Scheduler } from '../src/schedule.mjs';

const ENGINE_TASK_ID = 'grab-engine-poller';

const TOOL_NAMES = [
  'asia_list_lectures',
  'asia_get_lecture',
  'asia_check_graduation',
  'asia_register_lecture',
  'asia_cancel_lecture',
  'asia_get_calendar',
  'asia_manage_targets',
  'asia_get_engine_status'
];

/** 建立全新講座清單，避免測試之間共享可變物件。 */
function buildLectures() {
  return [
    {
      eid01: 'L01',
      reseid: 'RES01',
      rescnm: '人工智慧倫理與實踐',
      teachm: '張教授',
      rescsd: '2026/10/25',
      resdat: '2026/10/25 10:00~12:00',
      stime: '10:00',
      etime: '12:00',
      locale: 'A101',
      canapp: 'Y',
      maxstd: 100,
      selnum: 45,
      chk4: 'Y',
      chk6: 'Y',
      cnt_10: 1
    },
    {
      eid01: 'L02',
      reseid: 'RES02',
      rescnm: '關懷社會創新講座',
      teachm: '李講師',
      rescsd: '2026/10/26',
      resdat: '2026/10/26 14:00~16:00',
      stime: '14:00',
      etime: '16:00',
      locale: 'M001',
      canapp: 'F',
      maxstd: 80,
      selnum: 80,
      chk5: 'Y',
      cnt_10: 0
    },
    {
      eid01: 'L03',
      reseid: 'RES03',
      rescnm: '卓越領導工作坊',
      teachm: '陳教練',
      rescsd: '2026/10/25',
      resdat: '2026/10/25 11:00~13:00',
      stime: '11:00',
      etime: '13:00',
      locale: 'B202',
      canapp: 'Y',
      maxstd: 60,
      selnum: 10,
      chk7: 'Y',
      cnt_10: 1
    },
    {
      eid01: 'L04',
      reseid: 'RES04',
      rescnm: '一般通識講座',
      teachm: '林講師',
      rescsd: '2026/10/27',
      resdat: '2026/10/27 09:00~10:00',
      stime: '09:00',
      etime: '10:00',
      locale: 'C303',
      canapp: 'N1',
      maxstd: 50,
      selnum: 0,
      cnt_10: 0
    }
  ];
}

/** 預設已報名清單：L01（健康力、創新力）與 L03（卓越力）。 */
function buildRegistered() {
  return buildLectures()
    .filter((row) => row.eid01 === 'L01' || row.eid01 === 'L03')
    .map((row) => ({ ...row }));
}

/** 建立記憶體版 storage，讓每個測試擁有獨立的歷年素養資料。 */
function createMemoryStorage({
  history = { health: 1, care: 0, innovation: 0, excellence: 1, total: 3 },
  state = { targets: [] }
} = {}) {
  const config = {
    account: {},
    engine: {},
    graduation: { history },
    notify: {},
    ai: {}
  };
  return {
    loadConfig: async () => JSON.parse(JSON.stringify(config)),
    saveConfig: async (next) => {
      Object.assign(config, JSON.parse(JSON.stringify(next || {})));
    },
    loadState: async () => JSON.parse(JSON.stringify(state)),
    saveState: async () => {}
  };
}

/**
 * 建立引擎、API 樁與 MCP 情境。
 *
 * @param {object} [options]
 * @param {object[]} [options.lectures] 校方講座清冊
 * @param {object[]} [options.targets] 引擎監控目標
 * @param {object[]} [options.registered] 已報名清單
 * @param {object} [options.history] 歷年素養補登
 * @param {string|null} [options.token] 登入憑證；null 代表未登入
 * @param {object|Function} [options.cancelResult] 校方退選回應
 * @param {object} [options.apiOverrides] 覆寫個別 API 行為
 * @param {object} [options.settings] 引擎設定
 */
function buildHarness({
  lectures = buildLectures(),
  targets = [],
  registered = buildRegistered(),
  history,
  token = 'mock-jwt-token',
  cancelResult = { ok: true, message: '已成功取消報名' },
  apiOverrides = {},
  settings = {}
} = {}) {
  const calls = { listLectures: 0, listRegistered: 0, register: [], cancel: [] };

  const api = {
    BASE_URL: 'https://mock.asia.edu.tw/',
    STATUS_LABEL: {
      Y: '可報名',
      F: '已額滿',
      N1: '未開放',
      N2: '已截止',
      C: '現場報名',
      D: '其他方式'
    },
    listLectures: async () => {
      calls.listLectures += 1;
      return lectures;
    },
    getLecture: async (sessionToken, eid01) => lectures.find((row) => row.eid01 === eid01) || null,
    listRegistered: async () => {
      calls.listRegistered += 1;
      return registered;
    },
    registerLecture: async (sessionToken, payload) => {
      calls.register.push(payload);
      return { ok: true, message: '報名成功' };
    },
    cancelLecture: async (sessionToken, code) => {
      calls.cancel.push(code);
      return typeof cancelResult === 'function' ? cancelResult(code) : cancelResult;
    },
    verifyIdentity: async () => ({
      chi_name: '王小明',
      dept_name_s: '資工系',
      email: 'test@asia.edu.tw'
    }),
    ...apiOverrides
  };

  const engine = new Engine({ api, targets, settings });
  if (token) {
    engine.setSession({
      token,
      emp_id: '11000001',
      emp_nm: '王小明',
      emp_rl: 'Student',
      idLast4: '5678'
    });
  }
  engine.applyRows(lectures);

  const storage = createMemoryStorage(history ? { history } : {});
  const context = createMcpContext({ api, storage, engine });

  return { engine, api, storage, calls, context, lectures };
}

/** 呼叫工具並回傳 JSON-RPC 回應。 */
function callTool(context, name, args = {}, id = 'tool-call') {
  return handleJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args }
    },
    context
  );
}

/** 解析成功的工具結果；若為 JSON-RPC 錯誤則直接讓測試失敗。 */
function toolPayload(response) {
  assert.equal(response.error, undefined, `不應為 JSON-RPC 錯誤：${JSON.stringify(response.error)}`);
  assert.ok(response.result, '回應必須包含 result');
  assert.equal(response.result.isError, undefined, '工具不應回報 isError');
  return JSON.parse(response.result.content[0].text);
}

/** 取出工具執行失敗（isError: true）的文字，並斷言不是 ok: true。 */
function toolErrorText(response) {
  assert.equal(response.error, undefined, `不應為 JSON-RPC 錯誤：${JSON.stringify(response.error)}`);
  assert.ok(response.result, '工具失敗仍須以 result 包裝');
  assert.equal(response.result.isError, true);
  const text = response.result.content[0].text;
  assert.equal(text.includes('"ok": true'), false, '失敗結果不得夾帶成功旗標');
  return text;
}

/** 等待子行程結束，逾時則強制終止，避免測試掛起。 */
function waitForExit(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('stdio 子行程逾時未結束'));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe('MCP 2026-07-28 協定與工具 schema', () => {
  test('initialize 支援版本協商、能力宣告與無狀態中繼資料', async () => {
    const { context } = buildHarness();

    const latest = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      context
    );
    assert.equal(latest.id, 1);
    assert.equal(latest.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(latest.result.protocolVersion, '2026-07-28');
    assert.deepEqual(latest.result.capabilities.tasks, { list: true, get: true, cancel: true });
    assert.equal(latest.result.capabilities.tools.listChanged, false);
    assert.deepEqual(latest.result.serverInfo, MCP_SERVER_INFO);
    assert.equal(latest.result._meta.stateless, true);
    assert.equal(latest.result._meta.specDate, '2026-07-28');

    const older = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      context
    );
    assert.equal(older.result.protocolVersion, '2024-11-05');

    const unknown = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
      context
    );
    assert.equal(unknown.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.includes('2024-11-05'));
  });

  test('tools/list 回傳完整八項工具 schema 與快取中繼資料', async () => {
    const { context } = buildHarness();
    const response = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 'schema', method: 'tools/list' },
      context
    );

    assert.equal(response.id, 'schema');
    assert.equal(response.result.tools.length, 8);
    assert.deepEqual(
      response.result.tools.map((tool) => tool.name),
      TOOL_NAMES
    );
    assert.equal(response.result._meta.protocolVersion, '2026-07-28');
    assert.equal(response.result._meta.ttlMs, 60000);
    assert.equal(response.result._meta.cacheScope, 'global');

    const seen = new Set();
    for (const tool of response.result.tools) {
      assert.equal(typeof tool.name, 'string');
      assert.match(tool.name, /^asia_[a-z_]+$/);
      assert.equal(seen.has(tool.name), false, `工具名稱重複：${tool.name}`);
      seen.add(tool.name);

      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 20, `${tool.name} 缺少可用說明`);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(typeof tool.inputSchema.properties, 'object');
      assert.equal(Array.isArray(tool.inputSchema.properties), false);

      for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
        assert.ok(['string', 'boolean', 'integer'].includes(property.type), `${tool.name}.${key} 型別異常`);
        assert.equal(typeof property.description, 'string');
        assert.ok(property.description.length > 0);
      }
      for (const required of tool.inputSchema.required || []) {
        assert.ok(required in tool.inputSchema.properties, `${tool.name} 必要參數 ${required} 未宣告`);
      }
    }

    // 列舉值必須與執行期驗證共用同一份來源。
    const listProperties = response.result.tools.find((tool) => tool.name === 'asia_list_lectures')
      .inputSchema.properties;
    assert.deepEqual(listProperties.literacy.enum, ['健康力', '關懷力', '創新力', '卓越力', '一般']);
    assert.deepEqual(listProperties.status.enum, ['Y', 'F', 'N1', 'N2', 'C', 'D']);

    const registerProperties = response.result.tools.find(
      (tool) => tool.name === 'asia_register_lecture'
    ).inputSchema.properties;
    assert.deepEqual(registerProperties.bfree.enum, ['Y', 'N']);

    const targetProperties = response.result.tools.find(
      (tool) => tool.name === 'asia_manage_targets'
    ).inputSchema.properties;
    assert.deepEqual(targetProperties.action.enum, ['add', 'remove', 'clear_finished', 'list']);

    // MCP_TOOLS 常數本身也必須維持相同順序與數量。
    assert.equal(MCP_TOOLS.length, 8);
  });

  test('JSON-RPC 通知只執行副作用且永不回傳內容', async () => {
    const harness = buildHarness({ targets: [] });
    const { context, engine } = harness;

    assert.equal(
      await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, context),
      null
    );
    assert.equal(await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'ping' }, context), null);
    // 通知即使參數錯誤也不得回傳 -32602。
    assert.equal(
      await handleJsonRpcMessage(
        { jsonrpc: '2.0', method: 'tools/call', params: { name: 'asia_not_exist' } },
        context
      ),
      null
    );

    // tools/call 通知必須真的執行工具，只是不回傳結果。
    const before = engine.targets.length;
    const notification = await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'asia_manage_targets', arguments: { action: 'add', eid01: 'L02' } }
      },
      context
    );
    assert.equal(notification, null);
    assert.equal(engine.targets.length, before + 1);

    // id 明確為 null 仍屬於請求，必須回傳對應結果。
    const nullId = await handleJsonRpcMessage({ jsonrpc: '2.0', id: null, method: 'ping' }, context);
    assert.notEqual(nullId, null);
    assert.equal(nullId.result.status, 'ok');
  });

  test('非法 JSON-RPC 請求、未知工具與非法參數的錯誤碼分類', async () => {
    const harness = buildHarness();
    const { context } = harness;

    const invalid = await handleJsonRpcMessage('not-an-object', context);
    assert.equal(invalid.error.code, -32600);

    const unknownMethod = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 1, method: 'unknown_method' },
      context
    );
    assert.equal(unknownMethod.error.code, -32601);

    const missingToolName = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { arguments: {} } },
      context
    );
    assert.equal(missingToolName.error.code, -32602);
    assert.match(missingToolName.error.message, /工具名稱/);

    const unknownTool = await callTool(context, 'asia_not_exist', {}, 3);
    assert.equal(unknownTool.error.code, -32602);
    assert.match(unknownTool.error.message, /未知的工具名稱/);
    assert.deepEqual(unknownTool.error.data.knownTools, TOOL_NAMES);

    const invalidArguments = [
      ['asia_list_lectures', { limit: 'abc' }, /limit 必須是整數/],
      ['asia_list_lectures', { literacy: '戰鬥力' }, /literacy/],
      ['asia_list_lectures', { status: 'Z' }, /status/],
      ['asia_get_lecture', {}, /eid01/],
      ['asia_register_lecture', { eid01: 'L02', bfree: 'X' }, /bfree/],
      ['asia_manage_targets', { action: 'boom' }, /action/],
      ['asia_manage_targets', { action: 'add' }, /eid01/],
      ['asia_get_engine_status', { logLimit: 'abc' }, /logLimit 必須是整數/]
    ];

    for (const [name, args, pattern] of invalidArguments) {
      const response = await callTool(context, name, args, `invalid-${name}`);
      assert.equal(response.error?.code, -32602, `${name} 應回傳 -32602`);
      assert.match(response.error.message, pattern);
    }
  });

  test('Mcp-Method 與 Mcp-Name 標頭路由、大小寫不敏感且 params.name 優先', async () => {
    const { context } = buildHarness();

    const viaMethodHeader = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 'h1' },
      { ...context, headers: { 'MCP-METHOD': 'tools/list' } }
    );
    assert.equal(viaMethodHeader.id, 'h1');
    assert.equal(viaMethodHeader.result.tools.length, 8);

    const viaNameHeader = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 'h2', params: { arguments: { eid01: 'L01' } } },
      { ...context, headers: { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'asia_get_lecture' } }
    );
    assert.equal(toolPayload(viaNameHeader).eid01, 'L01');

    const precedence = await handleJsonRpcMessage(
      {
        jsonrpc: '2.0',
        id: 'h3',
        params: { name: 'asia_list_lectures', arguments: { keyword: '人工智慧' } }
      },
      { ...context, headers: { 'mcp-method': 'tools/call', 'mcp-name': 'asia_get_lecture' } }
    );
    const payload = toolPayload(precedence);
    assert.equal(payload.totalMatches, 1);
    assert.equal(payload.lectures[0].eid01, 'L01');

    const lowerCaseHeaders = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 'h4' },
      { ...context, headers: { 'mcp-method': 'tools/list' } }
    );
    assert.equal(lowerCaseHeaders.result.tools.length, 8);
  });
});

describe('MCP 八項工具行為', () => {
  test('asia_list_lectures 支援關鍵字、素養、狀態與 limit 邊界', async () => {
    const harness = buildHarness();
    const { context } = harness;

    const byKeyword = toolPayload(await callTool(context, 'asia_list_lectures', { keyword: '人工智慧' }));
    assert.equal(byKeyword.totalMatches, 1);
    assert.equal(byKeyword.lectures[0].eid01, 'L01');
    assert.deepEqual(byKeyword.lectures[0].literacies, ['健康力', '創新力']);
    assert.equal(byKeyword.lectures[0].statusText, '可報名');
    assert.equal(byKeyword.lectures[0].registered, true);

    const byLiteracy = toolPayload(
      await callTool(context, 'asia_list_lectures', { literacy: '關懷力' })
    );
    assert.equal(byLiteracy.totalMatches, 1);
    assert.equal(byLiteracy.lectures[0].eid01, 'L02');

    const general = toolPayload(await callTool(context, 'asia_list_lectures', { literacy: '一般' }));
    assert.equal(general.totalMatches, 1);
    assert.equal(general.lectures[0].eid01, 'L04');
    assert.deepEqual(general.lectures[0].literacies, []);

    const available = toolPayload(await callTool(context, 'asia_list_lectures', { status: 'Y' }));
    assert.equal(available.totalMatches, 2);
    assert.deepEqual(
      available.lectures.map((lecture) => lecture.eid01),
      ['L01', 'L03']
    );

    const minLimit = toolPayload(await callTool(context, 'asia_list_lectures', { limit: 0 }));
    assert.equal(minLimit.returned, 1);

    const maxLimit = toolPayload(await callTool(context, 'asia_list_lectures', { limit: 9999 }));
    assert.equal(maxLimit.returned, 4);

    // 預設使用引擎快取，refresh=true 才向校方重取。
    const beforeRefresh = harness.calls.listLectures;
    await callTool(context, 'asia_list_lectures', {});
    assert.equal(harness.calls.listLectures, beforeRefresh);

    await callTool(context, 'asia_list_lectures', { refresh: true });
    assert.equal(harness.calls.listLectures, beforeRefresh + 1);
  });

  test('asia_get_lecture 回傳單場明細，查無資料屬工具執行錯誤', async () => {
    const { context } = buildHarness();

    const detail = toolPayload(await callTool(context, 'asia_get_lecture', { eid01: 'L01' }));
    assert.equal(detail.eid01, 'L01');
    assert.equal(detail.rescnm, '人工智慧倫理與實踐');
    assert.equal(detail.statusText, '可報名');
    assert.deepEqual(detail.literacies, ['健康力', '創新力']);

    const notFound = await callTool(context, 'asia_get_lecture', { eid01: 'NOT_EXIST' });
    assert.match(toolErrorText(notFound), /找不到代號為 NOT_EXIST 的講座/);
  });

  test('asia_check_graduation 以獨立事實計算四力與總場次門檻', async () => {
    const { context } = buildHarness();
    const progress = toolPayload(await callTool(context, 'asia_check_graduation'));

    // 歷史 health=1、excellence=1、total=3；已報名 L01（健康力+創新力）、L03（卓越力）。
    assert.equal(progress.progress.total.current, 5);
    assert.equal(progress.progress.total.threshold, 8);
    assert.equal(progress.progress.health.current, 2);
    assert.equal(progress.progress.care.current, 0);
    assert.equal(progress.progress.innovation.current, 1);
    assert.equal(progress.progress.excellence.current, 2);
    assert.equal(progress.totalNeed, 3);
    assert.equal(progress.isGraduationReady, false);
    assert.deepEqual(progress.deficiencies, [
      { literacy: '關懷力', need: 2 },
      { literacy: '創新力', need: 1 }
    ]);

    // 單場多素養僅累計 1 場總次數，不可因 L01 同時具備兩力而重複計算。
    assert.equal(progress.progress.total.current, 3 + 2);

    const ready = buildHarness({
      registered: [],
      history: { health: 2, care: 2, innovation: 2, excellence: 2, total: 8 }
    });
    const readyResult = toolPayload(await callTool(ready.context, 'asia_check_graduation'));
    assert.equal(readyResult.isGraduationReady, true);
    assert.deepEqual(readyResult.deficiencies, []);
    assert.equal(readyResult.totalNeed, 0);

    const anonymous = buildHarness({ token: null, registered: [] });
    const anonymousResult = toolPayload(await callTool(anonymous.context, 'asia_check_graduation'));
    assert.match(anonymousResult.warning, /尚未登入/);
  });

  test('asia_register_lecture 成功、逐次 bfree、缺少登入與未知講座', async () => {
    const harness = buildHarness({ targets: [] });
    const { context, engine, calls } = harness;
    engine.settings.bfree = 'N';

    const registered = toolPayload(
      await callTool(context, 'asia_register_lecture', { eid01: 'L02', bfree: 'Y' })
    );
    assert.equal(registered.ok, true);
    assert.equal(registered.eid01, 'L02');
    assert.equal(registered.message, '報名成功');
    assert.equal(engine.settings.bfree, 'N', '單次 bfree 不得覆寫引擎全域設定');
    assert.equal(calls.register[0].std_info.bfree, 'Y');
    assert.equal(calls.register[0].eid01, 'L02');

    const unknownLecture = await callTool(context, 'asia_register_lecture', { eid01: 'NOPE' });
    assert.match(toolErrorText(unknownLecture), /找不到該講座/);

    const anonymous = buildHarness({ token: null, targets: [] });
    const denied = await callTool(anonymous.context, 'asia_register_lecture', { eid01: 'L02' });
    assert.match(toolErrorText(denied), /請先於搶課助手登入帳號/);
    assert.equal(anonymous.calls.register.length, 0);

    const noEngine = createMcpContext({
      api: harness.api,
      storage: createMemoryStorage(),
      engine: undefined
    });
    const unavailable = await callTool(noEngine, 'asia_register_lecture', { eid01: 'L02' });
    assert.match(toolErrorText(unavailable), /本機引擎尚未就緒/);
  });

  test('asia_cancel_lecture 以校方加密代碼成功退選', async () => {
    const encrypted = 'IDabc+/123==';
    const harness = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }],
      registered: [
        {
          eid: encrypted,
          eid01: 'L01',
          reseid: 'RES01',
          rescnm: '人工智慧倫理與實踐'
        }
      ]
    });
    harness.engine.targets[0].status = 'registered';

    const result = toolPayload(await callTool(harness.context, 'asia_cancel_lecture', { eid01: 'L01' }));
    assert.equal(result.ok, true);
    assert.match(result.message, /已成功取消報名：人工智慧倫理與實踐/);

    // 傳給校方 DeleteData 的必須是加密流水代號，而非本機識別碼。
    assert.deepEqual(harness.calls.cancel, [encrypted]);
    assert.equal(harness.engine.targets[0].status, 'waiting');
    assert.equal(harness.engine.targets[0].note, '已退選');
    assert.ok(harness.engine.logs.some((entry) => entry.message.includes('已成功取消報名')));
  });

  test('asia_cancel_lecture 缺少加密代碼時 fail-closed 且不變更本機狀態', async () => {
    const harness = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }],
      registered: [
        {
          eid: 'RES01',
          eid01: 'L01',
          reseid: 'RES01',
          rescnm: '人工智慧倫理與實踐'
        }
      ]
    });
    const target = harness.engine.targets[0];
    const lecture = harness.engine.lectures.find((row) => row.eid01 === 'L01');
    target.status = 'registered';
    const beforeCount = lecture.cnt_10;

    const response = await callTool(harness.context, 'asia_cancel_lecture', { eid01: 'L01' });
    const text = toolErrorText(response);

    assert.match(text, /退選失敗/);
    assert.match(text, /加密代碼/);
    assert.equal(harness.calls.cancel.length, 0, '不得在無加密代碼時呼叫校方退選');
    assert.equal(target.status, 'registered', '不得本機標記為已退選');
    assert.equal(lecture.cnt_10, beforeCount, '不得變更本機報名計數');
    assert.equal(
      harness.engine.logs.some((entry) => entry.message.includes('已成功取消報名')),
      false,
      '不得記錄退選成功'
    );
  });

  test('asia_cancel_lecture 已選清單失敗與校方拒絕皆為 fail-closed', async () => {
    const listFailure = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }],
      registered: [],
      apiOverrides: {
        listRegistered: async () => {
          throw new Error('連線逾時');
        }
      }
    });
    const listResponse = await callTool(listFailure.context, 'asia_cancel_lecture', { eid01: 'L01' });
    assert.match(toolErrorText(listResponse), /無法連線已選清單（連線逾時）/);
    assert.equal(listFailure.calls.cancel.length, 0);

    const refusal = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }],
      registered: [
        {
          eid: 'IDreject123==',
          eid01: 'L01',
          reseid: 'RES01',
          rescnm: '人工智慧倫理與實踐'
        }
      ],
      cancelResult: { ok: false, message: '校方系統忙碌' }
    });
    refusal.engine.targets[0].status = 'registered';
    const refusalResponse = await callTool(refusal.context, 'asia_cancel_lecture', { eid01: 'L01' });
    const refusalText = toolErrorText(refusalResponse);
    assert.match(refusalText, /校方未確認退選成功/);
    assert.match(refusalText, /校方系統忙碌/);
    assert.equal(refusal.engine.targets[0].status, 'registered');
    assert.equal(refusal.engine.logs.some((entry) => entry.message.includes('已成功取消報名')), false);
  });

  test('asia_cancel_lecture 直接傳遞引擎 fail-closed 拒絕，絕不回報 ok: true', async () => {
    const harness = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }]
    });
    const rejection = new Error('退選失敗：校方清冊查無此講座之退選加密代碼');
    harness.engine.cancelTarget = async () => {
      throw rejection;
    };

    const response = await callTool(harness.context, 'asia_cancel_lecture', { eid01: 'L01' });
    const text = toolErrorText(response);

    assert.match(text, /退選失敗/);
    assert.match(text, /加密代碼/);
    assert.equal(harness.calls.cancel.length, 0, '引擎拒絕時不得觸及校方退選端點');
    assert.equal(harness.engine.targets[0].status, 'waiting', '拒絕時不得寫入本機狀態');
    assert.equal(harness.engine.targets[0].note, '', '拒絕時不得寫入已退選備註');
    assert.equal(
      harness.engine.logs.some((entry) => entry.message.includes('已成功取消報名')),
      false,
      '拒絕時不得記錄退選成功'
    );
  });

  test('授權檢查：需要登入的工具在匿名時拒絕，其餘六項唯讀工具仍可運作', async () => {
    const anonymous = buildHarness({
      token: null,
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }]
    });
    const { context, calls } = anonymous;

    // 需要登入的兩項工具必須在呼叫校方 API 前就拒絕，且不留任何副作用。
    for (const [name, args] of [
      ['asia_register_lecture', { eid01: 'L02' }],
      ['asia_cancel_lecture', { eid01: 'L01' }]
    ]) {
      const response = await callTool(context, name, args, `auth-${name}`);
      assert.match(toolErrorText(response), /請先於搶課助手登入帳號/);
    }
    assert.equal(calls.register.length, 0, '匿名時不得送出報名請求');
    assert.equal(calls.cancel.length, 0, '匿名時不得送出退選請求');

    // 其餘六項工具不要求登入，匿名呼叫不得落入 JSON-RPC 錯誤或 isError。
    const readOnlyCalls = [
      ['asia_list_lectures', {}],
      ['asia_get_lecture', { eid01: 'L01' }],
      ['asia_check_graduation', {}],
      ['asia_get_calendar', {}],
      ['asia_manage_targets', { action: 'list' }],
      ['asia_get_engine_status', {}]
    ];
    for (const [name, args] of readOnlyCalls) {
      const response = await callTool(context, name, args, `anon-${name}`);
      assert.equal(response.error, undefined, `${name} 不應回傳 JSON-RPC 錯誤`);
      assert.equal(response.result.isError, undefined, `${name} 匿名時仍應可用`);
    }

    const list = toolPayload(await callTool(context, 'asia_list_lectures', {}));
    assert.equal(list.totalMatches, 4, '匿名時仍可讀取引擎快取清冊');
  });

  test('asia_cancel_lecture 未登入或缺少引擎時拒絕執行', async () => {
    const anonymous = buildHarness({
      token: null,
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }]
    });
    const denied = await callTool(anonymous.context, 'asia_cancel_lecture', { eid01: 'L01' });
    assert.match(toolErrorText(denied), /請先於搶課助手登入帳號/);
    assert.equal(anonymous.calls.cancel.length, 0);

    const noEngine = createMcpContext({
      api: anonymous.api,
      storage: createMemoryStorage(),
      engine: undefined
    });
    const unavailable = await callTool(noEngine, 'asia_cancel_lecture', { eid01: 'L01' });
    assert.match(toolErrorText(unavailable), /本機引擎尚未就緒/);
  });

  test('asia_get_calendar 交叉檢驗衝堂，並在未登入時附上警告', async () => {
    const { context } = buildHarness();
    const calendar = toolPayload(await callTool(context, 'asia_get_calendar'));

    assert.equal(calendar.totalEvents, 2);
    assert.equal(calendar.conflictCount, 2);
    assert.deepEqual(
      calendar.events.map((event) => event.eid01),
      ['L01', 'L03']
    );
    assert.ok(calendar.events.every((event) => event.hasConflict === true));

    const anonymous = buildHarness({ token: null, registered: [] });
    const anonymousCalendar = toolPayload(await callTool(anonymous.context, 'asia_get_calendar'));
    assert.equal(anonymousCalendar.totalEvents, 2);
    assert.match(anonymousCalendar.warning, /尚未登入/);
  });

  test('asia_manage_targets 支援 list、add、remove、clear_finished', async () => {
    const harness = buildHarness({ targets: [], registered: [] });
    const { context, engine } = harness;

    const empty = toolPayload(await callTool(context, 'asia_manage_targets', { action: 'list' }));
    assert.deepEqual(empty.targets, []);

    const added = toolPayload(
      await callTool(context, 'asia_manage_targets', { action: 'add', eid01: 'L02' })
    );
    assert.equal(added.ok, true);
    assert.equal(added.addedCount, 1);
    assert.deepEqual(
      added.targets.map((target) => target.eid01),
      ['L02']
    );

    const duplicate = toolPayload(
      await callTool(context, 'asia_manage_targets', { action: 'add', eid01: 'L02' })
    );
    assert.equal(duplicate.addedCount, 0);

    const removed = toolPayload(
      await callTool(context, 'asia_manage_targets', { action: 'remove', eid01: 'L02' })
    );
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.targets, []);

    await callTool(context, 'asia_manage_targets', { action: 'add', eid01: 'L02' });
    engine.finish(engine.targets[0], 'registered', '測試完成');
    const cleared = toolPayload(
      await callTool(context, 'asia_manage_targets', { action: 'clear_finished' })
    );
    assert.deepEqual(cleared.targets, []);
    assert.equal(engine.stats.registrations, 1, '完成事件僅能累計一次');

    const unknownLecture = await callTool(context, 'asia_manage_targets', {
      action: 'add',
      eid01: 'NOPE'
    });
    assert.match(toolErrorText(unknownLecture), /找不到代號為 NOPE/);
  });

  test('asia_get_engine_status 回傳 session、狀態與受限日誌筆數', async () => {
    const { context, engine } = buildHarness();

    const status = toolPayload(
      await callTool(context, 'asia_get_engine_status', { logLimit: 1 })
    );
    assert.equal(status.session.emp_id, '11000001');
    assert.equal(status.session.loggedIn, true);
    assert.equal(status.state.running, false);
    assert.equal(status.recentLogs.length, 1);
    assert.ok(status.recentLogs[0].message);

    const anonymous = buildHarness({ token: null });
    const anonymousStatus = toolPayload(
      await callTool(anonymous.context, 'asia_get_engine_status', {})
    );
    assert.equal(anonymousStatus.session.loggedIn, false);
    assert.ok(anonymousStatus.recentLogs.length <= 20);

    const noEngine = createMcpContext({
      api: engine.api,
      storage: createMemoryStorage(),
      engine: undefined
    });
    const unavailable = await callTool(noEngine, 'asia_get_engine_status', {});
    assert.match(toolErrorText(unavailable), /搶課引擎尚未就緒/);
  });
});

describe('MCP 2026-07-28 Tasks 原語', () => {
  test('tasks/list 與 tasks/get 共用一致任務視圖', async () => {
    const harness = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }]
    });

    const listResponse = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 20, method: 'tasks/list' },
      harness.context
    );
    assert.equal(listResponse.result.tasks.length, 1);
    const task = listResponse.result.tasks[0];
    assert.equal(task.taskId, ENGINE_TASK_ID);
    assert.equal(task.status, 'idle');
    assert.equal(task.targetsCount, 1);
    assert.ok(Array.isArray(task.targets));
    assert.equal(typeof task.stats, 'object');
    assert.equal(task._meta.protocolVersion, '2026-07-28');

    const getResponse = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 21, method: 'tasks/get', params: { taskId: ENGINE_TASK_ID } },
      harness.context
    );
    assert.equal(getResponse.result.taskId, ENGINE_TASK_ID);
    assert.deepEqual(Object.keys(getResponse.result).sort(), Object.keys(task).sort());

    const missing = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 22, method: 'tasks/get', params: { taskId: 'no-such-task' } },
      harness.context
    );
    assert.equal(missing.error.code, -32001);
  });

  test('tasks/cancel 真正停止執行中的引擎，且任務視圖轉為 idle', async () => {
    const harness = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }]
    });
    const { engine, context } = harness;

    await engine.start();
    assert.equal(engine.running, true);
    assert.ok(engine.timer, '啟動後應有輪詢計時器');

    const cancelResponse = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 23, method: 'tasks/cancel', params: { taskId: ENGINE_TASK_ID } },
      context
    );
    assert.equal(cancelResponse.result.cancelled, true);
    assert.equal(cancelResponse.result.wasRunning, true);
    assert.equal(cancelResponse.result.status, 'cancelled');
    assert.equal(engine.running, false);
    assert.equal(engine.timer, null);
    assert.equal(engine.stats.startedAt, 0);

    const after = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 24, method: 'tasks/get', params: { taskId: ENGINE_TASK_ID } },
      context
    );
    assert.equal(after.result.status, 'idle');

    // 通知形式的 tasks/cancel 同樣必須真正停止引擎，但不回傳內容。
    await engine.start();
    assert.equal(engine.running, true);
    const notification = await handleJsonRpcMessage(
      { jsonrpc: '2.0', method: 'tasks/cancel', params: { taskId: ENGINE_TASK_ID } },
      context
    );
    assert.equal(notification, null);
    assert.equal(engine.running, false);
  });

  test('tasks/cancel 於引擎待命時回報 wasRunning=false 且不留下計時器', async () => {
    const harness = buildHarness({
      targets: [{ eid01: 'L01', reseid: 'RES01', rescnm: '人工智慧倫理與實踐' }]
    });
    assert.equal(harness.engine.running, false);

    const response = await handleJsonRpcMessage(
      { jsonrpc: '2.0', id: 25, method: 'tasks/cancel', params: { taskId: ENGINE_TASK_ID } },
      harness.context
    );
    assert.equal(response.result.cancelled, true);
    assert.equal(response.result.wasRunning, false);
    assert.equal(response.result.status, 'cancelled');
    assert.equal(harness.engine.running, false);
    assert.equal(harness.engine.timer, null);
    assert.equal(harness.engine.stats.startedAt, 0);
  });

  test('tasks 原語在缺少 taskId 或引擎時回傳正確錯誤碼', async () => {
    const { context, api } = buildHarness();

    for (const method of ['tasks/get', 'tasks/cancel']) {
      const missing = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 30, method, params: {} }, context);
      assert.equal(missing.error.code, -32602);
      assert.match(missing.error.message, /taskId/);
    }

    const noEngine = createMcpContext({ api, storage: createMemoryStorage(), engine: undefined });

    const list = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 31, method: 'tasks/list' }, noEngine);
    assert.deepEqual(list.result.tasks, []);

    for (const method of ['tasks/get', 'tasks/cancel']) {
      const response = await handleJsonRpcMessage(
        { jsonrpc: '2.0', id: 32, method, params: { taskId: ENGINE_TASK_ID } },
        noEngine
      );
      assert.equal(response.error.code, -32001);
      assert.match(response.error.message, /尚未就緒/);
    }
  });
});

describe('MCP stdio 傳輸與執行期組裝', () => {
  test('createStdioLineHandler 序列化請求、忽略空行並回報 -32700', async () => {
    const harness = buildHarness({ targets: [] });
    const output = [];
    const handleLine = createStdioLineHandler(harness.context, (text) => output.push(text));

    await Promise.all([
      handleLine('{"jsonrpc":"2.0","id":50,"method":"ping"}'),
      handleLine('   '),
      handleLine('{bad json'),
      handleLine('{"jsonrpc":"2.0","method":"ping"}'),
      handleLine('{"jsonrpc":"2.0","id":51,"method":"tools/list"}')
    ]);

    const messages = output.map((text) => JSON.parse(text.trim()));
    assert.equal(messages.length, 3, '空行與通知不得產生輸出');
    assert.equal(messages[0].id, 50);
    assert.equal(messages[0].result.status, 'ok');
    assert.equal(messages[1].id, null);
    assert.equal(messages[1].error.code, -32700);
    assert.equal(messages[2].id, 51);
    assert.equal(messages[2].result.tools.length, 8);

    // 工具通知仍須執行副作用，只是不寫出回應。
    const before = harness.engine.targets.length;
    await handleLine(
      '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"asia_manage_targets","arguments":{"action":"add","eid01":"L02"}}}'
    );
    assert.equal(output.length, 3);
    assert.equal(harness.engine.targets.length, before + 1);
  });

  test('createStdioLineHandler 將分派例外回報為 -32603，不誤標為解析錯誤', async () => {
    const output = [];
    const throwingContext = {
      get headers() {
        throw new Error('標頭讀取失敗');
      }
    };
    const handleLine = createStdioLineHandler(throwingContext, (text) => output.push(text));

    await handleLine('{"jsonrpc":"2.0","id":77,"method":"ping"}');

    const message = JSON.parse(output[0].trim());
    assert.equal(message.id, 77);
    assert.equal(message.error.code, -32603);
    assert.match(message.error.message, /標頭讀取失敗/);
  });

  test('createStdioLineHandler 以佇列序列化慢速請求，維持輸入順序', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const harness = buildHarness({
      apiOverrides: {
        listLectures: async () => {
          await gate;
          return buildLectures();
        }
      }
    });
    const output = [];
    const handleLine = createStdioLineHandler(harness.context, (text) => output.push(text));

    const slow = handleLine(
      '{"jsonrpc":"2.0","id":60,"method":"tools/call","params":{"name":"asia_list_lectures","arguments":{"refresh":true}}}'
    );
    const fast = handleLine('{"jsonrpc":"2.0","id":61,"method":"ping"}');

    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(output.length, 0, '前一個請求未完成時不得輸出後續結果');

    release();
    await Promise.all([slow, fast]);

    const messages = output.map((text) => JSON.parse(text.trim()));
    assert.deepEqual(
      messages.map((message) => message.id),
      [60, 61],
      '輸出順序必須與輸入順序一致'
    );
    assert.equal(JSON.parse(messages[0].result.content[0].text).totalMatches, 4);
    assert.equal(messages[1].result.status, 'ok');
  });

  test('createStdioContext 建立引擎並以 getToken 動態反映登入狀態', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-stdio-context-'));
    try {
      const storage = createStorage({ dataDir: dir });
      await storage.saveConfig({ account: { username: '', password: '', idLast4: '' } });
      const { api } = buildHarness();

      const stdioContext = await createStdioContext({ api, storage });
      assert.ok(stdioContext.engine);
      assert.equal(typeof stdioContext.getToken, 'function');
      assert.equal(typeof stdioContext.flushState, 'function');
      assert.equal(stdioContext.getToken(), null);

      stdioContext.engine.setSession({
        token: 'stdio-token',
        emp_id: '11000001',
        emp_nm: '王小明',
        emp_rl: 'Student',
        idLast4: '5678'
      });
      assert.equal(stdioContext.getToken(), 'stdio-token');

      const status = toolPayload(
        await callTool(stdioContext, 'asia_get_engine_status', { logLimit: 1 })
      );
      assert.equal(status.session.emp_id, '11000001');

      const registered = toolPayload(
        await callTool(stdioContext, 'asia_register_lecture', { eid01: 'L02' })
      );
      assert.equal(registered.ok, true);

      stdioContext.engine.setSession(null);
      assert.equal(stdioContext.getToken(), null);
      await stdioContext.flushState();
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('runStdioMcpServer 拒絕沒有引擎的情境', () => {
    assert.throws(() => runStdioMcpServer({}), /createStdioContext/);
    assert.throws(() => runStdioMcpServer(), /createStdioContext/);
  });

  test('runStdioMcpServer 透過真實 stdin/stdout 管線處理請求與 malformed JSON', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-stdio-stream-'));
    const fixturePath = path.join(dir, 'stdio-fixture.mjs');
    const mcpUrl = new URL('../src/mcp.mjs', import.meta.url).href;

    const fixture = [
      `import { runStdioMcpServer } from ${JSON.stringify(mcpUrl)};`,
      'const engine = {',
      '  running: false,',
      '  logs: [],',
      '  getState: () => ({ running: false, targets: [], stats: { requests: 0 } }),',
      '  targetsView: () => [],',
      '  sessionView: () => ({ loggedIn: false }),',
      '  stop() { this.running = false; }',
      '};',
      'runStdioMcpServer({ engine, getToken: () => null, api: {}, storage: {} });',
      ''
    ].join('\n');

    try {
      await writeFile(fixturePath, fixture, 'utf8');

      const child = spawn(process.execPath, [fixturePath], { stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });

      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      child.stdin.write('{bad json\n');
      child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
      child.stdin.end();

      const exitCode = await waitForExit(child);
      assert.equal(exitCode, 0);

      const messages = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(messages.length, 3);
      assert.equal(messages[0].id, 1);
      assert.equal(messages[0].result.status, 'ok');
      assert.equal(messages[1].id, null);
      assert.equal(messages[1].error.code, -32700);
      assert.equal(messages[2].id, 2);
      assert.equal(messages[2].result.tools.length, 8);

      assert.match(stderr, /MCP 伺服器已透過 stdio 啟動/);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe('MCP HTTP 端點便道', () => {
  test('GET/POST /api/mcp 支援標頭路由、通知與安全檢查', async () => {
    const harness = buildHarness({ registered: [] });
    const storage = createMemoryStorage();
    const scheduler = new Scheduler({ engine: harness.engine });
    const app = createApp({
      engine: harness.engine,
      scheduler,
      storage,
      config: { engine: {}, graduation: {}, account: {}, notify: {}, ai: {} },
      api: harness.api
    });

    const server = app.server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (body, headers = {}) =>
      fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body)
      });

    try {
      // 1) GET 探索清單與協定標頭
      const getResponse = await fetch(`${base}/api/mcp`, { headers: { Connection: 'close' } });
      assert.equal(getResponse.status, 200);
      assert.equal(getResponse.headers.get('mcp-protocol-version'), '2026-07-28');
      const discovery = await getResponse.json();
      assert.equal(discovery.result.tools.length, 8);

      // 2) POST tools/list 會回傳相同 id
      const listResponse = await post({ jsonrpc: '2.0', id: 100, method: 'tools/list' });
      assert.equal(listResponse.status, 200);
      assert.equal(listResponse.headers.get('mcp-protocol-version'), '2026-07-28');
      const listBody = await listResponse.json();
      assert.equal(listBody.id, 100);
      assert.equal(listBody.result.tools.length, 8);

      // 3) 以 Mcp-Method / Mcp-Name 標頭路由工具呼叫
      const headerRouted = await post(
        { jsonrpc: '2.0', id: 101, params: { arguments: { keyword: '人工智慧' } } },
        { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'asia_list_lectures' }
      );
      assert.equal(headerRouted.status, 200);
      const headerPayload = JSON.parse((await headerRouted.json()).result.content[0].text);
      assert.equal(headerPayload.totalMatches, 1);
      assert.equal(headerPayload.lectures[0].eid01, 'L01');

      // 4) 跨站 Origin 必須被拒絕，避免任意網頁代為報名或退選
      const blocked = await post(
        { jsonrpc: '2.0', id: 102, method: 'tools/list' },
        { Origin: 'http://evil.example' }
      );
      assert.equal(blocked.status, 403);

      // 5) 非 JSON Content-Type 必須被拒絕（阻擋 text/plain 簡單請求 CSRF）
      const wrongType = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', Connection: 'close' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'tools/list' })
      });
      assert.equal(wrongType.status, 415);

      // 6) JSON 解析錯誤與 stdio 一致回傳 -32700
      const malformed = await post('{bad json');
      assert.equal(malformed.status, 200);
      assert.equal(malformed.headers.get('mcp-protocol-version'), '2026-07-28');
      const malformedBody = await malformed.json();
      assert.equal(malformedBody.error.code, -32700);

      // 7) 通知不帶 id，伺服器不得回傳 JSON-RPC 內容；規格允許 202，目前實作為 204
      const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.ok([202, 204].includes(notification.status));
      assert.equal((await notification.text()).trim(), '');

      // 8) 同源 loopback Origin 應被允許
      const sameOrigin = await post(
        { jsonrpc: '2.0', id: 104, method: 'tools/list' },
        { Origin: base }
      );
      assert.equal(sameOrigin.status, 200);
      assert.equal((await sameOrigin.json()).result.tools.length, 8);
    } finally {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
