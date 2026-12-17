// Load .env first (DB credentials), then point the shared Accounts pool at
// paylink_test — both before any src/** import creates the pool.
const fs = require("node:fs");
try {
    if (fs.existsSync(".env")) {
        process.loadEnvFile(".env");
    }
} catch {
    // CI injects env vars directly; no local .env needed there.
}
process.env.DB_NAME = "paylink_test";

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const appPool = require("../../src/db/pool");
const { createTestPool, resetTestDb } = require("../support/testDb");
const { getAccountById } = require("../../src/modules/accounts");
const { createNotificationsRepository } = require("../../services/notifications-worker/repository");
const {
    handlePaymentEvent,
    recoverPendingNotifications
} = require("../../services/notifications-worker/handler");
const { createLogSenders } = require("../../services/notifications-worker/senders");

const TOPUPNET_SERVICE_ID = "20000000-0000-4000-8000-000000000003";
const REFERENCE = "PAY-20261215-000001";

let testPool;
let repository;

before(async () => {
    testPool = await createTestPool();
    repository = createNotificationsRepository(testPool);
});

after(async () => {
    await appPool.end();
    if (testPool) await testPool.end();
});

beforeEach(async () => {
    await resetTestDb(testPool);
});

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, description) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
        if (condition()) {
            return;
        }
        await sleep(5);
    }
    assert.fail(`timed out waiting for: ${description}`);
}

async function insertFixture({ phone = "01012345678" } = {}) {
    const userId = randomUUID();
    const accountId = randomUUID();
    const walletId = randomUUID();
    const paymentId = randomUUID();

    await testPool.query("INSERT INTO app_user (user_id, full_name, phone) VALUES ($1, $2, $3)", [
        userId,
        "Notification Tester",
        phone
    ]);
    await testPool.query("INSERT INTO account (account_id, user_id, role) VALUES ($1, $2, 'CUSTOMER')", [
        accountId,
        userId
    ]);
    await testPool.query(
        "INSERT INTO customer (account_id, verification_level) VALUES ($1, 'BASIC')",
        [accountId]
    );
    await testPool.query("INSERT INTO wallet (wallet_id, account_id) VALUES ($1, $2)", [walletId, accountId]);
    await testPool.query(
        `INSERT INTO payment (payment_id, customer_account_id, wallet_id, service_id, payment_reference,
                              bill_amount, service_fee, total_amount, status)
         VALUES ($1, $2, $3, $4, $5, 350.00, 5.25, 355.25, 'COMPLETED')`,
        [paymentId, accountId, walletId, TOPUPNET_SERVICE_ID, REFERENCE]
    );

    return { userId, accountId, walletId, paymentId, phone };
}

function completedEvent(fx) {
    return {
        name: "PaymentCompleted",
        payload: {
            paymentId: fx.paymentId,
            paymentReference: REFERENCE,
            customerAccountId: fx.accountId,
            agentAccountId: null,
            billerCode: "TOPUPNET",
            billAmountEGP: "350.00",
            serviceFeeEGP: "5.25",
            totalAmountEGP: "355.25",
            completedAt: new Date().toISOString()
        }
    };
}

function failedEvent(fx, reason = "Biller reported insufficient balance for this number") {
    return {
        name: "PaymentFailed",
        payload: {
            paymentId: fx.paymentId,
            paymentReference: REFERENCE,
            customerAccountId: fx.accountId,
            reason,
            refundedTotalEGP: "355.25",
            failedAt: new Date().toISOString()
        }
    };
}

function unknownEvent(fx) {
    return {
        name: "PaymentUnknown",
        payload: {
            paymentId: fx.paymentId,
            paymentReference: REFERENCE,
            customerAccountId: fx.accountId,
            totalAmountEGP: "355.25",
            unknownAt: new Date().toISOString()
        }
    };
}

