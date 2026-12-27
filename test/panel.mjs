// Runs dist/management.html in headless Chrome against a fake proxy with two fake accounts.
// Every assert here is something an upstream update can break. Usage: CHROME=/path node test/panel.mjs [screenshot dir]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEY = 'fake-management-key';
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const now = Date.now();
const html = readFileSync(new URL('../dist/management.html', import.meta.url));
const accounts = {
  fake01: { email: 'alex@example.com', week: 32, fable: 18, five: 41, reset: now + 2.4 * DAY, five_reset: now + 2.2 * HOUR, grants: 1 },
  fake02: { email: 'robin@example.org', week: 9, fable: 4, five: 12, reset: now + 5.6 * DAY, five_reset: now + 3.7 * HOUR, grants: 2 },
};
const iso = (t) => new Date(t).toISOString();
let failUsage = false;

const files = () => Object.entries(accounts).map(([id, a]) => ({
  id, auth_index: id, name: `claude-${a.email}.json`, email: a.email, provider: 'claude', type: 'claude', status: 'active', disabled: false,
  quota: { observed_at: iso(now - 5 * 60e3), signals: {
    'Anthropic-Ratelimit-Unified-7d-Utilization': String(a.week / 100), 'Anthropic-Ratelimit-Unified-7d-Reset': String(Math.round(a.reset / 1000)),
    'Anthropic-Ratelimit-Unified-5h-Utilization': String(a.five / 100), 'Anthropic-Ratelimit-Unified-5h-Reset': String(Math.round(a.five_reset / 1000)),
  } },
}));
const upstream = (id, url) => {
  const a = accounts[id];
  if (url.includes('cedar_ember')) return { cedar_ember: { eligible: true, grants: [{ id: 'g1', resets_total: 3, resets_left: a.grants, ends_at: iso(now + 1.1 * DAY) }] } };
  if (url.endsWith('/usage')) return {
    five_hour: { utilization: a.five, resets_at: iso(a.five_reset) }, seven_day: { utilization: a.week, resets_at: iso(a.reset) },
    limits: [{ kind: 'weekly_scoped', percent: a.fable, resets_at: iso(a.reset), is_active: true, scope: { model: { display_name: 'Fable 5' } } }],
  };
  return {};
};

const upstreamUrls = new Set();
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  let text = '';
  for await (const chunk of req) text += chunk;
  if (pathname === '/management.html') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  if (!pathname.startsWith('/v8/management/')) return res.writeHead(404).end();
  const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json', 'X-CPA-VERSION': '8.1.38' }).end(JSON.stringify(body));
  if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { error: 'invalid management key' });
  if (pathname.endsWith('/credentials')) return json(200, { observed_at: iso(Date.now()), files: files() });
  if (pathname.endsWith('/requests/api-call')) {
    const call = JSON.parse(text);
    upstreamUrls.add(call.url);
    return failUsage ? json(200, { status_code: 429, header: {}, body: '{}' }) : json(200, { status_code: 200, header: {}, body: JSON.stringify(upstream(call.authIndex, call.url)) });
  }
  return json(200, {});
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), 'cpp-'));
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank']);
const endpoint = await new Promise((done, fail) => {
  let log = '';
  chrome.stderr.on('data', (data) => { log += data; const hit = log.match(/ws:\/\/\S+/); if (hit) done(hit[0]); });
  chrome.on('error', fail);
  chrome.on('exit', () => fail(new Error(`Chrome stopped:\n${log}`)));
});
const socket = new WebSocket(endpoint);
await new Promise((done) => (socket.onopen = done));
let id = 0;
let session;
const waiting = new Map();
const foreign = [];
const problems = [];
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    const [done, fail] = waiting.get(message.id);
    message.error ? fail(new Error(message.error.message)) : done(message.result);
  } else if (message.method === 'Network.requestWillBeSent') {
    const { url } = message.params.request;
    if (!url.startsWith(origin + '/') && !/^(data|blob):/.test(url)) foreign.push(url);
  } else if (message.method === 'Runtime.exceptionThrown') {
    problems.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    const line = message.params.args.map((arg) => arg.value ?? arg.description).join(' ');
    if (line.includes('cli-proxy-panel')) problems.push(line);
  }
};
const cdp = (method, params = {}) => new Promise((done, fail) => {
  waiting.set(++id, [done, fail]);
  socket.send(JSON.stringify({ id, method, params, sessionId: session }));
});
const page = async (expression) => {
  const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};
