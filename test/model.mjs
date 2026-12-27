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
console.log('model ok');
