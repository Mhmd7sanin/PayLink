// Shared notification event constants. Pure data only: Hassan's publisher
// (src/modules/notifications/publisher.js, later) publishes these event
// names to EXCHANGE_NAME on RabbitMQ, and the notifications worker
// (services/notifications-worker/) consumes them from QUEUE_NAME.
// notification.event_type stores the PAYMENT_* values mapped below.

// RabbitMQ event names (contracts §3).
const PaymentCompleted = "PaymentCompleted";
const PaymentFailed = "PaymentFailed";
const PaymentUnknown = "PaymentUnknown";

const PAYMENT_EVENT_NAMES = Object.freeze([PaymentCompleted, PaymentFailed, PaymentUnknown]);

// notification.event_type values.
const PAYMENT_COMPLETED = "PAYMENT_COMPLETED";
const PAYMENT_FAILED = "PAYMENT_FAILED";
const PAYMENT_UNKNOWN = "PAYMENT_UNKNOWN";

const EVENT_TYPE_BY_EVENT = Object.freeze({
    [PaymentCompleted]: PAYMENT_COMPLETED,
    [PaymentFailed]: PAYMENT_FAILED,
    [PaymentUnknown]: PAYMENT_UNKNOWN
});

const EXCHANGE_NAME = "paylink.events";
const QUEUE_NAME = "notifications.payment-events";

const CHANNELS = Object.freeze(["SMS", "PUSH", "EMAIL"]);

// Channels created by default for payment events. EMAIL exists as a sender
// capability but has no recipient-address source in the current schema
// (app_user has no email column), so it is not enabled by default.
const DEFAULT_CHANNELS = Object.freeze(["SMS", "PUSH"]);

module.exports = {
    PaymentCompleted,
    PaymentFailed,
    PaymentUnknown,
    PAYMENT_EVENT_NAMES,
    PAYMENT_COMPLETED,
    PAYMENT_FAILED,
    PAYMENT_UNKNOWN,
    EVENT_TYPE_BY_EVENT,
    EXCHANGE_NAME,
    QUEUE_NAME,
    CHANNELS,
    DEFAULT_CHANNELS
};
