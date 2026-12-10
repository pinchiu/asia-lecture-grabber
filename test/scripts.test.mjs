import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS_DIR = path.join(ROOT, 'scripts');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SKILL_DIR = path.join(ROOT, 'skills', 'asia-lecture-assistant');

/**
 * 讀取檔案文字內容。
 * @param {string} target 絕對路徑
 * @returns {Promise<string>}
 */
function readText(target) {
  return readFile(target, 'utf8');
}

/**
 * 確認檔案存在且可讀。
 * @param {string} target 絕對路徑
 * @returns {Promise<void>}
 */
function assertReadable(target) {
  return access(target, fsConstants.R_OK);
}

/**
 * 剖析 SKILL.md 的 YAML frontmatter 區塊。
 * @param {string} source 完整檔案內容
 * @returns {string} frontmatter 本體（不含前後 --- 分隔線）
 */
function parseFrontmatter(source) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  assert.ok(match, 'SKILL.md 必須以 YAML frontmatter 開頭');
  return match[1];
}

/**
 * 取出 frontmatter 中指定鍵值的條列清單。
 * @param {string} frontmatter frontmatter 本體
 * @param {string} key 鍵名，例如 tools 或 tasks
 * @returns {string[]} 條列值
 */
function extractList(frontmatter, key) {
  const lines = frontmatter.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `${key}:`);
  if (start < 0) return [];

  const values = [];
  let indent = null;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const match = /^(\s*)-\s+(\S+)\s*$/.exec(line);
    if (!match) {
      if (line.trim() === '') continue;
      break;
    }
    if (indent === null) indent = match[1].length;
    if (match[1].length < indent) break;
    values.push(match[2]);
  }
  return values;
}

/**
 * 取出 frontmatter 中指定鍵值的純量字串。
 * @param {string} frontmatter frontmatter 本體
 * @param {string} key 鍵名
 * @returns {string | null}
 */
function extractScalar(frontmatter, key) {
  const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(frontmatter);
  return match ? match[1].trim() : null;
}

/**
 * 讀取 PNG 檔頭並回傳實際寬高。
 * @param {string} target PNG 絕對路徑
 * @returns {Promise<{ width: number, height: number }>}
 */
