import { test } from 'node:test';
import assert from 'node:assert';
import { MonitorDatabase } from '../../src/db/database.js';
import { PublicProbe } from '../../src/monitor/publicProbe.js';

const URL_HTTPS = 'https://103.9.78.67.sslip.io/v1/health/ready';
const RUNBOOK = 'https://github.com/trungtn87/11ship/blob/main/ops/runbooks/m12-vps-rebuild-20261201.md';
const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 1, 2, 0, 0);

/** Scripted fetch: each entry is an HTTP status number or an Error to throw. The last entry repeats. */
function scriptedFetch(script) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const next = script[Math.min(calls.length - 1, script.length - 1)];
    if (next instanceof Error) throw next;
    return { status: next };
  };
  return { fn, calls };
}

function harness({ script = [200], certDays = 30, certFail = false, url = URL_HTTPS, enabled = true, clock = { t: NOW }, db = new MonitorDatabase(':memory:') } = {}) {
  const fetchStub = scriptedFetch(script);
  const sent = [];
  const certCalls = [];
  const certFn = async (args) => {
    certCalls.push(args);
    if (certFail) throw new Error('handshake failed');
    return clock.t + certDays * DAY;
  };
  const make = () => new PublicProbe({
    db,
    config: { enabled, url, timeoutMs: 1000, failuresToAlert: 3, successesToRecover: 2, certMinDays: 7 },
    runbookUrl: RUNBOOK,
    dispatch: async (key, payload) => {
      sent.push({ key, payload });
    },
    fetchFn: fetchStub.fn,
    certFn,
    now: () => clock.t,
  });
  return { probe: make(), make, db, sent, fetchStub, certCalls, clock };
}

const minute = 60000;

test('public probe: HTTP 200 never raises an alert', async () => {
  const h = harness({ script: [200] });
  for (let i = 0; i < 5; i++) await h.probe.tick();
  assert.strictEqual(h.sent.length, 0);
  assert.strictEqual(h.fetchStub.calls[0].url, URL_HTTPS);
  assert.strictEqual(h.fetchStub.calls[0].init.redirect, 'manual');
});

test('public probe: two failures stay silent, the third raises ONE outage alert with the recovery runbook', async () => {
  const h = harness({ script: [503] });
  await h.probe.tick();
  await h.probe.tick();
  assert.strictEqual(h.sent.length, 0, 'no alert before 3 failures in a row');
  await h.probe.tick();
  assert.strictEqual(h.sent.length, 1);
  const alert = h.sent[0].payload;
  assert.match(alert.description, /HTTP_503|mã HTTP_503/);
  const steps = alert.fields.find((f) => f.name === 'Việc cần làm ngay');
  assert.ok(steps, 'outage alert carries the recovery steps');
  assert.match(steps.value, /Xem bảng điều khiển VinaHost/);
  assert.match(steps.value, /khởi động lại máy/);
  assert.match(steps.value, /15 phút/);
  assert.ok(steps.value.includes(RUNBOOK), 'runbook link is included');
  assert.match(steps.value, /báo nhầm do đứt mạng/);
  assert.ok(steps.value.includes('https://103.9.78.67.sslip.io/v1/health/ready'), 'tells the operator to try the public API');
  // Further failures do not repeat the alert.
  await h.probe.tick();
  await h.probe.tick();
  assert.strictEqual(h.sent.length, 1);
});

test('public probe: a timeout, a network error and a redirect all count as not reachable', async () => {
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const tls = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
  const h = harness({ script: [abort, refused, tls, 302] });
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await h.probe.checkHttp()).code);
  assert.deepStrictEqual(codes, ['TIMEOUT', 'NETWORK', 'TLS', 'HTTP_302']);
});

test('public probe: two successes in a row after an outage raise ONE recovery alert', async () => {
  const h = harness({ script: [500, 500, 500, 200, 200, 200] });
  for (let i = 0; i < 3; i++) await h.probe.tick();
  assert.strictEqual(h.sent.length, 1);
  await h.probe.tick(); // first success: not yet recovered
  assert.strictEqual(h.sent.length, 1);
  await h.probe.tick(); // second success: recovered
  assert.strictEqual(h.sent.length, 2);
  assert.match(h.sent[1].payload.title, /Đã truy cập lại/);
  await h.probe.tick();
  assert.strictEqual(h.sent.length, 2, 'no further messages after recovery');
});

test('public probe: state survives a restart (failures counted across two instances)', async () => {
  const h = harness({ script: [503] });
  await h.probe.tick();
  await h.probe.tick();
  const restarted = h.make(); // same database, new process
  await restarted.tick();
  assert.strictEqual(h.sent.length, 1, 'the third failure across the restart raises the alert once');
});

test('public probe: a certificate expiring within 7 days raises one warning and one renewal message', async () => {
  const h = harness({ script: [200], certDays: 5 });
  await h.probe.tick();
  await h.probe.tick();
  assert.strictEqual(h.sent.length, 1);
  assert.match(h.sent[0].payload.title, /Chứng chỉ TLS.*sắp hết hạn/);
  h.sent.length = 0;
  h.certCalls.length = 0;
  // Renewed: more than 7 days left
  const renewed = harness({ script: [200], certDays: 60, db: h.db, clock: h.clock });
  await renewed.probe.tick();
  assert.strictEqual(renewed.sent.length, 1);
  assert.match(renewed.sent[0].payload.title, /đã được gia hạn/);
  await renewed.probe.tick();
  assert.strictEqual(renewed.sent.length, 1);
});

test('public probe: a certificate check that cannot run raises no alert and does not stop the HTTP check', async () => {
  const h = harness({ script: [200], certFail: true });
  const result = await h.probe.tick();
  assert.strictEqual(result.http.ok, true);
  assert.strictEqual(result.certDaysLeft, null);
  assert.strictEqual(h.sent.length, 0);
});

test('public probe: disabled probe never calls the network', async () => {
  const h = harness({ script: [503], enabled: false });
  assert.strictEqual(await h.probe.tick(), null);
  assert.strictEqual(h.fetchStub.calls.length, 0);
  assert.strictEqual(h.certCalls.length, 0);
});

test('public probe: plain http URL (test-only) skips the certificate check', async () => {
  const h = harness({ script: [200], url: 'http://127.0.0.1:3000/v1/health/ready' });
  await h.probe.tick();
  assert.strictEqual(h.certCalls.length, 0);
});
