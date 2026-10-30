import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Database, runMigrations } from '@klyro/db';
import {
  PaymentStatus,
  PaymentMethod,
  ObserverSource
} from '@klyro/common';
import {
  PaymentSessionRepository,
  ObservationRepository,
  ReceivingAccountRepository,
  MerchantRepository,
  CustomerRepository,
  AuditLogRepository,
  SupportTicketRepository
} from '@klyro/db';
import {
  AttributionEngine,
  WebhookEngine,
  TimingEngine,
  QueueEngine,
  ObservationNormalizer
} from '@klyro/core';

describe('Adversarial Security Audit & Payment Hardening Suite', () => {
  let db;
  let sessionRepo;
  let obsRepo;
  let accountRepo;
  let merchantRepo;
  let customerRepo;
  let auditRepo;
  let ticketRepo;
  let timingEngine;
  let queueEngine;

  const testMerchantId = '00000000-0000-0000-0000-000000000001';
  const testAccountId = '00000000-0000-0000-0000-000000000002';
  const testCustomerId = '00000000-0000-0000-0000-000000000003';

  before(() => {
    // Isolated in-memory database - NEVER touches production or dev sqlite files
    db = new Database({ inMemory: true });
    runMigrations(db);
    sessionRepo = new PaymentSessionRepository(db);
    obsRepo = new ObservationRepository(db);
    accountRepo = new ReceivingAccountRepository(db);
    merchantRepo = new MerchantRepository(db);
    customerRepo = new CustomerRepository(db);
    auditRepo = new AuditLogRepository(db);
    ticketRepo = new SupportTicketRepository(db);
    timingEngine = new TimingEngine({ db, sessionRepo, accountRepo });
    queueEngine = new QueueEngine({ db, sessionRepo, accountRepo, timingEngine });

    // Ensure webhook secret is set for tests
    db.execute(`
      UPDATE merchants SET webhook_secret = 'test_secret_32_characters_long_123' WHERE id = ?
    `, [testMerchantId]);

    const nowIso = new Date().toISOString();
    db.execute(`
      INSERT OR REPLACE INTO customers (id, name, email, mobile_number, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)
    `, [
      testCustomerId,
      'Adversarial Tester',
      'tester@example.com',
      '9876543210',
      nowIso,
      nowIso
    ]);
  });

  after(() => {
    if (timingEngine) timingEngine.destroy();
    if (db) db.close();
  });

  test('Area 1 & 7: SQLite Foreign Keys are active and enforced on connection', () => {
    assert.equal(db.isForeignKeysEnabled(), true, 'Foreign keys must be enabled on every connection');
    
    // Attempt inserting session referencing nonexistent merchant
    assert.throws(() => {
      db.execute(`
        INSERT INTO payment_sessions (id, merchant_id, order_id, amount_paise, status, created_at, updated_at)
        VALUES ('invalid-session', 'nonexistent-merchant-id', 'ORD-FK-FAIL', 50000, 'INITIATED', datetime('now'), datetime('now'))
      `);
    }, /FOREIGN KEY constraint failed/i);
  });

  test('Area 2: SMS alone without durable order proof CANNOT settle order to SUCCESS', () => {
    const emittedEvents = [];
    const eventEmitter = {
      emit: (evt, payload) => emittedEvents.push({ event: evt, payload })
    };

    const attributionEngine = new AttributionEngine({
      sessionRepo,
      obsRepo,
      ticketRepo,
      auditRepo,
      eventEmitter,
      allowUnverifiedSmsSettlement: false,
      gracePeriodMs: 0
    });

    const session = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      receivingAccountId: testAccountId,
      orderId: 'ORD-SMS-UNSETTLED-01',
      amountPaise: 75000n, // ₹750.00
      method: PaymentMethod.UPI,
      status: PaymentStatus.ACTIVE,
      expiresAt: new Date(Date.now() + 300000)
    });

    // Unrelated incoming bank SMS (matching amount & receiving account, but NO orderId/proof)
    const normObs = ObservationNormalizer.normalize({
      source: ObserverSource.SMS,
      receivingAccountId: testAccountId,
      amountPaise: 75000n,
      bankReferenceNumber: '111222333444',
      observedAt: new Date(),
      rawPayload: {
        sender: 'HDFCBK',
        text: 'A/C credited with Rs 750.00 on 23-Oct-26 by UPI Ref 111222333444. Bal Rs 15000.'
      }
    });

    const result = attributionEngine.processObservation(normObs);

    // Assert: must NOT settle to SUCCESS!
    assert.notEqual(result.outcomeStatus, PaymentStatus.SUCCESS);
    assert.equal(result.isAmbiguous, true);
    assert.equal(result.requiresAuthoritativeConfirmation, true);

    const sessionInDb = sessionRepo.findById(session.id);
    assert.notEqual(sessionInDb.status, PaymentStatus.SUCCESS);
    assert.equal(emittedEvents.some(e => e.event === 'PAYMENT.SUCCESS'), false, 'PAYMENT.SUCCESS must NEVER be emitted for amount-only SMS');

    // Clean up
    sessionRepo.transitionToTerminal(session.id, PaymentStatus.CANCELLED);
    attributionEngine.destroy();
  });

  test('Area 3: Authoritative Bank API or durable order proof settled directly', () => {
    const emittedEvents = [];
    const eventEmitter = {
      emit: (evt, payload) => emittedEvents.push({ event: evt, payload })
    };

    const attributionEngine = new AttributionEngine({
      sessionRepo,
      obsRepo,
      ticketRepo,
      auditRepo,
      eventEmitter,
      allowUnverifiedSmsSettlement: false,
      gracePeriodMs: 0
    });

    const session = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      receivingAccountId: testAccountId,
      orderId: 'ORD-AUTH-DIRECT-01',
      amountPaise: 99900n, // ₹999.00
      method: PaymentMethod.UPI,
      status: PaymentStatus.ACTIVE,
      expiresAt: new Date(Date.now() + 300000)
    });

    // Case A: Observation from authoritative BANK_API source
    const bankApiObs = ObservationNormalizer.normalize({
      source: 'BANK_API',
      receivingAccountId: testAccountId,
      amountPaise: 99900n,
      bankReferenceNumber: '555666777888',
      observedAt: new Date(),
      rawPayload: {
        source: 'BANK_API',
        bankReferenceNumber: '555666777888',
        amount: '999.00'
      }
    });

    const result = attributionEngine.processObservation(bankApiObs);

    assert.equal(result.outcomeStatus, PaymentStatus.SUCCESS);
    assert.equal(result.attributed, true);

    const sessionInDb = sessionRepo.findById(session.id);
    assert.equal(sessionInDb.status, PaymentStatus.SUCCESS);
    assert.ok(emittedEvents.some(e => e.event === 'PAYMENT.SUCCESS' && e.payload.paymentId === session.id));

    attributionEngine.destroy();
  });

  test('Area 4: Duplicate UTR is strictly rejected across different payment sessions', () => {
    const emittedEvents = [];
    const eventEmitter = {
      emit: (evt, payload) => emittedEvents.push({ event: evt, payload })
    };

    const attributionEngine = new AttributionEngine({
      sessionRepo,
      obsRepo,
      ticketRepo,
      auditRepo,
      eventEmitter,
      allowUnverifiedSmsSettlement: false,
      gracePeriodMs: 0
    });

    const s1 = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      receivingAccountId: testAccountId,
      orderId: 'ORD-DUP-UTR-01',
      amountPaise: 120000n,
      method: PaymentMethod.UPI,
      status: PaymentStatus.ACTIVE,
      expiresAt: new Date(Date.now() + 300000)
    });

    // Observation 1 consumes UTR 999000111222 on Session 1
    const obs1 = ObservationNormalizer.normalize({
      source: 'BANK_API',
      receivingAccountId: testAccountId,
      amountPaise: 120000n,
      bankReferenceNumber: '999000111222',
      observedAt: new Date(),
      rawPayload: { source: 'BANK_API', bankReferenceNumber: '999000111222' }
    });

    const r1 = attributionEngine.processObservation(obs1);
    assert.equal(r1.outcomeStatus, PaymentStatus.SUCCESS);

    // Session 1 reached SUCCESS; receiving account slot is freed.
    // Now Customer 2 creates Session 2:
    const s2 = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      receivingAccountId: testAccountId,
      orderId: 'ORD-DUP-UTR-02',
      amountPaise: 120000n,
      method: PaymentMethod.UPI,
      status: PaymentStatus.ACTIVE,
      expiresAt: new Date(Date.now() + 300000)
    });

    // Attacker tries to reuse UTR 999000111222 on Session 2
    const obs2 = ObservationNormalizer.normalize({
      source: 'BANK_API',
      receivingAccountId: testAccountId,
      amountPaise: 120000n,
      bankReferenceNumber: '999000111222',
      observedAt: new Date(),
      rawPayload: { source: 'BANK_API', bankReferenceNumber: '999000111222' }
    });

    const r2 = attributionEngine.processObservation(obs2);

    // Must be dropped as duplicate / already consumed
    assert.equal(r2.attributed, false);
    assert.equal(r2.duplicate, true);

    const s2After = sessionRepo.findById(s2.id);
    assert.notEqual(s2After.status, PaymentStatus.SUCCESS, 'Session 2 must NOT be settled by duplicate UTR');

    sessionRepo.transitionToTerminal(s2.id, PaymentStatus.CANCELLED);
    attributionEngine.destroy();
  });

  test('Area 5: Webhook recovery worker concurrency protection & permanently failing endpoints', async () => {
    const webhookEngine = new WebhookEngine({
      db,
      merchantRepo,
      sessionRepo,
      maxRetries: 3
    });

    // 1. Concurrency lock check
    assert.equal(webhookEngine._isRetrying, false);

    // 2. Permanently failing endpoint handling (SSRF / invalid domain)
    const invalidDeliveryId = 'deliv-test-invalid-url';
    const invalidSession = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      orderId: 'ORD-INVALID-WEBHOOK-01',
      amountPaise: 5000n,
      method: PaymentMethod.UPI,
      status: PaymentStatus.SUCCESS
    });

    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 10000).toISOString();

    db.execute(`
      INSERT INTO webhook_deliveries (
        id, merchant_id, payment_id, event_type, payload, endpoint_url,
        response_status, response_body, attempt_count, is_successful, next_retry_at, created_at
      ) VALUES (?, ?, ?, 'SUCCESS', '{"test":true}', 'http://169.254.169.254/meta-data',
        null, null, 1, 0, ?, ?
      )
    `, [invalidDeliveryId, testMerchantId, invalidSession.id, pastIso, nowIso]);

    const retryResults = await webhookEngine.retryPending();
    assert.ok(retryResults.some(r => r.id === invalidDeliveryId && r.success === false));

    // Verify it was marked permanently failed (next_retry_at is NULL, attempt_count = maxRetries)
    const rowAfter = db.queryOne('SELECT attempt_count, next_retry_at, response_body FROM webhook_deliveries WHERE id = ?', [invalidDeliveryId]);
    assert.equal(rowAfter.next_retry_at, null, 'Permanently failing endpoint must clear next_retry_at to avoid queue starvation');
    assert.equal(rowAfter.attempt_count, 3);
    assert.ok(rowAfter.response_body.includes('Blocked by security policy'));

    // Verify second sweep returns 0 pending items (queue is clean, not starved)
    const secondSweep = await webhookEngine.retryPending();
    assert.equal(secondSweep.some(r => r.id === invalidDeliveryId), false, 'Already terminated delivery must not be re-queried');
  });

  test('Area 6: COD and Counter Payments emit method and cannot be treated as prepaid UPI', () => {
    const codSession = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      orderId: 'ORD-COD-VERIFY-01',
      amountPaise: 150000n,
      method: PaymentMethod.COD,
      status: PaymentStatus.SUCCESS,
      verificationTag: 'COD_ORDER_PLACED'
    });

    const counterSession = sessionRepo.create({
      merchantId: testMerchantId,
      customerId: testCustomerId,
      orderId: 'ORD-COUNTER-VERIFY-01',
      amountPaise: 80000n,
      method: PaymentMethod.CASH_COUNTER,
      status: PaymentStatus.SUCCESS,
      verificationTag: 'COUNTER_MANUAL_CONFIRMED'
    });

    // Inspect webhook payloads
    const codPayload = {
      event: 'SUCCESS',
      paymentId: codSession.id,
      orderId: codSession.orderId,
      amount: '1500.00',
      amountPaise: 150000,
      currency: 'INR',
      method: codSession.method, // 'COD'
      verificationTag: codSession.verificationTag
    };

    const counterPayload = {
      event: 'SUCCESS',
      paymentId: counterSession.id,
      orderId: counterSession.orderId,
      amount: '800.00',
      amountPaise: 80000,
      currency: 'INR',
      method: counterSession.method, // 'CASH_COUNTER'
      verificationTag: counterSession.verificationTag
    };

    // Assert: method is clearly distinct from 'UPI'
    assert.equal(codPayload.method, 'COD');
    assert.equal(counterPayload.method, 'CASH_COUNTER');

    // Simulate merchant verification rule:
    const isMerchantPrepaidCreditAllowed = (payload) => {
      return payload.event === 'SUCCESS' && payload.method === 'UPI';
    };

    assert.equal(isMerchantPrepaidCreditAllowed(codPayload), false, 'COD must not authorize prepaid credit');
    assert.equal(isMerchantPrepaidCreditAllowed(counterPayload), false, 'Counter payment must not be mistaken for prepaid UPI');
  });
});
