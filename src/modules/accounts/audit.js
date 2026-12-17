const pool = require("../../db/pool");

// Writes one audit_log row (who/when/why), inside the caller's transaction if given.
async function writeAudit(client, {
    actorAccountId = null,
    paymentId = null,
    action,
    targetType = null,
    targetId = null,
    reason = null,
    details = null,
    externalEventId = null
}) {
    const executor = client || pool;

    await executor.query(
        `INSERT INTO audit_log
            (actor_account_id, payment_id, action, target_type, target_id, external_event_id, reason, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
            actorAccountId,
            paymentId,
            action,
            targetType,
            targetId ? String(targetId) : null,
            externalEventId ? String(externalEventId) : null,
            reason,
            details
        ]
    );
}

module.exports = { writeAudit };
