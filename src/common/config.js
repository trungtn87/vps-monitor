export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'production';
  const serverId = env.SERVER_ID || 'vinahost';
  const isVinaHost = serverId.toLowerCase() === 'vinahost';

  const heartbeatSecret = env.HEARTBEAT_SECRET || (nodeEnv === 'test' ? 'test-shared-secret-at-least-32-chars-long' : '');
  const dashboardPass = env.DASHBOARD_PASS || '';
  const apiToken = env.API_TOKEN || '';
  const requireTls = env.REQUIRE_TLS === 'true' || env.REQUIRE_TLS === '1';
  const allowInsecureHttp = env.ALLOW_INSECURE_HTTP === 'true' || env.ALLOW_INSECURE_HTTP === '1';
  const host = env.HOST || (nodeEnv === 'production' && !requireTls ? '127.0.0.1' : '0.0.0.0');

  // Fail-closed security validation in production
  if (nodeEnv === 'production') {
    if (!heartbeatSecret || heartbeatSecret === 'dev-secret-change-in-production' || heartbeatSecret.length < 32) {
      throw new Error('[SECURITY FATAL] HEARTBEAT_SECRET must be set and contain at least 32 characters in production.');
    }
    if (!dashboardPass && !apiToken) {
      throw new Error('[SECURITY FATAL] DASHBOARD_PASS or API_TOKEN must be configured in production (fail-closed authentication).');
    }
    // Review Round 3: Prevent unencrypted public HTTP when terminating TLS via reverse proxy
    if (!requireTls && host === '0.0.0.0' && !allowInsecureHttp) {
      throw new Error(
        '[SECURITY FATAL] Binding to 0.0.0.0 with REQUIRE_TLS=false in production exposes unencrypted HTTP to the public internet. ' +
        'Under Nginx/Caddy reverse proxy TLS termination, set HOST=127.0.0.1. ' +
        'If using native HTTPS directly on port 5050, set REQUIRE_TLS=true with valid TLS certificates.'
      );
    }
  }

  // Expiry date is a real operator-supplied value. Production refuses to start without a real date (the example value is never used).
  const expiryDate = env.EXPIRY_DATE || '';
  if (nodeEnv === 'production' && !isRealIsoDate(expiryDate)) {
    throw new Error('[CONFIG FATAL] EXPIRY_DATE must be the real VPS expiry date (YYYY-MM-DD) in production. Do not start with an empty or example value.');
  }

  // Public HTTPS probe: on by default (it runs on the watcher machine); VinaHost sets PUBLIC_PROBE_ENABLED=false.
  const publicProbeEnabled = !['false', '0'].includes((env.PUBLIC_PROBE_ENABLED || 'true').toLowerCase());
  const publicProbeUrl = env.PUBLIC_PROBE_URL || 'https://103.9.78.67.sslip.io/v1/health/ready';
  if (nodeEnv === 'production' && publicProbeEnabled) {
    let secure = false;
    try { secure = new URL(publicProbeUrl).protocol === 'https:'; } catch { secure = false; }
    if (!secure) throw new Error('[CONFIG FATAL] PUBLIC_PROBE_URL must be a valid https:// URL in production.');
  }

  // Parse allowed Discord users & guilds
  const parseList = (str) => str ? str.split(',').map(s => s.trim()).filter(Boolean) : [];

  return {
    nodeEnv,
    
    // Server Identification
    serverId,
    serverName: env.SERVER_NAME || (isVinaHost ? 'VinaHost (11Ship)' : 'Nhân Hòa (AutoTrade)'),
    host,
    port: parseInt(env.PORT || '5050', 10),
    dbPath: env.DB_PATH || (nodeEnv === 'test' ? ':memory:' : './data/monitor.db'),
    
    // TLS / HTTPS Transport
    tlsCertPath: env.TLS_CERT_PATH || '',
    tlsKeyPath: env.TLS_KEY_PATH || '',
    requireTls,

    // Peer Node
    peerServerId: env.PEER_SERVER_ID || (isVinaHost ? 'nhanhoa' : 'vinahost'),
    peerServerName: env.PEER_SERVER_NAME || (isVinaHost ? 'Nhân Hòa (AutoTrade)' : 'VinaHost (11Ship)'),
    peerUrl: env.PEER_URL || '',
    
    // Shared Secret for HMAC-SHA256 Cross-Node Heartbeat
    heartbeatSecret,
    heartbeatIntervalSec: parseInt(env.HEARTBEAT_INTERVAL_SEC || '60', 10),
    disconnectThresholdSec: parseInt(env.DISCONNECT_THRESHOLD_SEC || '180', 10),
    startupGraceSec: parseInt(env.STARTUP_GRACE_SEC || env.DISCONNECT_THRESHOLD_SEC || '180', 10),

    // App Health Endpoint (local service on this VPS)
    appServiceId: env.APP_SERVICE_ID || (isVinaHost ? '11ship' : 'autotrade'),
    appServiceName: env.APP_SERVICE_NAME || (isVinaHost ? '11Ship Backend' : 'AutoTrade Bot'),
    appHealthUrl: env.APP_HEALTH_URL || '',
    
    // Expiry dates (manually configured, YYYY-MM-DD)
    expiryDate,
    peerExpiryDate: env.PEER_EXPIRY_DATE || '',

    // Dashboard Security (Fail-Closed)
    dashboardUser: env.DASHBOARD_USER || 'admin',
    dashboardPass,
    apiToken,

    // Discord Integration
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL || '',
    discordBotToken: env.DISCORD_BOT_TOKEN || '',
    discordChannelId: env.DISCORD_CHANNEL_ID || '', // Finding 9: Distinct channel ID
    discordAppId: env.DISCORD_APP_ID || '',
    discordPublicKey: env.DISCORD_PUBLIC_KEY || '',
    discordAllowedUserIds: parseList(env.DISCORD_ALLOWED_USER_IDS || ''),
    discordAllowedGuildIds: parseList(env.DISCORD_ALLOWED_GUILD_IDS || ''),

    // Thresholds
    cpuThresholdPct: parseFloat(env.CPU_THRESHOLD_PCT || '85'),
    ramThresholdPct: parseFloat(env.RAM_THRESHOLD_PCT || '85'),
    diskThresholdPct: parseFloat(env.DISK_THRESHOLD_PCT || '85'),
    consecutiveThresholdCount: parseInt(env.CONSECUTIVE_THRESHOLD_COUNT || '3', 10),
    
    // Retention
    retentionDays: parseInt(env.RETENTION_DAYS || '30', 10),

    // Recovery runbook linked from Discord alerts (heartbeat loss, public HTTPS failure)
    runbookUrl: env.RUNBOOK_URL || DEFAULT_RUNBOOK_URL,

    // Public HTTPS probe (the watcher checks the public API from outside the VinaHost VPS)
    publicProbe: {
      enabled: publicProbeEnabled,
      url: publicProbeUrl,
      timeoutMs: parseInt(env.PUBLIC_PROBE_TIMEOUT_MS || '10000', 10),
      failuresToAlert: 3,
      successesToRecover: 2,
      certMinDays: parseInt(env.PUBLIC_PROBE_CERT_MIN_DAYS || '7', 10)
    }
  };
}

export const DEFAULT_RUNBOOK_URL = 'https://github.com/trungtn87/11ship/blob/main/ops/runbooks/m12-vps-rebuild-20261201.md';

/** True only for a real calendar date written as YYYY-MM-DD (empty, placeholder text or impossible dates are rejected). */
export function isRealIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = new Date(`${value}T00:00:00Z`).getTime();
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}
