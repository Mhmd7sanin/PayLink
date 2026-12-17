const { formatEGP } = require("../../domain/money");

// Maps a fee_rule DB row to its API object (OpenAPI FeeRule naming).
function toFeeRuleDto(row) {
    return {
        ruleId: row.rule_id,
        serviceId: row.service_id,
        calculationType: row.calculation_type,
        fixedAmountEGP: row.fixed_amount === null || row.fixed_amount === undefined
            ? null
            : formatEGP(row.fixed_amount),
        // Percentage is not money: pass the NUMERIC(9,4) string through as-is.
        percentage: row.percentage === undefined ? null : row.percentage,
        minimumFeeEGP: row.minimum_fee === null || row.minimum_fee === undefined
            ? null
            : formatEGP(row.minimum_fee),
        effectiveFrom: row.effective_from ? new Date(row.effective_from).toISOString() : null,
        effectiveTo: row.effective_to ? new Date(row.effective_to).toISOString() : null,
        isActive: row.is_active
    };
}

// Maps a promotion DB row to its API object.
function toPromotionDto(row) {
    return {
        promotionId: row.promotion_id,
        billerId: row.biller_id,
        name: row.name,
        startDate: new Date(row.start_date).toISOString(),
        endDate: new Date(row.end_date).toISOString(),
        isActive: row.is_active
    };
}

// Maps a payment_limit_policy DB row to its API object. limitPolicyId is
// included because payments store the applied policy id on the payment row.
function toPaymentLimitPolicyDto(row) {
    return {
        limitPolicyId: row.limit_policy_id,
        minSinglePaymentEGP: formatEGP(row.min_single_payment),
        maxSinglePaymentEGP: formatEGP(row.max_single_payment),
        basicDailyLimitEGP: formatEGP(row.basic_daily_limit),
        verifiedDailyLimitEGP: formatEGP(row.verified_daily_limit),
        maxPaymentsInWindow: row.max_payments_in_window,
        velocityWindowSeconds: row.velocity_window_seconds,
        blockDurationMinutes: row.block_duration_minutes,
        isActive: row.is_active
    };
}

module.exports = { toFeeRuleDto, toPromotionDto, toPaymentLimitPolicyDto };
