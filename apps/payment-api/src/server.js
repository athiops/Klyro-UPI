import http from 'node:http';
import { URL } from 'node:url';

/** Security headers applied to every response emitted by the gateway. */
const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN'
});

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/**
 * Lightweight, high-performance HTTP router and server with native SSE and CORS.
 */
export class HttpServer {
  constructor() {
    this.routes = [];
    this.guards = [];
    this.sseClients = new Map(); // sessionId -> Set of res objects
  }

  /**
   * Registers a route.
   * @param {'GET'|'POST'|'PUT'|'DELETE'} method
   * @param {string} pattern E.g. "/api/v1/checkout/:id/state"
   * @param {(req: any, res: any, params: Record<string, string>) => void} handler
   */
  register(method, pattern, handler) {
    const paramNames = [];
    const regexPattern = pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    });

    this.routes.push({
      method: method.toUpperCase(),
      regex: new RegExp(`^${regexPattern}$`),
      paramNames,
      handler
    });
  }

  /**
   * Registers a guard that runs before routing. Return true when the guard has
   * already answered the request (e.g. 401), so no route handler runs.
   * @param {(req: any, res: any, pathname: string, url: URL) => boolean|Promise<boolean>} guard
   */
  use(guard) {
    this.guards.push(guard);
  }

  get(pattern, handler) {
    this.register('GET', pattern, handler);
  }

  post(pattern, handler) {
    this.register('POST', pattern, handler);
  }

  delete(pattern, handler) {
    this.register('DELETE', pattern, handler);
  }

  /**
   * Dispatches SSE event to all connected clients listening on a specific topic/key.
   * @param {string} topic
   * @param {string} event
   * @param {any} data
   */
  broadcastSse(topic, event, data) {
    const clients = this.sseClients.get(topic);
    if (!clients || clients.size === 0) return;

    const safeJson = (obj) => JSON.stringify(obj, (k, v) => typeof v === 'bigint' ? v.toString() : v);
    const namedPayload = `event: ${event}\ndata: ${safeJson(data)}\n\n`;
    const defaultPayload = `data: ${safeJson({ type: event, ...data, event })}\n\n`;
    const combinedPayload = namedPayload + defaultPayload;
    for (const res of clients) {
      try {
        res.write(combinedPayload);
      } catch {
        clients.delete(res);
      }
    }
  }

  /**
   * Sets up SSE connection for a client response.
   * @param {string} topic
   * @param {http.ServerResponse} res
   */
  initSse(topic, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      ...BASE_SECURITY_HEADERS
    });

    res.write('event: connected\ndata: {"status":"connected"}\n\n');

    if (!this.sseClients.has(topic)) {
      this.sseClients.set(topic, new Set());
    }
    const set = this.sseClients.get(topic);
    set.add(res);

    // Keepalive ping every 15s
    const pingInterval = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(pingInterval);
      }
    }, 15000);

    res.on('close', () => {
      clearInterval(pingInterval);
      set.delete(res);
      if (set.size === 0) {
        this.sseClients.delete(topic);
      }
    });
  }

  /**
   * Helper to send JSON responses with standard headers.
   */
  static json(res, statusCode, data) {
    const jsonStr = JSON.stringify(data, (key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    );
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Device-Id, X-Timestamp, X-Signature',
      ...BASE_SECURITY_HEADERS
    });
    res.end(jsonStr);
  }

  /**
   * Helper to send HTML responses with standard headers.
   */
  static html(res, statusCode, htmlContent) {
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      ...BASE_SECURITY_HEADERS
    });
    res.end(htmlContent);
  }

  static renderApiHubHtml(context = {}) {
    const host = context.host || 'localhost:6100';
    const hostname = context.hostname || 'localhost';
    const storeUrl = `http://${hostname}:5000`;
    const adminUrl = `http://${hostname}:6001`;
    const checkoutUrl = `http://${hostname}:7000`;
    const controlUrl = `http://${hostname}:8090`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Payment Core REST API Hub — KLYRO UPI</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Outfit:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #070a13;
      --bg-surface: #0e1526;
      --bg-card: #131c33;
      --bg-card-hover: #172442;
      --bg-input: #0b1120;
      --border: rgba(255, 255, 255, 0.08);
      --border-focus: #0ea5e9;
      --border-hover: rgba(56, 189, 248, 0.35);
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --text-dim: #64748b;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --cyan: #06b6d4;
      --emerald: #10b981;
      --purple: #8b5cf6;
      --amber: #f59e0b;
      --card-radius: 16px;
      --btn-radius: 10px;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
      background-image: 
        radial-gradient(ellipse 80% 50% at 50% -20%, rgba(16, 185, 129, 0.15), transparent 70%),
        radial-gradient(circle at 90% 20%, rgba(37, 99, 235, 0.1), transparent 40%);
    }
    a {
      color: inherit;
      text-decoration: none;
    }
    .container {
      max-width: 1160px;
      margin: 0 auto;
      padding: 0 24px;
      width: 100%;
    }
    header {
      border-bottom: 1px solid var(--border);
      background: rgba(7, 10, 19, 0.85);
      backdrop-filter: blur(12px);
      position: sticky;
      top: 0;
      z-index: 50;
    }
    .header-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 72px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      font-family: 'Outfit', sans-serif;
      font-weight: 800;
      font-size: 1.25rem;
      letter-spacing: -0.02em;
    }
    .brand-icon {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      background: linear-gradient(135deg, #059669 0%, #2563eb 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 0 16px rgba(16, 185, 129, 0.35);
    }
    .brand-icon svg {
      width: 22px;
      height: 22px;
      fill: none;
      stroke: #ffffff;
      stroke-width: 2.5;
    }
    .brand-title {
      background: linear-gradient(90deg, #ffffff 40%, #a7f3d0 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .brand-badge {
      font-size: 0.68rem;
      padding: 3px 8px;
      border-radius: 20px;
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.3);
      color: #34d399;
      font-weight: 700;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      font-family: 'Inter', sans-serif;
    }
    .header-nav {
      display: flex;
      align-items: center;
      gap: 20px;
    }
    .nav-link {
      font-size: 0.88rem;
      font-weight: 500;
      color: var(--text-muted);
      transition: color 0.15s ease;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .nav-link:hover {
      color: var(--text);
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      border-radius: 9999px;
      background: rgba(16, 185, 129, 0.1);
      border: 1px solid rgba(16, 185, 129, 0.25);
      color: #34d399;
      font-size: 0.8rem;
      font-weight: 600;
    }
    .pulse-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 10px #10b981;
      animation: pulse 2s infinite ease-in-out;
    }
    @keyframes pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.3); opacity: 0.6; }
    }

    .hero {
      padding: 56px 0 40px;
      text-align: center;
    }
    .hero-eyebrow {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #34d399;
      background: rgba(16, 185, 129, 0.1);
      border: 1px solid rgba(16, 185, 129, 0.25);
      padding: 6px 14px;
      border-radius: 9999px;
      margin-bottom: 20px;
    }
    .hero-title {
      font-family: 'Outfit', sans-serif;
      font-size: clamp(2.2rem, 5vw, 3.4rem);
      font-weight: 800;
      letter-spacing: -0.03em;
      line-height: 1.15;
      margin-bottom: 20px;
      color: #ffffff;
    }
    .hero-title span {
      background: linear-gradient(135deg, #34d399 0%, #38bdf8 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero-desc {
      font-size: 1.12rem;
      color: var(--text-muted);
      max-width: 720px;
      margin: 0 auto 36px;
      line-height: 1.6;
    }
    .hero-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 16px;
      flex-wrap: wrap;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 12px 22px;
      border-radius: var(--btn-radius);
      font-size: 0.94rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.18s ease;
      border: 1px solid transparent;
      outline: none;
    }
    .btn-primary {
      background: linear-gradient(135deg, #059669 0%, #2563eb 100%);
      color: #ffffff;
      box-shadow: 0 4px 14px rgba(16, 185, 129, 0.35);
    }
    .btn-primary:hover {
      background: linear-gradient(135deg, #047857 0%, #1d4ed8 100%);
      transform: translateY(-1px);
    }
    .btn-secondary {
      background: var(--bg-card);
      border-color: var(--border);
      color: var(--text);
    }
    .btn-secondary:hover {
      background: var(--bg-card-hover);
      border-color: var(--border-hover);
      transform: translateY(-1px);
    }
    .btn-cyan {
      background: linear-gradient(135deg, #0284c7 0%, #06b6d4 100%);
      color: #ffffff;
      box-shadow: 0 4px 14px rgba(6, 182, 212, 0.35);
    }
    .btn-cyan:hover {
      background: linear-gradient(135deg, #0369a1 0%, #0891b2 100%);
      transform: translateY(-1px);
    }

    .sandbox-section {
      margin-bottom: 48px;
    }
    .sandbox-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--card-radius);
      padding: 32px;
      position: relative;
      overflow: hidden;
      box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.5);
    }
    .sandbox-card::before {
      content: '';
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 3px;
      background: linear-gradient(90deg, #10b981 0%, #38bdf8 50%, #6366f1 100%);
    }
    .sandbox-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      margin-bottom: 24px;
      flex-wrap: wrap;
      gap: 16px;
    }
    .sandbox-title {
      font-family: 'Outfit', sans-serif;
      font-size: 1.35rem;
      font-weight: 700;
      color: #ffffff;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .sandbox-subtitle {
      font-size: 0.92rem;
      color: var(--text-muted);
      margin-top: 4px;
    }
    .sandbox-form {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 18px;
      margin-bottom: 24px;
    }
    .form-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .form-label {
      font-size: 0.8rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
    }
    .form-control {
      background: var(--bg-input);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 11px 14px;
      color: var(--text);
      font-size: 0.94rem;
      font-family: inherit;
      outline: none;
      transition: all 0.15s ease;
    }
    .form-control:focus {
      border-color: var(--border-focus);
      box-shadow: 0 0 0 3px rgba(14, 165, 233, 0.15);
    }
    .sandbox-btn-row {
      display: flex;
      align-items: center;
      gap: 14px;
      flex-wrap: wrap;
    }
    .response-console {
      margin-top: 20px;
      background: #050811;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px;
      display: none;
    }
    .response-console.is-active {
      display: block;
    }
    .response-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      padding-bottom: 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }
    .response-status {
      font-size: 0.82rem;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      background: rgba(16, 185, 129, 0.15);
      color: #34d399;
      font-family: monospace;
    }
    .response-status.is-error {
      background: rgba(239, 68, 68, 0.15);
      color: #f87171;
    }
    .response-body {
      font-family: 'Courier New', Courier, monospace;
      font-size: 0.86rem;
      color: #93c5fd;
      line-height: 1.5;
      overflow-x: auto;
      white-space: pre-wrap;
    }

    .section-heading {
      margin-bottom: 24px;
    }
    .section-title {
      font-family: 'Outfit', sans-serif;
      font-size: 1.4rem;
      font-weight: 700;
      color: #ffffff;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .section-subtitle {
      font-size: 0.92rem;
      color: var(--text-muted);
      margin-top: 4px;
    }
    .endpoints-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
      gap: 20px;
      margin-bottom: 48px;
    }
    .endpoint-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--card-radius);
      padding: 22px;
      transition: all 0.2s ease;
    }
    .endpoint-card:hover {
      border-color: var(--border-hover);
      transform: translateY(-2px);
      box-shadow: 0 12px 28px -10px rgba(0, 0, 0, 0.4);
    }
    .endpoint-top {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 10px;
    }
    .method-tag {
      font-size: 0.72rem;
      font-weight: 800;
      padding: 3px 8px;
      border-radius: 6px;
      font-family: monospace;
      letter-spacing: 0.04em;
    }
    .method-get { background: rgba(56, 189, 248, 0.15); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); }
    .method-post { background: rgba(16, 185, 129, 0.15); color: #34d399; border: 1px solid rgba(16, 185, 129, 0.3); }
    .method-delete { background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.3); }
    .endpoint-path {
      font-family: monospace;
      font-size: 0.88rem;
      font-weight: 600;
      color: #ffffff;
    }
    .endpoint-desc {
      font-size: 0.86rem;
      color: var(--text-muted);
      line-height: 1.5;
    }

    .invariants-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--card-radius);
      padding: 28px;
      margin-bottom: 48px;
    }
    .invariants-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 18px;
      margin-top: 18px;
    }
    .inv-item {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .inv-title {
      font-size: 0.92rem;
      font-weight: 700;
      color: #38bdf8;
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .inv-desc {
      font-size: 0.84rem;
      color: var(--text-muted);
      line-height: 1.5;
    }

    .topo-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
      gap: 12px;
      margin-bottom: 56px;
    }
    .topo-item {
      background: var(--bg-surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      text-align: center;
      transition: all 0.15s ease;
    }
    .topo-item.is-current {
      border-color: #34d399;
      background: rgba(16, 185, 129, 0.08);
      box-shadow: 0 0 15px rgba(16, 185, 129, 0.2);
    }
    .topo-port {
      font-size: 1.15rem;
      font-weight: 800;
      font-family: 'Outfit', sans-serif;
      color: #ffffff;
    }
    .topo-name {
      font-size: 0.72rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--text-muted);
      margin-top: 2px;
    }

    footer {
      border-top: 1px solid var(--border);
      background: rgba(7, 10, 19, 0.95);
      padding: 28px 0;
      margin-top: auto;
      font-size: 0.86rem;
      color: var(--text-dim);
    }
    .footer-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 16px;
    }
    .footer-links {
      display: flex;
      align-items: center;
      gap: 18px;
    }
    .footer-links a:hover {
      color: var(--text);
    }
  </style>
