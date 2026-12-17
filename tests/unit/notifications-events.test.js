const test = require("node:test");
const assert = require("node:assert/strict");

const notifications = require("../../src/modules/notifications");

test("event constants carry the frozen RabbitMQ event names", () => {
    assert.equal(notifications.PaymentCompleted, "PaymentCompleted");
    assert.equal(notifications.PaymentFailed, "PaymentFailed");
    assert.equal(notifications.PaymentUnknown, "PaymentUnknown");
    assert.deepEqual(notifications.PAYMENT_EVENT_NAMES, [
        "PaymentCompleted",
        "PaymentFailed",
        "PaymentUnknown"
    ]);
});

test("event names map to notification event_type values", () => {
    assert.equal(notifications.PAYMENT_COMPLETED, "PAYMENT_COMPLETED");
    assert.equal(notifications.PAYMENT_FAILED, "PAYMENT_FAILED");
    assert.equal(notifications.PAYMENT_UNKNOWN, "PAYMENT_UNKNOWN");

    assert.deepEqual(notifications.EVENT_TYPE_BY_EVENT, {
        PaymentCompleted: "PAYMENT_COMPLETED",
        PaymentFailed: "PAYMENT_FAILED",
        PaymentUnknown: "PAYMENT_UNKNOWN"
    });
});

test("exchange and queue names are the agreed constants", () => {
    assert.equal(notifications.EXCHANGE_NAME, "paylink.events");
    assert.equal(notifications.QUEUE_NAME, "notifications.payment-events");
});

test("default channels are SMS and PUSH; EMAIL exists but is not a default", () => {
    assert.deepEqual(notifications.DEFAULT_CHANNELS, ["SMS", "PUSH"]);
    assert.deepEqual(notifications.CHANNELS, ["SMS", "PUSH", "EMAIL"]);
});

test("event constants are frozen against accidental mutation", () => {
    assert.equal(Object.isFrozen(notifications.EVENT_TYPE_BY_EVENT), true);
    assert.equal(Object.isFrozen(notifications.PAYMENT_EVENT_NAMES), true);
    assert.equal(Object.isFrozen(notifications.DEFAULT_CHANNELS), true);
    assert.equal(Object.isFrozen(notifications.CHANNELS), true);
});
