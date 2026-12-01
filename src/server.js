import http from 'node:http';
import https from 'node:https';
import { readFileSync, existsSync } from 'node:fs';
import { loadConfig } from './common/config.js';
import { logger } from './common/logger.js';
import { MonitorDatabase } from './db/database.js';
import { PgMonitorDatabase } from './db/pgDatabase.js';
import { SystemCollector } from './agent/collector.js';
import { VibeContainerCollector } from './agent/vibeContainerCollector.js';
import { VibeQuotaClient } from './agent/vibeQuotaClient.js';
import { AutoTradeContainerClient, composeVibeContainerSum } from './agent/autoTradeContainerClient.js';
import { ExtraVibeAppClient } from './agent/extraVibeAppClient.js';
import { AppHealthChecker } from './agent/appHealth.js';
import { HeartbeatClient } from './monitor/heartbeatClient.js';
import { HeartbeatReceiver } from './monitor/heartbeatReceiver.js';
import { MonitorEvaluator } from './monitor/evaluator.js';
import { AlertEngine } from './monitor/alertEngine.js';
import { PublicProbe } from './monitor/publicProbe.js';
import { DiscordNotifier } from './discord/notifier.js';
import { DiscordCommands } from './discord/commands.js';
import { DiscordInteractionsHandler } from './discord/interactions.js';
import { AuthGuard } from './web/auth.js';
import { HttpRouter } from './web/routes.js';