function capturingSenders(overrides = {}) {
    const base = createLogSenders(overrides);
    const calls = { SMS: [], PUSH: [], EMAIL: [] };
    const senders = {};
    for (const channel of ["SMS", "PUSH", "EMAIL"]) {
        senders[channel] = {
            send: async (args) => {
                calls[channel].push({ ...args });
                return base[channel].send(args);
            }
        };
    }
    return { senders, calls };
}

function makeDeps(overrides = {}) {
    return {
        repository,
        senders: createLogSenders(),
        getAccountById,
        sleep: async () => {},
        clock: () => new Date(),
        maxAttempts: 4,
        retryDelayMs: 0,
        claimLeaseMs: 30000,
        ...overrides
    };
}

async function notificationRows(paymentId) {
    const { rows } = await testPool.query(
        "SELECT * FROM notification WHERE payment_id = $1 ORDER BY channel",
        [paymentId]
    );
    return rows;
}

async function attemptsFor(notificationId) {
    const { rows } = await testPool.query(
        "SELECT * FROM notification_attempt WHERE notification_id = $1 ORDER BY attempt_number",
        [notificationId]
    );
    return rows;
}

test("1. PaymentCompleted creates SMS and PUSH notifications and sends both", async () => {
    const fx = await insertFixture();
    const { senders, calls } = capturingSenders();
    const deps = makeDeps({ senders });

    const result = await handlePaymentEvent(completedEvent(fx), deps);

    assert.equal(result.eventName, "PaymentCompleted");
    assert.equal(result.eventType, "PAYMENT_COMPLETED");
    assert.deepEqual(
        result.notifications.map((n) => n.channel).sort(),
        ["PUSH", "SMS"]
    );
    assert.equal(result.notifications.every((n) => n.status === "SENT"), true);

    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.length, 2);
    assert.equal(rows.every((r) => r.event_type === "PAYMENT_COMPLETED" && r.status === "SENT"), true);

    // SMS recipient is the account phone; PUSH recipient is the account ID (5, 6).
    assert.equal(calls.SMS.length, 1);
    assert.equal(calls.SMS[0].recipient, fx.phone);
    assert.equal(calls.PUSH.length, 1);
    assert.equal(calls.PUSH[0].recipient, fx.accountId);
});

test("2. PaymentFailed preserves the failure reason in the stored message", async () => {
    const fx = await insertFixture();
    const deps = makeDeps();

    const result = await handlePaymentEvent(failedEvent(fx), deps);

    assert.equal(result.eventType, "PAYMENT_FAILED");
    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.match(row.message, /Biller reported insufficient balance for this number/);
        assert.match(row.message, /355\.25 EGP/);
    }
});

test("3. PaymentUnknown explains the payment is still processing and money remains held", async () => {
    const fx = await insertFixture();
    const deps = makeDeps();

    const result = await handlePaymentEvent(unknownEvent(fx), deps);

    assert.equal(result.eventType, "PAYMENT_UNKNOWN");
    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.match(row.message, /still being processed/i);
        assert.match(row.message, /remains held/i);
    }
});

test("4. recipient is resolved through the injected getAccountById (phone for SMS, account ID for PUSH)", async () => {
    const fx = await insertFixture();
    const seenAccountIds = [];
    const stubGetAccountById = async (accountId) => {
        seenAccountIds.push(accountId);
        return { accountId, phone: "01099998888", role: "CUSTOMER" };
    };
    const { senders, calls } = capturingSenders();
    const deps = makeDeps({ senders, getAccountById: stubGetAccountById });

    await handlePaymentEvent(completedEvent(fx), deps);

    assert.deepEqual(seenAccountIds, [fx.accountId]);
    assert.equal(calls.SMS[0].recipient, "01099998888");
    assert.equal(calls.PUSH[0].recipient, fx.accountId);
});

test("7. EMAIL notifications are not created by default", async () => {
    const fx = await insertFixture();
    const { senders, calls } = capturingSenders();
    const deps = makeDeps({ senders });

    const result = await handlePaymentEvent(completedEvent(fx), deps);

    assert.deepEqual(result.notifications.map((n) => n.channel).sort(), ["PUSH", "SMS"]);
    assert.equal(calls.EMAIL.length, 0);
    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.some((r) => r.channel === "EMAIL"), false);
});

