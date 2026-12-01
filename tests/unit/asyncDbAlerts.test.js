import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MonitorDatabase } from '../../src/db/database.js';
import { AlertEngine } from '../../src/monitor/alertEngine.js';
import { PublicProbe } from '../../src/monitor/publicProbe.js';
import { NodeState } from '../../src/monitor/evaluator.js';

// A stand-in with the SHAPE of the PostgreSQL backend: every database method returns a Promise that settles later. The synchronous SQLite
// database is wrapped, so the same code runs against a backend whose calls must be awaited. Code that forgets an await gets a Promise back
// instead of a row, and these tests catch it.
function asyncDb(db) {
  return new Proxy(db, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args) => new Promise((resolve, reject) => {
        setImmediate(() => {
          try { resolve(value.apply(target, args)); } catch (error) { reject(error); }
        });
      });
    },
  });
}

const VN_NINE = Date.parse('2026-12-01T02:00:00Z'); // 09:00 in Vietnam
const DAY_MS = 86400000;

test('(a) async DB: the still-alive message is sent once per Vietnam day however many cycles run, and reads the peer state', async () => {
  const db = asyncDb(new MonitorDatabase(':memory:'));
  const sent = [];
  const notifier = { sendAlert: async (payload) => (sent.push(payload), true) };
  const evaluator = {
    evaluatePeerHeartbeat: () => ({ state: NodeState.ONLINE, elapsedSec: 0, lastReceivedAt: null, isStartupFailure: false }),
    evaluateResources: () => ({ cpuAlert: false, ramAlert: false, diskAlert: false, metrics: null }),
    evaluateExpiry: () => ({ daysRemaining: null, thresholdHit: null, isOverdue: false }),
  };
  const config = {
    serverId: 'nhanhoa', serverName: 'Nhân Hòa (AutoTrade)', peerServerId: 'vinahost', peerServerName: 'VinaHost (11Ship)',
    disconnectThresholdSec: 180, cpuThresholdPct: 85, ramThresholdPct: 85, diskThresholdPct: 85, consecutiveThresholdCount: 3, expiryDate: '',
  };
  const engine = new AlertEngine({ db, evaluator, notifier, config });
  // The peer's heartbeat state is stored before the still-alive check reads it.
  await db.setAlertState('vinahost:heartbeat', NodeState.ONLINE, 1, null);
  for (let cycle = 0; cycle < 5; cycle += 1) await engine.checkDailyAlive(VN_NINE + cycle * 60000);
  const alive = sent.filter((p) => p.title.includes('vẫn đang hoạt động'));
  assert.equal(alive.length, 1, 'one message for the whole Vietnam day');
  assert.ok(alive[0].fields.some((f) => f.value === NodeState.ONLINE), 'peer state read through the async database');
  await engine.checkDailyAlive(VN_NINE + DAY_MS); // next day: exactly one more
  assert.equal(sent.filter((p) => p.title.includes('vẫn đang hoạt động')).length, 2);
});

test('(b) async DB: the public probe raises one outage alert after 3 failures (also across a restart) and one recovery after 2 successes', async () => {
  const db = asyncDb(new MonitorDatabase(':memory:'));
  const sent = [];
  let status = 503;
  const fetchFn = async () => ({ status });
  const makeProbe = () => new PublicProbe({
    db,
    config: { enabled: true, url: 'https://probe.example.test/v1/health/ready', timeoutMs: 1000, failuresToAlert: 3, successesToRecover: 2, certMinDays: 7 },
    runbookUrl: 'https://example.test/runbook.md',
    dispatch: async (key, payload) => sent.push(payload),
    fetchFn,
    certFn: async () => Date.now() + 60 * DAY_MS,
    now: () => Date.now(),
  });
  const outages = () => sent.filter((p) => p.title.includes('không truy cập được')).length;
  const recoveries = () => sent.filter((p) => p.title.includes('Đã truy cập lại')).length;

  const first = makeProbe();
  await first.tick();
  await first.tick();
  assert.equal(outages(), 0, 'two failures are not yet an outage');
  const restarted = makeProbe(); // a new process, the same database
  await restarted.tick();
  assert.equal(outages(), 1, 'the third failure across the restart raises exactly one alert');
  await restarted.tick();
  assert.equal(outages(), 1, 'a repeated failure is not announced again');

  status = 200;
  await restarted.tick();
  assert.equal(recoveries(), 0, 'one success is not yet a recovery');
  await restarted.tick();
  assert.equal(recoveries(), 1, 'two successes raise exactly one recovery alert');
});
