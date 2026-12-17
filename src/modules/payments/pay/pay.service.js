const accounts = require("../../accounts");
const fees = require("../../fees");
const { parseEGP, addEGP, formatEGP } = require("../../../domain/money");
const repository = require("../payments.repository");
const { toPaymentDto } = require("../dto");
const { paymentsError, withTransaction } = require("../errors");
const { evaluateFraud } = require("../fraud.stub");
const { appendEvent, transitionInTx } = require("../lifecycle/transitions");
const { handleBillerResult } = require("../lifecycle/results");
const {
    generatePaymentReference,
    resolveBillerCode,
    getServiceAdapter,
    poolClient,
    mapAdapterError,
    isUnknownOutcomeError,
    outcomeFromAdapterResult,
    propagateInquiryError
} = require("../shared");

// Pays a bill: idempotency → INITIATED → fraud → hold → FUNDS_HELD → SENT → biller.
// Fraud is evaluated through the payments-facing adapter (fraud.stub.js),
// which delegates to the real Fraud service with full context: customer
// account, active Fees policy, this customer's daily/velocity metrics
// (computed in Tx1 below), and one captured evaluation timestamp.
async function payBill({ customerAccountId, agentAccountId = null, inquiryId, idempotencyKey } = {}, deps = {}) {
    if (!inquiryId) {
        throw paymentsError(400, "VALIDATION_ERROR", "inquiryId is required");
    }
    if (!idempotencyKey || typeof idempotencyKey !== "string" || idempotencyKey.trim() === "") {
        throw paymentsError(400, "VALIDATION_ERROR", "Idempotency-Key header is required");
    }

    const inquiryRow = await repository.findInquiryById(inquiryId, poolClient(deps));
    if (!inquiryRow) {
        throw paymentsError(404, "INQUIRY_NOT_FOUND", "Bill inquiry not found");
    }

    // The inquiry owns the payer: agents pay on behalf of its customer, so an
    // explicit customerAccountId must match it (never silently reassign).
    const effectiveCustomerId = inquiryRow.customer_account_id;
    if (customerAccountId && String(customerAccountId) !== String(effectiveCustomerId)) {
        throw paymentsError(400, "VALIDATION_ERROR", "customerAccountId does not match the inquiry customer");
    }
    customerAccountId = effectiveCustomerId;

    const customer = await accounts.getAccountById(customerAccountId).catch(() => null);
    if (!customer) {
        throw paymentsError(404, "ACCOUNT_NOT_FOUND", "Customer account not found");
    }
    if (customer.role !== "CUSTOMER") {
        throw paymentsError(403, "FORBIDDEN", "Only customers can pay bills");
    }

    // Idempotent replay: same customer + key returns the original payment.
    const existing = await repository.findPaymentByCustomerAndIdempotencyKey(
        customerAccountId,
        idempotencyKey,
        poolClient(deps)
    );
    if (existing) {
        return { payment: toPaymentDto(existing), replayed: true, statusCode: 200 };
    }

    const resolved = await resolveBillerCode(inquiryRow.service_id);
    const wallet = await accounts.getWalletByAccountId(customerAccountId);
    if (!wallet) {
        throw paymentsError(404, "WALLET_NOT_FOUND", "Customer wallet not found");
    }

    const billAmount = parseEGP(inquiryRow.bill_amount);
    const serviceFee = parseEGP(inquiryRow.service_fee);
    const total = addEGP(billAmount, serviceFee);
    const paymentReference = generatePaymentReference(deps.now || new Date());

    // Active limit policy snapshot for this attempt (Fees public API; a
    // missing policy surfaces as its 500 before anything is persisted).
    const limitPolicy = await fees.getActivePaymentLimitPolicy();

    // Tx 1: lock customer → INITIATED → metrics → fraud → hold → FUNDS_HELD.
    // A fraud rejection returns a sentinel instead of throwing, so the
    // transaction COMMITS the REJECTED history (and any velocity block)
    // before the 422 error is thrown below.
    let paymentRow;
    let fraudRejection = null;
    try {
        const txOutcome = await withTransaction(async (client) => {
            // Serialize this customer's fraud decisions first: concurrent
            // attempts must not read metrics missing each other's rows.
            await repository.acquireCustomerPaymentLock(client, customerAccountId);

            const now = deps.now || new Date();
            const freshCustomer = await accounts.getAccountById(customerAccountId, client);

            let row = await repository.insertPayment(client, {
                inquiryId,
                customerAccountId,
                agentAccountId,
                walletId: wallet.wallet_id,
                serviceId: inquiryRow.service_id,
                limitPolicyId: limitPolicy.limitPolicyId,
                paymentReference,
                idempotencyKey,
                billAmountEGP: billAmount,
                serviceFeeEGP: serviceFee,
                totalAmountEGP: total
            });
            await appendEvent(client, row.payment_id, "INITIATED", null, "INITIATED");
            await accounts.writeAudit(client, {
                actorAccountId: customerAccountId,
                paymentId: row.payment_id,
                action: "PAYMENT_INITIATED",
                targetType: "Payment",
                targetId: paymentReference,
                reason: "Payment created"
            });

            const dailyPaidAmountEGP = await repository.getDailyPaidBillAmount(client, {
                customerAccountId,
                currentPaymentId: row.payment_id,
                now
            });
            const priorAttempts = await repository.countPaymentAttemptsInWindow(client, {
                customerAccountId,
                currentPaymentId: row.payment_id,
                now,
                windowSeconds: limitPolicy.velocityWindowSeconds
            });

            const fraudResult = await evaluateFraud({
                account: freshCustomer,
                billAmountEGP: formatEGP(billAmount),
                limitPolicy,
                dailyPaidAmountEGP,
                // Prior attempts in the window plus this INITIATED attempt.
                paymentsLastMinute: priorAttempts + 1,
                now
            });

            if (!fraudResult.allowed) {
                row = await transitionInTx(client, row, "REJECTED", {
                    actorAccountId: customerAccountId,
                    reason: fraudResult.reason,
                    eventType: "REJECTED"
                });
                if (fraudResult.code === "VELOCITY_LIMIT_EXCEEDED" && fraudResult.blockedUntil) {
                    await accounts.applyTemporaryBlock(client, {
                        accountId: customerAccountId,
                        blockedUntil: fraudResult.blockedUntil,
                        reason: fraudResult.reason,
                        paymentId: row.payment_id
                    });
                }
                return { rejectedRow: row, fraudResult };
            }

            await accounts.holdFunds(client, {
                walletId: wallet.wallet_id,
                paymentId: row.payment_id,
                totalEGP: total
            });

            const heldRow = await transitionInTx(client, row, "FUNDS_HELD", {
                actorAccountId: customerAccountId,
                eventType: "FUNDS_HELD"
            });
            return { paymentRow: heldRow };
        });

        if (txOutcome.rejectedRow) {
            fraudRejection = txOutcome;
        } else {
            paymentRow = txOutcome.paymentRow;
        }
    } catch (error) {
        // Idempotency race: another request with the same key won — replay it.
        if (error && (error.code === "23505" || error.constraint?.includes("idempotency"))) {
            const winner = await repository.findPaymentByCustomerAndIdempotencyKey(
                customerAccountId,
                idempotencyKey,
                poolClient(deps)
            );
            if (winner) {
                return { payment: toPaymentDto(winner), replayed: true, statusCode: 200 };
            }
        }
        throw error;
    }

    // Fraud rejection committed above (REJECTED + events/audit + any
    // velocity block); surface the API error only after the commit.
    if (fraudRejection) {
        const { fraudResult } = fraudRejection;
        const rejectedError = paymentsError(422, fraudResult.code || "FRAUD_REJECTED", fraudResult.reason);
        rejectedError.payment = toPaymentDto(fraudRejection.rejectedRow);
        throw rejectedError;
    }

    // Tx 2: mark SENT_TO_BILLER before calling out (crash-safe state).
    paymentRow = await withTransaction((client) =>
        transitionInTx(client, paymentRow, "SENT_TO_BILLER", {
            actorAccountId: customerAccountId,
            eventType: "SENT_TO_BILLER"
        })
    );

    const adapter = await getServiceAdapter(resolved, deps);
    const input = await repository.findInquiryInputs(inquiryId, poolClient(deps));
    const payment = toPaymentDto(paymentRow);

    let adapterResult;
    try {
        adapterResult = await adapter.pay({
            paymentReference: payment.paymentReference,
            amountEGP: payment.billAmountEGP,
            input
        });
    } catch (error) {
        if (propagateInquiryError(error)) throw error;
        if (isUnknownOutcomeError(error)) {
            const unknown = await handleBillerResult(
                {
                    paymentReference: payment.paymentReference,
                    outcome: "UNKNOWN",
                    reason: error.message || "Biller outcome unknown",
                    source: "SYNC_TIMEOUT"
                },
                deps
            );
            return { payment: unknown, replayed: false, statusCode: 202 };
        }
        throw mapAdapterError(error, "BILLER_PAYMENT_FAILED");
    }

    const outcome = outcomeFromAdapterResult(adapterResult);

    if (outcome === "SUCCEEDED") {
        const completed = await handleBillerResult(
            {
                paymentReference: payment.paymentReference,
                outcome: "SUCCEEDED",
                billerReference: adapterResult.billerReference || null,
                source: "SYNC"
            },
            deps
        );
        return { payment: completed, replayed: false, statusCode: 201 };
    }

    if (outcome === "REFUSED") {
        const failed = await handleBillerResult(
            {
                paymentReference: payment.paymentReference,
                outcome: "REFUSED",
                reason: adapterResult.reason || "Biller refused the payment",
                billerReference: adapterResult.billerReference || null,
                source: "SYNC"
            },
            deps
        );
        return { payment: failed, replayed: false, statusCode: 200 };
    }

    // PENDING (e.g. TopUpNet ACCEPTED): outcome arrives via callback/retry.
    const unknown = await handleBillerResult(
        {
            paymentReference: payment.paymentReference,
            outcome: "UNKNOWN",
            reason: "Biller accepted, awaiting final result",
            billerReference: adapterResult.billerReference || null,
            source: "SYNC_PENDING"
        },
        deps
    );
    return { payment: unknown, replayed: false, statusCode: 202 };
}

module.exports = { payBill };