test("8. successful sending records one SUCCESS attempt, SENT status, sent_at and retry_count 0", async () => {
    const fx = await insertFixture();
    const deps = makeDeps();

    await handlePaymentEvent(completedEvent(fx), deps);

    const rows = await notificationRows(fx.paymentId);
    const sms = rows.find((r) => r.channel === "SMS");
    assert.equal(sms.status, "SENT");
    assert.equal(sms.retry_count, 0);
    assert.notEqual(sms.sent_at, null);
    assert.equal(sms.claim_token, null);

    const attempts = await attemptsFor(sms.notification_id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].attempt_number, 1);
    assert.equal(attempts[0].result, "SUCCESS");
    assert.equal(attempts[0].provider_message_id, `log-sms-${sms.notification_id}`);
    assert.equal(attempts[0].failure_reason, null);
});

test("9. duplicate event delivery creates no duplicates and does not resend SENT messages", async () => {
    const fx = await insertFixture();
    const { senders, calls } = capturingSenders();
    const deps = makeDeps({ senders });
    const event = completedEvent(fx);

    await handlePaymentEvent(event, deps);
    const second = await handlePaymentEvent(event, deps);

    assert.equal(second.notifications.every((n) => n.outcome === "SKIPPED_SENT"), true);
    assert.equal(calls.SMS.length, 1);
    assert.equal(calls.PUSH.length, 1);

    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.equal((await attemptsFor(row.notification_id)).length, 1);
    }
});

test("10. concurrent duplicate handling allows only one send sequence per notification", async () => {
    const fx = await insertFixture();

    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const calls = { SMS: [], PUSH: [], EMAIL: [] };
    const gated = (channel) => ({
        send: async (args) => {
            calls[channel].push({ ...args });
            await gate;
            return {
                channel,
                providerMessageId: `log-${channel.toLowerCase()}-${args.idempotencyKey}`,
                simulated: true
            };
        }
    });
    const senders = { SMS: gated("SMS"), PUSH: gated("PUSH"), EMAIL: gated("EMAIL") };
    const event = completedEvent(fx);

    const first = handlePaymentEvent(event, makeDeps({ senders }));
    await waitFor(() => calls.SMS.length === 1, "first handler inside the SMS send");

    const second = handlePaymentEvent(event, makeDeps({ senders }));
    await waitFor(() => calls.SMS.length + calls.PUSH.length >= 2, "second handler reaching a send");

    release();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(calls.SMS.length, 1);
    assert.equal(calls.PUSH.length, 1);
    const outcomes = [...firstResult.notifications, ...secondResult.notifications].map((n) => n.outcome);
    assert.equal(outcomes.filter((o) => o === "SENT").length, 2);
    // Each handler sends one channel; its attempt on the other channel is
    // skipped either because the claim is still held (SKIPPED_CLAIMED) or
    // because the other handler already finished it (SKIPPED_SENT). Which
    // of the two appears depends on the interleaving, so assert the total.
    assert.equal(outcomes.filter((o) => o.startsWith("SKIPPED")).length, 2);

    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.equal(row.status, "SENT");
        assert.equal((await attemptsFor(row.notification_id)).length, 1);
    }
});

test("11. a failed first attempt followed by success records both attempts", async () => {
    const fx = await insertFixture();
    const { senders } = capturingSenders({ SMS: { failuresBeforeSuccess: 1 } });
    const deps = makeDeps({ senders });

    const result = await handlePaymentEvent(completedEvent(fx), deps);

    const smsResult = result.notifications.find((n) => n.channel === "SMS");
    assert.equal(smsResult.status, "SENT");

    const rows = await notificationRows(fx.paymentId);
    const sms = rows.find((r) => r.channel === "SMS");
    assert.equal(sms.retry_count, 1);

    const attempts = await attemptsFor(sms.notification_id);
    assert.deepEqual(
        attempts.map((a) => [a.attempt_number, a.result]),
        [
            [1, "FAILED"],
            [2, "SUCCESS"]
        ]
    );
    assert.match(attempts[0].failure_reason, /Simulated SMS provider failure/);
    assert.equal(attempts[0].provider_message_id, null);
});

