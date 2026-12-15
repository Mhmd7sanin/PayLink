const test = require("node:test");
const assert = require("node:assert/strict");

const { createLogSender, createLogSenders } = require("../../services/notifications-worker/senders");

test("createLogSenders exposes SMS, PUSH and EMAIL senders", () => {
    const senders = createLogSenders();

    assert.deepEqual(Object.keys(senders), ["SMS", "PUSH", "EMAIL"]);
    for (const channel of ["SMS", "PUSH", "EMAIL"]) {
        assert.equal(typeof senders[channel].send, "function");
    }
});

test("SMS sender returns a clearly simulated provider id", async () => {
    const senders = createLogSenders();

    const result = await senders.SMS.send({
        recipient: "01012345678",
        message: "Payment completed",
        idempotencyKey: "notification-1"
    });

    assert.equal(result.channel, "SMS");
    assert.equal(result.providerMessageId, "log-sms-notification-1");
    assert.equal(result.simulated, true);
});

test("PUSH sender returns a clearly simulated provider id", async () => {
    const senders = createLogSenders();

    const result = await senders.PUSH.send({
        recipient: "account-uuid-1",
        message: "Payment completed",
        idempotencyKey: "notification-2"
    });

    assert.equal(result.providerMessageId, "log-push-notification-2");
    assert.equal(result.simulated, true);
});

test("EMAIL sender works with an explicit recipient", async () => {
    const senders = createLogSenders();

    const result = await senders.EMAIL.send({
        recipient: "customer@example.com",
        message: "Payment completed",
        idempotencyKey: "notification-3"
    });

    assert.equal(result.providerMessageId, "log-email-notification-3");
    assert.equal(result.simulated, true);
});

test("provider id is stable for a stable idempotency key across retries", async () => {
    const sender = createLogSender("SMS");

    const first = await sender.send({ recipient: "01012345678", message: "hi", idempotencyKey: "same-key" });
    const retry = await sender.send({ recipient: "01012345678", message: "hi", idempotencyKey: "same-key" });
    const other = await sender.send({ recipient: "01012345678", message: "hi", idempotencyKey: "other-key" });

    assert.equal(retry.providerMessageId, first.providerMessageId);
    assert.notEqual(other.providerMessageId, first.providerMessageId);
});

test("senders reject missing recipient, message or idempotencyKey", async () => {
    const sender = createLogSender("SMS");

    await assert.rejects(sender.send({ message: "hi", idempotencyKey: "k" }), /recipient is required/);
    await assert.rejects(sender.send({ recipient: "01012345678", idempotencyKey: "k" }), /message is required/);
    await assert.rejects(sender.send({ recipient: "01012345678", message: "hi" }), /idempotencyKey is required/);
    await assert.rejects(sender.send(), /recipient is required/);
});

test("deterministic failures can be injected per sender", async () => {
    const sender = createLogSender("SMS", { failuresBeforeSuccess: 2 });
    const args = { recipient: "01012345678", message: "hi", idempotencyKey: "flaky-1" };

    await assert.rejects(sender.send(args), (error) => {
        assert.equal(error.code, "SIMULATED_PROVIDER_FAILURE");
        return true;
    });
    await assert.rejects(sender.send(args), /Simulated SMS provider failure/);

    const result = await sender.send(args);
    assert.equal(result.providerMessageId, "log-sms-flaky-1");
});

test("a sender can be made to always fail", async () => {
    const sender = createLogSender("PUSH", { failuresBeforeSuccess: Infinity });

    await assert.rejects(sender.send({ recipient: "acct", message: "hi", idempotencyKey: "k1" }), /Simulated PUSH provider failure/);
    await assert.rejects(sender.send({ recipient: "acct", message: "hi", idempotencyKey: "k1" }), /Simulated PUSH provider failure/);
});

test("createLogSenders applies per-channel failure overrides independently", async () => {
    const senders = createLogSenders({ SMS: { failuresBeforeSuccess: 1 } });
    const args = { recipient: "01012345678", message: "hi", idempotencyKey: "indep-1" };

    await assert.rejects(senders.SMS.send(args), /Simulated SMS provider failure/);
    const pushResult = await senders.PUSH.send({ ...args, recipient: "account-1" });
    assert.equal(pushResult.simulated, true);

    const smsResult = await senders.SMS.send(args);
    assert.equal(smsResult.simulated, true);
});

test("unknown channels are rejected at creation", () => {
    assert.throws(() => createLogSender("PIGEON"), /Unknown notification channel/);
});
