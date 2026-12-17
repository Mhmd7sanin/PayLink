const pool = require("../../db/pool");

// Read-only SQL for notification / notification_attempt rows (Admin Console).
// Writes stay with the notifications worker repository.

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

// Lists notifications newest-first with optional payment/status/customer filters.
async function listNotifications({ paymentReference = null, status = null, customerAccountId = null, limit = 50 } = {}, client) {
    const params = [];
    const conditions = [];

    if (paymentReference) {
        params.push(paymentReference);
        conditions.push(`p.payment_reference = $${params.length}`);
    }
    if (status) {
        params.push(status);
        conditions.push(`n.status = $${params.length}`);
    }
    if (customerAccountId) {
        params.push(customerAccountId);
        conditions.push(`n.recipient_account_id = $${params.length}`);
    }

    params.push(limit);

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const result = await db(client).query(
        `SELECT n.notification_id, n.payment_id, n.recipient_account_id, n.event_type,
                n.channel, n.status, n.message, n.retry_count, n.created_at, n.sent_at
         FROM notification n
         LEFT JOIN payment p ON p.payment_id = n.payment_id
         ${where}
         ORDER BY n.created_at DESC, n.notification_id DESC
         LIMIT $${params.length}`,
        params
    );

    return result.rows;
}

// Loads all attempts for the given notification ids as one grouped query.
async function listAttemptsByNotificationIds(notificationIds, client) {
    if (!notificationIds.length) {
        return [];
    }

    const result = await db(client).query(
        `SELECT attempt_id, notification_id, attempt_number, result,
                provider_message_id, failure_reason, attempted_at
         FROM notification_attempt
         WHERE notification_id = ANY($1)
         ORDER BY notification_id, attempt_number ASC`,
        [notificationIds]
    );

    return result.rows;
}

module.exports = { listNotifications, listAttemptsByNotificationIds };