test("12. four failed attempts result in UNDELIVERED with retry_count = 3", async () => {
    const fx = await insertFixture();
    const sleepCalls = [];
    const deps = makeDeps({
        senders: createLogSenders({
            SMS: { failuresBeforeSuccess: Infinity },
            PUSH: { failuresBeforeSuccess: Infinity }
        }),
        sleep: async (ms) => {
            sleepCalls.push(ms);
        }
    });

    const result = await handlePaymentEvent(completedEvent(fx), deps);

    assert.equal(result.notifications.every((n) => n.status === "UNDELIVERED"), true);
    assert.equal(sleepCalls.length, 6); // 3 retries x 2 channels, injected sleep only

    const rows = await notificationRows(fx.paymentId);
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.equal(row.status, "UNDELIVERED");
        assert.equal(row.retry_count, 3);
        assert.equal(row.claim_token, null);
        const attempts = await attemptsFor(row.notification_id);
        assert.deepEqual(
            attempts.map((a) => a.attempt_number),
            [1, 2, 3, 4]
        );
        assert.equal(attempts.every((a) => a.result === "FAILED"), true);
    }
});

test("13. every retry of a notification uses the notification ID as the stable idempotency key", async () => {
    const fx = await insertFixture();
    const { senders, calls } = capturingSenders({ SMS: { failuresBeforeSuccess: 2 } });
    const deps = makeDeps({ senders });

    await handlePaymentEvent(completedEvent(fx), deps);

    const rows = await notificationRows(fx.paymentId);
    const sms = rows.find((r) => r.channel === "SMS");
    const push = rows.find((r) => r.channel === "PUSH");

    assert.equal(calls.SMS.length, 3);
    assert.equal(calls.SMS.every((c) => c.idempotencyKey === sms.notification_id), true);
    assert.equal(calls.PUSH.length, 1);
    assert.equal(calls.PUSH[0].idempotencyKey, push.notification_id);
    assert.notEqual(push.notification_id, sms.notification_id);
});

test("14. a notification with existing attempt history resumes from the next attempt", async () => {
    const fx = await insertFixture();

    const existing = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_COMPLETED",
        channel: "SMS",
        message: "earlier message"
    });
    await testPool.query(
        `INSERT INTO notification_attempt (notification_id, attempt_number, result, failure_reason)
         VALUES ($1, 1, 'FAILED', 'earlier simulated failure')`,
        [existing.notificationId]
    );
    await testPool.query("UPDATE notification SET status = 'FAILED', retry_count = 0 WHERE notification_id = $1", [
        existing.notificationId
    ]);

    const deps = makeDeps();
    const result = await handlePaymentEvent(completedEvent(fx), deps);

    const smsResult = result.notifications.find((n) => n.channel === "SMS");
    assert.equal(smsResult.notificationId, existing.notificationId);
    assert.equal(smsResult.status, "SENT");

    const attempts = await attemptsFor(existing.notificationId);
    assert.deepEqual(
        attempts.map((a) => [a.attempt_number, a.result]),
        [
            [1, "FAILED"],
            [2, "SUCCESS"]
        ]
    );
    const { rows } = await testPool.query("SELECT retry_count FROM notification WHERE notification_id = $1", [
        existing.notificationId
    ]);
    assert.equal(rows[0].retry_count, 1);
});