</head>
<body>
  <header>
    <div class="container header-inner">
      <div class="brand">
        <div class="brand-icon">
          <svg viewBox="0 0 24 24">
            <path d="M12 2L3 7v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V7l-9-5z"/>
            <path d="M13 10V6l-5 7h4v4l5-7h-4z" fill="#ffffff" stroke="none"/>
          </svg>
        </div>
        <span class="brand-title">KLYRO UPI</span>
        <span class="brand-badge">PAYMENT CORE API</span>
      </div>

      <nav class="header-nav">
        <a href="${storeUrl}" target="_blank" class="nav-link">🛍️ Demo Store (:5000)</a>
        <a href="${adminUrl}" target="_blank" class="nav-link">🛡️ Merchant Admin (:6001)</a>
        <a href="${checkoutUrl}" target="_blank" class="nav-link">💳 Checkout Portal (:7000)</a>
        <a href="${controlUrl}" target="_blank" class="nav-link">⚙️ Control Center (:8090)</a>
        <div class="status-pill">
          <span class="pulse-dot"></span>
          <span>Port 6100 • Operational</span>
        </div>
      </nav>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <div class="hero-eyebrow">
        <span>⚡ Sovereign Zero-Fee UPI Payment Engine</span>
      </div>
      <h1 class="hero-title">
        Payment Core REST API &amp; <span>State Machine</span>
      </h1>
      <p class="hero-desc">
        The sovereign gateway engine on port 6100 managing dynamic UPI slot allocation, banking observation ingestion (SMS &amp; Gmail), queue promotion, real-time SSE payment streams, and HMAC-SHA256 signed webhooks.
      </p>

      <div class="hero-actions">
        <button id="btnQuickHealth" class="btn btn-primary">
          <span>🩺 Test /health Endpoint</span>
        </button>
        <a href="#sandbox" class="btn btn-cyan">
          <span>🚀 Interactive REST Console</span>
        </a>
        <a href="${checkoutUrl}" target="_blank" class="btn btn-secondary">
          <span>💳 Checkout Portal (Port 7000)</span>
        </a>
        <a href="${storeUrl}" target="_blank" class="btn btn-secondary">
          <span>🛍️ Open Demo Store (Port 5000)</span>
        </a>
      </div>
    </section>

    <section class="sandbox-section" id="sandbox">
      <div class="sandbox-card">
        <div class="sandbox-header">
          <div>
            <h2 class="sandbox-title">
              <span>⚡ Interactive Payment Session Generator</span>
            </h2>
            <p class="sandbox-subtitle">
              Execute a real <code>POST /api/v1/payments</code> call and inspect the gateway's live JSON response in real time.
            </p>
          </div>
          <span class="response-status">POST /api/v1/payments</span>
        </div>

        <form id="apiSandboxForm">
          <div class="sandbox-form">
            <div class="form-group">
              <label class="form-label" for="apiOrderId">Order Reference ID</label>
              <input type="text" id="apiOrderId" class="form-control" required />
            </div>
            <div class="form-group">
              <label class="form-label" for="apiAmount">Amount (INR)</label>
              <input type="number" id="apiAmount" class="form-control" step="0.01" min="1" value="499.00" required />
            </div>
            <div class="form-group">
              <label class="form-label" for="apiCustomerName">Customer Name</label>
              <input type="text" id="apiCustomerName" class="form-control" value="Mohit Kumar" required />
            </div>
            <div class="form-group">
              <label class="form-label" for="apiCustomerPhone">WhatsApp / Mobile</label>
              <input type="tel" id="apiCustomerPhone" class="form-control" value="9876543210" required />
            </div>
          </div>

          <div class="sandbox-btn-row">
            <button type="submit" id="btnSendPost" class="btn btn-primary">
              <span>Send POST /api/v1/payments</span>
            </button>
            <button type="button" id="btnTestHealth" class="btn btn-secondary">
              <span>Check GET /health</span>
            </button>
          </div>
        </form>

        <div id="responseConsole" class="response-console">
          <div class="response-header">
            <div>
              <span id="responseStatusBadge" class="response-status">200 OK</span>
              <span id="responseMeta" style="font-size:0.82rem; color:var(--text-muted); margin-left:10px;"></span>
            </div>
            <div id="responseActions" style="display:flex; gap:10px;"></div>
          </div>
          <pre id="responseOutput" class="response-body"></pre>
        </div>
      </div>
    </section>

    <section>
      <div class="section-heading">
        <h2 class="section-title">Core Gateway REST Endpoints</h2>
        <p class="section-subtitle">Authoritative endpoints exposed by the Payment Core REST API on port 6100.</p>
      </div>

      <div class="endpoints-grid">
        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-post">POST</span>
            <span class="endpoint-path">/api/v1/payments</span>
          </div>
          <p class="endpoint-desc">
            Creates a new payment session, dynamically allocates a vacant receiving account VPA slot, and initializes active countdown timers.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-get">GET</span>
            <span class="endpoint-path">/api/v1/payments/:id</span>
          </div>
          <p class="endpoint-desc">
            Retrieves current payment session status, verification level (0-3), bank reference UTR, and receipt metadata.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-post">POST</span>
            <span class="endpoint-path">/api/v1/payments/:id/cancel</span>
          </div>
          <p class="endpoint-desc">
            Transitions an active or queued payment session to CANCELLED and immediately frees the VPA slot for the next customer in queue.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-get">GET</span>
            <span class="endpoint-path">/api/v1/checkout/:id/state</span>
          </div>
          <p class="endpoint-desc">
            Internal secure endpoint serving normalized checkout state, payee VPA, dynamic branding, and bank UPI server health indicator.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-get">GET</span>
            <span class="endpoint-path">/api/v1/checkout/:id/events</span>
          </div>
          <p class="endpoint-desc">
            Server-Sent Events (SSE) live connection emitting real-time payment status transitions directly to the checkout modal.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-post">POST</span>
            <span class="endpoint-path">/api/v1/payments/:id/counter</span>
          </div>
          <p class="endpoint-desc">
            Confirms an in-person offline till payment (Cash Counter or Card Counter) with immediate slot release.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-post">POST</span>
            <span class="endpoint-path">/api/v1/observations/sms</span>
          </div>
          <p class="endpoint-desc">
            Ingests real-time bank SMS alerts from Android devices or Google Messages web scraping and executes attribution matching.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-post">POST</span>
            <span class="endpoint-path">/api/v1/observations/gmail</span>
          </div>
          <p class="endpoint-desc">
            Ingests bank transaction credit notifications from Gmail push webhooks and verifies amount, reference, and timestamps.
          </p>
        </div>

        <div class="endpoint-card">
          <div class="endpoint-top">
            <span class="method-tag method-get">GET</span>
            <span class="endpoint-path">/health</span>
          </div>
          <p class="endpoint-desc">
            Lightweight liveness probe reporting service status, timestamp, and crash-recovery stats for system supervisors.
          </p>
        </div>
      </div>
    </section>

    <section>
      <div class="invariants-card">
        <div class="section-heading">
          <h2 class="section-title">Architectural &amp; Security Invariants</h2>
          <p class="section-subtitle">Immutable rules guaranteed by the KLYRO UPI engine.</p>
        </div>

        <div class="invariants-grid">
          <div class="inv-item">
            <div class="inv-title">🛡️ No Public Force-Success</div>
            <p class="inv-desc">There is no endpoint allowing a client to arbitrarily mark an order as SUCCESS. Verification requires authentic bank observation proof.</p>
          </div>
          <div class="inv-item">
            <div class="inv-title">🔒 Raw Body Webhooks</div>
            <p class="inv-desc">Webhook deliveries compute HMAC-SHA256 signatures over raw unparsed request bytes, preventing whitespace or JSON ordering tampering.</p>
          </div>
          <div class="inv-item">
            <div class="inv-title">⚡ Zero External Latency</div>
            <p class="inv-desc">Powered by native Node.js 22 built-in SQLite (<code>node:sqlite</code> / <code>DatabaseSync</code>) with sub-millisecond query speed.</p>
          </div>
        </div>
      </div>
    </section>

    <section>
      <div class="section-heading">
        <h2 class="section-title">KLYRO UPI Network Topology</h2>
        <p class="section-subtitle">Active local microservices and port mappings.</p>
      </div>

      <div class="topo-strip">
        <a href="${storeUrl}" target="_blank" class="topo-item">
          <div class="topo-port">5000</div>
          <div class="topo-name">Demo Store</div>
        </a>
        <a href="${adminUrl}" target="_blank" class="topo-item">
          <div class="topo-port">6001</div>
          <div class="topo-name">Merchant Admin</div>
        </a>
        <div class="topo-item">
          <div class="topo-port">6002</div>
          <div class="topo-name">SMS Observer</div>
        </div>
        <div class="topo-item">
          <div class="topo-port">6003</div>
          <div class="topo-name">Gmail Observer</div>
        </div>
        <div class="topo-item is-current">
          <div class="topo-port">6100</div>
          <div class="topo-name">Payment Core</div>
        </div>
        <a href="${checkoutUrl}" target="_blank" class="topo-item">
          <div class="topo-port">7000</div>
          <div class="topo-name">Checkout Portal</div>
        </a>
        <a href="${controlUrl}" target="_blank" class="topo-item">
          <div class="topo-port">8090</div>
          <div class="topo-name">Control Center</div>
        </a>
      </div>
    </section>
  </main>

  <footer>
    <div class="container footer-inner">
      <div>
        <strong>KLYRO UPI</strong> — Payment Core REST API
      </div>
      <div class="footer-links">
        <a href="${storeUrl}" target="_blank">Demo Store</a>
        <a href="${adminUrl}" target="_blank">Merchant Admin</a>
        <a href="${checkoutUrl}" target="_blank">Checkout Portal</a>
        <a href="/health" target="_blank">API Health</a>
      </div>
    </div>
  </footer>

  <script>
    (function() {
      var orderInput = document.getElementById('apiOrderId');
      if (orderInput) {
        orderInput.value = 'ORD-CORE-' + Math.floor(1000 + Math.random() * 9000);
      }

      var form = document.getElementById('apiSandboxForm');
      var consoleBox = document.getElementById('responseConsole');
      var statusBadge = document.getElementById('responseStatusBadge');
      var metaSpan = document.getElementById('responseMeta');
      var outputPre = document.getElementById('responseOutput');
      var actionsDiv = document.getElementById('responseActions');
      var btnSend = document.getElementById('btnSendPost');
      var btnHealth = document.getElementById('btnTestHealth');
      var btnQuickHealth = document.getElementById('btnQuickHealth');

      function displayResponse(status, statusText, data, isError) {
        consoleBox.className = 'response-console is-active';
        statusBadge.className = isError ? 'response-status is-error' : 'response-status';
        statusBadge.textContent = status + ' ' + (statusText || 'OK');
        metaSpan.textContent = 'Received at ' + new Date().toLocaleTimeString();
        outputPre.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);

        actionsDiv.innerHTML = '';
        if (data && data.paymentId) {
          var openBtn = document.createElement('a');
          openBtn.href = '${checkoutUrl}/checkout/' + encodeURIComponent(data.paymentId);
          openBtn.target = '_blank';
          openBtn.className = 'btn btn-primary';
          openBtn.style.padding = '4px 12px';
          openBtn.style.fontSize = '0.8rem';
          openBtn.textContent = '💳 Open in Checkout Portal (:7000) ↗';
          actionsDiv.appendChild(openBtn);
        }
      }

      async function testHealth() {
        try {
          var res = await fetch('/health');
          var json = await res.json();
          displayResponse(res.status, res.statusText, json, !res.ok);
        } catch (err) {
          displayResponse(0, 'Network Error', { error: err.message }, true);
        }
      }

      if (btnHealth) btnHealth.addEventListener('click', testHealth);
      if (btnQuickHealth) btnQuickHealth.addEventListener('click', function() {
        testHealth();
        document.getElementById('sandbox').scrollIntoView({ behavior: 'smooth' });
      });

      if (form) {
        form.addEventListener('submit', async function(e) {
          e.preventDefault();
          var orderId = document.getElementById('apiOrderId').value.trim();
          var amount = document.getElementById('apiAmount').value.trim();
          var name = document.getElementById('apiCustomerName').value.trim();
          var phone = document.getElementById('apiCustomerPhone').value.trim();

          btnSend.disabled = true;
          btnSend.textContent = 'Sending Request...';

          try {
            var res = await fetch('/api/v1/payments', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                orderId: orderId,
                amount: parseFloat(amount).toFixed(2),
                currency: 'INR',
                customer: { name: name, phone: phone },
                sellingMode: 'ONLINE'
              })
            });

            var data = await res.json();
            displayResponse(res.status, res.statusText, data, !res.ok);
          } catch (err) {
            displayResponse(0, 'Network Error', { error: err.message }, true);
          } finally {
            btnSend.disabled = false;
            btnSend.textContent = 'Send POST /api/v1/payments';
          }
        });
      }
    })();
  </script>
