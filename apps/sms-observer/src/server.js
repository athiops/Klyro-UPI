import http from 'node:http';
import { hasBearer, getObserverToken, getAdminToken } from '@klyro/common';
import { SmsObserverService } from './sms-service.js';
import { GoogleMessagesAutomator } from './browser-automator.js';

export class SmsObserverServer {
  /**
   * @param {{
   *   service?: SmsObserverService,
   *   apiBaseUrl?: string,
   *   receivingAccountId?: string
   * }} options
   */
  constructor(options = {}) {
    this.service = options.service || new SmsObserverService(options);
    this.automator = new GoogleMessagesAutomator({ smsService: this.service });
  }

  createServer() {
    return http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end();
        return;
      }

      // GET /health
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'UP',
          service: 'sms-observer',
          isRunning: this.service.isRunning,
          lastPollAt: this.service.lastPollAt,
          observedCount: this.service.observedCount
        }));
        return;
      }

      // GET /api/browser/status
      if (pathname === '/api/browser/status') {
        // Auto-ensure connection if currently idle/standby
        if (this.automator.mode === 'STANDBY' && !this.automator.isEnsuring) {
          this.automator.autoEnsureConnection().catch(() => {});
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify(this.automator.getStatus()));
        return;
      }

      // POST /api/browser/auto-ensure
      if (pathname === '/api/browser/auto-ensure' && method === 'POST') {
        if (!hasBearer(req, getObserverToken(), getAdminToken())) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }));
          return;
        }
        try {
          const result = await this.automator.autoEnsureConnection();
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // POST /api/browser/launch-pairing
      if (pathname === '/api/browser/launch-pairing' && req.method === 'POST') {
        if (!hasBearer(req, getObserverToken(), getAdminToken())) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }));
          return;
        }
        try {
          const result = this.automator.launchPairingWindow();
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
          });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // POST /api/sweep (Active sweep trigger during 30-second verification window)
      if (pathname === '/api/sweep' && method === 'POST') {
        if (!hasBearer(req, getObserverToken(), getAdminToken())) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized', code: 'AUTH_REQUIRED' }));
          return;
        }
        try {
          await this.automator.pollRecentMessages();
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ swept: true, source: 'GOOGLE_MESSAGES', count: this.automator.messagesObserved }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      // POST /process-sms (Direct SMS intake / Google Messages Web bridge)
      if (pathname === '/process-sms' && req.method === 'POST') {
        // Direct ingestion feeds the payment pipeline: only the local operator/test tooling may call it.
        if (!hasBearer(req, getObserverToken(), getAdminToken())) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const smsData = JSON.parse(body);
            const result = await this.service.processSms(smsData);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, result }));
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      // GET / — root status page (browser-friendly)
      if (pathname === '/' && method === 'GET') {
        const status = this.automator.getStatus();
        const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>KLYRO SMS Observer</title>
<style>body{background:#0b0f19;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:32px 40px;max-width:480px;width:100%}
h1{color:#0b63e5;font-size:1.4rem;margin:0 0 4px}
.badge{display:inline-block;padding:3px 10px;border-radius:20px;font-size:.75rem;font-weight:600;margin-bottom:20px}
.up{background:#064e3b;color:#34d399}.down{background:#7f1d1d;color:#fca5a5}
.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #1e3a5f;font-size:.875rem}
.row:last-child{border:none}.label{color:#94a3b8}.val{color:#e2e8f0;font-weight:500}
.endpoints{margin-top:20px;background:#0f172a;border-radius:8px;padding:12px 16px;font-size:.8rem;color:#64748b}
.endpoints code{color:#7dd3fc}</style></head>
<body><div class="card">
<h1>📱 KLYRO SMS Observer</h1>
<span class="badge ${this.service.isRunning ? 'up' : 'down'}">${this.service.isRunning ? '● RUNNING' : '○ STOPPED'}</span>
<div class="row"><span class="label">Port</span><span class="val">${process.env.SMS_OBSERVER_PORT || 6002}</span></div>
<div class="row"><span class="label">Browser Mode</span><span class="val">${status.mode || 'STANDBY'}</span></div>
<div class="row"><span class="label">Messages Observed</span><span class="val">${this.service.observedCount ?? 0}</span></div>
<div class="row"><span class="label">Last Poll</span><span class="val">${this.service.lastPollAt ? new Date(this.service.lastPollAt).toLocaleTimeString() : '—'}</span></div>
<div class="endpoints">Available endpoints:<br>
<code>GET /health</code> · <code>GET /api/browser/status</code><br>
<code>POST /process-sms</code> · <code>POST /api/sweep</code>
</div></div></body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('SMS Observer Route Not Found');
    });
  }
}
