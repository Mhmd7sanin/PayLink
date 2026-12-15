const { randomUUID } = require("node:crypto");

const {
    PAYMENT_EVENT_NAMES,
    EVENT_TYPE_BY_EVENT,
    DEFAULT_CHANNELS
} = require("../../src/modules/notifications/events");
const { buildMessages } = require("../../src/modules/notifications/templates");

// Broker-independent payment-event handler for the notifications worker.
// The RabbitMQ consumer (M-N3) will adapt each message to
// { name, payload } and call handlePaymentEvent; after ACK losses or
// worker restarts, recoverPendingNotifications re-discovers rows whose
// claim is missing/expired and resumes them from persisted attempts —
// recovery does not depend on the original message still being unacked.
//
// Crash window: the external send happens before its attempt row is
// recorded. A crash in between can cause one resend on recovery unless
// the provider honours the idempotencyKey (the notificationId, stable
// across retries). Exactly-once external delivery is NOT guaranteed;
// at-least-once transport + claim + idempotent persistence is.
//
// Retry semantics: attempt 1 is the initial send; attempts 2..4 are the
// three retries. retry_count = attemptNumber - 1 (max 3). Intermediate
// failures leave the notification FAILED (still claimable after lease
// expiry); success sets SENT; the 4th failure sets UNDELIVERED.
// Notification failures never touch payment state or wallet balances.

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_CLAIM_LEASE_MS = 30000;

