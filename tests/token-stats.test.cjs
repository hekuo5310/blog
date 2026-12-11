const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('esbuild');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
let app;
before(async () => {
  const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, loader: { '.txt': 'text' } });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require, Request, Response, Headers, URL, TextEncoder, TextDecoder, Uint8Array, ReadableStream, CompressionStream, crypto: webcrypto,
    console: { error() {}, log() {} }, fetch() { throw Error('Backend must not access provider APIs'); } });
  app = module.exports.default;
});
function fixture() {
  const map = new Map(); const writes = [];
  const kv = { async get(key) { return map.get(key) ?? null; }, async put(key, value) { writes.push([key, value]); map.set(key, value); } };
  const env = { SYNC_TOKEN: 'test-sync-token-only', CHATGPT_STATS: kv, SESSIONS: kv };
  const send = (provider, payload, authorization = 'Bearer test-sync-token-only') => app.fetch(new Request(`https://blog.test/api/token-stats/${provider}/update`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload)
  }), env, { waitUntil() {} });
  const get = path => app.fetch(new Request('https://blog.test' + path), env, { waitUntil() {} });
  return { map, writes, env, send, get };
}
const claudePayload = () => ({ windows: [
  { id: 'five-hour', label: '5 小时窗口', usedPercent: 37, resetAt: '2026-12-10T10:00:00+00:00' },
  { id: 'seven-day', label: '7 天窗口', usedPercent: 26.5 }
] });
const commandcodePayload = () => ({ totalTokens: 1234567, inputTokens: 1000000, outputTokens: 234567, requests: 42,
  creditsUsed: 3.5, creditsRemaining: 66.5, costUsd: 3.5,
  windows: [{ id: 'five-hour', label: '5 小时窗口', used: 1.25, cap: 5, unit: 'credits', usedPercent: 25, resetAt: '2026-12-10T10:00:00.000Z' }] });

test('provider userscript payloads are stored per provider and read back publicly', async () => {
  const f = fixture();
  assert.equal((await f.send('claude', claudePayload())).status, 200);
  assert.equal((await f.send('commandcode', commandcodePayload())).status, 200);
  assert.equal((await f.send('antigravity', { windows: [{ id: 'gemini-5h', label: 'Gemini · 5 小时窗口', usedPercent: 12.5 }] })).status, 200);
  assert.deepEqual(f.writes.map(([key]) => key), ['provider:claude', 'provider:commandcode', 'provider:antigravity']);
  const claude = await (await f.get('/api/token-stats/claude')).json();
  assert.equal(claude.windows[0].usedPercent, 37);
  assert.equal(claude.windows[0].resetAt, '2026-12-10T10:00:00.000Z');
  assert.match(claude.updatedAt, /^\d{4}-\d{2}-\d{2}T.*\.000Z$|\.\d{3}Z$/);
  const all = await (await f.get('/api/token-stats')).json();
  assert.equal(all.chatgpt, null);
  assert.equal(all.commandcode.totalTokens, 1234567);
  assert.equal(all.antigravity.windows[0].id, 'gemini-5h');
  assert.equal(all.claude.windows.length, 2);
  const empty = fixture();
  assert.equal(await (await empty.get('/api/token-stats/claude')).json(), null);
  assert.deepEqual(await (await empty.get('/api/token-stats')).json(), { chatgpt: null, antigravity: null, claude: null, commandcode: null });
});

test('unknown providers, bad auth and invalid payloads never reach KV', async () => {
  const f = fixture();
  assert.equal((await f.send('chatgpt', claudePayload())).status, 404);
  assert.equal((await f.get('/api/token-stats/unknown')).status, 404);
  assert.equal((await f.send('claude', claudePayload(), 'Bearer wrong')).status, 401);
  const variants = [
    {}, { windows: [] }, { totalTokens: -1 }, { totalTokens: '1' },
    { windows: [{ id: 'x', label: 'x' }] },
    { windows: [{ id: 'bad id!', label: 'x', usedPercent: 1 }] },
    { windows: [{ id: 'x', label: 'x', usedPercent: 1001 }] },
    { windows: [{ id: 'x', label: 'x', used: 1, cap: 0 }] },
    { windows: [{ id: 'x', label: 'x', usedPercent: 1, resetAt: 'tomorrow' }] },
    { windows: [{ id: 'x', label: 'x', usedPercent: 1, resetAt: '9999-12-31T23:30:00-01:00' }] },
    { windows: [{ id: 'x', label: 'x', usedPercent: 1 }, { id: 'x', label: 'y', usedPercent: 2 }] },
    { totalTokens: 1, apiKey: 'must-not-store' },
    { windows: [{ id: 'x', label: 'x', usedPercent: 1, cookie: 'must-not-store' }] },
    { updatedAt: 'forged', totalTokens: 1 }
  ];
  for (const payload of variants) assert.equal((await f.send('claude', payload)).status, 400, JSON.stringify(payload));
  assert.equal(f.writes.length, 0);
  delete f.env.SYNC_TOKEN;
  assert.equal((await f.send('claude', claudePayload())).status, 503);
});

