const repository = require("./notifications.repository");
const { HttpError } = require("../accounts");

const NOTIFICATION_STATUSES = ["PENDING", "SENT", "FAILED", "UNDELIVERED"];
const MAX_LIMIT = 200;

// Maps an attempt DB row to its API object.
function toAttemptDto(row) {
    return {
        attemptId: row.attempt_id,
        attemptNumber: row.attempt_number,
        result: row.result,
        providerMessageId: row.provider_message_id || null,
        failureReason: row.failure_reason || null,
        attemptedAt: new Date(row.attempted_at).toISOString()
    };
}

// Maps a notification DB row plus its attempt rows to the API object.
function toNotificationDto(row, attempts) {
    return {
        notificationId: row.notification_id,
        paymentId: row.payment_id || null,
        recipientAccountId: row.recipient_account_id,
        eventType: row.event_type,
        channel: row.channel,
        status: row.status,
        message: row.message,
        retryCount: row.retry_count,
        createdAt: new Date(row.created_at).toISOString(),
        sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
        attempts: attempts.map(toAttemptDto)
    };
}

// Normalizes limit/offset-style query values into a bounded limit.
function normalizeLimit(query = {}) {
    const limit = Number.parseInt(query.limit, 10);
    return Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : 50;
}

// Lists notifications with nested attempts for the Admin Console.
async function listNotifications(query = {}, deps = {}) {
    const status = query.status || null;
    if (status && !NOTIFICATION_STATUSES.includes(status)) {
        throw new HttpError(400, "VALIDATION_ERROR", `Invalid notification status: ${String(status)}`);
    }

    const client = deps.pool || null;
    const rows = await repository.listNotifications(
        {
            paymentReference: query.paymentReference || null,
            status,
            customerAccountId: query.customerAccountId || null,
            limit: normalizeLimit(query)
        },
        client
    );

    const attempts = await repository.listAttemptsByNotificationIds(
        rows.map((row) => row.notification_id),
        client
    );

    const attemptsByNotification = new Map();
    for (const attempt of attempts) {
        const list = attemptsByNotification.get(attempt.notification_id) || [];
        list.push(attempt);
        attemptsByNotification.set(attempt.notification_id, list);
    }

    return rows.map((row) => toNotificationDto(row, attemptsByNotification.get(row.notification_id) || []));
}

module.exports = { listNotifications };
