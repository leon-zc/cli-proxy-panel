// Official panel (pinned in upstream.json) + src/overlay.{css,js} -> dist/management.html.
// No dependencies and no bundler, so the same input always gives the same sha256.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const REPO = 'router-for-me/Cli-Proxy-API-Management-Center';
const root = new URL('./', import.meta.url);
const at = (path) => new URL(path, root);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const get = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
};
const assetUrl = (version) => `https://github.com/${REPO}/releases/download/${version}/management.html`;

/** Put `text` before the only place `marker` may occur; anything else means upstream changed. */
export function insertBefore(html, marker, text) {
  const parts = html.split(marker);
  if (parts.length !== 2) {
    throw new Error(`BUILD CONTRACT: expected 1x ${JSON.stringify(marker)}, found ${parts.length - 1}`);
  }
  return parts[0] + text + marker + parts[1];
}

export function wrap(html, css, js, label) {
  if (/<\/script|<!--/i.test(js) || /<\/style/i.test(css)) throw new Error('overlay may not close its own tag');
  // The script must run before the app, so that it sees the app's first request.
  html = insertBefore(html, '<script type="module" crossorigin>', `<script>/* ${label} */\n${js}</script>\n`);
  return insertBefore(html, '</head>\n  <body>\n    <div id="root"></div>', `<style>/* ${label} */\n${css}</style>\n  `);
}

async function main() {
  const flag = process.argv.indexOf('--update');
  if (flag > 0) {
    const wanted = process.argv[flag + 1];
    const path = wanted ? `tags/${wanted}` : 'latest';
    const release = await (await get(`https://api.github.com/repos/${REPO}/releases/${path}`)).json();
    const digest = release.assets.find((asset) => asset.name === 'management.html')?.digest;
    if (!digest?.startsWith('sha256:')) throw new Error('release has no sha256 for management.html');
    const pin = { version: release.tag_name, sha256: digest.slice(7) };
    writeFileSync(at('upstream.json'), JSON.stringify(pin, null, 2) + '\n');
  }
  const pin = JSON.parse(readFileSync(at('upstream.json'), 'utf8'));
  mkdirSync(at('.cache/'), { recursive: true });
  mkdirSync(at('dist/'), { recursive: true });
  const cached = at(`.cache/${pin.sha256}.html`);
  const official = existsSync(cached)
    ? readFileSync(cached)
    : Buffer.from(await (await get(assetUrl(pin.version))).arrayBuffer());
  if (sha256(official) !== pin.sha256) throw new Error(`sha256 of ${pin.version} does not match upstream.json`);
  writeFileSync(cached, official);

  const read = (path) => readFileSync(at(path), 'utf8');
  const licence = `/*!\n${read('LICENSE')}*/\n`;
  const out = wrap(official.toString('utf8'), read('src/overlay.css'), licence + read('src/overlay.js'), `cli-proxy-panel on ${pin.version}`);
  writeFileSync(at('dist/management.html'), out);
  const hash = sha256(out);
  writeFileSync(at('dist/management.html.sha256'), `${hash}  management.html\n`);
  console.log(`official ${pin.version} ok\ndist/management.html sha256 ${hash}`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main();
