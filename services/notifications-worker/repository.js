// Notification persistence for the notifications worker.
// Owns the `notification` and `notification_attempt` tables (ADR-002):
// idempotent creation via the migration-005 unique index, lease-based
// claiming via claimed_at/claim_token, and one transaction per recorded
// attempt so attempt rows and notification status can never diverge.
//
// Crash window (documented, unavoidable without provider-side dedup):
// a send happens before its attempt row is recorded. If the worker dies
// in between, recovery may resend; passing the notificationId as the
// sender idempotencyKey lets a real provider suppress that duplicate.
// Exactly-once external delivery is NOT claimed.

const NOTIFICATION_COLUMNS = [
    "notification_id",
    "payment_id",
    "recipient_account_id",
    "event_type",
    "channel",
    "status",
    "message",
    "retry_count",
    "created_at",
    "sent_at",
    "claimed_at",
    "claim_token"
];

const RETURNING_COLUMNS = NOTIFICATION_COLUMNS.join(", ");

const WITH_ATTEMPTS_SQL = `
    SELECT n.${NOTIFICATION_COLUMNS.join(", n.")},
           (SELECT COUNT(*) FROM notification_attempt a
             WHERE a.notification_id = n.notification_id)::int AS attempts_made
    FROM notification n
`;

const ALL_STATUSES = ["PENDING", "SENT", "FAILED", "UNDELIVERED"];

function staleClaimError() {
    const error = new Error("Stale notification claim");
    error.code = "STALE_CLAIM";
    return error;
}

function requireNonEmptyString(value, field) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new TypeError(`${field} is required`);
    }
}

function toDate(value, field) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new TypeError(`${field} must be a valid date`);
    }
    return date;
}

function mapNotification(row) {
    if (!row) {
        return null;
    }

    const mapped = {
        notificationId: row.notification_id,
        paymentId: row.payment_id,
        recipientAccountId: row.recipient_account_id,
        eventType: row.event_type,
        channel: row.channel,
        status: row.status,
        message: row.message,
        retryCount: row.retry_count,
        createdAt: row.created_at,
        sentAt: row.sent_at,
        claimedAt: row.claimed_at,
        claimToken: row.claim_token
    };

    if (row.attempts_made !== undefined && row.attempts_made !== null) {
        mapped.attemptsMade = Number(row.attempts_made);
    }

    return mapped;
}

