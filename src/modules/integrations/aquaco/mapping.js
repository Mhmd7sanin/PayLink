const { parseEGP, formatEGP } = require("../../../domain/money");
const { BillerError, ERROR_CODES } = require("./errors");

// AquaCo accepts ONLY the exact outstanding bill amount:
// greater -> AMOUNT_EXCEEDS_BILL, lower -> AMOUNT_BELOW_BILL (no partials).
// Customer-facing reasons are owned here; raw biller text never leaks.
const REASON_MESSAGES = Object.freeze({
    AMOUNT_EXCEEDS_BILL: "Payment amount exceeds the outstanding bill amount.",
    AMOUNT_BELOW_BILL:
        "Payment amount is below the outstanding bill amount. " +
        "Partial payments are not allowed; please pay the exact bill amount.",
    METER_NOT_FOUND: "Meter number was not recognised by AquaCo."
});

const DEFAULT_REASON = "AquaCo refused the payment. No money was taken.";

function customerReason(reasonCode) {
    return REASON_MESSAGES[reasonCode] || DEFAULT_REASON;
}

function protocolError(cause) {
    return new BillerError(ERROR_CODES.PROTOCOL, "Malformed XML response from biller.", cause);
}

function mapTerminalResponse(parsed) {
    if (!parsed || typeof parsed !== "object") {
        throw protocolError();
    }

    switch (parsed.outcome) {
        case "SUCCEEDED": {
            // billerReference is optional in the common adapter contract:
            // preserve it when AquaCo returns one, never require it.
            const result = { outcome: "SUCCEEDED" };
            if (typeof parsed.billerReference === "string" && parsed.billerReference !== "") {
                result.billerReference = parsed.billerReference;
            }
            return result;
        }
        case "REFUSED":
            return { outcome: "REFUSED", reason: customerReason(parsed.reasonCode) };
        case "PENDING":
            // Non-final: Payments keeps the payment UNKNOWN and retries
            // queryStatus itself (1/5/15 min). Never an automatic refusal.
            throw new BillerError(
                ERROR_CODES.STATUS_PENDING,
                "Biller status is not yet confirmed."
            );
        default:
            throw protocolError();
    }
}

function mapPayBillResponse(parsed) {
    return mapTerminalResponse(parsed);
}

function mapQueryPaymentStatusResponse(parsed) {
    return mapTerminalResponse(parsed);
}

function mapInquireBillResponse(parsed) {
    if (!parsed || typeof parsed !== "object") {
        throw protocolError();
    }

    switch (parsed.outcome) {
        case "SUCCEEDED": {
            let billAmountEGP;
            try {
                billAmountEGP = formatEGP(parseEGP(parsed.billAmountEGP));
            } catch (err) {
                throw protocolError(err);
            }
            const result = { billAmountEGP };
            if (typeof parsed.billerReference === "string" && parsed.billerReference !== "") {
                result.billerReference = parsed.billerReference;
            }
            return result;
        }
        case "REFUSED":
            throw new BillerError(
                ERROR_CODES.REFUSED,
                customerReason(parsed.reasonCode)
            );
        default:
            throw protocolError();
    }
}

module.exports = {
    REASON_MESSAGES,
    DEFAULT_REASON,
    customerReason,
    mapInquireBillResponse,
    mapPayBillResponse,
    mapQueryPaymentStatusResponse
};
