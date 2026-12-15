const test = require("node:test");
const assert = require("node:assert/strict");

const {
    buildMessages,
    buildPaymentCompletedMessage,
    buildPaymentFailedMessage,
    buildPaymentUnknownMessage
} = require("../../src/modules/notifications");

const REFERENCE = "PAY-20261215-000001";

test("completed template formats exact EGP amounts", () => {
    const message = buildPaymentCompletedMessage({
        paymentReference: REFERENCE,
        billAmountEGP: "350",
        serviceFeeEGP: "5.25",
        totalAmountEGP: "355.25"
    });

    assert.match(message, new RegExp(REFERENCE));
    assert.match(message, /350\.00 EGP/);
    assert.match(message, /5\.25 EGP/);
    assert.match(message, /355\.25 EGP/);
    assert.match(message, /completed/i);
});

test("failed template preserves the failure reason verbatim", () => {
    const message = buildPaymentFailedMessage({
        paymentReference: REFERENCE,
        reason: "Biller reported insufficient balance for this number",
        refundedTotalEGP: "355.25"
    });

    assert.match(message, /failed/i);
    assert.match(message, /Biller reported insufficient balance for this number/);
    assert.match(message, /355\.25 EGP/);
});

test("failed template without a reason invents none", () => {
    const message = buildPaymentFailedMessage({
        paymentReference: REFERENCE,
        refundedTotalEGP: "355.25"
    });

    assert.match(message, /failed/i);
    assert.equal(message.includes("Reason:"), false);
});

test("unknown template says still processing and money remains held", () => {
    const message = buildPaymentUnknownMessage({
        paymentReference: REFERENCE,
        totalAmountEGP: "355.25"
    });

    assert.match(message, /still being processed/i);
    assert.match(message, /remains held/i);
    assert.match(message, /355\.25 EGP/);
});

test("buildMessages returns a message per channel for an event name or event_type", () => {
    const completed = {
        paymentReference: REFERENCE,
        billAmountEGP: "350.00",
        serviceFeeEGP: "5.25",
        totalAmountEGP: "355.25"
    };

    const byEventName = buildMessages("PaymentCompleted", completed);
    assert.deepEqual(Object.keys(byEventName), ["SMS", "PUSH", "EMAIL"]);
    assert.equal(byEventName.SMS, byEventName.PUSH);
    assert.equal(byEventName.SMS, byEventName.EMAIL);

    const byEventType = buildMessages("PAYMENT_COMPLETED", completed);
    assert.deepEqual(byEventType, byEventName);
});

test("buildMessages rejects unsupported events", () => {
    assert.throws(() => buildMessages("PaymentExploded", { paymentReference: REFERENCE }), /Unsupported payment event/);
    assert.throws(() => buildMessages(undefined, { paymentReference: REFERENCE }), /Unsupported payment event/);
});

test("templates require a paymentReference and valid exact-decimal amounts", () => {
    assert.throws(
        () => buildPaymentCompletedMessage({ billAmountEGP: "1.00", serviceFeeEGP: "1.00", totalAmountEGP: "2.00" }),
        /paymentReference is required/
    );

    assert.throws(
        () =>
            buildPaymentCompletedMessage({
                paymentReference: REFERENCE,
                billAmountEGP: "abc",
                serviceFeeEGP: "1.00",
                totalAmountEGP: "2.00"
            }),
        /Invalid money amount/
    );

    assert.throws(
        () =>
            buildPaymentCompletedMessage({
                paymentReference: REFERENCE,
                billAmountEGP: "10.999",
                serviceFeeEGP: "1.00",
                totalAmountEGP: "12.00"
            }),
        /at most 2 decimal places/
    );
});
