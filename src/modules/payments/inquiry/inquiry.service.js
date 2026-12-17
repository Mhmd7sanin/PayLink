const fees = require("../../fees");
const { parseEGP, addEGP } = require("../../../domain/money");
const repository = require("../payments.repository");
const { toInquiryDto } = require("../dto");
const { paymentsError, withTransaction } = require("../errors");
const {
    parseAmountOr400,
    resolveBillerCode,
    getServiceAdapter,
    mapAdapterError
} = require("../shared");

// Runs bill inquiry: adapter amount + fee quote, persists inquiry + inputs.
async function createInquiry({ customerAccountId, serviceId, input = {}, amountEGP } = {}, deps = {}) {
    if (!customerAccountId) {
        throw paymentsError(400, "VALIDATION_ERROR", "customerAccountId is required");
    }
    if (!serviceId) {
        throw paymentsError(400, "VALIDATION_ERROR", "serviceId is required");
    }

    const resolved = await resolveBillerCode(serviceId);
    const { service, billerCode } = resolved;
    const adapter = await getServiceAdapter(resolved, deps);

    // TopUpNet-style adapters validate locally and need the chosen amount;
    // ElectroCo/AquaCo ignore it and ask the biller for the real amount.
    const inquiryInput = { ...(input || {}) };
    if (amountEGP !== undefined && amountEGP !== null && amountEGP !== "") {
        inquiryInput.amountEGP = amountEGP;
    }

    let adapterResult;
    try {
        adapterResult = await adapter.inquire(inquiryInput, { amountEGP });
    } catch (error) {
        throw mapAdapterError(error, "BILLER_INQUIRY_FAILED");
    }

    const billAmount = parseAmountOr400(adapterResult.billAmountEGP);
    if (billAmount.isNegative()) {
        throw paymentsError(502, "BILLER_PROTOCOL_ERROR", "Biller returned a negative bill amount");
    }

    const quote = await fees.getFeeQuote({ serviceId, billAmountEGP: billAmount });
    const total = addEGP(billAmount, quote.serviceFeeEGP);

    // Catalog DTO field objects use fieldKey; the repository resolves ids.
    const inputRows = (service.inputFields || [])
        .filter((field) => inquiryInput[field.fieldKey] !== undefined)
        .map((field) => ({
            fieldKey: field.fieldKey,
            fieldId: field.fieldId || null,
            value: inquiryInput[field.fieldKey]
        }));

    const inquiryRow = await withTransaction((client) =>
        repository.insertInquiry(client, {
            customerAccountId,
            serviceId,
            billAmountEGP: billAmount,
            serviceFeeEGP: quote.serviceFeeEGP,
            totalAmountEGP: total,
            inputRows
        })
    );

    return {
        ...toInquiryDto(inquiryRow),
        billerCode
    };
}

module.exports = { createInquiry, parseEGP };