function requireNonEmptyString(value, field) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${field} is required`);
    }
}

function resolveDependencies(dependencies = {}) {
    const {
        repository,
        senders,
        getAccountById,
        sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        clock = () => new Date(),
        maxAttempts = DEFAULT_MAX_ATTEMPTS,
        retryDelayMs = DEFAULT_RETRY_DELAY_MS,
        claimLeaseMs = DEFAULT_CLAIM_LEASE_MS
    } = dependencies;

    if (!repository || typeof repository !== "object") {
        throw new TypeError("dependencies.repository is required");
    }
    for (const method of [
        "createOrGetNotification",
        "tryClaimNotification",
        "recordAttempt",
        "updateNotificationStatus",
        "findRecoverableNotifications"
    ]) {
        if (typeof repository[method] !== "function") {
            throw new TypeError(`dependencies.repository.${method} is required`);
        }
    }

    if (!senders || typeof senders !== "object") {
        throw new TypeError("dependencies.senders is required");
    }
    if (typeof getAccountById !== "function") {
        throw new TypeError("dependencies.getAccountById is required");
    }
    if (typeof sleep !== "function") {
        throw new TypeError("dependencies.sleep must be a function");
    }
    if (typeof clock !== "function") {
        throw new TypeError("dependencies.clock must be a function");
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
        throw new TypeError("maxAttempts must be a positive integer");
    }
    if (typeof retryDelayMs !== "number" || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
        throw new TypeError("retryDelayMs must be a non-negative number");
    }
    if (typeof claimLeaseMs !== "number" || !Number.isFinite(claimLeaseMs) || claimLeaseMs <= 0) {
        throw new TypeError("claimLeaseMs must be a positive number");
    }

    return { repository, senders, getAccountById, sleep, clock, maxAttempts, retryDelayMs, claimLeaseMs };
}

function recipientForChannel(channel, account, customerAccountId) {
    if (channel === "SMS") {
        return account && typeof account.phone === "string" && account.phone.trim() !== "" ? account.phone : null;
    }
    if (channel === "PUSH") {
        return customerAccountId;
    }
    // EMAIL is not enabled by default: no recipient address source exists.
    return null;
}

async function processClaimedNotification({ notification, claimToken, recipient }, config) {
    const { channel, notificationId } = notification;
    const sender = config.senders[channel];

    if (!sender || typeof sender.send !== "function") {
        return { notificationId, channel, outcome: "SKIPPED_UNSUPPORTED_CHANNEL", status: notification.status };
    }

    let attemptsMade = notification.attemptsMade ?? 0;

    while (attemptsMade < config.maxAttempts) {
        let sendResult;

        try {
            sendResult = await sender.send({
                recipient,
                message: notification.message,
                // Stable across retries of this notification: the notificationId.
                idempotencyKey: notificationId
            });
        } catch (sendError) {
            let recorded;
            try {
                recorded = await config.repository.recordAttempt({
                    notificationId,
                    claimToken,
                    result: "FAILED",
                    providerMessageId: sendError?.providerMessageId ?? null,
                    failureReason: sendError?.message ? String(sendError.message) : "Provider send failed",
                    maxAttempts: config.maxAttempts
                });
            } catch (recordError) {
                if (recordError?.code === "STALE_CLAIM") {
                    return { notificationId, channel, outcome: "SKIPPED_CLAIMED", status: notification.status };
                }
                throw recordError;
            }

            attemptsMade = recorded.attemptNumber;

            if (recorded.status === "UNDELIVERED") {
                return { notificationId, channel, outcome: "UNDELIVERED", status: "UNDELIVERED" };
            }

            await config.sleep(config.retryDelayMs);
            continue;
        }

        try {
            const recorded = await config.repository.recordAttempt({
                notificationId,
                claimToken,
                result: "SUCCESS",
                providerMessageId: sendResult?.providerMessageId ?? null,
                failureReason: null,
                maxAttempts: config.maxAttempts
            });
            return {
                notificationId,
                channel,
                outcome: "SENT",
                status: "SENT",
                attemptNumber: recorded.attemptNumber
            };
        } catch (recordError) {
            if (recordError?.code === "STALE_CLAIM") {
                return { notificationId, channel, outcome: "SKIPPED_CLAIMED", status: notification.status };
            }
            throw recordError;
        }
    }

    // All attempts already recorded (e.g. recovered exhausted row): finalize.
    await config.repository.updateNotificationStatus(notificationId, {
        status: "UNDELIVERED",
        claimToken
    });
    return { notificationId, channel, outcome: "UNDELIVERED", status: "UNDELIVERED" };
}

async function claimAndProcess(row, recipient, config) {
    if (row.status === "SENT") {
        return { notificationId: row.notificationId, channel: row.channel, outcome: "SKIPPED_SENT", status: "SENT" };
    }
    if (row.status === "UNDELIVERED") {
        return {
            notificationId: row.notificationId,
            channel: row.channel,
            outcome: "SKIPPED_UNDELIVERED",
            status: "UNDELIVERED"
        };
    }

    const claimToken = randomUUID();
    const claimed = await config.repository.tryClaimNotification(row.notificationId, claimToken, {
        leaseMs: config.claimLeaseMs,
        now: config.clock()
    });

    if (!claimed) {
        return {
            notificationId: row.notificationId,
            channel: row.channel,
            outcome: "SKIPPED_CLAIMED",
            status: row.status
        };
    }

    return processClaimedNotification({ notification: claimed, claimToken, recipient }, config);
}

async function resolveAccount(config, customerAccountId) {
    try {
        return await config.getAccountById(customerAccountId);
    } catch {
        return null;
    }
}

async function handlePaymentEvent(event, dependencies) {
    const config = resolveDependencies(dependencies);

    if (!event || typeof event !== "object" || Array.isArray(event)) {
        throw new TypeError("event is required");
    }

    const { name, payload } = event;

    if (!PAYMENT_EVENT_NAMES.includes(name)) {
        throw new Error(`Unsupported payment event: ${String(name)}`);
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new TypeError("event payload is required");
    }

    requireNonEmptyString(payload.paymentId, "paymentId");
    requireNonEmptyString(payload.customerAccountId, "customerAccountId");

    const eventType = EVENT_TYPE_BY_EVENT[name];
    const messages = buildMessages(name, payload);

    const account = await resolveAccount(config, payload.customerAccountId);
    if (!account) {
        return { eventName: name, eventType, skipped: "RECIPIENT_NOT_FOUND", notifications: [] };
    }

    const results = [];

    for (const channel of DEFAULT_CHANNELS) {
        const recipient = recipientForChannel(channel, account, payload.customerAccountId);

        if (!recipient) {
            results.push({ notificationId: null, channel, outcome: "RECIPIENT_NOT_FOUND", status: null });
            continue;
        }

        const row = await config.repository.createOrGetNotification({
            paymentId: payload.paymentId,
            recipientAccountId: payload.customerAccountId,
            eventType,
            channel,
            message: messages[channel]
        });

        results.push(await claimAndProcess(row, recipient, config));
    }

    return { eventName: name, eventType, notifications: results };
}

// Independent recovery sweep (M-N3's consumer/scheduler will call this
// periodically): discovers PENDING/FAILED notifications whose claim is
// missing or expired — including rows whose original RabbitMQ message was
// already acknowledged — and resumes each from its persisted attempts.
async function recoverPendingNotifications(dependencies, options = {}) {
    const config = resolveDependencies(dependencies);
    const now = options.now ?? config.clock();
    const leaseMs = options.claimLeaseMs ?? config.claimLeaseMs;
    const limit = options.limit ?? 20;

    const rows = await config.repository.findRecoverableNotifications({ now, leaseMs, limit });
    const results = [];

    for (const row of rows) {
        const account = await resolveAccount(config, row.recipientAccountId);

        if (!account) {
            results.push({ notificationId: row.notificationId, channel: row.channel, outcome: "RECIPIENT_NOT_FOUND" });
            continue;
        }

        const recipient = recipientForChannel(row.channel, account, row.recipientAccountId);

        if (!recipient) {
            const outcome = row.channel === "EMAIL" ? "SKIPPED_UNSUPPORTED_CHANNEL" : "RECIPIENT_NOT_FOUND";
            results.push({ notificationId: row.notificationId, channel: row.channel, outcome });
            continue;
        }

        results.push(await claimAndProcess(row, recipient, config));
    }

    return { recovered: results.length, notifications: results };
}

module.exports = { handlePaymentEvent, recoverPendingNotifications };
