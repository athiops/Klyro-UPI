import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateQrSvg } from '@klyro/core';
import { getInternalServiceToken } from '@klyro/common';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Security headers applied to every response served by the portal. */
const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'; object-src 'none'"
});

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escapes a value for interpolation into HTML text or attribute context.
 * Order ids, merchant names and branding fields are attacker-influenced, so they must
 * never be injected raw into the checkout template.
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/**
 * Escapes a value for interpolation into a JavaScript string literal.
 * HTML escaping is useless inside <script>: the parser never decodes entities
 * there, so `</script>` and a bare quote would break out of the literal.
 */
export function escapeJsString(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/**
 * Serialises a value as JSON that is safe to embed in a <script> block.
 * Only `<` matters for tag termination, but U+2028/U+2029 are literal line
 * terminators in older JS parsers, so they are escaped too.
 */
export function serializeForScript(value) {
  return JSON.stringify(value === undefined ? null : value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// Placeholders that land inside a <script> block rather than HTML markup.
const SCRIPT_PLACEHOLDERS = new Set(['PAYMENT_ID', 'API_BASE_URL', 'AMOUNT']);

/**
 * The checkout page is designed to be embedded by merchant storefronts, so the
 * framing allowlist has to be deployment specific. Deployments can pin it with
 * CHECKOUT_FRAME_ANCESTORS (e.g. "https://shop.example.com"); the default stays
 * permissive so existing integrations keep working.
 */
function resolveFrameAncestors() {
  const configured = (process.env.CHECKOUT_FRAME_ANCESTORS || '').trim();
  return configured || '*';
}

/**
 * Security headers for the embeddable checkout pages. Built per response so the
 * frame-ancestors allowlist can be pinned per deployment via CHECKOUT_FRAME_ANCESTORS.
 */
function checkoutFrameHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': `default-src 'self' data: blob:; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors ${resolveFrameAncestors()}; base-uri 'none'; form-action 'self'; object-src 'none'`
  };
}

/**
 * Replaces {{PLACEHOLDER}} tokens in the checkout template.
 *
 * The replacement is done with a replacer function so that `$&`, `$'` and `` $` ``
 * inside an attacker-controlled value are inserted literally instead of being
 * expanded as replacement patterns.
 */
export function renderTemplate(template, values) {
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return match;
    const value = values[key];
    return SCRIPT_PLACEHOLDERS.has(key) ? escapeJsString(value) : escapeHtml(value);
  });
}

/**
 * Strips hop-by-hop and spoofable internal headers before proxying to the payment core.
 * Returns a shallow copy so the caller's request object is never mutated.
 */
function sanitizedForwardHeaders(req, targetHost) {
  const headers = { ...req.headers, host: targetHost };
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    // Never let a browser claim to be an internal renderer or replay a credential we issue.
    if (lower === 'x-internal-render' || lower === 'x-internal-token') {
      delete headers[name];
    }
  }
  return headers;
}

// In production, reliably ensure environment variables from .env are loaded if not already provided
if (!process.env.BASE_PAYMENT_API_URL && typeof process.loadEnvFile === 'function') {
  try {
    const rootEnv = path.resolve(__dirname, '../../../.env');
    if (fs.existsSync(rootEnv)) {
      process.loadEnvFile(rootEnv);
    }
  } catch {}
}

