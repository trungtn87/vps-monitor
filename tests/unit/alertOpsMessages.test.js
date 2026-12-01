import { test } from 'node:test';
import assert from 'node:assert';
import { MonitorDatabase } from '../../src/db/database.js';
import { AlertEngine } from '../../src/monitor/alertEngine.js';
import { NodeState } from '../../src/monitor/evaluator.js';
import { DEFAULT_RUNBOOK_URL } from '../../src/common/config.js';

const RUNBOOK = 'https://github.com/trungtn87/11ship/blob/main/ops/runbooks/m12-vps-rebuild-20261201.md';

function engine({ peerServerId = 'vinahost', peerState = null, evaluation = null } = {}) {
  const db = new MonitorDatabase(':memory:');
  const sent = [];
  const notifier = { sendAlert: async (payload) => (sent.push(payload), true) };
  const evaluator = {
    evaluatePeerHeartbeat: () => evaluation ?? { state: NodeState.ONLINE, elapsedSec: 0, lastReceivedAt: null, isStartupFailure: false },
    evaluateResources: () => ({ cpuAlert: false, ramAlert: false, diskAlert: false, metrics: null }),
    evaluateExpiry: () => ({ daysRemaining: null, thresholdHit: null, isOverdue: false }),
  };
  const config = {
    serverId: 'nhanhoa',
    serverName: 'Nhân Hòa (AutoTrade)',
    peerServerId,
    peerServerName: peerServerId === 'vinahost' ? 'VinaHost (11Ship)' : 'Nhân Hòa (AutoTrade)',
    runbookUrl: RUNBOOK,
    disconnectThresholdSec: 180,
    cpuThresholdPct: 85, ramThresholdPct: 85, diskThresholdPct: 85, consecutiveThresholdCount: 3,
    expiryDate: '',
  };
  if (peerState) db.setAlertState(`${peerServerId}:heartbeat`, peerState, 1, null);
  return { engine: new AlertEngine({ db, evaluator, notifier, config }), db, sent };
}

const DISCONNECTED = { state: NodeState.DISCONNECTED, elapsedSec: 240, lastReceivedAt: '2026-12-01 01:55:00', isStartupFailure: false };

test('primary VPS heartbeat loss: Discord message carries the 3 first steps, the runbook link and the false-alarm note', async () => {
  const { engine: e, sent } = engine({ peerServerId: 'vinahost', evaluation: DISCONNECTED });
  for (let i = 0; i < 3; i += 1) await e.checkPeerHeartbeat(); // this branch confirms a loss over 3 checks before it alerts
  assert.strictEqual(sent.length, 1);
  const steps = sent[0].fields.find((f) => f.name === 'Việc cần làm ngay');
  assert.ok(steps, 'steps field present for the primary VPS');
  const lines = steps.value.split('\n');
  assert.match(lines[0], /^1\. Xem bảng điều khiển VinaHost/);
  assert.match(lines[1], /^2\. Thử khởi động lại máy/);
  assert.match(lines[2], /^3\. Nếu quá 15 phút vẫn chưa lên: làm theo runbook khôi phục\./);
  assert.ok(steps.value.includes(`Runbook: ${RUNBOOK}`));
  assert.match(steps.value, /đứt mạng giữa hai máy/);
});

test('the runbook link defaults to the m12 rebuild runbook on GitHub', () => {
  assert.strictEqual(DEFAULT_RUNBOOK_URL, RUNBOOK);
});

test('loss of the other machine (Nhân Hòa seen from VinaHost) does not get the VinaHost recovery steps', async () => {
  const { engine: e, sent } = engine({ peerServerId: 'nhanhoa', evaluation: DISCONNECTED });
  for (let i = 0; i < 3; i += 1) await e.checkPeerHeartbeat(); // this branch confirms a loss over 3 checks before it alerts
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].fields.find((f) => f.name === 'Việc cần làm ngay'), undefined);
});

test('daily alive message: once per Vietnam day, from 08:00, and the peer state is included', async () => {
  const { engine: e, sent, db } = engine({ peerState: NodeState.ONLINE });
  const at = (iso) => Date.parse(iso);
  await e.checkDailyAlive(at('2026-12-01T00:30:00Z')); // 07:30 VN -> too early
  assert.strictEqual(sent.length, 0);
  await e.checkDailyAlive(at('2026-12-01T02:00:00Z')); // 09:00 VN -> sent
  assert.strictEqual(sent.length, 1);
  assert.match(sent[0].title, /vẫn đang hoạt động/);
  assert.ok(sent[0].fields.some((f) => f.value === '2026-12-01'));
  assert.ok(sent[0].fields.some((f) => f.value === NodeState.ONLINE), 'peer state reported');
  await e.checkDailyAlive(at('2026-12-01T08:00:00Z')); // 15:00 VN same day -> no repeat
  assert.strictEqual(sent.length, 1);
  await e.checkDailyAlive(at('2026-12-02T02:00:00Z')); // next day 09:00 VN -> sent again
  assert.strictEqual(sent.length, 2);
  assert.ok(db.getAlertState('nhanhoa:daily_alive'));
});

test('daily alive message is not repeated after a restart on the same day', async () => {
  const { engine: first, db, sent } = engine();
  await first.checkDailyAlive(Date.parse('2026-12-01T02:00:00Z'));
  const restarted = new AlertEngine({ db, evaluator: first.evaluator, notifier: first.notifier, config: first.config });
  await restarted.checkDailyAlive(Date.parse('2026-12-01T05:00:00Z'));
  assert.strictEqual(sent.length, 1);
});