test("15. after a simulated crash and claim expiry, recovery resumes the notification", async () => {
    const fx = await insertFixture();
    const leaseMs = 1000;
    const t0 = Date.now();

    const crashingDeps = makeDeps({
        senders: createLogSenders({ SMS: { failuresBeforeSuccess: 1 } }),
        clock: () => new Date(t0),
        claimLeaseMs: leaseMs,
        sleep: async () => {
            throw new Error("simulated worker crash");
        }
    });

    await assert.rejects(handlePaymentEvent(completedEvent(fx), crashingDeps), /simulated worker crash/);

    const rowsAfterCrash = await notificationRows(fx.paymentId);
    const smsAfterCrash = rowsAfterCrash.find((r) => r.channel === "SMS");
    assert.equal(smsAfterCrash.status, "FAILED");
    assert.notEqual(smsAfterCrash.claim_token, null);
    assert.equal((await attemptsFor(smsAfterCrash.notification_id)).length, 1);

    // Before lease expiry the crashed claim is still valid: not recoverable.
    const notYet = await repository.findRecoverableNotifications({ now: new Date(t0 + 100), leaseMs, limit: 10 });
    assert.equal(notYet.some((n) => n.notificationId === smsAfterCrash.notification_id), false);

    // After expiry, independent recovery (no redelivery needed) finishes it.
    const recoverable = await repository.findRecoverableNotifications({
        now: new Date(t0 + leaseMs + 1000),
        leaseMs,
        limit: 10
    });
    assert.equal(recoverable.some((n) => n.notificationId === smsAfterCrash.notification_id), true);

    const recoveryDeps = makeDeps({
        clock: () => new Date(t0 + leaseMs + 1000),
        claimLeaseMs: leaseMs
    });
    const recovery = await recoverPendingNotifications(recoveryDeps);

    const recoveredSms = recovery.notifications.find((n) => n.notificationId === smsAfterCrash.notification_id);
    assert.equal(recoveredSms.status, "SENT");

    const attempts = await attemptsFor(smsAfterCrash.notification_id);
    assert.deepEqual(
        attempts.map((a) => [a.attempt_number, a.result]),
        [
            [1, "FAILED"],
            [2, "SUCCESS"]
        ]
    );
});

test("16. an expired old claim token cannot overwrite a newer worker's result", async () => {
    const fx = await insertFixture();
    const t0 = Date.now();

    const created = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_COMPLETED",
        channel: "SMS",
        message: "claim test"
    });

    const tokenA = "claim-token-a";
    const tokenB = "claim-token-b";
    const claimA = await repository.tryClaimNotification(created.notificationId, tokenA, {
        leaseMs: 1000,
        now: new Date(t0)
    });
    assert.equal(claimA.claimToken, tokenA);

    await testPool.query("UPDATE notification SET claimed_at = $1 WHERE notification_id = $2", [
        new Date(t0 - 10000),
        created.notificationId
    ]);
    const claimB = await repository.tryClaimNotification(created.notificationId, tokenB, {
        leaseMs: 1000,
        now: new Date(t0)
    });
    assert.equal(claimB.claimToken, tokenB);

    await assert.rejects(
        repository.recordAttempt({
            notificationId: created.notificationId,
            claimToken: tokenA,
            result: "SUCCESS",
            providerMessageId: "log-sms-stale",
            maxAttempts: 4
        }),
        (error) => {
            assert.equal(error.code, "STALE_CLAIM");
            return true;
        }
    );

    assert.equal((await attemptsFor(created.notificationId)).length, 0);
    const { rows: midRows } = await testPool.query(
        "SELECT status, claim_token FROM notification WHERE notification_id = $1",
        [created.notificationId]
    );
    assert.equal(midRows[0].status, "PENDING");
    assert.equal(midRows[0].claim_token, tokenB);

    const recorded = await repository.recordAttempt({
        notificationId: created.notificationId,
        claimToken: tokenB,
        result: "SUCCESS",
        providerMessageId: `log-sms-${created.notificationId}`,
        maxAttempts: 4
    });
    assert.equal(recorded.attemptNumber, 1);
    assert.equal(recorded.status, "SENT");
});

