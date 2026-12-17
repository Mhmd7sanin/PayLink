const amqplib = require("amqplib");
const config = require("../../config");
const { EXCHANGE_NAME, PaymentCompleted, PaymentFailed, PaymentUnknown } = require("../notifications/events");
const { formatEGP } = require("../../domain/money");

// RabbitMQ publisher for payment domain events (ADR-003): publishes
// AFTER the DB transaction commits, so a broker outage can delay a
// notification but never lose or roll back a payment. Publishing
// failures are logged and swallowed by design (see publishPaymentEvent).

let cachedChannelPromise = null;
let cachedConnection = null;

// Builds the amqp URL from central config (never hardcode hosts/secrets).
function buildRabbitMqUrl() {
    const { host, port, user, password } = config.rabbitmq;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
}

// Lazily opens one shared channel (asserts the exchange once).
async function getChannel() {
    if (!cachedChannelPromise) {
        cachedChannelPromise = (async () => {
            cachedConnection = await amqplib.connect(buildRabbitMqUrl());
            const channel = await cachedConnection.createChannel();
            await channel.assertExchange(EXCHANGE_NAME, "direct", { durable: true });
            return channel;
        })().catch((error) => {
            cachedChannelPromise = null;
            cachedConnection = null;
            throw error;
        });
    }
    return cachedChannelPromise;
}

// Publishes one domain event; failures are logged, never thrown to callers.
async function publishPaymentEvent(eventName, payment, extra = {}) {
    try {
        const channel = await getChannel();
        const payload = {
            paymentId: payment.paymentId || payment.payment_id,
            paymentReference: payment.paymentReference || payment.payment_reference,
            customerAccountId: payment.customerAccountId || payment.customer_account_id,
            agentAccountId: payment.agentAccountId || payment.agent_account_id || null,
            billAmountEGP: formatEGP(payment.billAmountEGP ?? payment.bill_amount),
            serviceFeeEGP: formatEGP(payment.serviceFeeEGP ?? payment.service_fee),
            totalAmountEGP: formatEGP(payment.totalAmountEGP ?? payment.total_amount),
            billerReference: payment.billerReference || payment.biller_reference || null,
            ...extra
        };

        // Worker contract: envelope { name, payload } — the flat shape is
        // ACK-dropped as poison by services/notifications-worker.
        const envelope = { name: eventName, payload };

        channel.publish(EXCHANGE_NAME, eventName, Buffer.from(JSON.stringify(envelope)), {
            persistent: true,
            contentType: "application/json"
        });
        return true;
    } catch (error) {
        console.error(`Failed to publish ${eventName} for payment ${payment.paymentReference || payment.payment_reference}:`, error.message);
        return false;
    }
}

// Publishes PaymentCompleted after a successful capture.
async function publishPaymentCompleted(payment) {
    return publishPaymentEvent(PaymentCompleted, payment, {
        completedAt: new Date().toISOString()
    });
}

// Publishes PaymentFailed after a hold release (money returned).
async function publishPaymentFailed(payment, reason) {
    return publishPaymentEvent(PaymentFailed, payment, {
        reason: reason || payment.failureReason || null,
        refundedTotalEGP: formatEGP(payment.totalAmountEGP ?? payment.total_amount),
        failedAt: new Date().toISOString()
    });
}

// Publishes PaymentUnknown when a payment times out / stays unconfirmed.
async function publishPaymentUnknown(payment, reason) {
    return publishPaymentEvent(PaymentUnknown, payment, {
        reason: reason || null,
        unknownAt: new Date().toISOString()
    });
}

// Closes the shared channel/connection (app shutdown and test teardown
// call this so processes can exit instead of hanging on open sockets).
async function closePublisher() {
    const promise = cachedChannelPromise;
    cachedChannelPromise = null;

    try {
        if (promise) {
            const channel = await promise.catch(() => null);
            if (channel) await channel.close().catch(() => {});
        }
    } finally {
        const connection = cachedConnection;
        cachedConnection = null;
        if (connection) await connection.close().catch(() => {});
    }
}

module.exports = {
    publishPaymentCompleted,
    publishPaymentFailed,
    publishPaymentUnknown,
    publishPaymentEvent,
    closePublisher
};
