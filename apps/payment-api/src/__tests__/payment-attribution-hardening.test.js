import '../../../../scripts/test-support.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database } from '@klyro/db';
import { startServer as startPaymentApi } from '../index.js';
import { PaymentStatus, PaymentMethod } from '@klyro/common';
import { authHeadersFor, authFetch } from '../../../../scripts/test-support.js';
import { AttributionEngine, WebhookEngine, ObservationNormalizer } from '@klyro/core';

describe('Payment Attribution Hardening & Transaction Safety Invariants', () => {
  let apiInstance;
  let baseUrl;
  let testDb;

  before(async () => {
    // Strictly in-memory database to guarantee zero writes to disk databases
    testDb = new Database({ inMemory: true });
    apiInstance = await startPaymentApi(6295, testDb);
    baseUrl = `http://localhost:${apiInstance.port}`;
  });

  after(async () => {
    if (apiInstance) {
      await apiInstance.close();
    }
    if (testDb) {
      testDb.close();
    }
  });

  function request(path, options = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, baseUrl);
      const req = http.request(url, {
        method: options.method || 'GET',
        headers: { 'Content-Type': 'application/json', ...authHeadersFor(path), ...(options.headers || {}) }
      }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          let body;
          try {
            body = JSON.parse(data);
          } catch {
            body = data;
          }
          resolve({ status: res.statusCode, body, headers: res.headers });
        });
      });

      req.on('error', reject);
      if (options.body) {
        req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
      }
      req.end();
    });
  }

  test('Invariant 1: Foreign-Key constraint enforcement is guaranteed on Database connections', () => {
    assert.equal(testDb.isForeignKeysEnabled(), true, 'SQLite PRAGMA foreign_keys must be enabled');

    // Attempt to insert a payment session referencing a non-existent merchant ID
    assert.throws(() => {
      testDb.execute(`
        INSERT INTO payment_sessions (id, merchant_id, order_id, amount_paise, status, created_at, updated_at)
        VALUES ('00000000-0000-0000-0000-999999999999', 'non-existent-merchant-id', 'ORD-FK-FAIL', 1000, 'CREATED', datetime('now'), datetime('now'))
      `);
    }, /FOREIGN KEY constraint failed/i, 'Database must reject insert referencing non-existent foreign key');
  });

  test('Invariant 2: Unrelated SMS matching only amount and time CANNOT automatically settle an order', async () => {
    const sessionRepo = apiInstance.app.context.sessionRepo;
    const receivingAccountId = '00000000-0000-0000-0000-000000000002';
    const merchantId = '00000000-0000-0000-0000-000000000001';

    // 1. Customer creates an active payment session for ₹500
    const session = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-UNRELATED-500',
      amountPaise: 50000n
    });
    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);
    apiInstance.app.context.queueEngine.enqueueOrActivate(session.id, receivingAccountId);

    const activeSession = sessionRepo.findById(session.id);
    assert.equal(activeSession.status, PaymentStatus.ACTIVE);

    // 2. An isolated, strictly-hardened attribution engine processes an SMS matching only amount & time
    const emittedEvents = [];
    const hardenedEngine = new AttributionEngine({
      sessionRepo,
      obsRepo: apiInstance.app.context.obsRepo,
      auditRepo: apiInstance.app.context.auditRepo,
      eventEmitter: {
        emit: (event, data) => emittedEvents.push({ event, data })
      },
      strictAttribution: true,
      allowUnverifiedSmsSettlement: false,
      gracePeriodMs: 50
    });

    const normObs = ObservationNormalizer.normalize({
      source: 'SMS',
      receivingAccountId,
      amountPaise: 50000n,
      bankReferenceNumber: 'UTR-UNRELATED-999',
      rawPayload: { text: 'A/C credited by Rs 500.00 by UPI/9876543210/REF999' }
    });

    const result = hardenedEngine.processObservation(normObs);

    // 3. Verify: Attributed as evidence, but NOT settled as SUCCESS!
    assert.equal(result.attributed, true);
    assert.equal(result.outcomeStatus, 'PENDING_AUTHORITATIVE_VERIFICATION');
    assert.equal(result.isAmbiguous, true);

    // Wait for the 50ms grace window to expire
    await new Promise(r => setTimeout(r, 80));

    // 4. Verify: Even after grace window, session remains non-terminal and was NOT falsely settled!
    const sessionAfterGrace = sessionRepo.findById(session.id);
    assert.notEqual(sessionAfterGrace.status, PaymentStatus.SUCCESS, 'SMS alone must NEVER settle session to SUCCESS');
    assert.equal(emittedEvents.some(e => e.event === 'PAYMENT.SUCCESS'), false, 'PAYMENT.SUCCESS must not be emitted for amount-only SMS');
    assert.equal(emittedEvents.some(e => e.event === 'PAYMENT.UNRESOLVED'), true, 'PAYMENT.UNRESOLVED must be emitted for ambiguous evidence');

    // Clean up
    hardenedEngine.destroy();
    sessionRepo.transitionToTerminal(session.id, PaymentStatus.CANCELLED);
  });

  test('Invariant 3: Authoritative Bank API confirmation with durable UTR settles order with proof', async () => {
    const sessionRepo = apiInstance.app.context.sessionRepo;
    const receivingAccountId = '00000000-0000-0000-0000-000000000002';
    const merchantId = '00000000-0000-0000-0000-000000000001';

    const session = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-AUTH-BANK-01',
      amountPaise: 35000n
    });
    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);
    apiInstance.app.context.queueEngine.enqueueOrActivate(session.id, receivingAccountId);

    const emittedEvents = [];
    const hardenedEngine = new AttributionEngine({
      sessionRepo,
      obsRepo: apiInstance.app.context.obsRepo,
      auditRepo: apiInstance.app.context.auditRepo,
      eventEmitter: {
        emit: (event, data) => emittedEvents.push({ event, data })
      },
      strictAttribution: true,
      allowUnverifiedSmsSettlement: false
    });

    // Authoritative incoming bank statement / acquirer API payload
    const authObs = ObservationNormalizer.normalize({
      source: 'BANK_API',
      receivingAccountId,
      amountPaise: 35000n,
      bankReferenceNumber: 'ACQUIRER-REF-777888',
      rawPayload: { acquirer: 'HDFC_SMART_HUB', txnId: 'TXN-99887766' }
    });

    const result = hardenedEngine.processObservation(authObs);

    // Verify: Authoritative source settles immediately to SUCCESS
    assert.equal(result.attributed, true);
    assert.equal(result.outcomeStatus, PaymentStatus.SUCCESS);

    const updated = sessionRepo.findById(session.id);
    assert.equal(updated.status, PaymentStatus.SUCCESS);
    assert.ok(emittedEvents.some(e => e.event === 'PAYMENT.SUCCESS'));

    hardenedEngine.destroy();
    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);
  });

  test('Invariant 4: Observation containing exact orderId in transaction note settles order', async () => {
    const sessionRepo = apiInstance.app.context.sessionRepo;
    const receivingAccountId = '00000000-0000-0000-0000-000000000002';
    const merchantId = '00000000-0000-0000-0000-000000000001';

    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);
    const session = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-EXPLICIT-PROVEN-99',
      amountPaise: 15000n
    });
    apiInstance.app.context.queueEngine.enqueueOrActivate(session.id, receivingAccountId);

    const hardenedEngine = new AttributionEngine({
      sessionRepo,
      obsRepo: apiInstance.app.context.obsRepo,
      auditRepo: apiInstance.app.context.auditRepo,
      strictAttribution: true,
      allowUnverifiedSmsSettlement: false
    });

    // SMS message carrying explicit order ID in UPI description/note
    const provenObs = ObservationNormalizer.normalize({
      source: 'SMS',
      receivingAccountId,
      amountPaise: 15000n,
      bankReferenceNumber: 'UTR-PROVEN-123456',
      rawPayload: { text: 'A/C credited by Rs 150.00 by UPI note ORD-EXPLICIT-PROVEN-99 ref 123456' }
    });

    const result = hardenedEngine.processObservation(provenObs);
    assert.equal(result.attributed, true);
    assert.equal(result.outcomeStatus, PaymentStatus.SUCCESS);

    const updated = sessionRepo.findById(session.id);
    assert.equal(updated.status, PaymentStatus.SUCCESS);

    hardenedEngine.destroy();
    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);
  });

  test('Invariant 5: Identical amounts across multiple orders maintain queue isolation and prevent misattribution', async () => {
    const sessionRepo = apiInstance.app.context.sessionRepo;
    const receivingAccountId = '00000000-0000-0000-0000-000000000002';
    const merchantId = '00000000-0000-0000-0000-000000000001';

    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);

    // Order 1 for ₹299
    const s1 = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-IDENTICAL-1',
      amountPaise: 29900n
    });
    apiInstance.app.context.queueEngine.enqueueOrActivate(s1.id, receivingAccountId);

    // Order 2 for ₹299 (same amount, queued)
    const s2 = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-IDENTICAL-2',
      amountPaise: 29900n
    });
    apiInstance.app.context.queueEngine.enqueueOrActivate(s2.id, receivingAccountId);

    const s1State = sessionRepo.findById(s1.id);
    const s2State = sessionRepo.findById(s2.id);

    // Verify single-slot isolation: s1 is ACTIVE, s2 is QUEUED
    assert.equal(s1State.status, PaymentStatus.ACTIVE);
    assert.equal(s2State.status, PaymentStatus.QUEUED);

    // A generic SMS arrives for ₹299 without order ID
    const hardenedEngine = new AttributionEngine({
      sessionRepo,
      obsRepo: apiInstance.app.context.obsRepo,
      strictAttribution: true,
      allowUnverifiedSmsSettlement: false,
      gracePeriodMs: 40
    });

    const ambiguousObs = ObservationNormalizer.normalize({
      source: 'SMS',
      receivingAccountId,
      amountPaise: 29900n,
      bankReferenceNumber: 'UTR-AMBIGUOUS-299',
      rawPayload: { text: 'Bank SMS: credited Rs 299' }
    });

    const res = hardenedEngine.processObservation(ambiguousObs);
    assert.equal(res.outcomeStatus, 'PENDING_AUTHORITATIVE_VERIFICATION');

    await new Promise(r => setTimeout(r, 60));

    // Neither order must be settled by ambiguous SMS
    const s1After = sessionRepo.findById(s1.id);
    const s2After = sessionRepo.findById(s2.id);
    assert.notEqual(s1After.status, PaymentStatus.SUCCESS);
    assert.equal(s2After.status, PaymentStatus.QUEUED);

    hardenedEngine.destroy();
    sessionRepo.transitionToTerminal(s1.id, PaymentStatus.CANCELLED);
    sessionRepo.transitionToTerminal(s2.id, PaymentStatus.CANCELLED);
  });

  test('Invariant 6: Duplicate UTR is strictly rejected across sessions', async () => {
    const sessionRepo = apiInstance.app.context.sessionRepo;
    const receivingAccountId = '00000000-0000-0000-0000-000000000002';
    const merchantId = '00000000-0000-0000-0000-000000000001';

    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);

    const s1 = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-DUP-UTR-1',
      amountPaise: 40000n
    });
    apiInstance.app.context.queueEngine.enqueueOrActivate(s1.id, receivingAccountId);

    const hardenedEngine = new AttributionEngine({
      sessionRepo,
      obsRepo: apiInstance.app.context.obsRepo,
      strictAttribution: true
    });

    // First payment successfully consumed UTR-REPLAY-8888 via authoritative API
    const obs1 = ObservationNormalizer.normalize({
      source: 'BANK_API',
      receivingAccountId,
      amountPaise: 40000n,
      bankReferenceNumber: 'UTR-REPLAY-8888',
      rawPayload: { orderId: 'ORD-DUP-UTR-1' }
    });
    const r1 = hardenedEngine.processObservation(obs1);
    assert.equal(r1.outcomeStatus, PaymentStatus.SUCCESS);

    // Second session created
    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);
    const s2 = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-DUP-UTR-2',
      amountPaise: 40000n
    });
    apiInstance.app.context.queueEngine.enqueueOrActivate(s2.id, receivingAccountId);

    // Replay of the exact same UTR against session 2
    const obs2 = ObservationNormalizer.normalize({
      source: 'BANK_API',
      receivingAccountId,
      amountPaise: 40000n,
      bankReferenceNumber: 'UTR-REPLAY-8888',
      rawPayload: { orderId: 'ORD-DUP-UTR-2' }
    });
    const r2 = hardenedEngine.processObservation(obs2);

    assert.equal(r2.attributed, false);
    assert.equal(r2.duplicate, true);
    assert.ok(r2.outcomeStatus === 'REFERENCE_ALREADY_USED' || r2.outcomeStatus === 'DUPLICATE_IGNORED');

    // Verify session 2 was NOT marked SUCCESS
    const s2After = sessionRepo.findById(s2.id);
    assert.notEqual(s2After.status, PaymentStatus.SUCCESS);

    hardenedEngine.destroy();
    sessionRepo.transitionToTerminal(s2.id, PaymentStatus.CANCELLED);
  });

  test('Invariant 7: Late observation on expired session is recorded as LATE_UNMATCHED and does not attach to next active session', async () => {
    const sessionRepo = apiInstance.app.context.sessionRepo;
    const receivingAccountId = '00000000-0000-0000-0000-000000000002';
    const merchantId = '00000000-0000-0000-0000-000000000001';

    testDb.execute("UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL WHERE id = ?", [receivingAccountId]);

    // Create session for Customer A and let it expire
    const sExpired = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-EXPIRED-USER-A',
      amountPaise: 60000n
    });
    sessionRepo.transitionToTerminal(sExpired.id, PaymentStatus.EXPIRED);

    // Customer B arrives and acquires active slot for ₹600
    const sNew = sessionRepo.create({
      merchantId,
      receivingAccountId,
      orderId: 'ORD-ACTIVE-USER-B',
      amountPaise: 60000n
    });
    apiInstance.app.context.queueEngine.enqueueOrActivate(sNew.id, receivingAccountId);

    const emittedEvents = [];
    const hardenedEngine = new AttributionEngine({
      sessionRepo,
      obsRepo: apiInstance.app.context.obsRepo,
      ticketRepo: apiInstance.app.context.ticketRepo,
      auditRepo: apiInstance.app.context.auditRepo,
      eventEmitter: { emit: (ev, data) => emittedEvents.push({ ev, data }) },
      strictAttribution: true
    });

    // Delayed observation for expired session arrives with observed timestamp from before Customer B's session
    const lateObs = ObservationNormalizer.normalize({
      source: 'SMS',
      receivingAccountId,
      amountPaise: 60000n,
      bankReferenceNumber: 'UTR-LATE-USER-A',
      observedAt: new Date(Date.now() - 360000), // 6 minutes ago
      rawPayload: { targetSessionId: sExpired.id, text: 'Late SMS for expired session' }
    });

    const result = hardenedEngine.processObservation(lateObs);

    // Must be flagged as late / unmatched, never attached to Customer B!
    assert.equal(result.lateMatch, true);
    assert.equal(result.outcomeStatus, 'LATE_UNMATCHED');

    const sNewCurrent = sessionRepo.findById(sNew.id);
    assert.notEqual(sNewCurrent.status, PaymentStatus.SUCCESS, 'Customer B must not be settled by Customer A late payment');

    hardenedEngine.destroy();
    sessionRepo.transitionToTerminal(sNew.id, PaymentStatus.CANCELLED);
  });

  test('Invariant 8: Durable Webhook Retry Recovery recovers pending deliveries after process restart', async () => {
    let deliverAttempts = 0;
    let shouldSucceed = false;
    let receivedPayload = null;

    const mockMerchantServer = http.createServer((req, res) => {
      deliverAttempts++;
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        if (!shouldSucceed) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Service Unavailable' }));
        } else {
          receivedPayload = JSON.parse(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ received: true }));
        }
      });
    });

    await new Promise(r => mockMerchantServer.listen(0, r));
    const mockPort = mockMerchantServer.address().port;

    const merchantRepo = apiInstance.app.context.merchantRepo;
    const sessionRepo = apiInstance.app.context.sessionRepo;

    const merchant = merchantRepo.create({
      businessName: 'Webhook Recovery Test Merchant',
      slug: 'webhook-recovery-store',
      contactEmail: 'recovery@example.com',
      contactPhone: '9876543210',
      webhookUrl: `http://localhost:${mockPort}/webhook`,
      webhookSecret: 'durable-recovery-secret-key-123'
    });

    const session = sessionRepo.create({
      merchantId: merchant.id,
      orderId: 'ORD-DURABLE-HOOK-01',
      amountPaise: 99900n,
      method: 'UPI'
    });

    const webhookEngine = new WebhookEngine({
      db: testDb,
      merchantRepo
    });

    // 1. First dispatch fails (mock endpoint returns 503)
    const firstDispatch = await webhookEngine.dispatch('SUCCESS', session);
    assert.equal(firstDispatch.delivered, false);
    assert.ok(firstDispatch.deliveryId);

    // Verify failure logged in SQLite webhook_deliveries
    const deliveryRow = testDb.queryOne('SELECT * FROM webhook_deliveries WHERE id = ?', [firstDispatch.deliveryId]);
    assert.equal(deliveryRow.is_successful, 0);
    assert.equal(deliveryRow.attempt_count, 1);
    assert.ok(deliveryRow.next_retry_at);

    // 2. Simulate Process Restart: Mock server recovers, next_retry_at is reached
    shouldSucceed = true;
    testDb.execute("UPDATE webhook_deliveries SET next_retry_at = datetime('now', '-10 seconds') WHERE id = ?", [firstDispatch.deliveryId]);

    // Simulate new WebhookEngine on reboot
    const rebootEngine = new WebhookEngine({
      db: testDb,
      merchantRepo
    });

    // Execute durable recovery worker
    const recoveryResults = await rebootEngine.retryPending();
    assert.equal(recoveryResults.length, 1);
    assert.equal(recoveryResults[0].success, true);
    assert.equal(recoveryResults[0].attempt, 2);

    // Verify DB updated to is_successful = 1
    const recoveredRow = testDb.queryOne('SELECT * FROM webhook_deliveries WHERE id = ?', [firstDispatch.deliveryId]);
    assert.equal(recoveredRow.is_successful, 1);
    assert.equal(recoveredRow.attempt_count, 2);
    assert.equal(recoveredRow.next_retry_at, null);

    assert.ok(receivedPayload);
    assert.equal(receivedPayload.orderId, 'ORD-DURABLE-HOOK-01');
    assert.equal(receivedPayload.event, 'SUCCESS');

    await new Promise(cb => mockMerchantServer.close(cb));
  });
});