export async function createServer(customEnv = null) {
  if (!customEnv && existsSync('.env') && typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile('.env');
    } catch {
      // ignore parse errors
    }
  }
  const config = loadConfig(customEnv || process.env);
  const serviceStartedAt = Date.now();
  logger.info(`Starting VPS Monitor V1 on [${config.serverName}] (ID: ${config.serverId})`);

  // Vibe always uses its own dedicated Supabase PostgreSQL project.
  // VinaHost keeps its existing local SQLite implementation.
  const db = config.dbBackend === 'supabase_postgres'
    ? await new PgMonitorDatabase(config.databaseUrl, { testMode: config.nodeEnv === 'test' }).init()
    : new MonitorDatabase(config.dbPath);

  // 2. Register Local and Peer Servers
  await db.upsertServer({
    serverId: config.serverId,
    name: config.serverName,
    host: config.host,
    port: config.port,
    role: 'PRIMARY',
    expiryDate: config.expiryDate,
    isLocal: true
  });

  await db.upsertServer({
    serverId: config.peerServerId,
    name: config.peerServerName,
    host: config.peerUrl,
    port: config.port,
    role: 'PRIMARY',
    expiryDate: config.peerExpiryDate,
    isLocal: false
  });

  // 3. Register Local App Service (11Ship or AutoTrade)
  await db.upsertService({
    serviceId: config.appServiceId,
    serverId: config.serverId,
    name: config.appServiceName,
    healthUrl: config.appHealthUrl,
    status: config.appHealthUrl ? 'UNKNOWN' : 'DISABLED'
  });

  // Register each extra hosted application independently for health monitoring.
  for (const app of config.vibeExtraApps || []) {
    await db.upsertService({
      serviceId:app.id, serverId:config.serverId, name:app.name,
      healthUrl:app.resourcesUrl || '',
      status:app.resourcesUrl ? 'UNKNOWN' : 'DISABLED'
    });
  }

  // 4. Initialize Components
  const collector = config.vibeHosting ? new VibeContainerCollector() : new SystemCollector();
  // Nhân Hòa's two independent Vibe apps; read-only, fixed public HTTPS URL.
  const autoTradeUsageClient = config.vibeHosting && config.serverId === 'nhanhoa'
    ? new AutoTradeContainerClient() : null;
  const extraVibeApps = config.vibeExtraApps || [];
  const extraUsageClients = extraVibeApps.map(app => app.resourcesUrl
    ? new ExtraVibeAppClient(app) : null);
  const appChecker = new AppHealthChecker(
    config.appServiceId,
    config.appServiceName,
    config.appHealthUrl
  );

  const heartbeatReceiver = new HeartbeatReceiver({
    serverId: config.serverId,
    heartbeatSecret: config.heartbeatSecret,
    db
  });

  // Finding 4: Track serviceStartedAt for boot-time grace evaluation
  const evaluator = new MonitorEvaluator({ db, config, serviceStartedAt });

  // Finding 9: Use distinct discordChannelId, not discordAppId
  const notifier = new DiscordNotifier({
    webhookUrl: config.discordWebhookUrl,
    botToken: config.discordBotToken,
    channelId: config.discordChannelId
  });

  const commands = new DiscordCommands({ db, evaluator, config });

  let discordInteractions = null;
  if (config.discordPublicKey) {
    // Finding 9 & Blocker 5: Pass allowlists and nodeEnv for fail-closed validation
    discordInteractions = new DiscordInteractionsHandler({
      publicKey: config.discordPublicKey,
      commands,
      allowedUserIds: config.discordAllowedUserIds,
      allowedGuildIds: config.discordAllowedGuildIds,
      nodeEnv: config.nodeEnv
    });
  }

  // Finding 3: AlertEngine with persistent outbox queue
  const alertEngine = new AlertEngine({ db, evaluator, notifier, config });
  await alertEngine.init();

  // 5. Function to package outgoing metrics for heartbeat
  const getMetricsPayload = async () => {
    const latestMetrics = await db.getLatestMetrics(config.serverId);
    const services = await db.getServicesByServer(config.serverId);
    const primary = services.find(s => s.service_id === config.appServiceId);
    const appService = primary ? {
      serviceId: primary.service_id,
      name: primary.name,
      status: primary.status,
      healthUrl: primary.health_url,
      error: primary.last_error
    } : null;

    // Authenticated heartbeat carries a bounded snapshot, not a provider-wide host metric.
    const peerContainerTotals = config.serverId === 'nhanhoa' && db.getLatestVibeContainerSum
      ? await db.getLatestVibeContainerSum(config.serverId) : null;
    const vibeContainerSum = peerContainerTotals && !peerContainerTotals.isStale
      ? {
          sampledAt: new Date(peerContainerTotals.sampledAt.includes('T')
            ? peerContainerTotals.sampledAt : peerContainerTotals.sampledAt.replace(' ', 'T') + 'Z').toISOString(),
          cpuUsedVcpu: peerContainerTotals.cpuUsedVcpu,
          ramUsedMb: peerContainerTotals.ramUsedMb,
          apps: peerContainerTotals.apps
        } : null;

    if (!latestMetrics) return { appService, metricScope: config.metricScope, vibeContainerSum };

    return {
      metricScope: config.metricScope,
      cpuPct: latestMetrics.cpu_pct,
      ramUsedMb: latestMetrics.ram_used_mb,
      ramTotalMb: latestMetrics.ram_total_mb,
      ramPct: latestMetrics.ram_pct,
      diskUsedGb: latestMetrics.disk_used_gb,
      diskTotalGb: latestMetrics.disk_total_gb,
      diskPct: latestMetrics.disk_pct,
      netRxBytes: latestMetrics.net_rx_bytes,
      netTxBytes: latestMetrics.net_tx_bytes,
      uptimeSec: latestMetrics.uptime_sec,
      appService,
      vibeContainerSum
    };
  };

  const heartbeatClient = new HeartbeatClient({
    serverId: config.serverId,
    peerServerId: config.peerServerId,
    peerUrl: config.peerUrl,
    heartbeatSecret: config.heartbeatSecret,
    getMetricsPayload
  });

  // 6. Router & Web Server
  const authGuard = new AuthGuard({
    user: config.dashboardUser,
    pass: config.dashboardPass,
    apiToken: config.apiToken
  });

  const router = new HttpRouter({
    db,
    evaluator,
    heartbeatReceiver,
    discordInteractions,
    authGuard,
    config
  });

  // Finding 2 & Blocker 1: Native TLS / HTTPS support with permission handling
  let server;
  const isTlsConfigured = Boolean(config.tlsCertPath && config.tlsKeyPath);

  if (isTlsConfigured) {
    if (!existsSync(config.tlsCertPath) || !existsSync(config.tlsKeyPath)) {
      const err = new Error(`[TLS CONFIG ERROR] Configured TLS certificate or key file not found: cert=${config.tlsCertPath}, key=${config.tlsKeyPath}`);
      logger.error(err.message);
      if (config.requireTls && config.nodeEnv === 'production') throw err;
    } else {
      try {
        const cert = readFileSync(config.tlsCertPath);
        const key = readFileSync(config.tlsKeyPath);
        server = https.createServer({ cert, key }, (req, res) => {
          Promise.resolve(router.handleRequest(req, res)).catch(err => {
            logger.error('Monitor request failed:', err);
            if (!res.headersSent) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Monitor database temporarily unavailable' }));
            } else if (!res.writableEnded) {
              res.end();
            }
          });
        });
        logger.info('TLS certificate and key loaded successfully. Starting HTTPS server.');
      } catch (err) {
        if (err.code === 'EACCES') {
          logger.error(
            `[SECURITY PERMISSION ERROR] Service user 'vpsmon' cannot read TLS key (${config.tlsKeyPath}).\n` +
            `Root-owned Let's Encrypt keys (/etc/letsencrypt/live/...) are mode 0600 root:root.\n` +
            `Remedy: Copy certs to /etc/vps-monitor/certs/ owned by vpsmon:vpsmon (chmod 600),\n` +
            `or terminate TLS via Nginx / Caddy reverse proxy on port 443/5050.`
          );
        }
        throw err;
      }
    }
  }

  if (!server) {
    if (config.requireTls && config.nodeEnv === 'production') {
      throw new Error('[SECURITY FATAL] REQUIRE_TLS is enabled but TLS certificates could not be loaded.');
    }
    server = http.createServer((req, res) => {
      Promise.resolve(router.handleRequest(req, res)).catch(err => {
        logger.error('Monitor request failed:', err);
        if (!res.headersSent) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Monitor database temporarily unavailable' }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
  }

  // Optional provider quota API. If access is not approved/available,
  // keep original container metrics and never claim hosting-wide totals.
  const quotaClient = config.vibeHosting && config.vibeQuotaUrl
    ? new VibeQuotaClient({
        url: config.vibeQuotaUrl,
        token: config.vibeQuotaAccessToken,
        expectedUserId: config.vibeQuotaUserId
      }) : null;
  let quotaTimer = null;
  const runQuotaCycle = async () => {
    if (!quotaClient) return;
    try {
      const quota = await quotaClient.read();
      await db.insertHostingQuota(config.serverId, quota);
    } catch (err) {
      logger.warn(`Vibe hosting quota collection unavailable: ${String(err.message).slice(0,90).replace(/[^A-Z0-9_ ]/gi, '')}`);
    }
  };

  // 7. Interval Loops
  let agentTimer = null;
  let heartbeatTimer = null;
  let alertTimer = null;
  let retentionTimer = null;
  let publicProbeTimer = null;

  // Local metric collection & app health check routine
  const runAgentCycle = async () => {
    try {
      const metrics = collector.collect(config.serverId);
      await db.insertMetrics(metrics);

      // Check app health
      const appRes = await appChecker.check();
      await db.upsertService({
        serviceId: config.appServiceId,
        serverId: config.serverId,
        name: config.appServiceName,
        healthUrl: config.appHealthUrl,
        status: appRes.status,
        lastCheck: new Date().toISOString(),
        lastError: appRes.error
      });

      if (autoTradeUsageClient) {
        const unavailable = app => ({ appId:app.id, name:app.name,
          ramUsedMb:null, cpuVcpu:null, ramLimitMb:null, sampledAt:null, status:'UNAVAILABLE' });
        let remote;
        try { remote = await autoTradeUsageClient.read(); }
        catch (err) {
          logger.warn('AutoTrade metrics unavailable '+String(err.message).slice(0,70));
          remote=unavailable({id:'autotrade',name:'AutoTrade'});
        }
        const extras=await Promise.all(extraVibeApps.map(async (app,i) => {
          if(!extraUsageClients[i]) return unavailable(app);
          let result, status, lastError=null;
          try {
            result=await extraUsageClients[i].read();
            status='HEALTHY';
          } catch (err) {
            result=unavailable(app);
            status='UNREACHABLE';
            lastError=String(err.message).replace(/[^A-Za-z0-9_ -]/g,'').slice(0,100);
            logger.warn('Extra app '+app.id+' metrics unavailable '+lastError);
          }
          await db.upsertService({serviceId:app.id,serverId:config.serverId,
            name:app.name,healthUrl:app.resourcesUrl,status,
            lastCheck:new Date().toISOString(),lastError});
          return result;
        }));
        const local={ name:'VPS Monitor',appId:'vps-monitor',
          cpuVcpu:Math.round(metrics.cpuPct*1000)/100000,
          ramUsedMb:metrics.ramUsedMb,
          ramLimitMb:metrics.ramTotalMb>0?metrics.ramTotalMb:null,
          sourceCpu:'PROCESS',sourceRam:metrics.ramTotalMb>0?'CGROUP_V2':'PROCESS',
          sampledAt:new Date().toISOString(), status:'MEASURED' };
        const total=composeVibeContainerSum(local,remote,Date.now(),extras);
        await db.insertVibeContainerSum(config.serverId,total);
      }
    } catch (err) {
      logger.error('Error during local agent collection cycle:', err);
    }
  };

  // Heartbeat sender routine
  const runHeartbeatCycle = async () => {
    try {
      await heartbeatClient.sendHeartbeat();
    } catch (err) {
      logger.error('Error during outgoing heartbeat cycle:', err);
    }
  };

  // Alert check cycle & outbox flush
  const runAlertCycle = async () => {
    try {
      await alertEngine.checkCycle();
    } catch (err) {
      logger.error('Error during alert check cycle:', err);
    }
  };

  // Public HTTPS probe (Nhân Hòa watches the public API from outside VinaHost); alerts go through the same durable outbox
  const publicProbe = new PublicProbe({
    db,
    config: { ...config.publicProbe },
    runbookUrl: config.runbookUrl,
    dispatch: (alertKey, payload) => alertEngine.dispatchAlert(alertKey, payload)
  });
  const runPublicProbeCycle = async () => {
    try {
      await publicProbe.tick();
    } catch (err) {
      logger.error('Error during public HTTPS probe cycle:', err);
    }
  };

  // Retention cleanup routine
  const runRetentionCycle = async () => {
    try {
      const cleaned = await db.cleanOldData(config.retentionDays);
      logger.info(`Retention cleanup executed: ${JSON.stringify(cleaned)}`);
    } catch (err) {
      logger.error('Error running 30-day retention cleanup:', err);
    }
  };

  const startTimers = () => {
    // Immediate first runs
    runAgentCycle();
    runQuotaCycle();
    runRetentionCycle();

    agentTimer = setInterval(runAgentCycle, config.heartbeatIntervalSec * 1000);
    if (quotaClient) quotaTimer = setInterval(runQuotaCycle, 60000);
    heartbeatTimer = setInterval(runHeartbeatCycle, config.heartbeatIntervalSec * 1000);
    alertTimer = setInterval(runAlertCycle, 30 * 1000); // Check connectivity & alerts every 30s
    retentionTimer = setInterval(runRetentionCycle, 24 * 60 * 60 * 1000); // Daily retention
    if (publicProbe.config.enabled) publicProbeTimer = setInterval(runPublicProbeCycle, 60 * 1000); // Public HTTPS API from outside, every 60s
  };

  const stopTimers = () => {
    if (agentTimer) clearInterval(agentTimer);
    if (quotaTimer) clearInterval(quotaTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (alertTimer) clearInterval(alertTimer);
    if (retentionTimer) clearInterval(retentionTimer);
    if (publicProbeTimer) clearInterval(publicProbeTimer);
  };

  return {
    server,
    db,
    config,
    evaluator,
    alertEngine,
    publicProbe,
    runPublicProbeCycle,
    collector,
    appChecker,
    heartbeatClient,
    heartbeatReceiver,
    notifier,
    commands,
    discordInteractions,
    runAgentCycle,
    runQuotaCycle,
    runHeartbeatCycle,
    runAlertCycle,
    runRetentionCycle,
    startTimers,
    stopTimers,
    start: () => {
      return new Promise((resolve) => {
        const protocol = (server instanceof https.Server) ? 'https' : 'http';
        server.listen(config.port, config.host, () => {
          logger.info(`VPS Monitor running on ${protocol}://${config.host}:${config.port}`);
          startTimers();
          resolve(server);
        });
      });
    },
    stop: () => {
      return new Promise((resolve) => {
        stopTimers();
        server.close(() => {
          Promise.resolve(db.close())
            .then(() => { logger.info('VPS Monitor stopped cleanly.'); resolve(); })
            .catch(err => { logger.error('Error closing Monitor database:', err); resolve(); });
        });
      });
    }
  };
}

// Standalone execution entrypoint
if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  createServer().then(instance => {
    instance.start();

    const handleSignal = async (signal) => {
      logger.info(`Received ${signal}, shutting down gracefully...`);
      await instance.stop();
      process.exit(0);
    };

    process.on('SIGTERM', () => handleSignal('SIGTERM'));
    process.on('SIGINT', () => handleSignal('SIGINT'));
  }).catch(err => {
    logger.error('Fatal startup error:', err);
    process.exit(1);
  });
}
