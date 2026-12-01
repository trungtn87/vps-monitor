// Optional Vibe applications are explicit, not inferred from another container.
// URLs are restricted to Vibe public HTTPS domains and the named project endpoint to prevent SSRF.
const GAU_APP={id:'nha-cua-gau',name:'Nhà Của Gấu',resourcesUrl:'https://gaufamily.io.vn/api/monitor/resources'};
export function parseVibeExtraApps(raw='') {
  if (!raw) return [];
  if (raw.length > 6000) throw new Error('VIBE_EXTRA_APPS_JSON_TOO_LARGE');
  let data;
  try { data=JSON.parse(raw); } catch { throw new Error('VIBE_EXTRA_APPS_JSON_INVALID'); }
  if (!Array.isArray(data) || data.length > 8) {
    throw new Error('VIBE_EXTRA_APPS_JSON_MUST_BE_ARRAY_UP_TO_8');
  }
  const ids=new Set(['autotrade','vps-monitor']);
  return data.map(app=>{
    if (!app || typeof app !== 'object' || Array.isArray(app) ||
        typeof app.id!=='string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(app.id) ||
        typeof app.name!=='string' ||
        !app.name.trim() || app.name.length > 64) {
      throw new Error('VIBE_EXTRA_APP_INVALID');
    }
    const legacy=app.id==='11local';
    const id=legacy?GAU_APP.id:app.id;
    if (ids.has(id)) throw new Error('VIBE_EXTRA_APP_INVALID');
    ids.add(id);
    const resourceUrl=app.resourcesUrl || '';
    if (resourceUrl) {
      if (typeof resourceUrl!=='string') throw new Error('VIBE_EXTRA_APP_URL_INVALID');
      let u;
      try { u=new URL(resourceUrl); } catch { throw new Error('VIBE_EXTRA_APP_URL_INVALID'); }
      if (u.protocol!=='https:' || !(u.hostname.endsWith('.vnws.com') || (app.id==='nha-cua-gau' && u.hostname==='gaufamily.io.vn' && u.pathname==='/api/monitor/resources') || (app.id==='11local' && u.hostname==='11local.vn' && u.pathname==='/api/monitor/resources')) ||
          u.username || u.password || u.port || u.search || u.hash ||
          !['/monitor/resources','/api/monitor/resources'].includes(u.pathname)) {
        throw new Error('VIBE_EXTRA_APP_URL_NOT_ALLOWED');
      }
    }
    // Migrate the retired project's configuration, not its metrics or history.
    if (legacy) return {...GAU_APP};
    return {id,name:app.name.trim(),resourcesUrl:resourceUrl};
  });
}

