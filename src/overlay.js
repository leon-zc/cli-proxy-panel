(() => {
  'use strict';
  const API = '/v8/management';
  const HOUR = 3600e3;
  const DAY = 24 * HOUR;
  const STORE = 'cpp-quota-history-v1';
  const KEEP = 30 * DAY;
  const MAX_SAMPLES = 8000;

  // ---------------------------------------------------------------- model (pure, see test/model.mjs)

  const PERIOD = { '7d': 7 * DAY, fable: 7 * DAY, '5h': 5 * HOUR };
  const clamp = (value) => Math.min(100, Math.max(0, value));
  const round = (value) => Math.round(value * 10) / 10;
  const num = (value) => (value === undefined || value === null || value === '' || !Number.isFinite(+value) ? null : +value);
  const time = (value) => Date.parse(String(value ?? '').replace(/(\.\d{3})\d+/, '$1')) || null;

  /** Limits the proxy saw on its last real request, as { window: [percent left, reset ms] }. */
  function passive(file) {
    const signals = Object.fromEntries(Object.entries(file.quota?.signals ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const seen = time(file.quota?.observed_at);
    const windows = {};
    if (!seen) return null;
    const add = (id, used, reset) => used !== null && (windows[id] = [clamp(100 - used), reset]);
    for (const id of ['5h', '7d']) {
      const used = num(signals[`anthropic-ratelimit-unified-${id}-utilization`]);
      const reset = num(signals[`anthropic-ratelimit-unified-${id}-reset`]);
      add(id, used === null ? null : used * 100, reset && reset * 1000);
    }
    return Object.keys(windows).length ? { t: seen, windows } : null;
  }

  /** Same windows from Claude's own usage answer. */
  function claudeUsage(body, t) {
    const windows = {};
    const add = (id, used, reset) => num(used) !== null && (windows[id] = [clamp(100 - used), time(reset)]);
    add('5h', body.five_hour?.utilization, body.five_hour?.resets_at);
    add('7d', body.seven_day?.utilization, body.seven_day?.resets_at);
    const scoped = (Array.isArray(body.limits) ? body.limits : []).filter(
      (limit) => limit?.kind === 'weekly_scoped' && /^fable( 5)?$/i.test(limit.scope?.model?.display_name ?? ''));
    const fable = scoped.find((limit) => limit.is_active) ?? scoped[0];
    if (fable) add('fable', fable.percent, fable.resets_at);
    return Object.keys(windows).length ? { t, windows } : null;
  }

  /** [percent left, next reset] at `t`, given the last known point. A passed reset means full again.
   *  A new 5-hour window opens at the next use, so its reset is unknown until then. */
  function stateAt([left, reset], id, t) {
    if (!reset || t < reset) return [left, reset];
    if (id === '5h') return [100, null];
    return [100, reset + (Math.floor((t - reset) / PERIOD[id]) + 1) * PERIOD[id]];
  }

  /** History points [t, left, reset] of one account and window, oldest first. */
  const seriesOf = (samples, account, id) =>
    samples.filter((s) => s.a === account && s.w[id]).map((s) => [s.t, ...s.w[id]]).sort((a, b) => a[0] - b[0]);

  /** Current limits of one account: stored history plus readings still in memory. */
  function limitsOf(samples, account, readings, now) {
    const limits = {};
    const fresh = readings.filter(Boolean).sort((a, b) => a.t - b.t);
    for (const id of Object.keys(PERIOD)) {
      const series = seriesOf(samples, account, id);
      for (const { t, windows } of fresh) {
        if (windows[id] && t > (series.at(-1)?.[0] ?? 0)) series.push([t, round(windows[id][0]), windows[id][1]]);
      }
      if (!series.length) continue;
      const [seen, ...last] = series.at(-1);
      const [left, reset] = stateAt(last, id, now);
      limits[id] = { left, reset, seen, series };
    }
    return limits;
  }

  function valueAt(series, id, t) {
    let last = null;
    for (const point of series) if (point[0] <= t) last = point; else break;
    return last && stateAt([last[1], last[2]], id, t)[0];
  }

  /** Percent used between two times. A drop between two readings is spread evenly over the gap. */
  function drained(series, id, from, to) {
    let total = 0;
    for (let i = 1; i < series.length; i++) {
      const [t0, left0, reset0] = series[i - 1];
      const [t1, left1] = series[i];
      const overlap = Math.min(t1, to) - Math.max(t0, from);
      if (overlap <= 0) continue;
      const crossed = reset0 && reset0 <= t1;
      total += (Math.max(0, (crossed ? 100 : left0) - left1) * overlap) / (t1 - t0);
    }
    return total;
  }

  /** Percent per hour for one account: measured over `ms`, or the average since its window opened. */
  function burnRate(series, id, hours, now) {
    const from = Math.max(now - hours * HOUR, series[0][0]);
    const last = series.at(-1);
    const ms = last[0] - from;
    if (ms >= HOUR / 2) return { rate: drained(series, id, from, last[0]) / (ms / HOUR), ms };
    const [left, reset] = stateAt([last[1], last[2]], id, now);
    const open = reset ? now - (reset - PERIOD[id]) : 0;
    return { rate: open > 0 ? (100 - left) / Math.max(1, open / HOUR) : 0, ms: null };
  }

  /** Pool forecast: the total burn is shared by the accounts that still have quota. */
  function forecast(accounts, id, rate, now, end) {
    // Using quota opens a 5-hour window when none is open.
    const state = accounts.map(({ left, reset }) => ({ left, reset: reset ?? (id === '5h' && rate > 0 ? now + PERIOD[id] : null) }));
    const sum = () => state.reduce((total, one) => total + one.left, 0);
    const points = [[now, sum()]];
    let empty = sum() < 1e-6 ? now : null;
    let t = now;
    while (t < end) {
      const resets = state.map((one) => one.reset).filter((reset) => reset && reset > t);
      const next = Math.min(end, t + PERIOD[id] / 168, ...resets);
      let todo = (rate * (next - t)) / HOUR;
      const before = sum();
      if (before > 1e-6 && todo >= before) {
        const at = t + (before / rate) * HOUR;
        points.push([at, 0]);
        empty ??= at;
      }
      for (let live; todo > 1e-9 && (live = state.filter((one) => one.left > 1e-9)).length; ) {
        const share = Math.min(todo / live.length, ...live.map((one) => one.left));
        live.forEach((one) => (one.left -= share));
        todo -= share * live.length;
      }
      t = next;
      points.push([t, sum()]);
      const due = state.filter((one) => one.reset === t);
      due.forEach((one) => { one.left = 100; one.reset += PERIOD[id]; });
      if (due.length) points.push([t, sum()]);
    }
    return { points, empty };
  }

  /** Recorded pool line, starting when every account has at least one reading. */
  function recorded(all, id, from, now) {
    const start = Math.max(from, ...all.map((series) => series[0][0]));
    const times = new Set([start, now]);
    for (const series of all) {
      for (const [t, , reset] of series) {
        if (t > start) times.add(t);
        if (reset > start && reset < now) times.add(reset - 1).add(reset);
      }
    }
    return [...times].filter((t) => t >= start && t <= now).sort((a, b) => a - b)
      .map((t) => [t, all.reduce((sum, series) => sum + valueAt(series, id, t), 0)]);
  }

  /** Keep a reading only when it says something new. Opaque account id, never a name or email. */
  function addSample(samples, account, reading, now) {
    const w = {};
    for (const [id, [left, reset]] of Object.entries(reading.windows)) w[id] = [round(left), reset];
    const mine = samples.filter((s) => s.a === account);
    const last = mine.at(-1);
    if (last && reading.t <= last.t) return samples;
    // Two sources round the same reset differently, so allow a minute.
    const near = (a, b) => a === b || (a && b && Math.abs(a - b) < 60e3);
    const same = last && Object.keys(w).every((id) => last.w[id]?.[0] === w[id][0] && near(last.w[id][1], w[id][1]));
    if (same && reading.t - last.t < HOUR / 2) return samples;
    return [...samples, { a: account, t: reading.t, w }].filter((s) => s.t > now - KEEP).slice(-MAX_SAMPLES);
  }

  const maskEmails = (text) =>
    text.replace(/([^\s@]+)@([^\s@.]+)((?:\.[^\s@.]+)+)/g, (_, user, host, tld) => `${user[0]}•••@${host[0]}•••${tld.slice(tld.lastIndexOf('.'))}`);

  if (typeof window === 'undefined') {
    globalThis.cppModel = { passive, claudeUsage, stateAt, limitsOf, drained, burnRate, forecast, recorded, addSample, maskEmails, HOUR, DAY };
    return;
  }

  // ---------------------------------------------------------------- session and data

  // The app's own management requests give us its key. It stays in this variable and only
  // goes back to the server that served this page.
  let auth = null;
  let files = [];
  let error = '';
  let busy = false;
  const live = new Map(); // account id -> { t, windows, resets, error }

  const proto = XMLHttpRequest.prototype;
  const { open, setRequestHeader, send } = proto;
  const calls = new WeakMap();
  proto.open = function (method, url, ...rest) {
    const target = new URL(url, location.href);
    if (target.origin === location.origin && target.pathname.startsWith(API + '/')) calls.set(this, {});
    else calls.delete(this);
    return open.call(this, method, url, ...rest);
  };
  proto.setRequestHeader = function (name, value) {
    const call = calls.get(this);
    if (call && name.toLowerCase() === 'authorization') call.auth = value;
    return setRequestHeader.call(this, name, value);
  };
  proto.send = function (...args) {
    const call = calls.get(this);
    if (call?.auth) {
      this.addEventListener('load', () => {
        if (this.status === 401 || this.status < 200 || this.status >= 300 || auth === call.auth) return;
        auth = call.auth;
        poll();
      });
    }
    return send.apply(this, args);
  };

  async function api(path, body) {
    const key = auth;
    const response = await fetch(API + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: key, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(30000),
    });
    if (response.status === 401 && auth === key) auth = null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (auth !== key) throw new Error('Session ended');
    return json;
  }

  const loadSamples = () => {
    try { return JSON.parse(localStorage.getItem(STORE)) ?? []; } catch { return []; }
  };
  function record(account, reading) {
    const before = loadSamples();
    const after = addSample(before, account, reading, Date.now());
    if (after === before) return;
    try { localStorage.setItem(STORE, JSON.stringify(after)); } catch { /* Storage full or off: the page still works without history. */ }
  }

  async function poll() {
    if (!auth || document.hidden) return;
    try {
      const { files: list } = await api('/credentials');
      // Claude only. Other providers stay in the official view.
      files = list.filter((file) => file.auth_index && String(file.provider ?? file.type).toLowerCase() === 'claude');
      error = '';
      for (const file of files) {
        const reading = passive(file);
        if (reading) record(file.auth_index, reading);
      }
    } catch (cause) {
      error = `Could not load credentials (${cause.message})`;
    }
    render();
    if (onQuota()) refresh(files.filter((file) => Date.now() - (live.get(file.auth_index)?.t ?? 0) > 10 * 60e3));
  }

  // The same read the official panel does, through the proxy, which fills in $TOKEN$ itself.
  async function claude(file, query = '') {
    const answer = await api('/requests/api-call', {
      authIndex: file.auth_index,
      method: 'GET',
      url: 'https://api.anthropic.com/api/oauth/usage' + query,
      header: {
        Authorization: 'Bearer $TOKEN$', Accept: 'application/json', 'Content-Type': 'application/json',
        'User-Agent': 'claude-cli/2.1.280 (external, cli)', 'anthropic-beta': 'oauth-2025-04-20',
      },
    });
    if (answer.status_code !== 200) throw new Error(`Claude HTTP ${answer.status_code}`);
    return typeof answer.body === 'string' ? JSON.parse(answer.body) : answer.body;
  }

  async function refresh(targets) {
    targets = targets.filter((file) => !file.disabled);
    if (busy || !auth || !targets.length) return;
    busy = true;
    render();
    for (const file of targets) {
      const next = { ...live.get(file.auth_index), t: Date.now(), error: '' };
      try {
        const reading = claudeUsage(await claude(file), Date.now());
        if (!reading) throw new Error('Claude sent no limits');
        next.windows = reading.windows;
        next.seen = reading.t;
        record(file.auth_index, reading);
      } catch (cause) {
        next.error = cause.message;
      }
      try {
        const { cedar_ember: grants } = await claude(file, '?cedar_ember=1&skip_spend=1');
        next.resets = Array.isArray(grants?.grants) ? grants.grants.filter((g) => g.resets_left > 0) : null;
      } catch {
        next.resets = null; // Optional column: unknown is shown as a dash.
      }
      live.set(file.auth_index, next);
    }
    busy = false;
    render();
  }

  // ---------------------------------------------------------------- page

  const ui = { view: 'left', hours: 3, factor: 1, emails: false, official: false, window: '7d' };
  const COLOR = '#e08763';
  const WINDOWS = { '7d': 'All models', fable: 'Fable 5', '5h': '5-hour' };
  const COLUMNS = { '7d': '7-day limit', fable: '7-day Fable 5', '5h': '5-hour limit' };
  const MARK = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4M8.6 3.7l6.8 16.6M3.7 15.4l16.6-6.8" stroke="#e08763" stroke-width="1.7" stroke-linecap="round"/></svg>';
  const onQuota = () => /^#\/quota\/?($|\?)/.test(location.hash);
  const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const pct = (value) => `${Math.round(value)}%`;
  const rateText = (value) => `${value < 10 ? value.toFixed(1) : Math.round(value)}%/h`;
  const span = (ms) => {
    const m = Math.max(0, Math.round(ms / 60e3));
    const [d, h] = [Math.floor(m / 1440), Math.floor((m % 1440) / 60)];
    return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
  };
  const day = (t, options) => new Date(t).toLocaleString('en-GB', options);
  const moment = (t) => day(t, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const button = (act, value, label, on, extra = '') =>
    `<button type="button" data-act="${act}" data-value="${esc(value)}" ${on === undefined ? '' : `aria-pressed="${on}"`} ${extra}>${label}</button>`;
  const seg = (act, options, current) =>
    `<span class="seg">${options.map(([value, label]) => button(act, value, label, String(value) === String(current))).join('')}</span>`;

  function accountOf(file, samples, now) {
    const state = live.get(file.auth_index);
    const recent = state?.windows ? { t: state.seen, windows: state.windows } : null;
    return { file, windows: limitsOf(samples, file.auth_index, [passive(file), recent], now), live: state };
  }

  function chart(id, line, future, max, now, from, end) {
    const wide = innerWidth > 768;
    const [W, H, L, B, T] = wide ? [900, 300, 48, 24, 18] : [360, 230, 40, 22, 18];
    const x = (t) => L + ((t - from) / (end - from)) * (W - L);
    const y = (v) => T + (1 - v / max) * (H - T - B);
    const path = (points) => points.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join('');
    const area = (points) => (points.length > 1 ? `${path(points)}L${x(points.at(-1)[0]).toFixed(1)} ${y(0)}L${x(points[0][0]).toFixed(1)} ${y(0)}Z` : '');
    const drain = ui.view === 'drain';
    const label = (v) => (drain ? `${+v.toFixed(1)}%/h` : pct(v));
    let grid = [0, max / 2, max].map((v) => `<path class="grid" d="M${L} ${y(v)}H${W}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${label(v)}</text>`).join('');
    const step = (id === '5h' ? 6 * HOUR : DAY) * (wide ? 1 : id === '5h' ? 2 : 3);
    const tick = new Date(from);
    tick.setHours(0, 0, 0, 0);
    for (let t = +tick; t < end; t += step) {
      if (x(t) < L || x(t) > W - 20) continue;
      const text = id === '5h' ? day(t, { hour: '2-digit', minute: '2-digit' }) : day(t, { weekday: 'short', day: 'numeric' });
      grid += `<path class="grid" opacity=".45" d="M${x(t).toFixed(1)} ${T}V${H - B}"/><text x="${x(t).toFixed(1)}" y="${H - 5}" text-anchor="middle">${text}</text>`;
    }
    const [, value] = future[0];
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Claude ${drain ? 'drain rate' : 'remaining quota'}: ${label(value)} now, forecast to ${day(end, { day: 'numeric', month: 'long' })}">
      <defs><linearGradient id="cpp-fill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${COLOR}" stop-opacity=".34"/><stop offset="1" stop-color="${COLOR}" stop-opacity="0"/></linearGradient></defs>
      ${grid}<path d="${area(line)}" fill="url(#cpp-fill)"/><path d="${area(future)}" fill="url(#cpp-fill)" opacity=".35"/>
      <path d="${path(line)}" fill="none" stroke="${COLOR}" stroke-width="2" stroke-linejoin="round"/>
      <path d="${path(future)}" fill="none" stroke="${COLOR}" stroke-width="2" stroke-dasharray="6 5"/>
      <path class="now" d="M${x(now)} ${T}V${H - B}"/><text x="${x(now)}" y="${T - 6}" text-anchor="middle">Now</text>
      <circle cx="${x(now)}" cy="${y(value)}" r="4" fill="${COLOR}"/></svg>`;
  }

  function poolCard(accounts, now) {
    const has = (id) => accounts.some((one) => one.windows[id]);
    const ids = ['7d', 'fable', '5h'].filter(has);
    const head = `<div class="row">${MARK}<h2>Claude</h2><span class="muted">${accounts.length} account${accounts.length === 1 ? '' : 's'}</span>`;
    if (!ids.length) return `<section class="card">${head}</div><p class="muted">No limits seen yet. They appear after the first request through the proxy, or after Refresh.</p></section>`;
    const id = ids.includes(ui.window) ? ui.window : ids[0];
    const known = accounts.filter((one) => one.windows[id]);
    const total = (key) => accounts.reduce((sum, one) => sum + (one.windows[key]?.left ?? 0), 0);
    const burns = known.map((one) => burnRate(one.windows[id].series, id, ui.hours, now));
    const burn = burns.reduce((sum, one) => sum + one.rate, 0);
    const [least, most] = [Math.min(...burns.map((one) => one.ms ?? 0)), Math.max(...burns.map((one) => one.ms ?? 0))];
    const over = span(least) === span(most) ? span(most) : `${span(least)} to ${span(most)}`;
    const [past, ahead] = id === '5h' ? [12 * HOUR, DAY] : [4 * DAY, 10 * DAY];
    const [from, end, max] = [now - past, now + ahead, known.length * 100];
    const states = known.map((one) => one.windows[id]);
    const { points, empty } = forecast(states, id, burn * ui.factor, now, end);
    const resets = states.filter((one) => one.reset).sort((a, b) => a.reset - b.reset);
    const all = states.map((one) => one.series);
    let line = recorded(all, id, from, now);
    let future = points;
    let top = max;
    if (ui.view === 'drain') {
      const size = id === '5h' ? HOUR / 2 : 3 * HOUR;
      const start = line[0][0];
      line = [];
      for (let t = start; t < now; t += size) {
        const to = Math.min(now, t + size);
        const rate = all.reduce((sum, series) => sum + drained(series, id, t, to), 0) / ((to - t) / HOUR);
        line.push([t, rate], [to, rate]);
      }
      future = [[now, burn * ui.factor], [end, burn * ui.factor]];
      top = Math.max(1, ...line.map((p) => p[1]), burn * ui.factor) * 1.15;
    }
    const missing = accounts.length - known.length;
    return `<section class="card">${head}<span class="push seg">${ids.map((key) => button('window', key, `${WINDOWS[key]} <span class="muted">${pct(total(key))}</span>`, key === id)).join('')}</span></div>
      <div class="row"><span><span class="big">${pct(total(id))}</span> <span class="muted">of ${max}%${missing ? ` · ${missing} without data` : ''}</span></span>
      <div class="stats"><div><span class="muted">Pool empty</span>${empty === now ? 'Now' : empty ? moment(empty) : id === '5h' ? 'Not in 24 hours' : 'Not in 10 days'}</div>
      <div><span class="muted">Next reset</span>${resets.length ? `+${pct(100 - resets[0].left)} · ${moment(resets[0].reset)}` : '–'}</div>
      <div><span class="muted">${least ? `Burn, measured over ${over}` : 'Burn, average (little history)'}</span>${rateText(burn)}</div></div></div>
      ${chart(id, line, future, top, now, from, end)}</section>`;
  }

  const ago = (ms) => (ms < 60e3 ? 'just now' : `${span(ms)} ago`);

  function meter(id, window, now) {
    if (!window) return '<span class="muted">–</span>';
    return `${pct(window.left)} left<div class="bar"><i style="width:${window.left}%"></i></div><small>${window.reset ? `Resets in ${span(window.reset - now)}` : id === '5h' ? 'No window open' : 'No reset time'}</small><small>Measured ${ago(now - window.seen)}</small>`;
  }

  function table(accounts, now) {
    const ids = ['7d', 'fable', '5h'].filter((id) => accounts.some((one) => one.windows[id]));
    const rows = accounts.map(({ file, windows, live: state }) => {
      const name = file.note || file.email || file.name;
      const status = file.disabled ? ' · disabled' : Object.keys(windows).length ? '' : ' · no data yet';
      const count = state?.resets?.reduce((sum, one) => sum + one.resets_left, 0);
      const ends = state?.resets?.map((one) => time(one.ends_at)).filter(Boolean).sort((a, b) => a - b)[0];
      return `<tr><td><span class="name">${esc(ui.emails ? name : maskEmails(name))}</span><small>Claude${status}</small>${state?.error ? `<small class="alert">Refresh failed: ${esc(state.error)}</small>` : ''}</td>
        ${ids.map((id) => `<td data-label="${COLUMNS[id]}">${meter(id, windows[id], now)}</td>`).join('')}
        <td data-label="Resets">${state?.resets ? `${count} left${ends ? `<small>Expires in ${span(ends - now)}</small>` : ''}` : '<span class="muted">–</span>'}</td>
        <td>${button('one', file.auth_index, '↻', undefined, `aria-label="Refresh this account" title="Refresh this account" ${busy || file.disabled ? 'disabled' : ''}`)}</td></tr>`;
    });
    return `<section class="card"><div class="row">${MARK}<h2>Claude</h2><span class="muted">${accounts.length}</span></div>
      <table><thead><tr><th>Credential</th>${ids.map((id) => `<th>${COLUMNS[id]}</th>`).join('')}<th>Resets</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></section>`;
  }

  function page(now) {
    const samples = loadSamples();
    const accounts = files.map((file) => accountOf(file, samples, now));
    const loaded = accounts.filter((one) => Object.keys(one.windows).length).length;
    const active = accounts.filter((one) => !one.file.disabled);
    return `<header class="row"><h1>Quota Management</h1><span class="muted">${files.length} credentials · ${loaded} loaded</span>
      <span class="push row">${button('official', '', 'Official view', undefined, 'class="soft" title="Original cards, with the reset buttons"')}${button('emails', '', ui.emails ? 'Hide emails' : 'Show emails', undefined, 'class="soft"')}${button('all', '', busy ? 'Refreshing…' : '↻ Refresh', undefined, `class="solid" ${busy ? 'disabled' : ''}`)}</span></header>
      <div class="row tools">${seg('view', [['left', 'Remaining'], ['drain', 'Drain rate']], ui.view)}<span class="muted">Burn rate</span>${seg('hours', [[1, '1h'], [3, '3h'], [6, '6h']], ui.hours)}
      <label class="row"><span class="muted">Future usage</span><select data-act="factor">${[[0, 'None'], [0.5, 'Half'], [1, 'Same as now'], [1.5, '1.5× as much'], [2, 'Double']].map(([value, label]) => `<option value="${value}" ${value === ui.factor ? 'selected' : ''}>${label}</option>`).join('')}</select></label></div>
      ${error ? `<p class="alert" role="alert">${esc(error)}</p>` : ''}
      ${active.length ? poolCard(active, now) : ''}
      ${files.length ? table(accounts, now) : ''}`;
  }

  function render() {
    const html = document.documentElement;
    const main = document.querySelector('.main-content');
    let box = document.getElementById('cpp-quota');
    // Without a session or on an error the official page stays visible.
    if (!onQuota() || !auth || !main || (!files.length && !error)) {
      html.classList.remove('cpp-on');
      if (box) box.hidden = true;
      return;
    }
    try {
      if (!box) {
        box = document.createElement('div');
        box.id = 'cpp-quota';
        box.addEventListener('click', act);
        box.addEventListener('change', act);
      }
      const content = ui.official ? button('official', '', '← Quota overview', undefined, 'class="soft"') : page(Date.now());
      if (box.parentNode !== main) main.prepend(box);
      if (box.cppHtml !== content) {
        const focus = box.contains(document.activeElement) ? document.activeElement.dataset : null;
        box.innerHTML = content;
        box.cppHtml = content;
        if (focus) [...box.querySelectorAll(`[data-act="${focus.act}"]`)].find((el) => el.dataset.value === focus.value)?.focus();
      }
      box.hidden = false;
      html.classList.toggle('cpp-on', !ui.official);
    } catch (cause) {
      html.classList.remove('cpp-on');
      if (box) box.hidden = true;
      console.error('cli-proxy-panel overlay:', cause);
    }
  }

  function act(event) {
    const target = event.target.closest('[data-act]');
    if (!target || (target.tagName === 'SELECT') !== (event.type === 'change')) return;
    const { act: name, value } = target.dataset;
    if (name === 'official') ui.official = !ui.official;
    else if (name === 'emails') ui.emails = !ui.emails;
    else if (name === 'all') return void refresh(files);
    else if (name === 'one') return void refresh(files.filter((file) => file.auth_index === value));
    else if (name === 'factor') ui.factor = +target.value;
    else if (name === 'hours') ui.hours = +value;
    else ui[name] = value;
    render();
  }

  function route() {
    if (/^#\/login/.test(location.hash)) {
      auth = null;
      files = [];
      live.clear();
    }
    render();
    if (onQuota()) poll();
  }
  addEventListener('hashchange', route);
  addEventListener('popstate', route);
  addEventListener('resize', render);
  document.addEventListener('visibilitychange', () => document.hidden || poll());
  setInterval(poll, 60e3);
  // React Router changes the URL without an event, and React may replace .main-content.
  let last = '';
  setInterval(() => {
    const main = document.querySelector('.main-content');
    const key = location.hash + (main?.contains(document.getElementById('cpp-quota')) ?? '');
    if (key === last) return;
    last = key;
    route();
  }, 150);
})();
