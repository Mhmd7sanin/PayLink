const { parseEGP, formatEGP } = require("../../domain/money");
const {
    PaymentCompleted,
    PaymentFailed,
    PaymentUnknown,
    PAYMENT_COMPLETED,
    PAYMENT_FAILED,
    PAYMENT_UNKNOWN,
    CHANNELS
} = require("./events");

// Pure customer-message templates for payment events. Input is the frozen
// event payload (contracts §3, money as EGP strings); functions format
// amounts with the exact domain money handling and never touch payment
// data or calculate fees.

function requirePaymentReference(payment) {
    const paymentReference = payment && typeof payment === "object" ? payment.paymentReference : undefined;

    if (typeof paymentReference !== "string" || paymentReference.trim() === "") {
        throw new TypeError("paymentReference is required");
    }

    return paymentReference;
}

function formatAmountEGP(value) {
    return formatEGP(parseEGP(value));
}

function buildPaymentCompletedMessage(payment) {
    const paymentReference = requirePaymentReference(payment);

    return (
        `Payment ${paymentReference} completed. ` +
        `Bill amount: ${formatAmountEGP(payment.billAmountEGP)} EGP. ` +
        `Service fee: ${formatAmountEGP(payment.serviceFeeEGP)} EGP. ` +
        `Total paid: ${formatAmountEGP(payment.totalAmountEGP)} EGP.`
    );
}

function buildPaymentFailedMessage(payment) {
    const paymentReference = requirePaymentReference(payment);
    const refunded = formatAmountEGP(payment.refundedTotalEGP);

    let message = `Payment ${paymentReference} failed. ${refunded} EGP has been returned to your wallet.`;

    if (typeof payment.reason === "string" && payment.reason.trim() !== "") {
        message += ` Reason: ${payment.reason}`;
    }

    return message;
}

function buildPaymentUnknownMessage(payment) {
    const paymentReference = requirePaymentReference(payment);

    return (
        `Payment ${paymentReference} is still being processed. ` +
        `Your money remains held while we confirm with the biller. ` +
        `Amount held: ${formatAmountEGP(payment.totalAmountEGP)} EGP.`
    );
}

const BUILDER_BY_EVENT_OR_TYPE = {
    [PaymentCompleted]: buildPaymentCompletedMessage,
    [PAYMENT_COMPLETED]: buildPaymentCompletedMessage,
    [PaymentFailed]: buildPaymentFailedMessage,
    [PAYMENT_FAILED]: buildPaymentFailedMessage,
    [PaymentUnknown]: buildPaymentUnknownMessage,
    [PAYMENT_UNKNOWN]: buildPaymentUnknownMessage
};

// Returns the same message text keyed by every channel; channel-specific
// rendering can diverge here later without changing the worker handler.
function buildMessages(eventOrType, payment) {
    const builder = BUILDER_BY_EVENT_OR_TYPE[eventOrType];

    if (!builder) {
        throw new Error(`Unsupported payment event: ${String(eventOrType)}`);
    }

    const message = builder(payment);
    const messages = {};
    for (const channel of CHANNELS) {
        messages[channel] = message;
    }
    return messages;
}

module.exports = {
    buildPaymentCompletedMessage,
    buildPaymentFailedMessage,
    buildPaymentUnknownMessage,
    buildMessages
};
