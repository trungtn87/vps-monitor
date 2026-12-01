import tls from 'node:tls';
import { recoveryField } from './recoveryGuide.js';

/**
 * Reads the notAfter time of the certificate served for hostname. Resolves to epoch ms.
 * A failed handshake (invalid or expired chain) rejects; the HTTP check reports that case as well.
 */
export function readCertificateExpiry({ hostname, port = 443, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: hostname, port, servername: hostname, rejectUnauthorized: true, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (!cert || !cert.valid_to) {
        reject(new Error('NO_CERTIFICATE'));
        return;
      }
      const expiresAt = Date.parse(cert.valid_to);
      if (Number.isNaN(expiresAt)) reject(new Error('BAD_CERTIFICATE_DATE'));
      else resolve(expiresAt);
    });
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('TIMEOUT'));
    });
    socket.on('error', (error) => reject(error));
  });
}

const vn = (ms) => {
  const parts = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric', hour12: false }).formatToParts(new Date(ms));
  const g = (t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${g('hour')}:${g('minute')} ${g('day')}/${g('month')}/${g('year')}`;
};

const DEFAULT_STATE = { status: 'UP', fails: 0, oks: 0, firstFailAt: null, code: null };

/**
 * Checks the PUBLIC API from the watcher machine. Same debounce as the external probe: 3 failures in a row raise one alert,
 * 2 successes in a row raise one recovery alert. A certificate that expires within certMinDays raises one warning, and one
 * "renewed" message when it is fixed. Only what was measured is reported: the API could not be reached from outside.
 */
export class PublicProbe {
  /**
   * @param {object} options
   * @param {import('../db/database.js').MonitorDatabase} options.db
   * @param {object} options.config  the `publicProbe` block of loadConfig() plus runbookUrl
   * @param {(alertKey: string, payload: object) => Promise<void>} options.dispatch  alert outbox entry point
   */
  constructor({ db, config, dispatch, runbookUrl, fetchFn = fetch, certFn = readCertificateExpiry, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.dispatch = dispatch;
    this.runbookUrl = runbookUrl;
    this.fetchFn = fetchFn;
    this.certFn = certFn;
    this.now = now;
  }

  /** One HTTP check. Only status 200 counts as reachable; a redirect, 4xx, 5xx, timeout or refused connection does not. */
  async checkHttp() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.fetchFn(this.config.url, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'VPS-Monitor-PublicProbe/1.0' } });
      return response.status === 200 ? { ok: true, code: 'OK' } : { ok: false, code: `HTTP_${response.status}` };
    } catch (error) {
      if (error?.name === 'AbortError') return { ok: false, code: 'TIMEOUT' };
      const cause = String(error?.cause?.code ?? '');
      const tlsFailure = cause.startsWith('ERR_TLS') || cause.includes('CERT');
      return { ok: false, code: tlsFailure ? 'TLS' : 'NETWORK' };
    } finally {
      clearTimeout(timer);
    }
  }

  async #load(key) {
    try {
      const row = await this.db.getAlertState(key);
      if (row?.details_json) return { ...DEFAULT_STATE, ...JSON.parse(row.details_json), status: row.current_state };
    } catch {
      // unreadable state: start clean rather than invent an outage
    }
    return { ...DEFAULT_STATE };
  }

  async #save(key, s) {
    const { status, ...details } = s;
    await this.db.setAlertState(key, status, 1, details);
  }

  async #transitionHttp(result, at) {
    const key = 'public_probe:http';
    const s = await this.#load(key);
    if (result.ok) {
      s.fails = 0;
      s.firstFailAt = null;
      s.oks += 1;
      if (s.status === 'DOWN' && s.oks >= this.config.successesToRecover) {
        s.status = 'UP';
        s.oks = 0;
        await this.dispatch(key, {
          title: '🟢 Đã truy cập lại được API công khai',
          description: `API công khai ${this.config.url} đã trả lời HTTP 200 trở lại.`,
          color: 0x12B76A,
          fields: [
            { name: 'Thời điểm', value: vn(at), inline: true },
            { name: 'Nguồn', value: 'Giám sát HTTPS công khai', inline: true },
          ],
        });
      }
    } else {
      s.oks = 0;
      s.fails += 1;
      s.code = result.code;
      if (s.firstFailAt === null) s.firstFailAt = at;
      if (s.status === 'UP' && s.fails >= this.config.failuresToAlert) {
        s.status = 'DOWN';
        await this.dispatch(key, {
          title: '🔴 API công khai không truy cập được (HTTPS)',
          description: `Giám sát ngoài không gọi được ${this.config.url} (${s.fails} lần liên tiếp, mã ${result.code}). Đây chưa phải kết luận VPS đã ngừng.`,
          color: 0xD92D20,
          fields: [
            { name: 'Mức độ', value: 'Nghiêm trọng', inline: true },
            { name: 'Bắt đầu từ', value: vn(s.firstFailAt), inline: true },
            { name: 'Nguồn', value: 'Giám sát HTTPS công khai', inline: true },
            recoveryField(this.runbookUrl),
          ],
        });
      }
    }
    await this.#save(key, s);
  }

  async #transitionCert(expiresAt, at) {
    const key = 'public_probe:cert';
    const s = await this.#load(key);
    const daysLeft = Math.floor((expiresAt - at) / 86400000);
    const expiring = daysLeft < this.config.certMinDays;
    if (expiring && s.status === 'UP') {
      s.status = 'EXPIRING';
      await this.dispatch(key, {
        title: '⏰ Chứng chỉ TLS của API công khai sắp hết hạn',
        description: `Chứng chỉ HTTPS của ${this.config.url} còn ${Math.max(0, daysLeft)} ngày (hết hạn ${vn(expiresAt)}). Cần gia hạn trước khi hết hạn.`,
        color: 0xF1C40F,
        fields: [{ name: 'Còn lại', value: `${Math.max(0, daysLeft)} ngày`, inline: true }, { name: 'Ngưỡng', value: `${this.config.certMinDays} ngày`, inline: true }],
      });
    } else if (!expiring && s.status === 'EXPIRING') {
      s.status = 'UP';
      await this.dispatch(key, {
        title: '✅ Chứng chỉ TLS đã được gia hạn',
        description: `Chứng chỉ HTTPS của ${this.config.url} còn ${daysLeft} ngày (hết hạn ${vn(expiresAt)}).`,
        color: 0x2ECC71,
        fields: [{ name: 'Còn lại', value: `${daysLeft} ngày`, inline: true }],
      });
    }
    await this.#save(key, s);
  }

  /** Runs one HTTP check and, for https URLs, one certificate check. Returns what was measured. */
  async tick() {
    if (!this.config.enabled) return null;
    const at = this.now();
    const http = await this.checkHttp();
    await this.#transitionHttp(http, at);

    const url = new URL(this.config.url);
    if (url.protocol !== 'https:') return { http, certDaysLeft: null };
    let expiresAt = null;
    try {
      expiresAt = await this.certFn({ hostname: url.hostname, timeoutMs: this.config.timeoutMs });
    } catch {
      // No certificate information this round (the HTTP check above already reports a broken TLS chain).
      return { http, certDaysLeft: null };
    }
    await this.#transitionCert(expiresAt, at);
    return { http, certDaysLeft: Math.floor((expiresAt - at) / 86400000) };
  }
}