export function loadConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'production';
  const serverId = env.SERVER_ID || 'vinahost';
  const isVinaHost = serverId.toLowerCase() === 'vinahost';

  const heartbeatSecret = env.HEARTBEAT_SECRET || (nodeEnv === 'test' ? 'test-shared-secret-at-least-32-chars-long' : '');
  const dashboardPass = env.DASHBOARD_PASS || '';
  const apiToken = env.API_TOKEN || '';
  const requireTls = env.REQUIRE_TLS === 'true' || env.REQUIRE_TLS === '1';
  const allowInsecureHttp = env.ALLOW_INSECURE_HTTP === 'true' || env.ALLOW_INSECURE_HTTP === '1';
  // Vibe Hosting terminates public HTTPS before forwarding private HTTP to the app.
  // Explicit opt-in only; the runtime must never expose its container port directly.
  const vibeHosting = env.VIBE_HOSTING === 'true';
  const trustedPlatformProxy = env.TRUSTED_PLATFORM_PROXY === 'true';
  const publicDashboard = env.PUBLIC_DASHBOARD === 'true';
  const dbBackend = env.DB_BACKEND || (vibeHosting && nodeEnv === 'production' ? 'supabase_postgres' : 'sqlite');
  const databaseUrl = env.DATABASE_URL || '';
  // This repository's Nhân Hòa deployment belongs to account 81.
  // Use the exact provider API observed by the owner; never browser cookies.
  // No requests are made by unit tests or VinaHost.
  const vibeQuotaEnabled = vibeHosting && serverId === 'nhanhoa' &&
    nodeEnv === 'production' && env.VIBE_QUOTA_DISABLED !== 'true';
  const vibeQuotaUserId = env.VIBE_QUOTA_USER_ID || (vibeQuotaEnabled ? '81' : '');
  const vibeQuotaUrl = env.VIBE_QUOTA_URL || (vibeQuotaEnabled
    ? 'https://vibe-api3.nhanhoa.com:8443/api/vibe/stats/poll?userId=81'
    : '');
  const host = env.HOST || (nodeEnv === 'production' && !requireTls ? '127.0.0.1' : '0.0.0.0');

  // Fail-closed security validation in production
  if (nodeEnv === 'production') {
    if (!heartbeatSecret || heartbeatSecret === 'dev-secret-change-in-production' || heartbeatSecret.length < 32) {
      throw new Error('[SECURITY FATAL] HEARTBEAT_SECRET must be set and contain at least 32 characters in production.');
    }
    if (vibeHosting && dbBackend !== 'supabase_postgres') {
      throw new Error('[DB CONFIG ERROR] Production Vibe requires DB_BACKEND=supabase_postgres; SQLite is not supported.');
    }
    if (dbBackend === 'supabase_postgres' && !databaseUrl) {
      throw new Error('[DB CONFIG ERROR] DATABASE_URL required for Supabase PostgreSQL.');
    }
    if (publicDashboard && (!vibeHosting || !trustedPlatformProxy)) {
      throw new Error('[SECURITY FATAL] PUBLIC_DASHBOARD=true is allowed only for Vibe behind the configured HTTPS platform proxy.');
    }
    if (!publicDashboard && !dashboardPass && !apiToken) {
      throw new Error('[SECURITY FATAL] DASHBOARD_PASS or API_TOKEN must be configured in production (fail-closed authentication).');
    }
    if (vibeHosting && (!trustedPlatformProxy || requireTls || host !== '0.0.0.0')) {
      throw new Error('[SECURITY FATAL] VIBE_HOSTING needs TRUSTED_PLATFORM_PROXY=true, REQUIRE_TLS=false, HOST=0.0.0.0 behind the platform HTTPS ingress.');
    }
    // Review Round 3: Prevent unencrypted public HTTP when terminating TLS via reverse proxy
    if (!requireTls && host === '0.0.0.0' && !allowInsecureHttp && !(vibeHosting && trustedPlatformProxy)) {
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

  // Public HTTPS probe runs ONLY when PUBLIC_PROBE_ENABLED is explicitly true (or 1). Unset or any other value = off.
  const publicProbeEnabled = ['true', '1'].includes((env.PUBLIC_PROBE_ENABLED || 'false').toLowerCase());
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
    vibeHosting,
    vibeQuotaUrl,
    vibeQuotaAccessToken: env.VIBE_QUOTA_ACCESS_TOKEN || '',
    vibeQuotaUserId,
    publicDashboard,
    dbBackend,
    databaseUrl,
    // Customer-confirmed Vibe Starter plan; separate from measured app use.
    vibePlanCpuVcpu: parseFloat(env.VIBE_PLAN_CPU_VCPU || '1'),
    vibePlanRamMb: parseFloat(env.VIBE_PLAN_RAM_MB || '2048'),
    vibeExtraApps: vibeHosting && serverId === 'nhanhoa'
      ? parseVibeExtraApps(env.VIBE_EXTRA_APPS_JSON || JSON.stringify([GAU_APP]))
      : [],
    metricScope: vibeHosting ? 'CONTAINER' : 'HOST',
    peerMetricScope: env.PEER_METRIC_SCOPE || 'HOST',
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
    // Require 3 successive failed monitoring checks before Discord.
    connectionAlertConsecutiveCount: 3,
    startupGraceSec: parseInt(env.STARTUP_GRACE_SEC || env.DISCONNECT_THRESHOLD_SEC || '180', 10),

    // App Health Endpoint (local service on this VPS)
    appServiceId: env.APP_SERVICE_ID || (isVinaHost ? '11ship' : 'autotrade'),
    appServiceName: env.APP_SERVICE_NAME || (isVinaHost ? '11Ship Backend' : 'AutoTrade Bot'),
    // The existing AutoTrade Vibe app is a separate deployed container.
    // Check the engine's real data readiness rather than just dashboard HTTP.
    // An explicit APP_HEALTH_URL (including empty via APP_HEALTH_DISABLED=true)
    // always takes priority over the known Vibe default.
    appHealthUrl: env.APP_HEALTH_DISABLED === 'true' ? ''
      : (env.APP_HEALTH_URL || (vibeHosting && serverId === 'nhanhoa'
        ? 'https://vibetpmzwpxt5.vibe3.vnws.com/engine/health'
        : '')),
    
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
