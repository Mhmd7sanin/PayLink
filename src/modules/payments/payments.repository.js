const { formatEGP } = require("../../domain/money");

// SQL for payment / payment_event / bill_inquiry / commission rows only.
// Every function accepts an optional pg client for transactions.

const PAYMENT_SELECT = `
    SELECT payment_id, inquiry_id, customer_account_id, agent_account_id,
           wallet_id, service_id, fee_rule_id, promotion_id, limit_policy_id,
           payment_reference, biller_reference, idempotency_key,
           bill_amount, service_fee, total_amount, status, failure_reason,
           created_at, updated_at
    FROM payment
`;

// Resolves catalog field ids for a service's field keys (Catalog DTOs
// intentionally omit fieldId; persistence needs the FK value).
async function findFieldIdsByKeys(client, serviceId, fieldKeys) {
    if (!fieldKeys.length) {
        return new Map();
    }
    const result = await client.query(
        "SELECT field_id, field_key FROM service_input_field WHERE service_id = $1 AND field_key = ANY($2)",
        [serviceId, fieldKeys]
    );
    return new Map(result.rows.map((row) => [row.field_key, row.field_id]));
}

// Inserts a bill inquiry (with its input values) and returns the row.
async function insertInquiry(client, { customerAccountId, serviceId, billAmountEGP, serviceFeeEGP, totalAmountEGP, inputRows = [] }) {
    const inquiryResult = await client.query(
        `INSERT INTO bill_inquiry (customer_account_id, service_id, bill_amount, service_fee, total_amount)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING inquiry_id, customer_account_id, service_id, bill_amount, service_fee, total_amount, created_at`,
        [customerAccountId, serviceId, formatEGP(billAmountEGP), formatEGP(serviceFeeEGP), formatEGP(totalAmountEGP)]
    );

    const fieldIds = await findFieldIdsByKeys(
        client,
        serviceId,
        inputRows.map((row) => row.fieldKey)
    );

    for (const inputRow of inputRows) {
        const fieldId = inputRow.fieldId || fieldIds.get(inputRow.fieldKey);
        if (!fieldId) continue;
        await client.query(
            "INSERT INTO bill_inquiry_input (inquiry_id, field_id, input_value) VALUES ($1, $2, $3)",
            [inquiryResult.rows[0].inquiry_id, fieldId, String(inputRow.value)]
        );
    }

    return inquiryResult.rows[0];
}

// Loads one inquiry by id.
async function findInquiryById(inquiryId, client) {
    const result = await client.query(
        `SELECT inquiry_id, customer_account_id, service_id, bill_amount,
                service_fee, total_amount, created_at
         FROM bill_inquiry WHERE inquiry_id = $1`,
        [inquiryId]
    );
    return result.rows[0] || null;
}

// Loads an inquiry's saved input values keyed by field_key (adapter pay input).
async function findInquiryInputs(inquiryId, client) {
    const result = await client.query(
        `SELECT sif.field_key AS field_key, bii.input_value AS input_value
         FROM bill_inquiry_input bii
         JOIN service_input_field sif ON sif.field_id = bii.field_id
         WHERE bii.inquiry_id = $1
         ORDER BY sif.display_order`,
        [inquiryId]
    );

    const input = {};
    for (const row of result.rows) {
        input[row.field_key] = row.input_value;
    }
    return input;
}

// Inserts a payment row in INITIATED state and returns it.
async function insertPayment(client, {
    inquiryId = null,
    customerAccountId,
    agentAccountId = null,
    walletId,
    serviceId,
    feeRuleId = null,
    promotionId = null,
    limitPolicyId = null,
    paymentReference,
    idempotencyKey,
    billAmountEGP,
    serviceFeeEGP,
    totalAmountEGP
}) {
    const result = await client.query(
        `INSERT INTO payment
            (inquiry_id, customer_account_id, agent_account_id, wallet_id, service_id,
             fee_rule_id, promotion_id, limit_policy_id, payment_reference, idempotency_key,
             bill_amount, service_fee, total_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'INITIATED')
         RETURNING payment_id, inquiry_id, customer_account_id, agent_account_id,
                   wallet_id, service_id, fee_rule_id, promotion_id, limit_policy_id,
                   payment_reference, biller_reference, idempotency_key,
                   bill_amount, service_fee, total_amount, status, failure_reason,
                   created_at, updated_at`,
        [
            inquiryId,
            customerAccountId,
            agentAccountId,
            walletId,
            serviceId,
            feeRuleId,
            promotionId,
            limitPolicyId,
            paymentReference,
            idempotencyKey || null,
            formatEGP(billAmountEGP),
            formatEGP(serviceFeeEGP),
            formatEGP(totalAmountEGP)
        ]
    );
    return result.rows[0];
}

