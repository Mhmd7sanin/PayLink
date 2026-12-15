const { parseEGP } = require("../../../domain/money");

// TopUpNet adapter. Inquiry is local validation only: the customer chooses
// the top-up amount, so there is no remote bill inquiry to call. pay() and
// queryStatus() (HTTP to the biller) land in later milestones.
const EGYPTIAN_MOBILE_PATTERN = /^01[0125]\d{8}$/;

function validatePhoneNumber(input) {
    const phoneNumber = input && typeof input === "object" ? input.phone_number : undefined;

    if (
        phoneNumber === undefined ||
        phoneNumber === null ||
        (typeof phoneNumber === "string" && phoneNumber.trim() === "")
    ) {
        throw new TypeError("phone_number is required");
    }

    if (typeof phoneNumber !== "string" || !EGYPTIAN_MOBILE_PATTERN.test(phoneNumber.trim())) {
        throw new TypeError(`Invalid Egyptian mobile phone number: ${String(phoneNumber)}`);
    }

    return phoneNumber.trim();
}

function validateAmount(options) {
    const amountEGP = options && typeof options === "object" ? options.amountEGP : undefined;

    if (
        amountEGP === undefined ||
        amountEGP === null ||
        (typeof amountEGP === "string" && amountEGP.trim() === "")
    ) {
        throw new TypeError("amountEGP is required");
    }

    // parseEGP rejects non-numeric values and amounts with more than
    // two decimal places, using exact decimal arithmetic (never floats).
    const amount = parseEGP(amountEGP);

    if (amount.lessThanOrEqualTo(0)) {
        throw new RangeError("Top-up amount must be greater than zero");
    }

    return amount;
}

function inquire(input, options) {
    validatePhoneNumber(input);
    const billAmountEGP = validateAmount(options);

    return { billAmountEGP };
}

function createTopUpNetAdapter() {
    return { inquire };
}

module.exports = { createTopUpNetAdapter };
