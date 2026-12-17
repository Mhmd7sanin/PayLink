const catalog = require("../../catalog");
const feeRulesRepository = require("../fee-rules/fee-rules.repository");
const promotionsRepository = require("../promotions/promotions.repository");
const { calculateFee, isPromotionActive } = require("../../../domain/fees");
const { parseEGP } = require("../../../domain/money");
const { HttpError } = require("../../accounts");
const { toFeeRuleDto, toPromotionDto } = require("../dto");

// Maps a fee_rule DB row into the exact shape domain/fees.calculateFee
// expects (never pass DB rows or API DTOs to the domain directly).
function toDomainFeeRule(row) {
    if (!row) {
        return null;
    }
    return {
        calculationType: row.calculation_type,
        fixedAmount: row.fixed_amount,
        percentage: row.percentage,
        minimumFee: row.minimum_fee,
        isActive: row.is_active
    };
}

// Maps a promotion DB row into the exact shape domain/fees expects.
function toDomainPromotion(row) {
    if (!row) {
        return null;
    }
    return {
        billerId: row.biller_id,
        isActive: row.is_active,
        startDate: row.start_date,
        endDate: row.end_date
    };
}

// Parses an EGP amount or throws a 400 INVALID_AMOUNT error.
function parseAmountOr400(value) {
    let amount;
    try {
        amount = parseEGP(value);
    } catch {
        throw new HttpError(400, "INVALID_AMOUNT", `Invalid amount: ${String(value)}`);
    }
    if (amount.isNegative()) {
        throw new HttpError(400, "INVALID_AMOUNT", `Amount cannot be negative: ${String(value)}`);
    }
    return amount;
}

// Parses the calculation date (injectable for deterministic tests) or throws
// a 400 VALIDATION_ERROR error.
function parseDateOr400(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (value === null || value === undefined || Number.isNaN(date.getTime())) {
        throw new HttpError(400, "VALIDATION_ERROR", `Invalid date: ${String(value)}`);
    }
    return date;
}

// Returns a fee quote for a bill amount: resolves the service+biller through
// Catalog's public interface, loads the effective fee rule and any active
// promotion from Fees-owned tables, and delegates the math to the pure
// domain. An active promotion zeroes the fee even when no fee rule exists
// (domain behavior, preserved); without either, there is no hardcoded
// fallback — a 500 FEE_RULE_NOT_FOUND configuration error is thrown.
async function getFeeQuote({ serviceId, billAmountEGP, at = new Date() } = {}) {
    const amount = parseAmountOr400(billAmountEGP);
    const atDate = parseDateOr400(at);

    // Public Catalog interface only: 404 SERVICE_NOT_FOUND propagates for
    // unknown, DISABLED services and services of DISABLED billers.
    const service = await catalog.getService(serviceId);
    const billerId = service.billerId;

    const feeRuleRow = await feeRulesRepository.findEffectiveFeeRuleByServiceId(serviceId, atDate);
    const promotionRow = await promotionsRepository.findActivePromotionByBillerId(billerId, atDate);

    const feeRule = toDomainFeeRule(feeRuleRow);
    const promotion = toDomainPromotion(promotionRow);

    if (!feeRule && !isPromotionActive(promotion, billerId, atDate)) {
        throw new HttpError(
            500,
            "FEE_RULE_NOT_FOUND",
            `No active fee rule for service ${String(serviceId)} at ${atDate.toISOString()}`
        );
    }

    const serviceFeeEGP = calculateFee({
        amountEGP: amount,
        feeRule,
        promotion,
        billerId,
        at: atDate
    });

    return {
        feeRule: feeRuleRow ? toFeeRuleDto(feeRuleRow) : null,
        promotion: promotionRow ? toPromotionDto(promotionRow) : null,
        serviceFeeEGP
    };
}

module.exports = { getFeeQuote };
