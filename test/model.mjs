// Numbers people act on: check the forecast maths without a browser.
import assert from 'node:assert/strict';
await import('../src/overlay.js');
const m = globalThis.cppModel;
const { HOUR, DAY } = m;
const now = 1_800_000_000_000;

const signals = { 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.3', 'Anthropic-Ratelimit-Unified-7d-Reset': String((now + DAY) / 1000) };
assert.deepEqual(m.passive({ quota: { observed_at: new Date(now).toISOString(), signals } }).windows, { '7d': [70, now + DAY] });
assert.equal(m.passive({ quota: null }), null);

const usage = { seven_day: { utilization: 12, resets_at: new Date(now + DAY).toISOString() }, limits: [{ kind: 'weekly_scoped', percent: 5, resets_at: null, scope: { model: { display_name: 'Fable' } } }] };
assert.deepEqual(m.claudeUsage(usage, now).windows, { '7d': [88, now + DAY], fable: [95, null] });

assert.deepEqual(m.stateAt([40, now], '7d', now + HOUR), [100, now + 7 * DAY]); // passed reset = full
assert.deepEqual(m.stateAt([40, now + 1], '7d', now), [40, now + 1]);

// 10% used in 10 hours, seen only at both ends: 3% belongs to the last 3 hours.
const gap = [[now - 10 * HOUR, 90, now + DAY], [now, 80, now + DAY]];
assert.ok(Math.abs(m.drained(gap, '7d', now - 3 * HOUR, now) - 3) < 1e-9);
assert.ok(Math.abs(m.burnRate(gap, '7d', 3, now).rate - 1) < 1e-9);
assert.equal(m.burnRate([[now, 50, now + 6 * DAY + 14 * HOUR]], '7d', 3, now).rate, 5); // 50% in 10h, average
// A refill is not negative use.
assert.equal(m.drained([[now - 2 * HOUR, 10, now - HOUR], [now, 95, now + 6 * DAY]], '7d', now - 2 * HOUR, now), 5);

const flat = m.forecast([{ left: 50, reset: null }, { left: 100, reset: null }], '7d', 10, now, now + 2 * DAY);
assert.ok(Math.abs(flat.empty - (now + 15 * HOUR)) <= HOUR);
assert.equal(flat.points.at(-1)[1], 0);
const refill = m.forecast([{ left: 50, reset: now + 5 * HOUR }], '7d', 1, now, now + 6 * HOUR);
assert.ok(refill.points.some(([t, v]) => t === now + 5 * HOUR && v === 100));
assert.equal(refill.empty, null);

let samples = m.addSample([], 'a1', { t: now, windows: { '7d': [70.04, now + DAY] } }, now);
assert.deepEqual(samples, [{ a: 'a1', t: now, w: { '7d': [70, now + DAY] } }]);
assert.equal(m.addSample(samples, 'a1', { t: now + 60e3, windows: { '7d': [70, now + DAY] } }, now).length, 1);
assert.equal(m.addSample(samples, 'a1', { t: now + 60e3, windows: { '7d': [69, now + DAY] } }, now).length, 2);
assert.equal(m.maskEmails('claude-jane.doe@example.com.json'), 'c•••@e•••.json');

// Review findings 2026-12-27. Collected, so one run shows every broken one.
const MIN = 60e3;
const failed = [];
const check = (name, test) => { try { test(); } catch (error) { failed.push(`${name}: ${error.message.split('\n')[0]}`); } };
const H5 = (left, reset) => ({ '5h': [left, reset] });

check('1 time per limit, also for an unchanged reading', () => {
  const stored = [{ a: 'a1', t: now - 28 * MIN, w: { '7d': [70, now + DAY], fable: [90, now + DAY] } }];
  const limits = m.limitsOf(stored, 'a1', [{ t: now, windows: { '7d': [70, now + DAY] } }, null], now);
  assert.equal(limits['7d'].seen, now);
  assert.equal(limits.fable.seen, now - 28 * MIN);
  // An older reading never replaces a newer one.
  assert.equal(m.limitsOf(stored, 'a1', [{ t: now - HOUR, windows: { '7d': [99, now + DAY] } }], now)['7d'].left, 70);
});
check('2a expired 5-hour window has no next reset', () => {
  assert.deepEqual(m.stateAt([40, now - 5 * MIN], '5h', now), [100, null]);
});
check('2b same percentage with another reset is a new reading', () => {
  const old = m.addSample([], 'a1', { t: now, windows: H5(100, now + MIN) }, now);
  assert.equal(m.addSample(old, 'a1', { t: now + 2 * MIN, windows: H5(100, null) }, now).length, 2);
  assert.equal(m.addSample(old, 'a1', { t: now + 2 * MIN, windows: H5(100, now + 5 * HOUR) }, now).length, 2);
  assert.equal(m.addSample(old, 'a1', { t: now + 30e3, windows: H5(100, now + MIN + 900) }, now).length, 1); // rounding
});
check('2c forecast opens a 5-hour window only when quota is used', () => {
  const used = m.forecast([{ left: 100, reset: null }], '5h', 10, now, now + 6 * HOUR);
  assert.ok(used.points.some(([t, v]) => t === now + 5 * HOUR && v === 100));
  assert.ok(m.forecast([{ left: 100, reset: null }], '5h', 0, now, now + 6 * HOUR).points.every(([, v]) => v === 100));
});
check('3 burn reports the time it was really measured over', () => {
  const short = m.burnRate([[now - 40 * MIN, 90, now + DAY], [now, 86, now + DAY]], '7d', 6, now);
  assert.ok(Math.abs(short.rate - 6) < 1e-9);
  assert.equal(short.ms, 40 * MIN);
  // Nothing is known after the last reading, so that time does not count.
  const ended = m.burnRate([[now - 3 * HOUR, 90, now + DAY], [now - HOUR, 88, now + DAY]], '7d', 3, now);
  assert.ok(Math.abs(ended.rate - 1) < 1e-9);
  assert.equal(ended.ms, 2 * HOUR);
});
check('4a pool empty is exact', () => {
  const { empty, points } = m.forecast([{ left: 1, reset: null }, { left: 4, reset: null }], '7d', 20, now, now + DAY);
  assert.ok(Math.abs(empty - (now + 15 * MIN)) < 1);
  assert.ok(points.some(([t, v]) => t === empty && v === 0));
});
check('4b an empty pool is empty now', () => {
  assert.equal(m.forecast([{ left: 0, reset: now + DAY }], '7d', 1, now, now + 2 * DAY).empty, now);
});
assert.deepEqual(failed, []);
console.log('model ok');
