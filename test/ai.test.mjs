import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  isAiReady,
  aiSummary,
  planTargets,
  planAgent,
  parseJsonObject,
  sanitizeSchedule,
  parseScheduleText
} from '../src/ai.mjs';

/* ------------------------------------------------------------------ */
/* 測試用真實 HTTP loopback 伺服器                                      */
/* ------------------------------------------------------------------ */

/** 啟動只綁定 127.0.0.1 的臨時 HTTP 伺服器，執行完畢必定關閉。 */
async function withLoopback(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    return await run({ port, origin: `http://127.0.0.1:${port}` });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** 讀取完整請求內容。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 回傳 OpenAI 相容的 chat/completions 成功回應。 */
function sendChatCompletion(res, content) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
}

const AI_KEY = 'test-key';

/** 建立指向 loopback 的 AI 設定。 */
function aiConfig(origin, overrides = {}) {
  return {
    enabled: true,
    apiKey: AI_KEY,
    baseUrl: `${origin}/v1`,
    model: 'test-model',
    ...overrides
  };
}

const LECTURES = [
  {
    eid01: '101',
    reseid: '115101',
    rescnm: '健康大師講座',
    teachm: '王教授',
    locale: 'A101',
    rescsd: '2026/11/04',
    stime: '18:30',
    etime: '20:30',
    canapp: 'Y',
    chk4_flg: 'Y'
  },
  {
    eid01: '102',
    reseid: '115102',
    rescnm: 'AI 創新應用實務',
    teachm: '李教授',
    locale: 'B201',
    rescsd: '2026/11/05',
    stime: '14:00',
    etime: '16:00',
    canapp: 'Y',
    chk6: 'Y'
  },
  {
    eid01: '103',
    reseid: '115103',
    rescnm: '關懷社會與偏鄉教育',
    teachm: '陳教授',
    locale: 'C301',
    rescsd: '2026/11/06',
    stime: '10:00',
    etime: '12:00',
    canapp: 'N2',
    chk5: 'Y'
  }
];