// Finds a payment by its unique human reference.
async function findPaymentByReference(paymentReference, client) {
    const result = await client.query(`${PAYMENT_SELECT} WHERE payment_reference = $1`, [paymentReference]);
    return result.rows[0] || null;
}

// Finds a payment by id.
async function findPaymentById(paymentId, client) {
    const result = await client.query(`${PAYMENT_SELECT} WHERE payment_id = $1`, [paymentId]);
    return result.rows[0] || null;
}

// Finds the original payment for a customer's idempotency key (replay lookup).
async function findPaymentByCustomerAndIdempotencyKey(customerAccountId, idempotencyKey, client) {
    if (!idempotencyKey) {
        return null;
    }
    const result = await client.query(
        `${PAYMENT_SELECT} WHERE customer_account_id = $1 AND idempotency_key = $2`,
        [customerAccountId, idempotencyKey]
    );
    return result.rows[0] || null;
}

// Updates a payment's status (and optional biller reference / failure reason).
async function updatePaymentStatus(client, paymentId, { status, billerReference, failureReason }) {
    const result = await client.query(
        `UPDATE payment
         SET status = $2,
             biller_reference = COALESCE($3, biller_reference),
             failure_reason = COALESCE($4, failure_reason),
             updated_at = now()
         WHERE payment_id = $1
         RETURNING payment_id, inquiry_id, customer_account_id, agent_account_id,
                   wallet_id, service_id, fee_rule_id, promotion_id, limit_policy_id,
                   payment_reference, biller_reference, idempotency_key,
                   bill_amount, service_fee, total_amount, status, failure_reason,
                   created_at, updated_at`,
        [paymentId, status, billerReference || null, failureReason || null]
    );
    return result.rows[0];
}

// Appends one state-history event row for a payment.
async function insertPaymentEvent(client, { paymentId, eventType, previousStatus = null, newStatus, externalEventId = null, details = null }) {
    const result = await client.query(
        `INSERT INTO payment_event (payment_id, event_type, previous_status, new_status, external_event_id, details)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING event_id, payment_id, event_type, previous_status, new_status, external_event_id, occurred_at, details`,
        [paymentId, eventType, previousStatus, newStatus, externalEventId, details]
    );
    return result.rows[0];
}

// Checks whether an external event id (callback/retry) was already applied.
async function findPaymentEventByExternalId(externalEventId, client) {
    const result = await client.query(
        "SELECT event_id, payment_id, external_event_id FROM payment_event WHERE external_event_id = $1",
        [externalEventId]
    );
    return result.rows[0] || null;
}

// Lists a payment's status events oldest-first (timeline order).
async function listPaymentEvents(paymentId, client) {
    const result = await client.query(
        `SELECT event_id, payment_id, event_type, previous_status, new_status,
                external_event_id, occurred_at, details
         FROM payment_event
         WHERE payment_id = $1
         ORDER BY occurred_at ASC,
                  CASE new_status
                      WHEN 'INITIATED' THEN 0
                      WHEN 'FUNDS_HELD' THEN 1
                      WHEN 'SENT_TO_BILLER' THEN 2
                      WHEN 'UNKNOWN' THEN 3
                      WHEN 'COMPLETED' THEN 4
                      WHEN 'FAILED' THEN 4
                      WHEN 'REJECTED' THEN 4
                      WHEN 'REFUNDED' THEN 5
                      ELSE 6
                  END, event_id ASC`,
        [paymentId]
    );
    return result.rows;
}

// Inserts the agent commission row for a completed payment.
async function insertCommission(client, { paymentId, agentAccountId, rate, amountEGP }) {
    const result = await client.query(
        `INSERT INTO commission (payment_id, agent_account_id, rate, amount, status, credited_at)
         VALUES ($1, $2, $3, $4, 'CREDITED', now())
         RETURNING commission_id, payment_id, agent_account_id, rate, amount, status, credited_at`,
        [paymentId, agentAccountId, String(rate), formatEGP(amountEGP)]
    );
    return result.rows[0];
}

// Lists one customer's payments newest first (Admin Console history).
async function listPaymentsByCustomer(customerAccountId, client, limit = 50) {
    const result = await client.query(
        `${PAYMENT_SELECT} WHERE customer_account_id = $1 ORDER BY created_at DESC, payment_id DESC LIMIT $2`,
        [customerAccountId, limit]
    );
    return result.rows;
}

// Lists payments owned by one account (as customer or agent), newest first.
async function listPaymentsForAccount(accountId, client, limit = 50) {
    const result = await client.query(
        `${PAYMENT_SELECT} WHERE customer_account_id = $1 OR agent_account_id = $1 ORDER BY created_at DESC, payment_id DESC LIMIT $2`,
        [accountId, limit]
    );
    return result.rows;
}