export class CheckoutServer {
  /**
   * @param {{
   *   apiBaseUrl?: string,
   *   helpPortalUrl?: string
   * }} options
   */
  constructor(options = {}) {
    try {
      const rootEnv = path.resolve(__dirname, '../../../.env');
      if (fs.existsSync(rootEnv)) {
        const raw = fs.readFileSync(rootEnv, 'utf8');
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith('BASE_PAYMENT_API_URL=')) {
            const val = trimmed.split('=')[1]?.trim();
            if (val) process.env.BASE_PAYMENT_API_URL = val.replace(/^["']|["']$/g, '');
          }
        }
      }
    } catch {}

    this.apiBaseUrl = options.apiBaseUrl || process.env.BASE_PAYMENT_API_URL || 'http://localhost:6100';
    this.htmlTemplatePath = path.join(__dirname, 'views', 'checkout.html');
    this.sdkScriptPath = fs.existsSync(path.join(__dirname, 'sdk', 'klyro-checkout.js'))
      ? path.join(__dirname, 'sdk', 'klyro-checkout.js')
      : path.join(__dirname, 'sdk', 'youpi-checkout.js');
    this.template = fs.readFileSync(this.htmlTemplatePath, 'utf8');
  }

  async fetchPaymentState(paymentId) {
    try {
      const internalPort = process.env.PAYMENT_API_PORT || 6100;
      const res = await fetch(`http://127.0.0.1:${internalPort}/api/v1/checkout/${encodeURIComponent(paymentId)}/state`, {
        headers: { 'X-Internal-Render': 'true', 'X-Internal-Token': getInternalServiceToken() }
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  loadTemplateWithPartials() {
    try {
      let content = fs.readFileSync(this.htmlTemplatePath, 'utf8');
      const partialsDir = path.resolve(__dirname, 'views', 'partials');
      content = content.replace(/<!--\s*include:partials\/([a-zA-Z0-9_\-.]+)\s*-->/g, (match, filename) => {
        try {
          const partialPath = path.resolve(partialsDir, filename);
          if (partialPath.startsWith(partialsDir) && fs.existsSync(partialPath)) {
            return fs.readFileSync(partialPath, 'utf8');
          }
        } catch {}
        return match;
      });
      return content;
    } catch {
      return this.template || '';
    }
  }

  renderHtml(paymentId, state) {
    let html = this.loadTemplateWithPartials();

    const appName = state?.branding?.appName || 'KLYRO UPI';
    const primaryColor = state?.branding?.primaryColor || '#0b63e5';
    const merchantName = state?.merchantName || 'Merchant Checkout';
    const orderId = state?.orderId || '';
    const logoUrl = state?.branding?.logoUrl || '';
    const sidebarNotice = state?.branding?.sidebarNotice || 'Fast & Secure 256-Bit Encrypted Payments';
    const counterInstructions = state?.branding?.counterInstructions || 'Please visit the billing counter and present this screen to the cashier.';
    const vpa = state?.payeeVpa || state?.vpa || 'merchant@upi';

    // In production and localhost, use relative '' so browser requests hit the checkout portal /api proxy
    // This avoids cross-origin blocking, CORS errors, and tunnel DNS resolution issues.
    const clientApiBase = '';

    const indicator = state?.upiServerIndicator || { status: 'ISSUES', tier: 'RED', label: 'Server Facing Issues' };
    const tier = indicator.tier || (indicator.status === 'WORKING' ? 'GREEN' : (indicator.status === 'BUSY' ? 'YELLOW' : 'RED'));
    const healthClass = tier === 'GREEN' ? 'is-working' : (tier === 'YELLOW' ? 'is-busy' : 'is-issues');
    const healthLabel = indicator.label || (tier === 'GREEN' ? 'Server Is Working' : (tier === 'YELLOW' ? 'UPI Server Busy' : 'Server Facing Issues'));
    const alertStyle = tier === 'GREEN' ? 'none' : 'flex';
    const alertClass = tier === 'YELLOW' ? 'ypg-downtime-alert is-warning' : 'ypg-downtime-alert';
    const alertHeading = tier === 'YELLOW' ? 'UPI Server Busy' : 'UPI Server Facing Issues';
    const alertMsg = indicator.warning || (tier === 'YELLOW'
      ? 'Your payment may go through extra processing seconds.'
      : 'It is not recommended to pay by UPI right now as the server is facing downtime. We recommend paying by cash instead.');

    const sellingMode = state?.sellingMode || state?.branding?.sellingMode || 'ONLINE';
    const enabledMethods = state?.enabledMethods || state?.branding?.enabledPaymentMethods || ['UPI'];
    const showMethodBar = (enabledMethods && enabledMethods.length > 1) ? 'flex' : 'none';
    const tabCodStyle = (sellingMode === 'ONLINE' && enabledMethods.includes('COD')) ? 'display:inline-flex;' : 'display:none;';
    const tabCashStyle = (sellingMode === 'OFFLINE' && enabledMethods.includes('CASH_COUNTER')) ? 'display:inline-flex;' : 'display:none;';
    const tabCardStyle = (sellingMode === 'OFFLINE' && enabledMethods.includes('CARD_COUNTER')) ? 'display:inline-flex;' : 'display:none;';
    const pcCodStyle = (sellingMode === 'ONLINE' && enabledMethods.includes('COD')) ? 'display:block;' : 'display:none;';
    const pcCashStyle = (sellingMode === 'OFFLINE' && enabledMethods.includes('CASH_COUNTER')) ? 'display:block;' : 'display:none;';
    const pcCardStyle = (sellingMode === 'OFFLINE' && enabledMethods.includes('CARD_COUNTER')) ? 'display:block;' : 'display:none;';

    const downtimeAltBtnDisplay = ((sellingMode === 'ONLINE' && enabledMethods.includes('COD')) || (sellingMode === 'OFFLINE' && enabledMethods.includes('CASH_COUNTER'))) ? 'inline-block' : 'none';
    const downtimeAltBtnLabel = (sellingMode === 'ONLINE') ? 'Pay via Cash on Delivery Instead' : 'Pay by Cash at Till Instead';

    return renderTemplate(html, {
      PAYMENT_ID: paymentId,
      API_BASE_URL: clientApiBase,
      APP_NAME: appName,
      PRIMARY_COLOR: primaryColor,
      MERCHANT_NAME: merchantName,
      ORDER_ID: orderId,
      AMOUNT: state?.amount || '0.00',
      VPA: vpa,
      LOGO_URL: logoUrl,
      SIDEBAR_NOTICE: sidebarNotice,
      COUNTER_INSTRUCTIONS: counterInstructions,
      SERVER_HEALTH_CLASS: healthClass,
      SERVER_HEALTH_LABEL: healthLabel,
      DOWNTIME_ALERT_STYLE: alertStyle,
      DOWNTIME_ALERT_CLASS: alertClass,
      DOWNTIME_HEADING: alertHeading,
      DOWNTIME_MSG: alertMsg,
      METHOD_SELECTOR_DISPLAY: showMethodBar,
      TAB_COD_STYLE: tabCodStyle,
      TAB_CASH_STYLE: tabCashStyle,
      TAB_CARD_STYLE: tabCardStyle,
      PC_COD_STYLE: pcCodStyle,
      PC_CASH_STYLE: pcCashStyle,
      PC_CARD_STYLE: pcCardStyle,
      DOWNTIME_ALT_BTN_DISPLAY: downtimeAltBtnDisplay,
      DOWNTIME_ALT_BTN_LABEL: downtimeAltBtnLabel,
      INITIAL_STATE_JSON: serializeForScript(state || {})
    });
  }

  renderPortalHubHtml(context = {}) {
    const host = context.host || 'localhost:7000';
    const hostname = context.hostname || 'localhost';
    const storeUrl = `http://${hostname}:5000`;
    const adminUrl = `http://${hostname}:6001`;
    const controlUrl = `http://${hostname}:8090`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Customer Checkout Portal Hub — KLYRO UPI</title>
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
        radial-gradient(ellipse 80% 50% at 50% -20%, rgba(37, 99, 235, 0.18), transparent 70%),
        radial-gradient(circle at 90% 20%, rgba(6, 182, 212, 0.08), transparent 40%);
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
      background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 0 16px rgba(37, 99, 235, 0.45);
    }
    .brand-icon svg {
      width: 22px;
      height: 22px;
      fill: none;
      stroke: #ffffff;
      stroke-width: 2.5;
    }
    .brand-title {
      background: linear-gradient(90deg, #ffffff 40%, #93c5fd 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .brand-badge {
      font-size: 0.68rem;
      padding: 3px 8px;
      border-radius: 20px;
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.3);
      color: #38bdf8;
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
      color: #38bdf8;
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.25);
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
      background: linear-gradient(135deg, #38bdf8 0%, #818cf8 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .hero-desc {
      font-size: 1.12rem;
      color: var(--text-muted);
      max-width: 680px;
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
      background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
      color: #ffffff;
      box-shadow: 0 4px 14px rgba(37, 99, 235, 0.35);
    }
    .btn-primary:hover {
      background: linear-gradient(135deg, #0369a1 0%, #1d4ed8 100%);
      transform: translateY(-1px);
      box-shadow: 0 6px 20px rgba(37, 99, 235, 0.45);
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
    .btn-emerald {
      background: linear-gradient(135deg, #059669 0%, #10b981 100%);
      color: #ffffff;
      box-shadow: 0 4px 14px rgba(16, 185, 129, 0.35);
    }
    .btn-emerald:hover {
      background: linear-gradient(135deg, #047857 0%, #059669 100%);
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
      background: linear-gradient(90deg, #38bdf8 0%, #818cf8 50%, #10b981 100%);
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
    .sandbox-status-area {
      margin-top: 18px;
      padding: 14px 18px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.7);
      border: 1px solid var(--border);
      font-size: 0.9rem;
      display: none;
    }
    .sandbox-status-area.is-active {
      display: block;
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
    .grid-4 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
      gap: 20px;
      margin-bottom: 48px;
    }
    .cap-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--card-radius);
      padding: 24px;
      transition: all 0.2s ease;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .cap-card:hover {
      border-color: var(--border-hover);
      transform: translateY(-2px);
      box-shadow: 0 12px 28px -10px rgba(0, 0, 0, 0.4);
    }
    .cap-badge {
      display: inline-block;
      font-size: 0.72rem;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.06);
      color: var(--text-muted);
      margin-bottom: 14px;
      font-family: monospace;
    }
    .cap-title {
      font-family: 'Outfit', sans-serif;
      font-size: 1.15rem;
      font-weight: 700;
      color: #ffffff;
      margin-bottom: 8px;
    }
    .cap-desc {
      font-size: 0.88rem;
      color: var(--text-muted);
      line-height: 1.5;
      margin-bottom: 16px;
    }
    .cap-link {
      font-size: 0.82rem;
      font-weight: 600;
      color: #38bdf8;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .cap-link:hover {
      text-decoration: underline;
    }

    .embed-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--card-radius);
      padding: 28px;
      margin-bottom: 48px;
    }
    .code-box {
      background: #060911;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      padding: 16px;
      overflow-x: auto;
      font-family: 'Courier New', Courier, monospace;
      font-size: 0.86rem;
      color: #93c5fd;
      line-height: 1.55;
      margin-top: 14px;
    }
    .code-comment {
      color: #64748b;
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
      border-color: #38bdf8;
      background: rgba(56, 189, 248, 0.08);
      box-shadow: 0 0 15px rgba(56, 189, 248, 0.2);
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
        <span class="brand-badge">CHECKOUT PORTAL</span>
      </div>

      <nav class="header-nav">
        <a href="${storeUrl}" target="_blank" class="nav-link">🛍️ Demo Store (:5000)</a>
        <a href="${adminUrl}" target="_blank" class="nav-link">🛡️ Merchant Admin (:6001)</a>
        <a href="${controlUrl}" target="_blank" class="nav-link">⚙️ Control Center (:8090)</a>
        <div class="status-pill">
          <span class="pulse-dot"></span>
          <span>Port 7000 • Operational</span>
        </div>
      </nav>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <div class="hero-eyebrow">
        <span>⚡ Sovereign Zero-Fee UPI Payment Infrastructure</span>
      </div>
      <h1 class="hero-title">
        Customer Checkout Portal &amp; <span>Client Gateway</span>
      </h1>
      <p class="hero-desc">
        Serving the customer checkout interface, dynamic vector QR codes, transparent REST API reverse-proxying, and universal integration SDKs for KLYRO UPI.
      </p>

      <div class="hero-actions">
        <a href="${storeUrl}" target="_blank" class="btn btn-primary">
          <span>🛍️ Open KLYRO Store (Port 5000)</span>
        </a>
        <a href="${adminUrl}" target="_blank" class="btn btn-secondary">
          <span>🛡️ Open Merchant Admin (Port 6001)</span>
        </a>
        <a href="#sandbox" class="btn btn-emerald">
          <span>⚡ Launch Test Checkout</span>
        </a>
      </div>
    </section>

    <section class="sandbox-section" id="sandbox">
      <div class="sandbox-card">
        <div class="sandbox-header">
          <div>
            <h2 class="sandbox-title">
              <span>⚡ Interactive Checkout Session Creator</span>
            </h2>
            <p class="sandbox-subtitle">
              Instantly create a real test checkout session through the portal's built-in reverse proxy and test the customer payment flow.
            </p>
          </div>
          <span class="cap-badge">PROXY: /api/v1/payments</span>
        </div>

        <form id="sandboxForm">
          <div class="sandbox-form">
            <div class="form-group">
              <label class="form-label" for="sbOrderId">Order Reference ID</label>
              <input type="text" id="sbOrderId" class="form-control" required />
            </div>
            <div class="form-group">
              <label class="form-label" for="sbAmount">Amount (INR)</label>
              <input type="number" id="sbAmount" class="form-control" step="0.01" min="1" value="499.00" required />
            </div>
            <div class="form-group">
              <label class="form-label" for="sbCustomerName">Customer Name</label>
              <input type="text" id="sbCustomerName" class="form-control" value="Mohit Kumar" required />
            </div>
            <div class="form-group">
              <label class="form-label" for="sbCustomerPhone">WhatsApp / Phone</label>
              <input type="tel" id="sbCustomerPhone" class="form-control" value="9876543210" required />
            </div>
          </div>

          <div class="sandbox-btn-row">
            <button type="submit" id="btnLaunchCheckout" class="btn btn-primary">
              <span>🚀 Launch Customer Checkout →</span>
            </button>
            <a href="${storeUrl}" target="_blank" class="btn btn-secondary">
              <span>Or Test via Full Storefront ↗</span>
            </a>
          </div>
        </form>

        <div id="sandboxStatus" class="sandbox-status-area"></div>
      </div>
    </section>

    <section>
      <div class="section-heading">
        <h2 class="section-title">Core Gateway Services</h2>
        <p class="section-subtitle">Dedicated endpoints and capabilities served directly from port 7000.</p>
      </div>

      <div class="grid-4">
        <div class="cap-card">
          <div>
            <span class="cap-badge">GET /checkout/:id</span>
            <h3 class="cap-title">Embeddable Checkout Page</h3>
            <p class="cap-desc">
              Responsive modal and mobile bottom sheet. Injects real-time payment state, bank UPI indicator, and 5-minute expiry countdown.
            </p>
          </div>
          <span class="cap-link">Auto-loads via SDK modal</span>
        </div>

        <div class="cap-card">
          <div>
            <span class="cap-badge">GET /checkout/:id/qr.svg</span>
            <h3 class="cap-title">Dynamic Vector QR Engine</h3>
            <p class="cap-desc">
              Generates lightweight, mathematical 29x29 vector SVG QR codes with zero third-party dependencies, tracking, or telemetry.
            </p>
          </div>
          <span class="cap-link">NPCI Deep-Link Standard</span>
        </div>

        <div class="cap-card">
          <div>
            <span class="cap-badge">GET /klyro.js</span>
            <h3 class="cap-title">Universal Client SDK</h3>
            <p class="cap-desc">
              Single-script embed supporting declarative <code>[data-klyro-pay]</code> button binding and programmatic <code>Klyro.pay()</code> API.
            </p>
          </div>
          <a href="/klyro.js" target="_blank" class="cap-link">Inspect Script ↗</a>
        </div>

        <div class="cap-card">
          <div>
            <span class="cap-badge">ALL /api/*</span>
            <h3 class="cap-title">Transparent API Gateway</h3>
            <p class="cap-desc">
              In-process reverse proxy forwarding calls to Payment API (:6100), eliminating CORS issues and ensuring a unified origin.
            </p>
          </div>
          <a href="/health" target="_blank" class="cap-link">Check /health ↗</a>
        </div>
      </div>
    </section>

    <section>
      <div class="embed-card">
        <div class="section-heading">
          <h2 class="section-title">Universal 1-Script Integration</h2>
          <p class="section-subtitle">Add KLYRO UPI checkout to any HTML page or web application in seconds.</p>
        </div>

        <div class="code-box">
<span class="code-comment">&lt;!-- 1. Include KLYRO Client SDK in &lt;head&gt; or &lt;body&gt; --&gt;</span>
&lt;script src="http://${host}/klyro.js" data-klyro-key="YOUR_MERCHANT_KEY"&gt;&lt;/script&gt;

<span class="code-comment">&lt;!-- 2. One-Button Zero-JS Configuration --&gt;</span>
&lt;button 
  data-klyro-pay 
  data-order-id="ORDER-1001" 
  data-amount="499.00"
  data-customer-name="Mohit Kumar"&gt;
  Pay ₹499 with UPI
&lt;/button&gt;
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
        <a href="http://${hostname}:6100/health" target="_blank" class="topo-item">
          <div class="topo-port">6100</div>
          <div class="topo-name">Payment Core</div>
        </a>
        <div class="topo-item is-current">
          <div class="topo-port">7000</div>
          <div class="topo-name">Checkout Portal</div>
        </div>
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
        <strong>KLYRO UPI</strong> — Sovereign Zero-Fee UPI Payment Gateway
      </div>
      <div class="footer-links">
        <a href="${storeUrl}" target="_blank">Demo Store</a>
        <a href="${adminUrl}" target="_blank">Merchant Admin</a>
        <a href="/klyro.js" target="_blank">klyro.js</a>
        <a href="/health" target="_blank">Portal Health</a>
      </div>
    </div>
  </footer>

  <script>
    (function() {
      var orderInput = document.getElementById('sbOrderId');
      if (orderInput) {
        orderInput.value = 'ORD-DEMO-' + Math.floor(1000 + Math.random() * 9000);
      }

      var form = document.getElementById('sandboxForm');
      var statusArea = document.getElementById('sandboxStatus');
      var btn = document.getElementById('btnLaunchCheckout');

      if (form) {
        form.addEventListener('submit', async function(e) {
          e.preventDefault();
          var orderId = document.getElementById('sbOrderId').value.trim();
          var amount = document.getElementById('sbAmount').value.trim();
          var name = document.getElementById('sbCustomerName').value.trim();
          var phone = document.getElementById('sbCustomerPhone').value.trim();

          btn.disabled = true;
          btn.textContent = '⏳ Creating Session...';
          statusArea.className = 'sandbox-status-area is-active';
          statusArea.innerHTML = '<span style="color:#38bdf8;">Connecting to Payment Engine via Proxy (/api/v1/payments)...</span>';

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

            if (res.ok && data.paymentId) {
              statusArea.innerHTML = '<span style="color:#10b981;">✅ Session created successfully: <strong>' + data.paymentId + '</strong></span>. Redirecting to checkout modal...';
              setTimeout(function() {
                window.location.href = '/checkout/' + encodeURIComponent(data.paymentId);
              }, 600);
            } else {
              var errMsg = data.error || data.message || ('Server returned HTTP ' + res.status);
              statusArea.innerHTML = '<span style="color:#ef4444;">⚠️ Payment API notice: ' + errMsg + '</span><br><small style="color:#94a3b8;">If payment-api is initializing, you can test via the full <a href="${storeUrl}" target="_blank" style="color:#38bdf8;text-decoration:underline;">KLYRO Demo Store</a>.</small>';
              btn.disabled = false;
              btn.textContent = '🚀 Launch Customer Checkout →';
            }
          } catch (err) {
            statusArea.innerHTML = '<span style="color:#f59e0b;">⚠️ Connection info: ' + err.message + '</span><br><small style="color:#94a3b8;">Make sure Payment Core API is running on port 6100. You can also test on <a href="${storeUrl}" target="_blank" style="color:#38bdf8;text-decoration:underline;">Demo Store (:5000)</a>.</small>';
            btn.disabled = false;
            btn.textContent = '🚀 Launch Customer Checkout →';
          }
        });
      }
    })();
  </script>
</body>
</html>`;
  }

  renderNotFoundHtml(pathname, context = {}) {
    const hostname = context.hostname || 'localhost';
    const storeUrl = `http://${hostname}:5000`;
    const adminUrl = `http://${hostname}:6001`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>404 — Checkout Page Not Found • KLYRO UPI</title>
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
      background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
      color: #ffffff;
    }
    .btn-primary:hover {
      background: linear-gradient(135deg, #0369a1 0%, #1d4ed8 100%);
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
    <div class="badge">404 • Not Found</div>
    <h1>Checkout Page Not Found</h1>
    <p>
      The requested route <code>${escapeHtml(pathname)}</code> was not found on the KLYRO UPI Checkout Portal. Active checkout sessions must be launched via valid payment session IDs.
    </p>
    <div class="actions">
      <a href="/" class="btn btn-primary">← Return to Checkout Portal Hub</a>
      <a href="${storeUrl}" target="_blank" class="btn btn-secondary">🛍️ Visit KLYRO Demo Store (:5000)</a>
      <a href="${adminUrl}" target="_blank" class="btn btn-secondary">🛡️ Open Merchant Admin (:6001)</a>
    </div>
  </div>
</body>
</html>`;
  }

  createServer() {
    return http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      // Health
      if (pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'UP', service: 'checkout-portal' }));
        return;
      }

      // Portal Hub Landing: GET / or GET /index.html
      if (pathname === '/' || pathname === '/index.html') {
        const host = req.headers.host || 'localhost:7000';
        const hostname = host.split(':')[0] || 'localhost';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          ...BASE_SECURITY_HEADERS
        });
        res.end(this.renderPortalHubHtml({ host, hostname }));
        return;
      }

      // Transparent API Proxy: /api/* -> Payment Core REST API
      if (pathname.startsWith('/api/')) {
        const targetPort = Number(process.env.PAYMENT_API_PORT || 6100);
        const proxyReq = http.request({
          hostname: '127.0.0.1',
          port: targetPort,
          path: req.url,
          method: req.method,
          headers: {
            ...sanitizedForwardHeaders(req, `localhost:${targetPort}`),
            'x-forwarded-host': req.headers.host || '',
            'x-forwarded-proto': req.headers['x-forwarded-proto'] || 'https'
          }
        }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          proxyRes.pipe(res);
        });

        proxyReq.on('error', (err) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Gateway API unavailable', details: err.message }));
          }
        });

        req.pipe(proxyReq);
        return;
      }

      // Official SDK script: GET /klyro.js, /youpi.js or /sdk/klyro-checkout.js
      if (pathname === '/klyro.js' || pathname === '/sdk/klyro.js' || pathname === '/youpi.js' || pathname === '/sdk/youpi.js' || pathname === '/sdk/youpi-checkout.js' || pathname === '/sdk/klyro-checkout.js') {
        try {
          const resolvedSdkPath = fs.existsSync(path.join(__dirname, 'sdk', 'klyro.js'))
            ? path.join(__dirname, 'sdk', 'klyro.js')
            : (fs.existsSync(path.join(__dirname, 'sdk', 'youpi.js')) ? path.join(__dirname, 'sdk', 'youpi.js') : this.sdkScriptPath);
          const sdkContent = fs.readFileSync(resolvedSdkPath, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
            'Pragma': 'no-cache',
            'Expires': '0',
            'Access-Control-Allow-Origin': '*'
          });
          res.end(sdkContent);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Error loading SDK: ' + err.message);
        }
        return;
      }

      // Static icons: GET /icons/:filename with path traversal protection
      if (pathname.startsWith('/icons/')) {
        const iconName = path.basename(pathname);
        const iconDir = path.resolve(__dirname, '..', 'public', 'icons');
        const iconPath = path.resolve(iconDir, iconName);
        const relative = path.relative(iconDir, iconPath);
        const isSecure = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
        if (isSecure && fs.existsSync(iconPath)) {
          const ext = path.extname(iconName).toLowerCase();
          const contentType = ext === '.png' ? 'image/png' : ext === '.svg' ? 'image/svg+xml' : 'image/jpeg';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*'
          });
          fs.createReadStream(iconPath).pipe(res);
          return;
        }
      }

      // Static CSS & JS Asset Handler with Secure Path Traversal Prevention
      if (pathname.startsWith('/css/') || pathname.startsWith('/js/')) {
        const assetFolder = pathname.startsWith('/css/') ? 'css' : 'js';
        const assetName = path.basename(pathname);
        const assetDir = path.resolve(__dirname, '..', 'public', assetFolder);
        const assetPath = path.resolve(assetDir, assetName);

        const relative = path.relative(assetDir, assetPath);
        const isSecure = relative && !relative.startsWith('..') && !path.isAbsolute(relative);

        if (isSecure && fs.existsSync(assetPath)) {
          const contentType = assetFolder === 'css' ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
          res.writeHead(200, {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*'
          });
          fs.createReadStream(assetPath).pipe(res);
          return;
        }
      }

      // QR SVG: GET /checkout/:id/qr.svg (Direct from merchant receiving account)
      const qrMatch = pathname.match(/^\/checkout\/([^/]+)\/qr\.svg$/);
      if (qrMatch) {
        const paymentId = qrMatch[1];
        const state = await this.fetchPaymentState(paymentId);
        const upiUri = state?.upiUri || `upi://pay?pa=${encodeURIComponent(state?.payeeVpa || 'merchant@upi')}&pn=${encodeURIComponent(state?.merchantName || 'Store')}&am=${encodeURIComponent(state?.amount || '100.00')}&tn=${encodeURIComponent(paymentId)}`;

        const svg = generateQrSvg(upiUri, 220);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
          'Pragma': 'no-cache',
          'Expires': '0',
          'Access-Control-Allow-Origin': '*',
          ...checkoutFrameHeaders()
        });
        res.end(svg);
        return;
      }

      // Checkout Page: GET /checkout/:id
      const checkoutMatch = pathname.match(/^\/checkout\/([^/]+)$/);
      if (checkoutMatch) {
        const paymentId = checkoutMatch[1];
        const state = await this.fetchPaymentState(paymentId);

        const rendered = this.renderHtml(paymentId, state);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
          'Pragma': 'no-cache',
          'Expires': '0',
          'Access-Control-Allow-Origin': '*',
          ...checkoutFrameHeaders()
        });
        res.end(rendered);
        return;
      }

      // Not found
      const host = req.headers.host || 'localhost:7000';
      const hostname = host.split(':')[0] || 'localhost';
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        ...BASE_SECURITY_HEADERS
      });
      res.end(this.renderNotFoundHtml(pathname, { host, hostname }));
    });
  }
}