describe('ai.mjs 智慧解析、遠端代理與本機規則測試', () => {
  describe('isAiReady 與 aiSummary', () => {
    it('必須同時啟用並具備金鑰才算就緒', () => {
      assert.equal(isAiReady(null), false);
      assert.equal(isAiReady({ enabled: true }), false);
      assert.equal(isAiReady({ enabled: false, apiKey: AI_KEY }), false);
      assert.equal(isAiReady({ enabled: true, apiKey: AI_KEY }), true);
    });

    it('摘要不得外洩金鑰', () => {
      const summary = aiSummary({ enabled: true, apiKey: 'top-secret', model: 'm', baseUrl: 'https://x' });
      assert.deepEqual(summary, {
        enabled: true,
        ready: true,
        model: 'm',
        baseUrl: 'https://x'
      });
      assert.equal('apiKey' in summary, false);
      assert.equal(JSON.stringify(summary).includes('top-secret'), false);
    });
  });

  describe('parseJsonObject JSON 提取', () => {
    it('應解析標準 JSON', () => {
      const obj = parseJsonObject('{"status":"ok","value":42}');
      assert.deepEqual(obj, { status: 'ok', value: 42 });
    });

    it('應自動自 Markdown 代碼塊中提取 JSON', () => {
      const md = '```json\n{"reply":"完成","count":3}\n```';
      const obj = parseJsonObject(md);
      assert.equal(obj.reply, '完成');
      assert.equal(obj.count, 3);
    });

    it('應自前後夾帶自然語言中擷取 JSON 括號內容', () => {
      const text = '這是說明：{"picks":[{"eid01":"101"}]} 謝謝使用。';
      const obj = parseJsonObject(text);
      assert.equal(obj.picks[0].eid01, '101');
    });

    it('非物件 JSON 應回傳空物件', () => {
      assert.deepEqual(parseJsonObject('"just text"'), {});
      assert.deepEqual(parseJsonObject('123'), {});
      assert.deepEqual(parseJsonObject('[1,2]'), {});
      assert.deepEqual(parseJsonObject('```json\n["a"]\n```'), {});
    });

    it('完全無法解析時應拋出 ApiError', () => {
      assert.throws(
        () => parseJsonObject('這不是 JSON'),
        (err) => err.name === 'ApiError' && /無法解析為 JSON/.test(err.message)
      );
      assert.throws(() => parseJsonObject(null), (err) => err.name === 'ApiError');
    });
  });

  describe('sanitizeSchedule 排程正規化', () => {
    it('mode=open 應保留並夾限 leadSec', () => {
      assert.equal(sanitizeSchedule({ mode: 'open', leadSec: 30 }).leadSec, 30);
      assert.equal(sanitizeSchedule({ mode: 'open', leadSec: 9999 }).leadSec, 600);
      assert.equal(sanitizeSchedule({ mode: 'open', leadSec: -5 }).leadSec, 0);
      assert.equal(sanitizeSchedule({ mode: 'open' }).leadSec, 15);
    });

    it('mode=at 應解析本地時間字串與時間戳', () => {
      const expected = new Date(2026, 11, 11, 20, 0).getTime();
      assert.equal(sanitizeSchedule({ mode: 'at', startAt: '2026-12-11 20:00' }).startAt, expected);
      assert.equal(sanitizeSchedule({ mode: 'at', startAt: String(expected) }).startAt, expected);
      assert.equal(sanitizeSchedule({ mode: 'at', startAt: Math.floor(expected / 1000) }), null);
      assert.equal(
        sanitizeSchedule({ mode: 'at', startAt: String(Math.floor(expected / 1000)) }).startAt,
        expected
      );
      assert.equal(sanitizeSchedule({ mode: 'at', startAt: expected }).startAt, expected);
    });

    it('mode=at 缺少開始時間應回傳 null，停止時間不晚於開始應歸零', () => {
      assert.equal(sanitizeSchedule({ mode: 'at', startAt: '' }), null);
      assert.equal(sanitizeSchedule({ mode: 'at', startAt: 'invalid' }), null);
      const out = sanitizeSchedule({ mode: 'at', startAt: '2026-12-11 20:00', stopAt: '2026-12-11 19:00' });
      assert.equal(out.stopAt, 0);
    });

    it('mode=window 應過濾無效星期與時間字串', () => {
      const res = sanitizeSchedule({
        mode: 'window',
        days: [0, 1, 99, 1],
        startTime: '10:00',
        stopTime: '12:00'
      });
      assert.equal(res.mode, 'window');
      assert.deepEqual(res.days, [0, 1]);
      assert.equal(res.startTime, '10:00');
    });

    it('mode=window 無效輸入應套用平日上午九點到下午六點', () => {
      const res = sanitizeSchedule({ mode: 'window', days: ['x'], startTime: '25:00', stopTime: 'abc' });
      assert.deepEqual(res.days, [1, 2, 3, 4, 5]);
      assert.equal(res.startTime, '09:00');
      assert.equal(res.stopTime, '18:00');
    });

    it('缺少 mode 或非物件應回傳 null', () => {
      assert.equal(sanitizeSchedule(null), null);
      assert.equal(sanitizeSchedule('open'), null);
      assert.equal(sanitizeSchedule({}), null);
      assert.equal(sanitizeSchedule({ mode: 'unknown' }), null);
    });
  });

  describe('parseScheduleText 本機規則中文自然語言解析', () => {
    const now = new Date(2026, 11, 10, 9, 0, 0).getTime(); // 2026-12-10（週四）09:00

    it('解析「開放前 20 秒」應轉換為 mode=open', () => {
      const res = parseScheduleText('我想在開放前 20 秒自動開搶');
      assert.ok(res);
      assert.equal(res.mode, 'open');
      assert.equal(res.leadSec, 20);
    });

    it('解析「開放瞬間」應轉換為提前 5 秒', () => {
      const res = parseScheduleText('開放瞬間自動搶');
      assert.equal(res.mode, 'open');
      assert.equal(res.leadSec, 5);
    });

    it('解析「每週三下午兩點到四點」應轉換為 mode=window', () => {
      const res = parseScheduleText('請在每週三下午2點到4點搶課');
      assert.ok(res);
      assert.equal(res.mode, 'window');
      assert.deepEqual(res.days, [3]);
      assert.equal(res.startTime, '14:00');
      assert.equal(res.stopTime, '16:00');
    });

    it('解析「每天」與中文數字時段', () => {
      const res = parseScheduleText('每天早上九點到十一點', now);
      assert.equal(res.mode, 'window');
      assert.deepEqual(res.days, [0, 1, 2, 3, 4, 5, 6]);
      assert.equal(res.startTime, '09:00');
      assert.equal(res.stopTime, '11:00');
    });

    it('解析「明天晚上八點到十點」應轉換為 mode=at 並使用本地時間', () => {
      const res = parseScheduleText('明天晚上八點到十點', now);
      assert.equal(res.mode, 'at');
      assert.equal(res.startAt, new Date(2026, 11, 11, 20, 0).getTime());
      assert.equal(res.stopAt, new Date(2026, 11, 11, 22, 0).getTime());
    });

    it('解析全形數字時間', () => {
      const res = parseScheduleText('明天晚上８點', now);
      assert.equal(res.mode, 'at');
      assert.equal(res.startAt, new Date(2026, 11, 11, 20, 0).getTime());
    });

    it('未指定日期但時間已過時應順延至隔日', () => {
      const lateNow = new Date(2026, 11, 10, 21, 0, 0).getTime();
      const res = parseScheduleText('晚上八點', lateNow);
      assert.equal(res.mode, 'at');
      assert.equal(res.startAt, new Date(2026, 11, 11, 20, 0).getTime());
    });

    it('跨午夜時段應將停止時間順延至隔日', () => {
      const res = parseScheduleText('明天晚上11點到凌晨1點', now);
      assert.equal(res.mode, 'at');
      assert.equal(res.startAt, new Date(2026, 11, 11, 23, 0).getTime());
      assert.equal(res.stopAt, new Date(2026, 11, 12, 1, 0).getTime());
    });

    it('沒有時間資訊時應回傳 null', () => {
      assert.equal(parseScheduleText('健康力講座', now), null);
    });
  });

  describe('planTargets 本機離線篩選與防幻覺', () => {
    it('本機規則應過濾掉已截止(N2)場次，並精準匹配關鍵字', async () => {
      const plan = await planTargets({ enabled: false }, LECTURES, '我要健康力講座 1 場');
      assert.equal(plan.ok, true);
      assert.equal(plan.source, 'heuristic');
      assert.equal(plan.picks.length, 1);
      assert.equal(plan.picks[0].eid01, '101');
    });

    it('即便要求關懷力，若場次已截止(N2)亦不應挑選', async () => {
      const plan = await planTargets({ enabled: false }, LECTURES, '幫我選偏鄉教育');
      assert.equal(plan.picks.length, 0);
    });

    it('chk4_flg 等旗標欄位應被本機規則正確辨識', async () => {
      const plan = await planTargets({ enabled: false }, LECTURES, '健康力');
      assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
    });

    it('描述太模糊時應要求補充條件', async () => {
      const plan = await planTargets({ enabled: false }, LECTURES, '幫我挑');
      assert.equal(plan.ok, true);
      assert.deepEqual(plan.picks, []);
      assert.match(plan.reply, /描述太模糊/);
    });
  });

  describe('planTargets 遠端代理（真實 HTTP loopback）', () => {
    it('應送出正確請求、過濾幻覺並回傳 AI 結果', async () => {
      let seenPath = '';
      let seenAuth = '';
      let seenBody = null;

      await withLoopback(
        async (req, res) => {
          seenPath = req.url;
          seenAuth = req.headers.authorization;
          seenBody = JSON.parse(await readBody(req));
          sendChatCompletion(
            res,
            JSON.stringify({
              reply: '已經挑好最適合的場次。',
              picks: [
                { eid01: '101', reason: '健康力相符' },
                { eid01: '999', reason: '模型幻覺，清單中不存在' }
              ]
            })
          );
        },
        async ({ origin }) => {
          const plan = await planTargets(aiConfig(origin, { maxTargets: 5 }), LECTURES, '健康力');
          assert.equal(plan.ok, true);
          assert.equal(plan.source, 'ai');
          assert.equal(plan.reply, '已經挑好最適合的場次。');
          assert.deepEqual(plan.picks, [{ eid01: '101', reason: '健康力相符' }]);
        }
      );

      assert.equal(seenPath, '/v1/chat/completions');
      assert.equal(seenAuth, `Bearer ${AI_KEY}`);
      assert.equal(seenBody.model, 'test-model');
      assert.equal(seenBody.temperature, 0.2);
      assert.deepEqual(seenBody.response_format, { type: 'json_object' });
      assert.deepEqual(seenBody.messages.map((msg) => msg.role), ['system', 'user']);

      const catalog = JSON.parse(seenBody.messages[1].content).lectures;
      assert.equal(catalog[0].basicLiteracy, '健康力');
      assert.equal(catalog[1].basicLiteracy, '創新力');
      assert.equal(catalog[2].basicLiteracy, '關懷力');
    });

    it('應遵守 maxTargets 上限', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          sendChatCompletion(
            res,
            JSON.stringify({
              reply: '挑選完成',
              picks: [
                { eid01: '101', reason: 'a' },
                { eid01: '102', reason: 'b' }
              ]
            })
          );
        },
        async ({ origin }) => {
          const plan = await planTargets(aiConfig(origin, { maxTargets: 1 }), LECTURES, '健康力或創新力');
          assert.equal(plan.picks.length, 1);
          assert.equal(plan.picks[0].eid01, '101');
        }
      );
    });

    it('Base URL 正規化：根路徑、/v1、已含 /chat/completions 與結尾斜線', async () => {
      const seen = [];
      await withLoopback(
        async (req, res) => {
          seen.push(req.url);
          await readBody(req);
          sendChatCompletion(res, JSON.stringify({ reply: 'ok', picks: [] }));
        },
        async ({ origin }) => {
          const paths = [
            [origin, '/chat/completions'],
            [`${origin}/v1`, '/v1/chat/completions'],
            [`${origin}/v1/`, '/v1/chat/completions'],
            [`${origin}/chat/completions`, '/chat/completions'],
            [`${origin}/chat/completions/`, '/chat/completions']
          ];
          for (const [baseUrl, expectedPath] of paths) {
            seen.length = 0;
            const plan = await planTargets(
              { enabled: true, apiKey: AI_KEY, baseUrl },
              LECTURES,
              '健康力'
            );
            assert.equal(plan.ok, true, `baseUrl=${baseUrl}`);
            assert.deepEqual(seen, [expectedPath], `baseUrl=${baseUrl}`);
          }
        }
      );
    });

    it('Base URL 無法解析時應回退本機規則', async () => {
      const plan = await planTargets(
        { enabled: true, apiKey: AI_KEY, baseUrl: 'http://[bad' },
        LECTURES,
        '健康力'
      );
      assert.equal(plan.ok, false);
      assert.equal(plan.source, 'heuristic');
      assert.match(plan.reply, /AI 服務網址無效/);
      assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
    });

    it('HTTP 500 時應改用本機規則並回報 ok:false', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: '模型配額不足' } }));
        },
        async ({ origin }) => {
          const plan = await planTargets(aiConfig(origin), LECTURES, '健康力');
          assert.equal(plan.ok, false);
          assert.equal(plan.source, 'heuristic');
          assert.match(plan.reply, /AI 暫時無法使用（AI 服務回應 500：模型配額不足）/);
          assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
        }
      );
    });

    it('回應不是合法 JSON 時應回退本機規則', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('這不是 JSON');
        },
        async ({ origin }) => {
          const plan = await planTargets(aiConfig(origin), LECTURES, '健康力');
          assert.equal(plan.ok, false);
          assert.match(plan.reply, /回應不是合法 JSON/);
        }
      );
    });

    it('缺少 choices 內容時應回退本機規則', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [] }));
        },
        async ({ origin }) => {
          const plan = await planTargets(aiConfig(origin), LECTURES, '健康力');
          assert.equal(plan.ok, false);
          assert.match(plan.reply, /沒有回傳內容/);
        }
      );
    });

    it('模型回覆無法解析為 JSON 時應回退本機規則', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          sendChatCompletion(res, '我會幫你挑選，但這不是 JSON。');
        },
        async ({ origin }) => {
          const plan = await planTargets(aiConfig(origin), LECTURES, '健康力');
          assert.equal(plan.ok, false);
          assert.match(plan.reply, /無法解析為 JSON/);
        }
      );
    });

    it('逾時應中止請求並回退本機規則', async () => {
      await withLoopback(
        () => {
          /* 刻意不回覆，讓客戶端逾時 */
        },
        async ({ origin }) => {
          const startedAt = Date.now();
          const plan = await planTargets(aiConfig(origin, { timeoutMs: 60 }), LECTURES, '健康力');
          const elapsed = Date.now() - startedAt;
          assert.equal(plan.ok, false);
          assert.equal(plan.source, 'heuristic');
          assert.match(plan.reply, /連線 AI 服務失敗/);
          assert.ok(elapsed < 5_000, `逾時未生效，耗時 ${elapsed}ms`);
        }
      );
    });

    it('未啟用 AI 時不得發出任何 HTTP 請求', async () => {
      let requests = 0;
      await withLoopback(
        async (req, res) => {
          requests += 1;
          await readBody(req);
          sendChatCompletion(res, JSON.stringify({ reply: '不應被呼叫', picks: [] }));
        },
        async ({ origin }) => {
          const plan = await planTargets(
            { enabled: false, apiKey: AI_KEY, baseUrl: origin },
            LECTURES,
            '健康力'
          );
          assert.equal(plan.source, 'heuristic');
        }
      );
      assert.equal(requests, 0);
    });
  });

  describe('planAgent 代理規劃（真實 HTTP loopback）', () => {
    const now = new Date(2026, 11, 10, 9, 0, 0).getTime(); // 2026-12-10（週四）09:00

    it('應回傳經驗證的 picks 與正規化排程', async () => {
      let seenBody = null;
      await withLoopback(
        async (req, res) => {
          seenBody = JSON.parse(await readBody(req));
          sendChatCompletion(
            res,
            JSON.stringify({
              reply: '已安排明晚開搶。',
              picks: [
                { eid01: '101', reason: '健康力' },
                { eid01: '888', reason: '幻覺場次' }
              ],
              schedule: {
                mode: 'at',
                label: '明晚開搶',
                startAt: '2026-12-11 20:00',
                stopAt: ''
              }
            })
          );
        },
        async ({ origin }) => {
          const plan = await planAgent(aiConfig(origin), LECTURES, '明晚八點搶健康力', now);
          assert.equal(plan.ok, true);
          assert.equal(plan.source, 'ai');
          assert.equal(plan.reply, '已安排明晚開搶。');
          assert.deepEqual(plan.picks, [{ eid01: '101', reason: '健康力' }]);
          assert.deepEqual(plan.schedule, {
            mode: 'at',
            label: '明晚開搶',
            startAt: new Date(2026, 11, 11, 20, 0).getTime(),
            stopAt: 0
          });
        }
      );

      assert.equal(seenBody.messages[1].content.length > 0, true);
      const userPayload = JSON.parse(seenBody.messages[1].content);
      assert.equal(userPayload.request, '明晚八點搶健康力');
      assert.equal(userPayload.now.epochMs, now);
      assert.equal(userPayload.now.local, '2026-12-10 09:00');
      assert.equal(userPayload.lectures[0].basicLiteracy, '健康力');
    });

    it('模型排程不合法時應忽略排程但保留合法 picks', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          sendChatCompletion(
            res,
            JSON.stringify({
              reply: '只挑課',
              picks: [{ eid01: '102', reason: '創新力' }],
              schedule: { mode: 'at', startAt: '不是時間' }
            })
          );
        },
        async ({ origin }) => {
          const plan = await planAgent(aiConfig(origin), LECTURES, '創新力', now);
          assert.equal(plan.ok, true);
          assert.equal(plan.schedule, null);
          assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['102']);
        }
      );
    });

    it('遠端失敗時應回退本機規則並標記 ok:false', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('service unavailable');
        },
        async ({ origin }) => {
          const plan = await planAgent(aiConfig(origin, { timeoutMs: 500 }), LECTURES, '健康力', now);
          assert.equal(plan.ok, false);
          assert.equal(plan.source, 'heuristic');
          assert.match(plan.reply, /已改用本機規則/);
        }
      );
    });

    it('遠端 HTTP 500 應帶出模型錯誤訊息並回退本機規則', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: '代理配額不足' } }));
        },
        async ({ origin }) => {
          const plan = await planAgent(aiConfig(origin), LECTURES, '健康力', now);
          assert.equal(plan.ok, false);
          assert.match(plan.reply, /AI 服務回應 500：代理配額不足/);
          assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
        }
      );
    });

    it('遠端回覆不是合法 JSON 時應回退本機規則', async () => {
      await withLoopback(
        async (req, res) => {
          await readBody(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '這不是 JSON' } }] }));
        },
        async ({ origin }) => {
          const plan = await planAgent(aiConfig(origin), LECTURES, '健康力', now);
          assert.equal(plan.ok, false);
          assert.match(plan.reply, /無法解析為 JSON/);
        }
      );
    });

    it('遠端逾時應中止請求並回退本機規則', async () => {
      await withLoopback(
        () => {
          /* 刻意不回覆，讓客戶端逾時 */
        },
        async ({ origin }) => {
          const startedAt = Date.now();
          const plan = await planAgent(aiConfig(origin, { timeoutMs: 60 }), LECTURES, '健康力', now);
          const elapsed = Date.now() - startedAt;
          assert.equal(plan.ok, false);
          assert.equal(plan.source, 'heuristic');
          assert.match(plan.reply, /連線 AI 服務失敗/);
          assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
          assert.ok(elapsed < 5_000, `逾時未生效，耗時 ${elapsed}ms`);
        }
      );
    });

    it('無 AI 時應以本機規則產生 picks 與排程', async () => {
      const plan = await planAgent({ enabled: false }, LECTURES, '明天晚上八點，健康力', now);
      assert.equal(plan.ok, true);
      assert.equal(plan.source, 'heuristic');
      assert.equal(plan.schedule.mode, 'at');
      assert.equal(plan.schedule.startAt, new Date(2026, 11, 11, 20, 0).getTime());
      assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
      assert.match(plan.reply, /排程：/);
      assert.match(plan.reply, /目標：/);
    });

    it('無時間資訊時排程應為 null', async () => {
      const plan = await planAgent({ enabled: false }, LECTURES, '健康力', now);
      assert.equal(plan.schedule, null);
      assert.deepEqual(plan.picks.map((pick) => pick.eid01), ['101']);
    });
  });
});