const until = async (what, expression) => {
  for (let i = 0; i < 100; i++) {
    if (await page(expression).catch(() => false)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`UPSTREAM CONTRACT: ${what}\nPage shows: ${await page('document.body.innerText.slice(0, 600)')}`);
};
const size = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
const shot = async (name) => {
  if (!process.argv[2]) return;
  await new Promise((done) => setTimeout(done, 500));
  writeFileSync(join(process.argv[2], name), Buffer.from((await cdp('Page.captureScreenshot')).data, 'base64'));
};
const visible = (selector) => `!!document.querySelector(${JSON.stringify(selector)})?.checkVisibility({ visibilityProperty: true })`;
const text = "document.getElementById('cpp-quota').innerText";
const click = (act, value = '') => page(`document.querySelector('#cpp-quota [data-act="${act}"][data-value="${value}"]').click()`);

try {
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: session } = await cdp('Target.attachToTarget', { targetId, flatten: true }));
  await Promise.all(['Page', 'Runtime', 'Network'].map((domain) => cdp(`${domain}.enable`)));
  await size(1440, 1000);
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await cdp('Page.navigate', { url: `${origin}/management.html` });

  await until('login form has a password field', visible('input[type=password]'));
  assert.equal(await page("document.documentElement.classList.contains('cpp-on')"), false, 'overlay must stay off before login');
  // Four days of fake history, in the overlay's own format.
  const history = Object.entries(accounts).flatMap(([a, x], n) => Array.from({ length: 96 }, (_, i) => {
    const t = now - (96 - i) * HOUR;
    const reset = x.reset - 7 * DAY;
    const use = (end, k) => Math.max(0, end * k + Math.sin(i / 3 + n) * 0.4);
    const w = t < reset ? { '7d': [Math.round(10 * (60 - i * 0.35)) / 10, reset], fable: [Math.round(10 * (75 - i * 0.2)) / 10, reset] }
      : { '7d': [Math.round(10 * (100 - use(x.week, (t - reset) / (now - reset)))) / 10, x.reset], fable: [Math.round(10 * (100 - use(x.fable, (t - reset) / (now - reset)))) / 10, x.reset] };
    return { a, t, w };
  }));
  await page(`localStorage.setItem('cpp-quota-history-v1', ${JSON.stringify(JSON.stringify(history))})`);
  await page(`(() => { const input = document.querySelector('input[type=password]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${KEY}');
    input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await page("document.querySelector('input[type=password]').focus()");
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined });
  await until('login opens the app with a sidebar', visible('.app-shell .sidebar .nav-item'));

  await page("location.hash = '#/quota'");
  await until('quota overlay appears inside .main-content', visible('.main-content > #cpp-quota'));
  await page("document.documentElement.dataset.theme === 'dark' || (document.documentElement.dataset.theme = 'dark')");
  await until('live Claude limits load', `${text}.includes('178%')`);
  const css = (selector, name, pseudo = '') => page(`getComputedStyle(document.querySelector('${selector}'), '${pseudo}').getPropertyValue('${name}')`);
  assert.equal(await css('.sidebar', 'background-color'), 'rgb(0, 0, 0)', 'THEME: black sidebar');
  assert.equal(await css('.nav-group-label', 'display'), 'none', 'THEME: no group labels');
  assert.equal(await css('.sidebar-brand-title', 'content', '::after'), '"cli proxy"', 'THEME: brand');
  await until('THEME: active menu item', "getComputedStyle(document.querySelector('.nav-item.active')).backgroundColor === 'rgb(31, 31, 31)'");

  let shown = await page(text);
  for (const part of ['159%', 'of 200%', '2 accounts', '68% left', '91% left', '82% left', '1 left', '2 left', 'Resets in 2d 9h', 'Burn, measured over']) assert.ok(shown.includes(part), `quota page misses "${part}":\n${shown}`);
  assert.equal(shown.split('just now').length - 1, 6, 'every limit shows its own time');
  assert.ok(!shown.includes('example'), 'emails must be hidden by default');
  assert.equal(await page("document.querySelectorAll('#cpp-quota svg.chart').length"), 1);
  assert.ok(await page("!document.querySelector('#cpp-quota svg.chart').outerHTML.match(/NaN|undefined|Infinity/)"), 'chart has broken numbers');
  assert.ok(await page("document.querySelector('.header-actions').getBoundingClientRect().bottom <= document.querySelector('#cpp-quota header').getBoundingClientRect().top"), 'top icons cover our buttons');
  await shot('desktop.png');

  await click('view', 'drain');
  assert.ok((await page(text)).includes('%/h'));
  await shot('drain.png');
  // The official page animates in behind ours; that must not take the app down.
  await new Promise((done) => setTimeout(done, 1500));
  assert.ok(await page(visible('.app-shell')), 'the official app crashed');
  await click('view', 'left');
  await click('window', '5h');
  assert.ok((await page(text)).includes('147%'));
  await click('window', '7d');
  await click('emails');
  assert.ok((await page(text)).includes('alex@example.com'), 'Show emails');
  await click('emails');

  await click('official');
  assert.ok(await page(visible('.main-content > :not(#cpp-quota)')), 'official quota page can be opened');
  await shot('official.png');
  await click('official');
  assert.ok(!(await page(visible('.main-content > :not(#cpp-quota)'))), 'official page is hidden behind ours');

  await size(390, 844);
  await until('phone chart', "document.querySelector('#cpp-quota svg.chart')?.getAttribute('viewBox') === '0 0 360 230'");
  assert.ok(await page('document.documentElement.scrollWidth <= innerWidth && document.getElementById("cpp-quota").scrollWidth <= document.getElementById("cpp-quota").clientWidth'), 'phone: no sideways scroll');
  await shot('phone.png');
  await page("document.querySelector('#cpp-quota table').scrollIntoView()");
  await shot('phone-accounts.png');
  await size(1440, 1000);

  failUsage = true;
  await click('all');
  await until('a failed refresh is shown and old numbers stay', `${text}.includes('Refresh failed') && ${text}.includes('159%')`);

  const stored = await page("localStorage.getItem('cpp-quota-history-v1')");
  assert.ok(stored.length > 100 && !stored.includes('@') && !stored.includes('example') && !stored.includes(KEY), 'history holds an email or the key');

  await page("location.hash = '#/config'");
  await until('other pages are not covered', `!document.documentElement.classList.contains('cpp-on') && !${visible('#cpp-quota')}`);
  assert.deepEqual(foreign, [], 'page contacted another server');
  for (const url of upstreamUrls) assert.ok(url.startsWith('https://api.anthropic.com/'), `unexpected upstream ${url}`);
  assert.deepEqual(problems, []);
  console.log('panel ok');
} finally {
  chrome.removeAllListeners('exit');
  await new Promise((done) => { chrome.on('exit', done); chrome.kill('SIGKILL'); });
  server.close();
  socket.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.exit(0);