test('token stats page shows every provider card and the /token-stats alias works', async () => {
  const f = fixture();
  for (const path of ['/chatgpt-stats', '/token-stats']) {
    const response = await f.get(path);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Token 统计/);
    assert.match(html, /id="chatgpt-stats"/);
    for (const id of ['antigravity', 'claude', 'commandcode']) assert.match(html, new RegExp(`id="token-stats-${id}"`));
    assert.match(html, /href="\/todos"/);
  }
  // 自定义顶栏写 /todos/ 时去重后仍须可达：尾斜杠重定向到待办列表。
  const slash = await f.get('/todos/?status=open');
  assert.equal(slash.status, 301);
  assert.equal(slash.headers.get('Location'), '/todos?status=open');
});

test('provider userscripts are syntactically valid and only sync normalized stats', () => {
  const scripts = {
    'scripts/claude-usage-stats-sync.user.js': [/claude\.ai/, /\/api\/organizations\//, /api\/token-stats\/claude\/update/],
    'scripts/commandcode-usage-stats-sync.user.js': [/commandcode\.ai/, /api\.commandcode\.ai/, /alpha\/whoami\?limits=1/, /orgId/, /alpha\/usage\/summary/, /api\/token-stats\/commandcode\/update/],
    'scripts/antigravity-usage-stats-sync.user.js': [/antigravity\.google\.com/, /remainingFraction/, /content-type/, /api\/token-stats\/antigravity\/update/]
  };
  for (const [path, patterns] of Object.entries(scripts)) {
    const source = fs.readFileSync(path, 'utf8');
    new vm.Script(source); // syntax check only, never executed
    for (const pattern of patterns) assert.match(source, pattern, path);
    assert.match(source, /REPLACE_WITH_YOUR_SYNC_TOKEN/, path);
    assert.doesNotMatch(source, /document\.cookie\s*=[^=]/, path);
  }
  const antigravity = fs.readFileSync('scripts/antigravity-usage-stats-sync.user.js', 'utf8');
  assert.doesNotMatch(antigravity, /cloudcode-pa|googleapis\.com/i);
  // 非 2xx 响应不采集：fetch 与 XHR 入口都先查状态。
  assert.match(antigravity, /response\.status >= 200 && response\.status < 300/);
  assert.match(antigravity, /this\.status >= 200 && this\.status < 300/);
  // 观测顺序在读取响应体前记录，旧观测后读完也不能覆盖新观测。
  assert.match(antigravity, /const seq = \+\+captureSeq;/);
  assert.match(antigravity, /if \(seq < acceptedSeq\) return false;/);
  // 已上传观测独立保留，上传锁内按 version 丢弃不晚于它的待传记录，
  // 防跨标签页旧响应覆盖；同一毫秒的新观测 version 更大，不会被误丢。
  assert.match(antigravity, /zerexa-antigravity-uploaded-captured-at/);
  assert.match(antigravity, /pendingVersion <= uploaded\.version/);
  assert.match(antigravity, /order: Number\.isFinite\(pending\.order\) \? pending\.order : null/);
  // 跨标签页同毫秒观测：order 在读取响应体之前从共享计数器领取，
  // 提交与上传时按 order 拒绝旧观测，不靠读完先后抬升 version。
  assert.match(antigravity, /zerexa-antigravity-capture-order/);
  assert.match(antigravity, /const order = await claimOrder\(\);/);
  assert.ok(antigravity.indexOf('await claimOrder()') < antigravity.indexOf('body.getReader()'));
  // 克隆在首次 await 前同步完成，页面随后读原始响应不影响副本。
  assert.ok(antigravity.indexOf('response.clone()') < antigravity.indexOf('await claimOrder()'));
  // XHR 先看 responseType：json 分支不读 responseText（会抛 InvalidStateError）。
  assert.match(antigravity, /const response = responseType === "json" \? this\.response : null;/);
  assert.match(antigravity, /const responseText = !responseType \|\| responseType === "text" \? this\.responseText : null;/);
  // 领号持久化失败时返回 null 并放弃本次捕获，不复用未保存的 order。
  assert.match(antigravity, /localStorage\.setItem\(ORDER_KEY, String\(next\)\);\s+return next;\s+\} catch \{[^}]*return null;/);
  assert.match(antigravity, /const order = await claimOrder\(\);\s+if \(order === null\) return;/);
  assert.match(antigravity, /claimOrder\(\)\.then\(order => \{\s+if \(order === null\) return;/);
  assert.match(antigravity, /if \(order <= uploaded\.order\) return false;/);
  assert.match(antigravity, /pending\.order <= uploaded\.order/);
  assert.match(antigravity, /if \(version <= uploaded\.version\) version = uploaded\.version \+ 1;/);
  // 水位保存失败时保留 pending 挡住慢读完的旧观测，只在保存成功后才删。
  assert.match(antigravity, /let watermarkSaved = pendingVersion <= readUploaded\(\)\.version;/);
  assert.match(antigravity, /watermarkSaved = true;/);
  assert.match(antigravity, /if \(watermarkSaved\) \{\s+try \{\s+if \(localStorage\.getItem\(PENDING_KEY\) === pendingText\) localStorage\.removeItem\(PENDING_KEY\);/);
  // 捕获端读改写与上传共用同一把 Web Lock，退出临界区后再请求上传。
  assert.match(antigravity, /navigator\.locks\.request\("antigravity-stats-upload", \(\) => store\(\)\)/);
  // 下一轮按上次成功时间排期，不用固定周期（会被上传耗时挤到跳过一轮）。
  for (const path of ['scripts/claude-usage-stats-sync.user.js', 'scripts/commandcode-usage-stats-sync.user.js']) {
    const source = fs.readFileSync(path, 'utf8');
    assert.match(source, /lastSync \+ SYNC_INTERVAL - Date\.now\(\)/, path);
    assert.doesNotMatch(source, /setInterval\(syncLocked, SYNC_INTERVAL\)/, path);
  }
});

test('provider cards render windows, tokens and empty states from the aggregate API', async t => {
  const bundle = await build({ entryPoints: ['src/html.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, loader: { '.txt': 'text' } });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require });
  const dom = new JSDOM(module.exports.chatgptStatsPage(), { url: 'https://blog.test/token-stats', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const now = new Date().toISOString();
  dom.window.fetch = async url => {
    assert.equal(url, '/api/token-stats');
    return Response.json({
      chatgpt: null,
      antigravity: { windows: [
        { id: 'gemini-5h', label: 'Gemini · 5 小时窗口', usedPercent: 12.5, resetAt: now },
        // used/cap 各自有限但比值溢出：只显示原始用量，不显示 Infinity% 与进度条。
        { id: 'overflow', label: '溢出窗口', used: 1e308, cap: 1e-308, unit: 'credits' }
      ], updatedAt: now },
      claude: { windows: [{ id: 'five-hour', label: '5 小时窗口', usedPercent: 95 }], updatedAt: now },
      commandcode: null
    });
  };
  dom.window.eval(fs.readFileSync('src/token-stats-client.js.txt', 'utf8'));
  const deadline = Date.now() + 2000;
  while (dom.window.document.getElementById('provider-token-stats').getAttribute('aria-busy') !== 'false') {
    if (Date.now() > deadline) throw Error('provider cards did not render');
    await new Promise(r => setImmediate(r));
  }
  const d = dom.window.document;
  assert.match(d.getElementById('token-stats-antigravity').textContent, /Gemini · 5 小时窗口/);
  assert.match(d.getElementById('token-stats-antigravity').textContent, /12\.5%/);
  assert.match(d.getElementById('token-stats-antigravity').textContent, /溢出窗口/);
  assert.doesNotMatch(d.getElementById('token-stats-antigravity').textContent, /Infinity/);
  assert.equal(d.querySelectorAll('#token-stats-antigravity .token-window-bar').length, 1);
  assert.equal(d.querySelector('#token-stats-claude .token-window-fill').dataset.level, 'danger');
  assert.match(d.getElementById('token-stats-commandcode').textContent, /暂无 Command Code 统计/);
});

test('aggregate API isolates a single provider read failure', async () => {
  const f = fixture();
  assert.equal((await f.send('claude', claudePayload())).status, 200);
  assert.equal((await f.send('commandcode', commandcodePayload())).status, 200);
  // ChatGPT 与 Antigravity 记录损坏，其余平台仍须正常返回并单独标记失败。
  f.map.set('profile', 'not-json');
  f.map.set('provider:antigravity', '{"windows":"broken"}');
  const response = await f.get('/api/token-stats');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const all = await response.json();
  assert.equal(all.chatgpt, null);
  assert.equal(all.antigravity, null);
  assert.deepEqual(all.errors, { chatgpt: true, antigravity: true });
  assert.equal(all.claude.windows.length, 2);
  assert.equal(all.commandcode.totalTokens, 1234567);
});

test('provider cards show read failure separately from empty state', async t => {
  const bundle = await build({ entryPoints: ['src/html.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, loader: { '.txt': 'text' } });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require });
  const html = module.exports.chatgptStatsPage();
  // 大数值详情允许换行断行，窄视口下不横向溢出。
  assert.match(html, /\.token-window-detail\{[^}]*overflow-wrap:anywhere/);
  // 窗口标题同样可断行，长 label 不撑宽卡片。
  assert.match(html, /\.token-window-head>span:first-child\{[^}]*min-width:0;overflow-wrap:anywhere/);
  assert.doesNotMatch(html, /\.token-window-detail\{[^}]*white-space:nowrap/);
  const dom = new JSDOM(html, { url: 'https://blog.test/token-stats', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const now = new Date().toISOString();
  dom.window.fetch = async () => Response.json({
    chatgpt: null,
    antigravity: { windows: [{ id: 'gemini-5h', label: 'Gemini · 5 小时窗口', usedPercent: 12.5 }], updatedAt: now },
    claude: null,
    commandcode: null,
    errors: { commandcode: true }
  });
  const intervals = [];
  dom.window.setInterval = (fn, ms) => { intervals.push([fn, ms]); return intervals.length; };
  dom.window.eval(fs.readFileSync('src/token-stats-client.js.txt', 'utf8'));
  const deadline = Date.now() + 2000;
  while (dom.window.document.getElementById('provider-token-stats').getAttribute('aria-busy') !== 'false') {
    if (Date.now() > deadline) throw Error('provider cards did not render');
    await new Promise(r => setImmediate(r));
  }
  const d = dom.window.document;
  assert.match(d.getElementById('token-stats-antigravity').textContent, /12\.5%/);
  assert.match(d.getElementById('token-stats-claude').textContent, /暂无 Claude 统计/);
  assert.match(d.getElementById('token-stats-commandcode').textContent, /Command Code 统计暂时无法读取/);
  assert.doesNotMatch(d.getElementById('token-stats-commandcode').textContent, /暂无 Command Code 统计/);
  assert.equal(d.getElementById('provider-token-stats-retry').hidden, false);
  // 每分钟刷新相对时间时须保留读取失败标记，不能把失败卡片刷回空状态。
  intervals.find(([, ms]) => ms === 60000)[0]();
  assert.match(d.getElementById('token-stats-commandcode').textContent, /Command Code 统计暂时无法读取/);
  assert.match(d.getElementById('token-stats-claude').textContent, /暂无 Claude 统计/);
});

test('provider cards show failure, not empty state, when the first load fails', async t => {
  const bundle = await build({ entryPoints: ['src/html.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, loader: { '.txt': 'text' } });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require });
  const dom = new JSDOM(module.exports.chatgptStatsPage(), { url: 'https://blog.test/token-stats', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  dom.window.fetch = async () => { throw Error('network down'); };
  dom.window.eval(fs.readFileSync('src/token-stats-client.js.txt', 'utf8'));
  const deadline = Date.now() + 2000;
  while (dom.window.document.getElementById('provider-token-stats').getAttribute('aria-busy') !== 'false') {
    if (Date.now() > deadline) throw Error('provider cards did not render');
    await new Promise(r => setImmediate(r));
  }
  const d = dom.window.document;
  for (const id of ['antigravity', 'claude', 'commandcode']) {
    assert.match(d.getElementById('token-stats-' + id).textContent, /统计暂时无法读取/, id);
    assert.doesNotMatch(d.getElementById('token-stats-' + id).textContent, /暂无 .* 统计/, id);
  }
  assert.equal(d.getElementById('provider-token-stats-retry').hidden, false);
});