// Lists payments stuck in UNKNOWN (retry worker input), oldest first.
async function findUnknownPayments(client, limit = 50) {
    const result = await client.query(
        `${PAYMENT_SELECT} WHERE status = 'UNKNOWN' ORDER BY updated_at ASC LIMIT $1`,
        [limit]
    );
    return result.rows;
}

// Per-customer transaction-scoped advisory lock serializing one customer's
// INITIATED -> metrics -> fraud -> hold sequence, so concurrent attempts
// cannot bypass daily/velocity limits (READ COMMITTED cannot see other
// transactions' uncommitted INITIATED rows). The lock is released at
// COMMIT/ROLLBACK; different customers use different keys. Seed 987654323
// is distinct from the migration lock (987654321) and the fees
// payment-limit update lock (987654322). Must be the first lock taken in
// the payment transaction (before the wallet FOR UPDATE in holdFunds).
async function acquireCustomerPaymentLock(client, customerAccountId) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 987654323))", [
        String(customerAccountId)
    ]);
}

// Sum of eligible previous bill amounts for the current Africa/Cairo
// business day, excluding the current payment. Eligible statuses are the
// money-committed states; INITIATED/REJECTED/FAILED/REFUNDED never count.
// Returns a formatted EGP string ("0.00" when nothing qualifies).
async function getDailyPaidBillAmount(client, { customerAccountId, currentPaymentId, now }) {
    const result = await client.query(
        `SELECT COALESCE(SUM(bill_amount), 0) AS total
         FROM payment
         WHERE customer_account_id = $1
           AND payment_id <> $2
           AND status IN ('FUNDS_HELD', 'SENT_TO_BILLER', 'COMPLETED', 'UNKNOWN')
           AND created_at >= (date_trunc('day', ($3::timestamptz AT TIME ZONE 'Africa/Cairo')) AT TIME ZONE 'Africa/Cairo')
           AND created_at < ((date_trunc('day', ($3::timestamptz AT TIME ZONE 'Africa/Cairo')) + interval '1 day') AT TIME ZONE 'Africa/Cairo')
           AND created_at <= $3`,
        [customerAccountId, currentPaymentId, now]
    );
    return formatEGP(result.rows[0].total);
}

// Count of prior payment attempts (any status: every row is one attempt,
// including rejected/failed ones) inside the velocity window
// (now - windowSeconds, now], excluding the current payment. The caller
// adds 1 for the current INITIATED attempt. COUNT comes back as a string
// (int8); it is converted and validated as a safe integer here.
async function countPaymentAttemptsInWindow(client, { customerAccountId, currentPaymentId, now, windowSeconds }) {
    const result = await client.query(
        `SELECT COUNT(*) AS attempts
         FROM payment
         WHERE customer_account_id = $1
           AND payment_id <> $2
           AND created_at > ($3::timestamptz - ($4::int * interval '1 second'))
           AND created_at <= $3::timestamptz`,
        [customerAccountId, currentPaymentId, now, windowSeconds]
    );

    const attempts = Number(result.rows[0].attempts);
    if (!Number.isSafeInteger(attempts) || attempts < 0) {
        throw new TypeError(`Invalid payment attempt count: ${String(result.rows[0].attempts)}`);
    }
    return attempts;
}

// Lists audit rows for one payment, oldest first (Admin Console trail).
async function listPaymentAudit(paymentId, client) {
    const result = await client.query(
        `SELECT log_id, actor_account_id, payment_id, action, target_type,
                target_id, external_event_id, occurred_at, reason, details
         FROM audit_log
         WHERE payment_id = $1
         ORDER BY occurred_at ASC,
                  CASE action
                      WHEN 'PAYMENT_INITIATED' THEN 0
                      WHEN 'PAYMENT_FUNDS_HELD' THEN 1
                      WHEN 'PAYMENT_SENT_TO_BILLER' THEN 2
                      WHEN 'PAYMENT_UNKNOWN' THEN 3
                      WHEN 'PAYMENT_COMPLETED' THEN 4
                      WHEN 'PAYMENT_FAILED' THEN 4
                      WHEN 'PAYMENT_REJECTED' THEN 4
                      WHEN 'PAYMENT_REFUNDED' THEN 5
                      ELSE 6
                  END, log_id ASC`,
        [paymentId]
    );
    return result.rows;
}

module.exports = {
    listPaymentAudit,
    insertInquiry,
    findInquiryById,
    findInquiryInputs,
    insertPayment,
    findPaymentByReference,
    findPaymentById,
    findPaymentByCustomerAndIdempotencyKey,
    updatePaymentStatus,
    insertPaymentEvent,
    findPaymentEventByExternalId,
    listPaymentEvents,
    insertCommission,
    findUnknownPayments,
    acquireCustomerPaymentLock,
    getDailyPaidBillAmount,
    countPaymentAttemptsInWindow,
    listPaymentsByCustomer,
    listPaymentsForAccount
};
