const { CHANNELS } = require("../../src/modules/notifications/events");

// Simulated (log) channel senders for coursework: there is no real SMS,
// push, or email provider in this stack. Every successful send returns a
// providerMessageId prefixed "log-<channel>-" plus simulated: true, so a
// simulated delivery can never be mistaken for a real provider delivery.
//
// Retry-safety contract: callers pass a stable idempotencyKey derived from
// the notificationId (the same key on every retry attempt of that
// notification), so a real provider honouring idempotency keys would
// deliver at most once even if we crash after sending but before recording
// the attempt. This file alone cannot guarantee exactly-once delivery.
//
// Deterministic failure injection for tests: createLogSender(channel,
// { failuresBeforeSuccess: n }) makes the first n send() calls reject with
// a SIMULATED_PROVIDER_FAILURE error (Infinity = always fail).

function requireNonEmptyString(value, field) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${field} is required`);
    }
}

function createLogSender(channel, { failuresBeforeSuccess = 0 } = {}) {
    if (!CHANNELS.includes(channel)) {
        throw new Error(`Unknown notification channel: ${String(channel)}`);
    }

    if (
        typeof failuresBeforeSuccess !== "number" ||
        Number.isNaN(failuresBeforeSuccess) ||
        failuresBeforeSuccess < 0
    ) {
        throw new TypeError("failuresBeforeSuccess must be a non-negative number");
    }

    let attempts = 0;

    async function send({ recipient, message, idempotencyKey } = {}) {
        requireNonEmptyString(recipient, "recipient");
        requireNonEmptyString(message, "message");
        requireNonEmptyString(idempotencyKey, "idempotencyKey");

        attempts += 1;

        if (attempts <= failuresBeforeSuccess) {
            const error = new Error(`Simulated ${channel} provider failure`);
            error.code = "SIMULATED_PROVIDER_FAILURE";
            throw error;
        }

        return {
            channel,
            providerMessageId: `log-${channel.toLowerCase()}-${idempotencyKey}`,
            simulated: true
        };
    }

    return { channel, send };
}

function createLogSenders(overridesByChannel = {}) {
    const senders = {};

    for (const channel of CHANNELS) {
        senders[channel] = createLogSender(channel, overridesByChannel[channel] ?? {});
    }

    return senders;
}

module.exports = { createLogSender, createLogSenders };