function createNotificationsRepository(pool) {
    if (!pool || typeof pool.query !== "function" || typeof pool.connect !== "function") {
        throw new TypeError("createNotificationsRepository requires a pg pool");
    }

    async function createOrGetNotification({ paymentId, recipientAccountId, eventType, channel, message } = {}) {
        requireNonEmptyString(paymentId, "paymentId");
        requireNonEmptyString(recipientAccountId, "recipientAccountId");
        requireNonEmptyString(eventType, "eventType");
        requireNonEmptyString(channel, "channel");
        requireNonEmptyString(message, "message");

        const inserted = await pool.query(
            `INSERT INTO notification (payment_id, recipient_account_id, event_type, channel, message)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (payment_id, channel, event_type) DO NOTHING
             RETURNING ${RETURNING_COLUMNS}`,
            [paymentId, recipientAccountId, eventType, channel, message]
        );

        if (inserted.rows.length === 1) {
            return { ...mapNotification(inserted.rows[0]), attemptsMade: 0 };
        }

        const { rows } = await pool.query(
            `${WITH_ATTEMPTS_SQL} WHERE n.payment_id = $1 AND n.channel = $2 AND n.event_type = $3`,
            [paymentId, channel, eventType]
        );

        return mapNotification(rows[0]);
    }

    async function tryClaimNotification(notificationId, claimToken, { leaseMs = 30000, now = new Date() } = {}) {
        requireNonEmptyString(notificationId, "notificationId");
        requireNonEmptyString(claimToken, "claimToken");
        if (typeof leaseMs !== "number" || !Number.isFinite(leaseMs) || leaseMs <= 0) {
            throw new TypeError("leaseMs must be a positive number");
        }

        const claimedAt = toDate(now, "now");
        const cutoff = new Date(claimedAt.getTime() - leaseMs);

        const { rows } = await pool.query(
            `UPDATE notification
             SET claimed_at = $3, claim_token = $2
             WHERE notification_id = $1
               AND status IN ('PENDING', 'FAILED')
               AND (claim_token IS NULL OR claimed_at IS NULL OR claimed_at < $4)
             RETURNING ${RETURNING_COLUMNS},
                       (SELECT COUNT(*) FROM notification_attempt a
                         WHERE a.notification_id = notification.notification_id)::int AS attempts_made`,
            [notificationId, claimToken, claimedAt.toISOString(), cutoff.toISOString()]
        );

        return rows.length === 1 ? mapNotification(rows[0]) : null;
    }

    async function recordAttempt({
        notificationId,
        claimToken,
        result,
        providerMessageId = null,
        failureReason = null,
        maxAttempts = 4
    } = {}) {
        requireNonEmptyString(notificationId, "notificationId");
        requireNonEmptyString(claimToken, "claimToken");
        if (result !== "SUCCESS" && result !== "FAILED") {
            throw new TypeError("result must be SUCCESS or FAILED");
        }
        if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
            throw new TypeError("maxAttempts must be a positive integer");
        }

        const client = await pool.connect();
        try {
            await client.query("BEGIN");

            const locked = await client.query(
                "SELECT notification_id, claim_token FROM notification WHERE notification_id = $1 FOR UPDATE",
                [notificationId]
            );

            if (locked.rows.length === 0 || locked.rows[0].claim_token !== claimToken) {
                throw staleClaimError();
            }

            const counted = await client.query(
                "SELECT COALESCE(MAX(attempt_number), 0)::int AS max_attempt FROM notification_attempt WHERE notification_id = $1",
                [notificationId]
            );
            const attemptNumber = counted.rows[0].max_attempt + 1;

            await client.query(
                `INSERT INTO notification_attempt (notification_id, attempt_number, result, provider_message_id, failure_reason)
                 VALUES ($1, $2, $3, $4, $5)`,
                [notificationId, attemptNumber, result, providerMessageId, failureReason]
            );

            const status =
                result === "SUCCESS" ? "SENT" : attemptNumber >= maxAttempts ? "UNDELIVERED" : "FAILED";
            const retryCount = attemptNumber - 1;

            await client.query(
                `UPDATE notification
                 SET status = $2,
                     retry_count = $3,
                     sent_at = CASE WHEN $2 = 'SENT' THEN now() ELSE sent_at END,
                     claimed_at = CASE WHEN $2 IN ('SENT', 'UNDELIVERED') THEN NULL ELSE claimed_at END,
                     claim_token = CASE WHEN $2 IN ('SENT', 'UNDELIVERED') THEN NULL ELSE claim_token END
                 WHERE notification_id = $1`,
                [notificationId, status, retryCount]
            );

            await client.query("COMMIT");

            return { notificationId, attemptNumber, result, status, retryCount };
        } catch (error) {
            try {
                await client.query("ROLLBACK");
            } catch {
                // No transaction was active (e.g. BEGIN itself failed); the
                // original error is the meaningful one.
            }
            throw error;
        } finally {
            client.release();
        }
    }

    async function updateNotificationStatus(notificationId, { status, claimToken = null, retryCount } = {}) {
        requireNonEmptyString(notificationId, "notificationId");
        if (!ALL_STATUSES.includes(status)) {
            throw new TypeError(`status must be one of: ${ALL_STATUSES.join(", ")}`);
        }

        const { rows } = await pool.query(
            `UPDATE notification
             SET status = $2,
                 retry_count = COALESCE($3, retry_count),
                 sent_at = CASE WHEN $2 = 'SENT' THEN now() ELSE sent_at END,
                 claimed_at = CASE WHEN $2 IN ('SENT', 'UNDELIVERED') THEN NULL ELSE claimed_at END,
                 claim_token = CASE WHEN $2 IN ('SENT', 'UNDELIVERED') THEN NULL ELSE claim_token END
             WHERE notification_id = $1
               AND ($4::text IS NULL OR claim_token = $4)
             RETURNING ${RETURNING_COLUMNS}`,
            [
                notificationId,
                status,
                retryCount === undefined ? null : retryCount,
                claimToken ? String(claimToken) : null
            ]
        );

        if (rows.length === 0) {
            if (claimToken) {
                throw staleClaimError();
            }
            const error = new Error(`Notification not found: ${notificationId}`);
            error.code = "NOT_FOUND";
            throw error;
        }

        return mapNotification(rows[0]);
    }

    async function releaseClaim(notificationId, claimToken) {
        requireNonEmptyString(notificationId, "notificationId");
        requireNonEmptyString(claimToken, "claimToken");

        const { rows } = await pool.query(
            `UPDATE notification
             SET claimed_at = NULL, claim_token = NULL
             WHERE notification_id = $1 AND claim_token = $2
             RETURNING notification_id`,
            [notificationId, claimToken]
        );

        return rows.length === 1;
    }

    async function findRecoverableNotifications({ now = new Date(), leaseMs = 30000, limit = 20 } = {}) {
        if (!Number.isInteger(limit) || limit < 1) {
            throw new TypeError("limit must be a positive integer");
        }

        const cutoff = new Date(toDate(now, "now").getTime() - leaseMs);

        const { rows } = await pool.query(
            `${WITH_ATTEMPTS_SQL}
             WHERE n.status IN ('PENDING', 'FAILED')
               AND (n.claim_token IS NULL OR n.claimed_at IS NULL OR n.claimed_at < $1)
             ORDER BY n.created_at ASC, n.notification_id ASC
             LIMIT $2`,
            [cutoff.toISOString(), Math.min(limit, 100)]
        );

        return rows.map(mapNotification);
    }

    return {
        createOrGetNotification,
        tryClaimNotification,
        recordAttempt,
        updateNotificationStatus,
        releaseClaim,
        findRecoverableNotifications
    };
}

module.exports = { createNotificationsRepository };