test("17. a valid unexpired claim is not stolen, and releaseClaim is token-guarded", async () => {
    const fx = await insertFixture();
    const now = new Date();

    const created = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_COMPLETED",
        channel: "SMS",
        message: "claim test"
    });

    const claimA = await repository.tryClaimNotification(created.notificationId, "token-a", {
        leaseMs: 30000,
        now
    });
    assert.notEqual(claimA, null);

    const stolen = await repository.tryClaimNotification(created.notificationId, "token-b", {
        leaseMs: 30000,
        now
    });
    assert.equal(stolen, null);

    assert.equal(await repository.releaseClaim(created.notificationId, "wrong-token"), false);
    assert.equal(await repository.releaseClaim(created.notificationId, "token-a"), true);

    const claimB = await repository.tryClaimNotification(created.notificationId, "token-b", {
        leaseMs: 30000,
        now
    });
    assert.equal(claimB.claimToken, "token-b");
});

test("18. a missing recipient is handled safely: no notifications, no throw", async () => {
    const fx = await insertFixture();
    const deps = makeDeps({
        getAccountById: async () => {
            throw new Error("ACCOUNT_NOT_FOUND");
        }
    });

    const result = await handlePaymentEvent(completedEvent(fx), deps);

    assert.equal(result.skipped, "RECIPIENT_NOT_FOUND");
    assert.deepEqual(result.notifications, []);
    assert.equal((await notificationRows(fx.paymentId)).length, 0);
});

test("19. failed repository writes leave no inconsistent attempt/status records", async () => {
    const fx = await insertFixture();

    const created = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_COMPLETED",
        channel: "SMS",
        message: "atomicity test"
    });
    await repository.tryClaimNotification(created.notificationId, "real-token", {
        leaseMs: 30000,
        now: new Date()
    });

    await assert.rejects(
        repository.recordAttempt({
            notificationId: created.notificationId,
            claimToken: "stale-token",
            result: "FAILED",
            failureReason: "should not persist",
            maxAttempts: 4
        }),
        (error) => error.code === "STALE_CLAIM"
    );

    await assert.rejects(
        repository.createOrGetNotification({
            paymentId: fx.paymentId,
            recipientAccountId: fx.accountId,
            eventType: "PAYMENT_COMPLETED",
            channel: "PIGEON",
            message: "bad channel"
        })
    );

    assert.equal((await attemptsFor(created.notificationId)).length, 0);
    const { rows } = await testPool.query(
        "SELECT status, retry_count, claim_token FROM notification WHERE notification_id = $1",
        [created.notificationId]
    );
    assert.equal(rows[0].status, "PENDING");
    assert.equal(rows[0].retry_count, 0);
    assert.equal(rows[0].claim_token, "real-token");
    assert.equal((await notificationRows(fx.paymentId)).length, 1);
});

test("20. findRecoverableNotifications returns unclaimed and expired-claim rows only", async () => {
    const fx = await insertFixture();
    const now = new Date();

    const unclaimed = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_COMPLETED",
        channel: "SMS",
        message: "unclaimed"
    });
    const claimedFresh = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_COMPLETED",
        channel: "PUSH",
        message: "claimed fresh"
    });
    await repository.tryClaimNotification(claimedFresh.notificationId, "fresh-token", { leaseMs: 30000, now });

    const sent = await repository.createOrGetNotification({
        paymentId: fx.paymentId,
        recipientAccountId: fx.accountId,
        eventType: "PAYMENT_UNKNOWN",
        channel: "SMS",
        message: "already sent"
    });
    await repository.updateNotificationStatus(sent.notificationId, { status: "SENT" });

    const recoverable = await repository.findRecoverableNotifications({ now, leaseMs: 30000, limit: 10 });
    const ids = recoverable.map((n) => n.notificationId);

    assert.equal(ids.includes(unclaimed.notificationId), true);
    assert.equal(ids.includes(claimedFresh.notificationId), false);
    assert.equal(ids.includes(sent.notificationId), false);
});
