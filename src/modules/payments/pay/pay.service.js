const accounts = require("../../accounts");
const { parseEGP, addEGP } = require("../../../domain/money");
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

// Fraud boundary call: real service when available, stub otherwise.
async function checkFraudWithStub({ account, billAmountEGP }, deps = {}) {
    if (deps.evaluateFraud) {
        return deps.evaluateFraud({ account, billAmountEGP });
    }
    try {
        const fraudModule = require("../../fraud");
        if (fraudModule && typeof fraudModule.evaluateFraud === "function") {
            return fraudModule.evaluateFraud({ account, billAmountEGP });
        }
    } catch {
        // Fraud service not merged yet — fall through to the stub.
    }
    return evaluateFraud({ account, billAmountEGP });
}

// Pays a bill: idempotency → INITIATED → fraud → hold → FUNDS_HELD → SENT → biller.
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

    // Tx 1: create INITIATED → fraud (stub) → hold → FUNDS_HELD.
    let paymentRow;
    try {
        paymentRow = await withTransaction(async (client) => {
            let row = await repository.insertPayment(client, {
                inquiryId,
                customerAccountId,
                agentAccountId,
                walletId: wallet.wallet_id,
                serviceId: inquiryRow.service_id,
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

            const fraudResult = await checkFraudWithStub({ account: customer, billAmountEGP: billAmount }, deps);
            if (!fraudResult.allowed) {
                row = await transitionInTx(client, row, "REJECTED", {
                    actorAccountId: customerAccountId,
                    reason: fraudResult.reason,
                    eventType: "REJECTED"
                });
                const rejectedError = paymentsError(422, fraudResult.code || "FRAUD_REJECTED", fraudResult.reason);
                rejectedError.payment = toPaymentDto(row);
                throw rejectedError;
            }

            await accounts.holdFunds(client, {
                walletId: wallet.wallet_id,
                paymentId: row.payment_id,
                totalEGP: total
            });

            return transitionInTx(client, row, "FUNDS_HELD", {
                actorAccountId: customerAccountId,
                eventType: "FUNDS_HELD"
            });
        });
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
