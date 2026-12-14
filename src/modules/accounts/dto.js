const { formatEGP } = require("../../domain/money");

// Maps an account DB row to its API object.
function toAccountDto(row) {
    return {
        accountId: row.account_id,
        userId: row.user_id,
        fullName: row.full_name,
        phone: row.phone,
        role: row.role,
        accountStatus: row.account_status,
        verificationLevel: row.verification_level || null,
        blockedUntil: row.blocked_until ? new Date(row.blocked_until).toISOString() : null,
        createdAt: new Date(row.created_at).toISOString()
    };
}

// Maps a ledger DB row to its API object with a formatted EGP amount.
function toLedgerDto(row) {
    return {
        entryId: row.entry_id,
        walletId: row.wallet_id,
        paymentId: row.payment_id || null,
        topUpId: row.top_up_id || null,
        commissionId: row.commission_id || null,
        amountEGP: formatEGP(row.amount),
        entryType: row.entry_type,
        description: row.description || null,
        createdAt: new Date(row.created_at).toISOString()
    };
}

// Maps a wallet top-up DB row to its API object.
function toTopUpDto(row) {
    return {
        topUpId: row.top_up_id,
        customerAccountId: row.customer_account_id,
        agentAccountId: row.agent_account_id || null,
        walletId: row.wallet_id,
        amountEGP: formatEGP(row.amount),
        method: row.method,
        status: row.status,
        createdAt: new Date(row.created_at).toISOString()
    };
}

module.exports = { toAccountDto, toLedgerDto, toTopUpDto };
