# KLYRO UPI — Complete Backend Architecture & System Manual (A to Z)

> **KLYRO UPI**  
> *Sovereign • Self-Hosted • Zero-Fee • Deterministic UPI Payment Gateway Suite*  
> **Backend Reference & Engineering Blueprint**  
> **Runtime Target:** Node.js `>= 22.5.0` (Native `node:sqlite` WAL, Native ESM) • Android Kotlin

---

## Table of Contents
1. [Executive Summary & High-Level Architecture](#1-executive-summary--high-level-architecture)
2. [Monorepo Structure & Package Responsibilities](#2-monorepo-structure--package-responsibilities)
3. [Database Architecture & Persistence (`packages/db`)](#3-database-architecture--persistence-packagesdb)
4. [Payment State Machine & Lifecycle Transitions (`packages/common`, `packages/core`)](#4-payment-state-machine--lifecycle-transitions)
5. [Single-Active-Slot FIFO Queue Engine (`packages/core/src/queue-engine.js`)](#5-single-active-slot-fifo-queue-engine)
6. [Decoupled Server-Authoritative Dual Timers (`packages/core/src/timing-engine.js`)](#6-decoupled-server-authoritative-dual-timers)
7. [Customer Identity & WhatsApp Authentication Engine (`apps/payment-api`)](#7-customer-identity--whatsapp-authentication-engine)
8. [Tri-Channel Banking Observation Mesh & Parsers](#8-tri-channel-banking-observation-mesh--parsers)
9. [Observation Normalization & Deterministic Attribution Engine (`packages/core`)](#9-observation-normalization--deterministic-attribution-engine)
10. [The 6-Stage Payment Verification & Security Pipeline (`packages/core`)](#10-the-6-stage-payment-verification--security-pipeline)
11. [Payment Core REST API Server & Routing Engine (`apps/payment-api`)](#11-payment-core-rest-api-server--routing-engine)
12. [Authoritative Server-to-Server Webhook Engine (`packages/core/src/webhook-engine.js`)](#12-authoritative-server-to-server-webhook-engine)
13. [Background Daemons & Crash Recovery Engine (`packages/core/src/recovery-engine.js`)](#13-background-daemons--crash-recovery-engine)
14. [Universal Merchant Integration & SDK Bridge (`youpi.js`)](#14-universal-merchant-integration--sdk-bridge)
15. [End-to-End Payment Flow (Chronological Trace: A to Z)](#15-end-to-end-payment-flow-chronological-trace-a-to-z)

---

## 1. Executive Summary & High-Level Architecture

### What is KLYRO UPI?
**KLYRO UPI** is a sovereign, self-hosted, white-label UPI and counter-billing payment gateway engineered specifically for the Indian financial ecosystem. It completely eliminates payment aggregators (such as Razorpay, Cashfree, PayU, and Paytm) by settling customer payments directly into the merchant's bank account via standard peer-to-peer (P2P) and peer-to-merchant (P2M) UPI rails.

### Core Value Propositions
* **0% Transaction Fees Forever:** Zero intermediary commission cuts (saves 2.0% - 3.0% + 18% GST).
* **Instant Direct-to-Bank Settlement:** Funds never sit in an aggregator escrow account; they arrive directly in the merchant's savings or current bank account.
* **Autonomous Banking Observation:** Automatically detects incoming bank credits by intercepting bank SMS alerts, bank push notifications, and Gmail transaction credit emails.
* **Deterministic Verification:** Eliminates false matches using exact integer paise matching, single-active-slot FIFO queues, and multi-channel observation deduplication.
* **Zero External Dependencies:** Built on pure native Node.js ESM and `node:sqlite` (SQLite WAL mode). Runs anywhere without requiring PostgreSQL, Redis, or Docker.

### High-Level Subsystem Flowchart

```mermaid
flowchart TD
    subgraph StorefrontLayer["1. Storefront & Buyer Layer"]
        Buyer["Customer Browser / Phone"]
        Store["Merchant Web Store"]
        SDK["youpi.js SDK & Iframe Modal"]
    end

    subgraph PortalLayer["2. Checkout Portal (Port 7000)"]
        CP["Checkout Frontend (/checkout/:id)"]
        VectorQR["Pure Vector SVG QR Generator"]
        DualTimer["Client Dual Countdown Displays"]
    end

    subgraph CoreBackend["3. Payment Core Engine (Port 6100)"]
        Router["HttpServer & Auth Guard"]
        WAAuth["WhatsApp Berry Auth Service (Baileys)"]
        Queue["FIFO Slot Queue Arbiter"]
        Timing["Decoupled Dual Timing Engine"]
        Pipeline["6-Stage Verification Pipeline"]
        Attrib["Attribution Engine & Cluster Fingerprinter"]
        Webhook["HMAC-SHA256 Webhook Dispatcher"]
        Recovery["Crash Recovery Engine"]
    end

    subgraph ObserverMesh["4. Tri-Channel Banking Observation Mesh"]
        AndroidApp["Layer 1: Android Observer APK (SMS_RECEIVED & NotificationListener)"]
        GmailObs["Layer 2: Gmail Observer (Port 6003 - OAuth2 / Headless CDP)"]
        SMSObs["Layer 3: SMS Observer (Port 6002 - Google Messages Web CDP)"]
    end

    subgraph StorageLayer["5. Persistence Layer (SQLite WAL)"]
        DB[("data/klyro_pg.sqlite<br/>node:sqlite DatabaseSync")]
    end

    Buyer -->|Clicks Pay Button| SDK
    SDK -->|Renders Modal| CP
    CP -->|Generates Dynamic QR| VectorQR
    Store -->|POST /api/v1/payments| Router
    CP -->|SSE & REST Polling| Router

    Router --> WAAuth
    Router --> Queue
    Router --> Timing
    Router --> Pipeline
    Router --> Attrib

    Queue --> DB
    Timing --> DB
    Pipeline --> DB
    Attrib --> DB
    Recovery --> DB

    AndroidApp -->|POST /api/v1/pollers/events (Signed HMAC)| Router
    GmailObs -->|POST /api/v1/pollers/events| Router
    SMSObs -->|POST /api/v1/pollers/events| Router

    Attrib -->|Emits PAYMENT.SUCCESS| Webhook
    Webhook -->|POST /webhook (Signed raw body)| Store
```

---

## 2. Monorepo Structure & Package Responsibilities

The codebase is organized as a modular npm monorepo with workspace packages and discrete application services:

```text
klyro-upi/
├── apps/
│   ├── payment-api/         # Core Payment Engine REST API (Port 6100)
│   ├── checkout-portal/     # Customer Checkout Web UI & youpi.js bundle (Port 7000)
│   ├── merchant-admin/      # Merchant Admin Dashboard & Cashier Counter Till (Port 6001)
│   ├── coin-wallet-store/   # Reference Merchant Demo Store & Outcome Showcase (Port 5000)
│   ├── sms-observer/        # Google Messages Web headless DOM observer (Port 6002)
│   ├── gmail-observer/      # Gmail OAuth2 / CDP inbox observer (Port 6003)
│   ├── android-observer-app/# Native Kotlin Android APK project
│   ├── control-center/      # Process supervisor and daemon control (Port 8090)
│   └── payment-help/        # Customer help desk & ticket resolution portal
│
├── packages/
│   ├── common/              # Shared types, enums, money math, crypto, UPI builders
│   ├── db/                  # SQLite WAL adapter, schema migrations, repositories
│   ├── core/                # State machine, queue, timing, attribution, parsers, pipeline
│   ├── merchant-sdk/        # Merchant server-side helper SDK
│   └── observer-sdk/        # Shared observer integration primitives
│
├── data/                    # Persistent runtime directory (SQLite DB, logs, WhatsApp auth)
└── scripts/                 # Development, startup, and testing harnesses
```

### Module Responsibilities

| Package / App | Runtime Port | Primary Architectural Role |
| :--- | :---: | :--- |
| **`@klyro/common`** | N/A | Contains shared constants (`PaymentStatus`, `ObserverSource`), integer paise conversions (`toPaise`, `toRupeesString`), constant-time HMAC functions, and UPI deep-link generation. |
| **`@klyro/db`** | N/A | Wraps Node.js native `DatabaseSync` (`node:sqlite`). Implements auto-migration, ACID transactions, and entity repositories. |
| **`@klyro/core`** | N/A | Houses core domain engines: Queue Engine, Timing Engine, Attribution Engine, Verification Pipeline, Bank SMS/Email Parsers, and Webhook Engine. |
| **`apps/payment-api`** | `6100` | The central brain. Coordinates HTTP REST routes, SSE live stream channels, WhatsApp OTP login, observer event ingestion, and background sweeping daemons. |
| **`apps/checkout-portal`**| `7000` | Delivers the responsive checkout iframe, generates vector SVG UPI QR codes on the fly, and hosts the universal `youpi.js` client embed script. |
| **`apps/merchant-admin`** | `6001` | Merchant management dashboard for configuring receiving VPAs, viewing real-time transactions, handling support tickets, and pairing WhatsApp. |
| **`apps/sms-observer`** | `6002` | Headless Chrome CDP service paired with Google Messages for Web (`messages.google.com/web`) to extract incoming SMS alerts in real time. |
| **`apps/gmail-observer`**| `6003` | Automated service reading incoming bank credit alert emails via Google Cloud OAuth2 API or headless Chrome CDP inbox polling. |
| **`apps/android-observer-app`**| Device | Native Android application running as a foreground service to capture cellular SMS (`SMS_RECEIVED`) and bank push notifications (`NotificationListenerService`). |
| **`apps/control-center`** | `8090` | Host process manager that starts, stops, monitors, and tails logs for all gateway microservices. |

---

## 3. Database Architecture & Persistence (`packages/db`)

### Node.js Native SQLite WAL Engine
KLYRO UPI uses the modern built-in SQLite engine introduced in **Node.js 22.5.0** (`node:sqlite`, `DatabaseSync`). This guarantees zero native build tooling (`node-gyp`), zero Python compilation dependencies, and lightning-fast local execution.

#### Database Pragmas & Configuration:
```sql
PRAGMA journal_mode = WAL;          -- Write-Ahead Logging for high-concurrency read/write
PRAGMA foreign_keys = ON;           -- Strict referential integrity enforcement
PRAGMA busy_timeout = 5000;         -- 5-second busy timeout to avoid lock collisions
PRAGMA synchronous = NORMAL;        -- Optimal durability with minimal disk flush latency
```

### Complete Schema DDL (`packages/db/src/sqlite-schema.sql`)

#### 1. `merchants`
Stores merchant tenant profiles, public keys, and webhook endpoints:
```sql
CREATE TABLE IF NOT EXISTS merchants (
    id TEXT PRIMARY KEY,
    business_name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    contact_email TEXT NOT NULL,
    contact_phone TEXT NOT NULL,
    webhook_url TEXT,
    webhook_secret TEXT NOT NULL,
    branding TEXT NOT NULL DEFAULT '{"primaryColor":"#2563eb","appName":"KLYRO UPI","logoUrl":null}',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

#### 2. `payment_receiving_accounts`
Defines the receiving UPI accounts (VPAs) owned by merchants. Enforces that only one VPA is active per merchant at any time:
```sql
CREATE TABLE IF NOT EXISTS payment_receiving_accounts (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    upi_id TEXT NOT NULL,
    payee_name TEXT NOT NULL,
    is_merchant_enabled INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1,
    is_slot_busy INTEGER NOT NULL DEFAULT 0,
    current_active_session_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_single_active_vpa_per_merchant 
ON payment_receiving_accounts (merchant_id) WHERE is_active = 1;
```

#### 3. `customers` & `customer_sessions`
Gateway-owned customer identity with WhatsApp Berry OTP authentication:
```sql
CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    mobile_number TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    otp_code TEXT,
    otp_expires_at TEXT,
    otp_attempts INTEGER NOT NULL DEFAULT 0,
    is_phone_verified INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ACTIVE',  -- 'ACTIVE' | 'BANNED'
    last_login_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customer_sessions (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    token TEXT UNIQUE NOT NULL,             -- Bearer csess_...
    expires_at TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    ip_address TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

#### 4. `payment_sessions`
The primary operational table holding every checkout attempt:
```sql
CREATE TABLE IF NOT EXISTS payment_sessions (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
    receiving_account_id TEXT REFERENCES payment_receiving_accounts(id),
    order_id TEXT NOT NULL,
    amount_paise INTEGER NOT NULL CHECK (amount_paise > 0), -- Integer paise invariant!
    currency TEXT NOT NULL DEFAULT 'INR',
    method TEXT NOT NULL DEFAULT 'UPI',                     -- 'UPI' | 'COD' | 'CASH_COUNTER' | 'CARD_COUNTER'
    status TEXT NOT NULL DEFAULT 'INITIATED',
    queue_position INTEGER DEFAULT 0,
    slot_acquired_at TEXT,
    expires_at TEXT,                                        -- 5-minute active window deadline
    processing_started_at TEXT,
    processing_expires_at TEXT,                             -- 30-second processing window deadline
    completed_at TEXT,
    return_url TEXT,
    attributed_observation_id TEXT,
    idempotency_key TEXT,
    device_id TEXT REFERENCES devices(id),
    verification_level INTEGER DEFAULT 0,                   -- 0=Unverified, 1=L1, 2=L2, 3=L3
    verification_sources TEXT DEFAULT '[]',                 -- JSON array of verified channels
    verification_tag TEXT DEFAULT 'UNVERIFIED',
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(merchant_id, order_id)
);

-- Database-level slot exclusivity guarantee:
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_slot_per_receiving_account
ON payment_sessions (receiving_account_id)
WHERE status IN ('ACTIVE', 'PROCESSING') AND receiving_account_id IS NOT NULL;
```

#### 5. `payment_observations`
Normalized bank alerts captured by observers:
```sql
CREATE TABLE IF NOT EXISTS payment_observations (
    id TEXT PRIMARY KEY,
    receiving_account_id TEXT NOT NULL REFERENCES payment_receiving_accounts(id) ON DELETE CASCADE,
    source TEXT NOT NULL,                                   -- 'SMS_GATEWAY' | 'GMAIL' | 'GOOGLE_MESSAGES' | 'ANDROID_OBSERVER'
    amount_paise INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    ingested_at TEXT NOT NULL DEFAULT (datetime('now')),
    sender_vpa TEXT,
    bank_reference_number TEXT,                             -- 12-digit UTR
    fingerprint_hash TEXT NOT NULL,                         -- SHA-256 deduplication cluster hash
    raw_payload TEXT NOT NULL DEFAULT '{}',
    attribution_status TEXT NOT NULL DEFAULT 'UNATTRIBUTED',-- 'UNATTRIBUTED' | 'ATTRIBUTED' | 'LATE_UNMATCHED' | 'DUPLICATE_IGNORED'
    attributed_payment_id TEXT REFERENCES payment_sessions(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_observations_match 
ON payment_observations (receiving_account_id, amount_paise, attribution_status);
```

#### 6. `webhook_deliveries`
Authoritative outbound event delivery queue with exponential retry backoff:
```sql
CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
    payment_id TEXT NOT NULL REFERENCES payment_sessions(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,                               -- 'SUCCESS' | 'FAILED' | 'EXPIRED' | 'CANCELLED'
    payload TEXT NOT NULL,                                  -- Raw JSON string
    endpoint_url TEXT NOT NULL,
    response_status INTEGER,
    response_body TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 1,
    is_successful INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

#### 7. `security_events` & `devices`
Forensic evidence preservation, hardware context fingerprinting, and automatic ban tracking:
```sql
CREATE TABLE IF NOT EXISTS security_events (
    id TEXT PRIMARY KEY,
    merchant_id TEXT,
    customer_id TEXT,
    payment_session_id TEXT,
    event_type TEXT NOT NULL,
    source TEXT,
    sender TEXT,
    device_info TEXT,
    raw_message TEXT NOT NULL,
    normalized_message TEXT,
    extracted_amount TEXT,
    extracted_reference TEXT,
    parser_results TEXT DEFAULT '{}',
    verification_results TEXT DEFAULT '{}',
    fraud_reason TEXT NOT NULL,
    metadata TEXT DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
    public_key TEXT NOT NULL,
    fingerprint_hash TEXT NOT NULL,
    user_agent TEXT,
    platform TEXT,
    browser TEXT,
    timezone TEXT,
    language TEXT,
    screen_signature TEXT,
    device_token TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

---

## 4. Payment State Machine & Lifecycle Transitions

The payment state machine governs the exact progression of every checkout session. All state transitions are validated by `@klyro/common` and enforced inside atomic database transactions.

### State Enums (`PaymentStatus`)
* `INITIATED`: Session created by merchant backend; customer has not yet acquired a payment slot.
* `QUEUED`: Another customer is actively paying on this receiving account; session is serialized in FIFO queue.
* `ACTIVE`: Customer holds the exclusive slot and has 5:00 minutes to scan the vector UPI QR and pay.
* `PROCESSING`: Customer clicked *"PAYMENT DONE — CHECK MY PAYMENT"*; 30-second intensive verification window is running.
* `SUCCESS`: (Terminal) Genuine bank credit verified across banking observers. Webhook dispatched.
* `FAILED`: (Terminal) 30-second processing window elapsed with zero matching bank observations.
* `EXPIRED`: (Terminal) 5:00 active window expired without payment. Slot is released.
* `CANCELLED`: (Terminal) Customer explicitly clicked cancel or dismissed checkout modal.

### State Transition Diagram

```mermaid
stateDiagram-v2
    [*] --> INITIATED : Merchant API creates order

    INITIATED --> ACTIVE : Slot is free (is_slot_busy = 0)
    INITIATED --> QUEUED : Slot occupied (assigned FIFO position #1, #2...)
    INITIATED --> CANCELLED : Customer dismisses checkout
    INITIATED --> EXPIRED : Expired before activation
    INITIATED --> SUCCESS : Cash on Delivery (COD) placed directly

    QUEUED --> ACTIVE : Prior customer completes, fails, or expires
    QUEUED --> CANCELLED : Customer abandons queue
    QUEUED --> EXPIRED : Timed out in queue
    QUEUED --> SUCCESS : Customer converts order to COD

    ACTIVE --> PROCESSING : Customer clicks "Payment Done" (Starts 30s timer)
    ACTIVE --> SUCCESS : Bank credit detected early (Tier-1 Attribution)
    ACTIVE --> EXPIRED : 5-minute active window elapses
    ACTIVE --> CANCELLED : Customer cancels checkout
    ACTIVE --> FAILED : Payment declined or terminal failure

    PROCESSING --> SUCCESS : Bank credit verified (L1, L2, or L3)
    PROCESSING --> FAILED : 30-second verification timer elapses
    PROCESSING --> EXPIRED : Universal administrative timeout

    SUCCESS --> [*]
    FAILED --> [*]
    EXPIRED --> [*]
    CANCELLED --> [*]
```

### Transition Validation Table (`VALID_TRANSITIONS`)

```javascript
export const VALID_TRANSITIONS = Object.freeze({
  INITIATED:  ['ACTIVE', 'QUEUED', 'CANCELLED', 'EXPIRED', 'SUCCESS'],
  QUEUED:     ['ACTIVE', 'CANCELLED', 'EXPIRED', 'SUCCESS'],
  ACTIVE:     ['PROCESSING', 'SUCCESS', 'FAILED', 'EXPIRED', 'CANCELLED'],
  PROCESSING: ['SUCCESS', 'FAILED', 'EXPIRED'],
  SUCCESS:    [],
  FAILED:     [],
  EXPIRED:    [],
  CANCELLED:  []
});
```

---

## 5. Single-Active-Slot FIFO Queue Engine

### Why Single-Active-Slot Serial Concurrency?
In India, peer-to-peer (P2P) and small merchant UPI transfers **do not convey programmatic merchant transaction IDs in bank SMS or Gmail alerts**. The banking alert only states:
> *"Credited with Rs 499.00 on 22-Oct-2026. Ref: 123456789012. UPI: user@okaxis."*

If two customers were permitted to pay ₹499.00 simultaneously to the same VPA, the gateway could never determine which customer paid which ₹499.00 without risking catastrophic cross-attribution.

**The Solution:** KLYRO UPI enforces that **exactly ONE customer occupies the payment slot** (`ACTIVE` or `PROCESSING`) on a receiving VPA at any instant. Concurrent buyers are placed into an ordered, real-time database FIFO queue (`QUEUED`).

### Atomic Slot Acquisition Logic (`packages/db/.../payment-session.repository.js`)

```javascript
acquireSlotAtomic(sessionId, receivingAccountId, durationMs = 300000) {
  return this.db.transaction(() => {
    const now = new Date();
    const nowIso = now.toISOString();

    // 1. Check if a session is currently occupying the slot
    let activeRow = this.db.queryOne(`
      SELECT id, status, expires_at, processing_expires_at
      FROM payment_sessions
      WHERE receiving_account_id = ? AND status IN ('ACTIVE', 'PROCESSING')
      LIMIT 1
    `, [receivingAccountId]);

    // 2. Check for stale / timed-out sessions that need eviction
    if (activeRow) {
      const isStale = (activeRow.status === 'ACTIVE' && new Date(activeRow.expires_at) <= now) ||
                      (activeRow.status === 'PROCESSING' && new Date(activeRow.processing_expires_at) <= now);
      if (isStale) {
        // Evict expired session and free the slot immediately
        this.transitionToTerminal(activeRow.id, activeRow.status === 'ACTIVE' ? 'EXPIRED' : 'FAILED');
        activeRow = null;
      }
    }

    // 3. If slot is vacant: ACQUIRE SLOT
    if (!activeRow) {
      const expiresAt = new Date(now.getTime() + durationMs).toISOString();
      this.db.execute(`
        UPDATE payment_sessions 
        SET status = 'ACTIVE', queue_position = 0, slot_acquired_at = ?, expires_at = ?, updated_at = ?
        WHERE id = ?
      `, [nowIso, expiresAt, nowIso, sessionId]);

      this.db.execute(`
        UPDATE payment_receiving_accounts 
        SET is_slot_busy = 1, current_active_session_id = ?, updated_at = ?
        WHERE id = ?
      `, [sessionId, nowIso, receivingAccountId]);

      return { status: 'ACTIVE', queuePosition: 0, expiresAt: new Date(expiresAt) };
    }

    // 4. If slot is occupied: ENQUEUE SESSION (FIFO)
    const maxPosRow = this.db.queryOne(`
      SELECT COALESCE(MAX(queue_position), 0) AS max_pos 
      FROM payment_sessions 
      WHERE receiving_account_id = ? AND status = 'QUEUED'
    `, [receivingAccountId]);

    const queuePos = (maxPosRow?.max_pos || 0) + 1;

    this.db.execute(`
      UPDATE payment_sessions 
      SET status = 'QUEUED', queue_position = ?, updated_at = ?
      WHERE id = ?
    `, [queuePos, nowIso, sessionId]);

    return { status: 'QUEUED', queuePosition: queuePos, expiresAt: null };
  });
}
```

### Estimated Wait Time Algorithm
Queued buyers receive live countdown estimates rendered on their screen:
$$\text{EstimatedWaitSeconds} = \text{RemainingCurrentSlotSeconds} + (\text{QueuePosition} - 1) \times 330$$
*(Where 330 seconds = 300s active window + 30s processing window).*

---

## 6. Decoupled Server-Authoritative Dual Timers

Timing is governed exclusively by backend server timestamps stored in SQLite. Client-side browser clocks are completely untrusted.

```text
Payment Session Flow:
[ ACTIVE State ]               ──> Customer clicks "Payment Done" ──> [ PROCESSING State ]
┌────────────────────────────┐                                         ┌───────────────────────────┐
│ Timer 1: 5:00 Countdown    │                                         │ Timer 2: 0:30 Countdown   │
│ Customer scans UPI QR      │                                         │ High-frequency observer   │
│ (Reboot / refresh immune)   │                                         │ sweeps every 1.5 seconds  │
└────────────────────────────┘                                         └───────────────────────────┘
```

### Invariant Rules:
1. **Timer 1 (Active Window - 5 Minutes):**
   - Configured via `PAYMENT_ACTIVE_WINDOW_MS` (default `300000` ms).
   - Starts the moment `status = 'ACTIVE'`.
   - If the timer hits zero without the customer clicking "Payment Done", the session is marked `EXPIRED`, the slot is cleared, and the next queued customer is promoted immediately.
2. **Timer 2 (Processing Window - 30 Seconds):**
   - Configured via `PAYMENT_PROCESSING_WINDOW_MS` (default `30000` ms).
   - Initiated when the customer clicks *"PAYMENT DONE — CHECK MY PAYMENT"*.
   - **Crucial Anti-Exploit Rule:** Clicking "Payment Done" **cancels Timer 1 and replaces it with Timer 2**. The customer **never gets an additional 5 minutes**.
   - If 30 seconds elapse without a matching banking credit observation, the session transitions to `FAILED`.

---

## 7. Customer Identity & WhatsApp Authentication Engine

### The Problem It Solves
Public payment gateways are vulnerable to telephone spoofing, fake order injections, and malicious buyers reserving slots without intending to pay.

### The Gateway-Owned Solution
Customer authentication is owned **strictly by the payment gateway**, not individual merchant storefronts:
1. **Direct Multi-Device WhatsApp Socket:** Powered by `whatsapp-berry.service.js` using `@whiskeysockets/baileys` / BerryProtocol.
2. **Zero Third-Party SMS Costs:** Delivers cryptographically random 6-digit numeric OTPs directly to the customer's personal WhatsApp account at zero cost.
3. **Session Bearer Tokens:** Once authenticated, the gateway issues an opaque session token (`csess_...`) valid for 30 days and stores up to two remembered profiles in the browser's `localStorage` account switcher.

```text
[ Buyer Enters Phone: 9876543210 ]
                 │
                 ▼
[ Gateway checks customers table ] ──> New user? Capture Name/Email
                 │
                 ▼
[ WhatsAppBerryService generates 6-digit OTP ]
                 │
                 ▼
[ Delivered over Baileys Socket to Customer's WhatsApp ]
                 │
                 ▼
[ Customer enters OTP in Checkout Modal ]
                 │
                 ▼
[ Token issued: csess_... -> Bound to payment session ]
```

---

## 8. Tri-Channel Banking Observation Mesh & Parsers

KLYRO UPI captures bank credit alerts across three redundant layers:

```text
                        ┌─────────────────────────────────────────────────────────┐
                        │        Tri-Channel Banking Observation Mesh             │
                        └───────────────────────────┬─────────────────────────────┘
                                                    │
                 ┌──────────────────────────────────┼─────────────────────────────────┐
                 │                                  │                                 │
                 ▼                                  ▼                                 ▼
       [ Layer 1: Android APK ]           [ Layer 2: Gmail Observer ]        [ Layer 3: SMS Observer ]
       • Cellular SMS_RECEIVED            • Port 6003                        • Port 6002
       • NotificationListenerService      • Google Cloud OAuth2 API          • Google Messages Web CDP
       • Signed HMAC-SHA256               • Headless Chrome CDP Inbox        • Real-time DOM Text Scraper
```

### Parser 1: Intelligent Monetary Amount Extractor (`packages/core/src/bank-sms-parser.js`)
Handles Indian currency variations without failing on formatted strings:
* **Pattern 1 (Prefix):** `Rs 499`, `Rs. 499.00`, `₹499`, `INR 1,250.50` $\rightarrow$ `125050n` paise.
* **Pattern 2 (Suffix):** `499 Rs`, `499.00 INR`, `500 ₹` $\rightarrow$ `50000n` paise.
* **Pattern 3 (Proximity):** `"credited with 499.00"`, `"received 500"`, `"deposit 1000"` $\rightarrow$ parsed cleanly.
* **Pattern 4 (Standalone Decimal):** `499.00` adjacent to transaction text $\rightarrow$ converted safely.

### Parser 2: 12-Digit Bank Reference / UTR Regex
Indian banks (SBI, HDFC, ICICI, Axis, Kotak, PNB, Canara, Paytm Bank, PhonePe, GPay) use varied reference keywords:
```regex
(?:upi\s*ref(?:erence)?\s*(?:no\.?|num)?|utr(?:\s*no\.?)?|rrn(?:\s*no\.?)?|txn\s*(?:id|ref)?|ref\s*no\.?)[\s:=-]+([a-zA-Z0-9\-_]{6,35})
```
Includes fallback for exact 12-digit numeric sequences: `\b([0-9]{12})\b`.

### Parser 3: Institutional Identifier Verification
* **Email Domains:** Valid Indian bank transaction alerts must originate from institutional domains:
  - Official `.bank.in` and `.fin.in` mandates (e.g., `alerts@hdfc.bank.in`, `notify@sbi.bank.in`).
  - Verified commercial legacy domains (e.g., `hdfcbank.net`, `icicibank.com`, `axisbank.com`, `sbi.co.in`).
* **SMS Senders:** Must be alphanumeric bank sender headers (e.g., `HDFCBK`, `SBIUPI`, `AXISBK`). **Pure numeric sender phone numbers are immediately rejected**.

---

## 9. Observation Normalization & Deterministic Attribution Engine (`packages/core`)

### Observation Fingerprinting & Cluster Hashing
To prevent replay attacks and duplicate processing, every observation is digested into a deterministic SHA-256 fingerprint:
$$\text{fingerprint} = \text{SHA-256}(\text{receivingAccountId} + \text{amountPaise} + \text{source} + \text{bankReferenceNumber} + \text{observedAtBucket})$$

### Multi-Tier Verification Levels (L1, L2, L3)
KLYRO UPI implements a tiered verification standard:
1. **Level 1 (Single Channel Verified):**
   - The first valid observation (e.g., SMS) arrives.
   - Sets `verification_level = 1`, `verification_tag = 'SMS_VERIFIED'`.
   - Initiates a 5-second grace window awaiting a secondary observer.
2. **Level 2 (Dual Channel Verified):**
   - A second distinct observer (e.g., Gmail) arrives within the grace window for the same transaction.
   - Upgrades session to `verification_level = 2`, `verification_tag = 'DUAL_CHANNEL_VERIFIED'`.
   - Emits `PAYMENT.SUCCESS` and triggers merchant webhooks.
3. **Level 3 (Triple Channel Verified):**
   - Confirmed across SMS, Bank Push Notification, and Gmail Alert.
   - Sets `verification_level = 3`, `verification_tag = 'TRIPLE_CHANNEL_VERIFIED'`.

### Late-Arriving Observation Handling
If a customer pays after their 5-minute window expired, the bank notification will arrive when the session is already `EXPIRED`:
- Ingested as `attribution_status = 'LATE_UNMATCHED'`.
- Does **not** falsely mark the session as `SUCCESS`.
- Automatically opens a high-priority support ticket in `support_tickets` for manual merchant audit and refunding/fulfillment.

---

## 10. The 6-Stage Payment Verification & Security Pipeline (`packages/core`)

Every incoming observation passes through a strict 6-stage pipeline before touching money or session state:

```text
 ┌────────────────────────────────────────────────────────────────────────┐
 │           The 6-Stage Payment Verification & Security Pipeline         │
 └───────────────────────────────────┬────────────────────────────────────┘
                                     │
    [ Stage 1: Load & Normalize ]    ▼  Preserves raw message, bounds length
    [ Stage 2: Filter Source ]       ▼  Rejects personal SMS, invalid email domains
    [ Stage 3: Parse Payment ]       ▼  Extracts CR/Credit, ₹ symbol, 12-digit UTR
    [ Stage 4: Verify Session ]      ▼  Checks Active slot, amount equality, timestamps
    [ Stage 5: Security & Fraud ]    ▼  Scans 6 Defined Fraud Conditions -> Auto-Ban
    [ Stage 6: Attribution ]         ▼  Transitions to SUCCESS, updates L1/L2/L3 tier
```

### The 6 Defined Fraud Detection Conditions
Automatic account banning occurs **if and only if all 6 conditions are positively established**:
1. **Active Session Exists:** There is an ongoing `ACTIVE` or `PROCESSING` session.
2. **Customer Identified:** The session is bound to a registered customer.
3. **Attributable Identity:** The incoming observation sender matches the customer's personal phone number or email.
4. **Credit Representation:** The message explicitly mimics a bank credit alert (contains Credit, amount, UTR).
5. **Non-Bank Origin:** The message did not come from an authorized bank header or `.bank.in` domain.
6. **Targeting Session:** The payload specifically targets and attempts to satisfy that customer's own order amount.

**Action Taken:** If all 6 conditions match, the customer is immediately marked `BANNED`, the payment session is aborted, forensic evidence is written to `security_events`, and an instant `account_blocked` event is broadcast to the customer's browser over SSE.

---

## 11. Payment Core REST API Server & Routing Engine (`apps/payment-api`)

### Zero-Dependency Native HTTP Server (`server.js`)
Instead of heavy Express or Fastify frameworks, `apps/payment-api` uses a custom, lightweight, high-performance router built on `node:http`.

#### Built-in Security Headers:
```javascript
'X-Content-Type-Options': 'nosniff',
'Referrer-Policy': 'strict-origin-when-cross-origin',
'X-Frame-Options': 'SAMEORIGIN'
```

### Core API Endpoint Inventory

#### 1. Payment Management Routes (`routes/payments.routes.js`)
* `POST /api/v1/payments`: Creates a new payment session from merchant order details. Returns `paymentId`, `checkoutUrl`, `status`, and `amountPaise`.
* `GET /api/v1/payments/:id`: Retrieves session status. Supports public redacted view or merchant-authenticated view (`X-Merchant-Key`).

#### 2. Checkout Execution Routes (`routes/checkout.routes.js`)
* `GET /api/v1/checkout/:id/state`: Fetches full checkout state, vector QR URI, dual timers, and branding.
* `POST /api/v1/checkout/:id/acquire-slot`: Attempts atomic acquisition of the active slot or enqueues customer.
* `POST /api/v1/checkout/:id/payment-done`: Customer clicks "Payment Done". Starts 30-second processing timer.
* `POST /api/v1/checkout/:id/cancel`: Customer cancels payment session. Releases slot immediately.
* `POST /api/v1/checkout/:id/cod`: Places Cash on Delivery (COD) order.
* `GET /api/v1/checkout/:id/events`: Server-Sent Events (SSE) live stream delivering real-time status updates (`status_change`, `queue_update`).

#### 3. Observation Intake Routes (`routes/pollers.routes.js`)
* `POST /api/v1/pollers/events`: Universal observation ingest endpoint for SMS Gateway, Android APK, and Gmail observers.
* `GET /api/v1/pollers/active-window`: Returns currently in-flight active payment sessions so observers can focus their regex scans.

#### 4. Customer Identity & WhatsApp Routes (`routes/customer.routes.js`)
* `POST /api/v1/customers/lookup`: Checks if a phone number exists.
* `POST /api/v1/customers/send-otp`: Generates 6-digit WhatsApp OTP via Baileys and dispatches to buyer.
* `POST /api/v1/customers/verify-otp`: Verifies OTP and returns 30-day session token (`csess_...`).

#### 5. Merchant Admin Routes (`routes/admin.routes.js`)
* `GET /api/v1/admin/overview`: Dashboard metrics (gross volume, active VPAs, queue health).
* `GET /api/v1/admin/counter-pending`: Real-time queue of pending Cash Desk (`CASH_COUNTER`) and POS Card (`CARD_COUNTER`) payments.
* `POST /api/v1/admin/counter-approve`: Cashier approves counter payment; instantly confirms customer checkout via SSE.
* `GET /api/v1/admin/whatsapp-status`: Live connection status of WhatsApp Berry pairing socket.
* `GET /api/v1/admin/whatsapp-qr`: Returns live WhatsApp pairing QR code as Data URI.

---

## 12. Authoritative Server-to-Server Webhook Engine (`packages/core/src/webhook-engine.js`)

> **CRITICAL SECURITY RULE:** Frontend browser CustomEvents are strictly for updating UI animations. **NEVER fulfill orders or dispatch digital goods based on browser events.** Order fulfillment must occur solely upon receiving and verifying the signed server-to-server webhook!

### Webhook Specification
* **HTTP Method:** `POST`
* **Headers:**
  - `Content-Type: application/json`
  - `X-Gateway-Event: SUCCESS`
  - `X-Gateway-Signature: sha256=<64_hex_digest>`
  - `X-Gateway-Delivery-Id: <uuidv4>`
  - `X-Gateway-Timestamp: <epoch_ms>`

### Payload Contract
```json
{
  "event": "SUCCESS",
  "paymentId": "c7942127-14e3-469a-9e4a-9359a16f903a",
  "orderId": "ORDER-1001",
  "amount": "499.00",
  "amountPaise": 49900,
  "currency": "INR",
  "method": "UPI",
  "verificationTag": "DUAL_CHANNEL_VERIFIED",
  "verificationLevel": 2,
  "completedAt": "2026-10-22T12:00:00.000Z",
  "metadata": { "sku": "TSHIRT-01" }
}
```

### Signature Verification Algorithm (Node.js Express Example)
The HMAC must be computed against **unparsed raw request bytes** using constant-time comparison:

```javascript
import crypto from 'node:crypto';

app.post('/api/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  const signature = req.headers['x-gateway-signature'] || '';
  const secret = (process.env.KLYRO_WEBHOOK_SECRET || process.env.YOUPI_WEBHOOK_SECRET);

  // 1. Calculate expected signature over RAW BODY bytes
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.body).digest('hex');

  // 2. Constant-time timing-safe comparison
  if (signature.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  // 3. Parse JSON only AFTER cryptographic validation passes
  const event = JSON.parse(req.body.toString('utf8'));

  if (event.event === 'SUCCESS' && event.method === 'UPI') {
    db.orders.markPaid(event.orderId, { amount: event.amount, utr: event.metadata?.utr });
  }

  res.status(200).json({ received: true });
});
```

---

## 13. Background Daemons & Crash Recovery Engine (`packages/core/src/recovery-engine.js`)

The gateway runs several autonomous, non-blocking background workers:

### 1. 1-Second Queue Sync & Expiry Daemon
Runs every 1000 ms inside `apps/payment-api`:
- Sweeps `ACTIVE` sessions where `expires_at <= now` $\rightarrow$ marks `EXPIRED`, broadcasts SSE, promotes next queued buyer.
- Sweeps `PROCESSING` sessions where `processing_expires_at <= now` $\rightarrow$ marks `FAILED`, broadcasts SSE, promotes next queued buyer.
- Detects vacant receiving accounts with waiting queues and promotes the leading customer.

### 2. 1-Second Aggressive Poller Daemon
When sessions are in `ACTIVE` or `PROCESSING` status:
- Concurrently pings SMS Observer (`http://localhost:6002/api/sweep`) and Gmail Observer (`http://localhost:6003/api/sweep`).
- Scans `payment_observations` table for unattributed notifications matching active amounts.

### 3. 30-Second Verification Polling Orchestrator
When a buyer clicks "Payment Done":
- Runs a high-frequency polling sweep every 1.5 seconds (up to 20 sweeps).
- Stops immediately as soon as Triple Verification (`verification_level >= 3`) or terminal status is reached.

### 4. Crash Recovery on System Boot (`RecoveryEngine.recover()`)
If the server crashes or reboots unexpectedly:
1. Recovers overdue `PROCESSING` sessions $\rightarrow$ marks `FAILED`.
2. Recovers overdue `ACTIVE` sessions $\rightarrow$ marks `EXPIRED`.
3. Reconstructs in-memory Node.js timers for ongoing `ACTIVE` and `PROCESSING` sessions.
4. Scans all active receiving accounts and promotes waiting queued buyers.

---

## 14. Universal Merchant Integration & SDK Bridge (`youpi.js`)

Merchants integrate KLYRO UPI with a single script tag:

```html
<!-- 1. Include Script -->
<script src="http://localhost:7000/youpi.js" data-youpi-key="MERCHANT_PUBLIC_KEY"></script>

<!-- 2. Zero-JS Declarative Button -->
<button data-youpi-pay
        data-order-id="ORD-1001"
        data-amount="499.00"
        data-currency="INR"
        data-customer-phone="9876543210">
  Buy Now
</button>
```

### Programmatic Invocation for SPAs (React, Next.js, Vue)
```javascript
window.Youpi.pay({
  order_id: 'ORD-1001',
  amount: 499.00,
  currency: 'INR',
  customer: {
    phone: '9876543210',
    name: 'Mohit'
  },
  handler: function(response) {
    console.log('Payment Confirmed in Modal:', response.status);
  },
  onClose: function() {
    console.log('Customer closed checkout modal');
  }
});
```

### Standardized Browser DOM CustomEvents
Emitted directly on `window` for reactive UI animations:
* `youpi:payment:success` (`e.detail: { order_id, amount_received, utr }`)
* `youpi:payment:failed` (`e.detail: { order_id, reason }`)
* `youpi:payment:expired` (`e.detail: { order_id }`)
* `youpi:payment:cancelled` (`e.detail: { order_id }`)
* `youpi:payment:result` (Unified outcome event)

---

## 15. End-to-End Payment Flow (Chronological Trace: A to Z)

Here is the step-by-step lifecycle of an actual payment:

```text
Step 1: Merchant Store initiates payment
  │     Merchant backend calls POST /api/v1/payments with orderId="ORD-101", amount=499.00.
  │     Session created in SQLite as INITIATED.
  ▼
Step 2: Customer arrives at Checkout Portal
  │     Customer enters mobile number. WhatsApp Berry sends 6-digit OTP.
  │     Customer enters OTP; customer_sessions token is issued.
  ▼
Step 3: Slot Acquisition
  │     acquireSlotAtomic() checks receiving VPA.
  │     If slot is free -> status = ACTIVE, Timer 1 (5:00) starts, Vector QR rendered.
  │     If busy -> status = QUEUED, customer sees live queue position and wait time.
  ▼
Step 4: Customer scans QR and completes UPI transfer
  │     Customer opens GPay / PhonePe / Paytm / BHIM, scans vector QR, pays ₹499.00.
  │     Customer clicks "PAYMENT DONE — CHECK MY PAYMENT" in modal.
  ▼
Step 5: Transition to PROCESSING
  │     Timer 1 (5:00) is cancelled. Timer 2 (0:30) starts.
  │     30-Second Verification Polling Orchestrator begins sweeping every 1.5 seconds.
  ▼
Step 6: Bank Notification Arrives
  │     Android APK intercepts Bank SMS; Gmail Observer catches Bank Credit Email.
  │     Both observers POST raw alerts to /api/v1/pollers/events.
  ▼
Step 7: 6-Stage Verification Pipeline Execution
  │     Stage 1: Raw text preserved, bounded length.
  │     Stage 2: Verified institutional sender.
  │     Stage 3: Parsed ₹499.00 amount and 12-digit UTR 123456789012.
  │     Stage 4: Exact amount matches 49900 paise; UTR not previously used.
  │     Stage 5: Fraud check passes.
  │     Stage 6: Attribution Engine matches active session.
  ▼
Step 8: Verification Tier Upgrade & Success Transition
  │     First source verifies session -> Level 1 (SMS_VERIFIED).
  │     Second source arrives in grace window -> Level 2 (DUAL_CHANNEL_VERIFIED).
  │     Session transitions to SUCCESS.
  ▼
Step 9: Real-time UI Update & Slot Release
  │     broadcastSse(sessionId, 'status_change', { status: 'SUCCESS' }) updates modal.
  │     Modal displays green checkmark, verified UTR, and redirects to success page.
  │     Slot is freed -> promoteNext() immediately promotes the next queued customer!
  ▼
Step 10: Authoritative Webhook Delivery
        WebhookEngine dispatches signed HMAC-SHA256 payload to Merchant webhook_url.
        Merchant server validates signature over raw body and marks order fulfilled!
```

---

## 16. Summary of Architectural Invariants

| # | Invariant | Description |
| :-: | :--- | :--- |
| **1** | **Deterministic Amount Matching** | Matching requires exact integer equality: `session.amount_paise == observed.amount_paise`. No fuzzy or probabilistic scoring. |
| **2** | **Single Active Slot Concurrency** | Exactly ONE session per receiving VPA may be in `ACTIVE` or `PROCESSING` state at any instant. Concurrent buyers are queued FIFO. |
| **3** | **Decoupled Server Dual Timers** | Backend enforces a 5-minute active payment window and a 30-second verification window. Client clocks are untrusted. |
| **4** | **Integer Minor Units (Paise)** | All currency arithmetic uses 64-bit integer paise (`100n` = ₹1.00). Floating-point rounding errors are impossible. |
| **5** | **Zero-Dependency Native Stack** | Node.js native `DatabaseSync` (`node:sqlite`) operating in WAL mode. Zero external databases or Docker required. |
| **6** | **Gateway-Owned Identity** | WhatsApp Berry OTP authenticates buyers prior to slot reservation, preventing phone spoofing and bot attacks. |
| **7** | **Authoritative Signed Webhooks** | Digital fulfillment requires cryptographically verifying `X-Gateway-Signature` over raw request bytes. Frontend events are never trusted for fulfillment. |