async function readPngSize(target) {
  const buffer = await readFile(target);
  assert.ok(buffer.length >= 24, `${target} 不是有效的 PNG 檔`);
  assert.deepEqual(
    [...buffer.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `${target} 缺少 PNG 檔頭簽章`
  );
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

describe('scripts 目錄與 package.json 指令接線', () => {
  test('scripts 目錄下所有 .mjs 皆通過 node --check', async () => {
    const files = (await readdir(SCRIPTS_DIR)).filter((name) => name.endsWith('.mjs')).sort();
    assert.ok(files.length > 0, 'scripts 目錄必須至少有一個 .mjs');

    for (const file of files) {
      const result = spawnSync(process.execPath, ['--check', path.join(SCRIPTS_DIR, file)], { encoding: 'utf8' });
      assert.equal(result.status, 0, `${file} 語法檢查失敗：${result.stderr}`);
    }
  });

  test('package.json 內所有 node 指令目標檔案皆存在', async () => {
    const manifest = JSON.parse(await readText(path.join(ROOT, 'package.json')));
    const targets = [];

    for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
      const match = /^node\s+(\S+\.(?:mjs|js))/.exec(command);
      if (!match) continue;
      targets.push({ name, target: path.resolve(ROOT, match[1]) });
    }

    assert.ok(targets.length >= 5, 'package.json 應有多個 node 指令');
    for (const { name, target } of targets) {
      await assertReadable(target);
      assert.ok(target.startsWith(ROOT), `${name} 指令目標必須位於專案內`);
    }
  });
});

describe('scripts/desktop-launcher.mjs 桌面啟動器', () => {
  test('以目前 Node 執行檔啟動 src/server.mjs', async () => {
    const source = await readText(path.join(SCRIPTS_DIR, 'desktop-launcher.mjs'));

    assert.match(source, /spawn\(process\.execPath,\s*\['src\/server\.mjs'\]/, '必須以 process.execPath 啟動伺服器');
    assert.match(source, /process\.env\.PORT \|\| 5199/, '必須支援 PORT 覆寫且預設 5199');
  });

  test('具備跨平台瀏覽器喚起分支', async () => {
    const source = await readText(path.join(SCRIPTS_DIR, 'desktop-launcher.mjs'));

    assert.match(source, /process\.platform === 'win32'/);
    assert.match(source, /process\.platform === 'darwin'/);
    assert.match(source, /xdg-open/);
    assert.match(source, /chrome --app=/);
  });

  test('註冊中斷訊號並清理子程序，避免遺留孤兒伺服器', async () => {
    const source = await readText(path.join(SCRIPTS_DIR, 'desktop-launcher.mjs'));

    for (const signal of ['SIGINT', 'SIGTERM', 'exit']) {
      assert.match(source, new RegExp(`process\\.on\\('${signal}'`), `必須監聽 ${signal}`);
    }
    assert.match(source, /serverProcess\.kill\('SIGTERM'\)/);
    assert.match(source, /serverProcess\.on\('error'/);
  });

  test('為副作用進入點，不應匯出任何符號', async () => {
    const source = await readText(path.join(SCRIPTS_DIR, 'desktop-launcher.mjs'));

    assert.doesNotMatch(source, /^export\s/m, '桌面啟動器僅作為 CLI 進入點使用');
    assert.doesNotMatch(source, /^import\s+\w+\s+from\s+'\.\.\/src\//m, '桌面啟動器不得直接匯入伺服器模組');
  });
});

describe('public/manifest.webmanifest PWA 圖示一致性', () => {
  test('manifest 具備合法 JSON 與必要中繼資料', async () => {
    const manifest = JSON.parse(await readText(path.join(PUBLIC_DIR, 'manifest.webmanifest')));

    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.lang, 'zh-TW');
    assert.ok(manifest.name.length > 0, 'name 不得為空');
    assert.ok(manifest.short_name.length > 0, 'short_name 不得為空');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3, '至少需要三個圖示');
  });

  test('manifest 宣告的圖示檔案全部存在且不逃逸 public 目錄', async () => {
    const manifest = JSON.parse(await readText(path.join(PUBLIC_DIR, 'manifest.webmanifest')));

    for (const icon of manifest.icons) {
      assert.ok(icon.src.startsWith('/'), `圖示 ${icon.src} 必須使用站台絕對路徑`);
      const resolved = path.resolve(PUBLIC_DIR, icon.src.slice(1));
      assert.ok(resolved.startsWith(`${PUBLIC_DIR}${path.sep}`), `圖示 ${icon.src} 不得逃逸 public 目錄`);
      await assertReadable(resolved);
    }
  });

  test('PNG 圖示實際像素尺寸與 manifest 宣告尺寸一致', async () => {
    const manifest = JSON.parse(await readText(path.join(PUBLIC_DIR, 'manifest.webmanifest')));

    for (const icon of manifest.icons.filter((item) => item.type === 'image/png')) {
      const declared = /^(\d+)x(\d+)$/.exec(icon.sizes);
      assert.ok(declared, `PNG 圖示 ${icon.src} 必須宣告 WxH 尺寸`);

      const actual = await readPngSize(path.resolve(PUBLIC_DIR, icon.src.slice(1)));
      assert.equal(actual.width, Number(declared[1]), `${icon.src} 實際寬度不符`);
      assert.equal(actual.height, Number(declared[2]), `${icon.src} 實際高度不符`);
    }
  });

  test('SVG 圖示為可縮放向量格式且 purpose 涵蓋 maskable', async () => {
    const manifest = JSON.parse(await readText(path.join(PUBLIC_DIR, 'manifest.webmanifest')));
    const svgIcons = manifest.icons.filter((item) => item.type === 'image/svg+xml');

    assert.equal(svgIcons.length, 1, '必須恰有一個 SVG 圖示');
    assert.equal(svgIcons[0].sizes, 'any');

    const svgPath = path.resolve(PUBLIC_DIR, svgIcons[0].src.slice(1));
    assert.ok(svgPath.startsWith(`${PUBLIC_DIR}${path.sep}`), 'SVG 圖示不得逃逸 public 目錄');

    const source = await readText(svgPath);
    assert.match(source, /<svg[\s>]/, 'SVG 圖示必須包含 svg 根元素');
  });
});

describe('skills/asia-lecture-assistant/SKILL.md 契約一致性', () => {
  const EXPECTED_TOOLS = [
    'asia_list_lectures',
    'asia_get_lecture',
    'asia_check_graduation',
    'asia_register_lecture',
    'asia_cancel_lecture',
    'asia_get_calendar',
    'asia_manage_targets',
    'asia_get_engine_status'
  ];

  test('frontmatter 具備現代 Agent Skills 規格欄位', async () => {
    const frontmatter = parseFrontmatter(await readText(path.join(SKILL_DIR, 'SKILL.md')));

    assert.equal(extractScalar(frontmatter, 'name'), 'asia-lecture-assistant');
    assert.equal(extractScalar(frontmatter, 'protocol'), 'mcp-2026-07-28');
    assert.match(extractScalar(frontmatter, 'version') ?? '', /^\d+\.\d+\.\d+$/);

    const description = extractScalar(frontmatter, 'description') ?? '';
    assert.match(description, /TRIGGER when:/, 'description 必須說明觸發條件');
    assert.match(description, /DO NOT TRIGGER when:/, 'description 必須說明排除條件');
  });

  test('frontmatter 工具清單與 MCP 伺服器註冊工具完全一致', async () => {
    const frontmatter = parseFrontmatter(await readText(path.join(SKILL_DIR, 'SKILL.md')));
    const declared = extractList(frontmatter, 'tools');

    assert.deepEqual(declared, EXPECTED_TOOLS, 'SKILL.md 工具順序與名稱必須維持穩定');

    const mcpSource = await readText(path.join(ROOT, 'src', 'mcp.mjs'));
    const registered = [...mcpSource.matchAll(/name: '(asia_[a-z0-9_]+)'/g)].map((match) => match[1]);

    assert.equal(registered.length, EXPECTED_TOOLS.length, 'MCP 伺服器必須註冊八項工具');
    assert.deepEqual([...registered].sort(), [...declared].sort(), 'SKILL.md 與 MCP 伺服器工具清單必須一致');
  });

  test('每項工具皆於內文提供章節說明', async () => {
    const source = await readText(path.join(SKILL_DIR, 'SKILL.md'));

    for (const tool of EXPECTED_TOOLS) {
      assert.ok(source.includes(`\`${tool}\``), `缺少 ${tool} 的內文章節`);
    }
    assert.equal([...source.matchAll(/^### 2\.\d+ /gm)].length, EXPECTED_TOOLS.length, '工具章節數必須與工具數一致');
  });

  test('tasks 清單與伺服器引擎任務識別碼一致', async () => {
    const frontmatter = parseFrontmatter(await readText(path.join(SKILL_DIR, 'SKILL.md')));
    const declaredTasks = extractList(frontmatter, 'tasks');
    const mcpSource = await readText(path.join(ROOT, 'src', 'mcp.mjs'));
    const engineTaskId = /const ENGINE_TASK_ID = '([^']+)'/.exec(mcpSource)?.[1];

    assert.ok(engineTaskId, 'MCP 伺服器必須宣告 ENGINE_TASK_ID');
    assert.deepEqual(declaredTasks, [engineTaskId], 'SKILL.md tasks 必須對齊伺服器任務識別碼');
    assert.deepEqual(extractList(frontmatter, 'primitives'), ['tools', 'tasks']);
  });
});