</body>
</html>`;
  }

  static renderNotFoundHtml(method, pathname, context = {}) {
    const hostname = context.hostname || 'localhost';
    const storeUrl = `http://${hostname}:5000`;
    const adminUrl = `http://${hostname}:6001`;
    const checkoutUrl = `http://${hostname}:7000`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>404 — Route Not Found • KLYRO UPI API</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Outfit:wght@600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #070a13;
      --bg-card: #0e1526;
      --border: rgba(255, 255, 255, 0.08);
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --primary: #2563eb;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background-image: radial-gradient(ellipse 70% 50% at 50% 50%, rgba(37, 99, 235, 0.12), transparent 70%);
    }
    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 44px 36px;
      max-width: 540px;
      width: 100%;
      text-align: center;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.6);
      position: relative;
    }
    .badge {
      display: inline-block;
      font-size: 0.76rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      padding: 4px 12px;
      border-radius: 9999px;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.3);
      color: #f87171;
      margin-bottom: 20px;
    }
    h1 {
      font-family: 'Outfit', sans-serif;
      font-size: 1.8rem;
      font-weight: 800;
      color: #ffffff;
      margin-bottom: 12px;
      letter-spacing: -0.02em;
    }
    p {
      font-size: 0.96rem;
      color: var(--text-muted);
      line-height: 1.6;
      margin-bottom: 24px;
    }
    code {
      background: rgba(0, 0, 0, 0.4);
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      color: #38bdf8;
      font-family: monospace;
      font-size: 0.88rem;
    }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 12px 20px;
      border-radius: 10px;
      font-size: 0.92rem;
      font-weight: 600;
      text-decoration: none;
      transition: all 0.15s ease;
    }
    .btn-primary {
      background: linear-gradient(135deg, #059669 0%, #2563eb 100%);
      color: #ffffff;
    }
    .btn-primary:hover {
      background: linear-gradient(135deg, #047857 0%, #1d4ed8 100%);
      transform: translateY(-1px);
    }
    .btn-secondary {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .btn-secondary:hover {
      background: rgba(255, 255, 255, 0.08);
      transform: translateY(-1px);
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">404 • Route Not Found</div>
    <h1>API Route Not Found</h1>
    <p>
      No route matches <code>${escapeHtml(method)} ${escapeHtml(pathname)}</code> on the Payment Core REST API.
    </p>
    <div class="actions">
      <a href="/" class="btn btn-primary">← Return to API Documentation</a>
      <a href="${checkoutUrl}" target="_blank" class="btn btn-secondary">💳 Open Checkout Portal (:7000)</a>
      <a href="${storeUrl}" target="_blank" class="btn btn-secondary">🛍️ Visit KLYRO Demo Store (:5000)</a>
      <a href="${adminUrl}" target="_blank" class="btn btn-secondary">🛡️ Open Merchant Admin (:6001)</a>
    </div>
  </div>
</body>
</html>`;
  }

  /**
   * Parses JSON body from request.
   */
  static async parseBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      let tooLarge = false;
      req.on('data', chunk => {
        if (tooLarge) return;
        body += chunk;
        if (body.length > 2 * 1024 * 1024) { // 2MB limit
          tooLarge = true;
          body = '';
          reject(new Error('Payload Too Large'));
        }
      });
      req.on('end', () => {
        if (tooLarge) return;
        if (!body.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error('Malformed JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  /**
   * Creates native HTTP server.
   */
  createServer() {
    return http.createServer(async (req, res) => {
      // Handle CORS preflight
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Device-Id, X-Timestamp, X-Signature',
          ...BASE_SECURITY_HEADERS
        });
        res.end();
        return;
      }

      let parsedUrl;
      try {
        // Fixed base: the Host header is attacker-controlled and can make URL parsing throw.
        parsedUrl = new URL(req.url, 'http://localhost');
      } catch {
        HttpServer.json(res, 400, { error: 'Malformed request URL' });
        return;
      }
      const pathname = parsedUrl.pathname;
      const method = req.method.toUpperCase();

      try {
        for (const guard of this.guards) {
          if (await guard(req, res, pathname, parsedUrl)) return;
        }
      } catch (err) {
        console.error(`Guard Error [${method} ${pathname}]:`, err);
        HttpServer.json(res, 500, { error: 'Internal Server Error' });
        return;
      }

      for (const route of this.routes) {
        if (route.method === method || (method === 'HEAD' && route.method === 'GET')) {
          const match = pathname.match(route.regex);
          if (match) {
            const params = {};
            route.paramNames.forEach((name, index) => {
              params[name] = match[index + 1];
            });

            req.query = Object.fromEntries(parsedUrl.searchParams.entries());

            try {
              await route.handler(req, res, params);
            } catch (err) {
              // Log the detail server-side; never echo stack/SQL text to an anonymous caller.
              console.error(`Route Error [${method} ${pathname}]:`, err);
              HttpServer.json(res, 500, { error: 'Internal Server Error' });
            }
            return;
          }
        }
      }

      // Not found
      const acceptHeader = (req.headers.accept || '').toLowerCase();
      if (acceptHeader.includes('text/html')) {
        const host = req.headers.host || 'localhost:6100';
        const hostname = host.split(':')[0] || 'localhost';
        HttpServer.html(res, 404, HttpServer.renderNotFoundHtml(method, pathname, { host, hostname }));
      } else {
        HttpServer.json(res, 404, { error: `Route not found: ${method} ${pathname}` });
      }
    });
  }
}
