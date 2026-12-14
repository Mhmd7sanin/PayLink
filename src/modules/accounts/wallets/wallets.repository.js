const pool = require("../../../db/pool");
const { formatEGP } = require("../../../domain/money");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

// Creates the wallet row for an account and returns it.
async function createWallet(client, accountId) {
    const result = await db(client).query(
        "INSERT INTO wallet (account_id) VALUES ($1) RETURNING wallet_id, account_id, currency, created_at",
        [accountId]
    );
    return result.rows[0];
}

// Finds a wallet row by its owner's account id.
async function findWalletByAccountId(accountId, client) {
    const result = await db(client).query(
        "SELECT wallet_id, account_id, currency, created_at FROM wallet WHERE account_id = $1",
        [accountId]
    );
    return result.rows[0] || null;
}

// Finds a wallet by id, optionally locking its row FOR UPDATE inside a transaction.
async function findWalletById(walletId, client, { lock = false } = {}) {
    const result = await db(client).query(
        `SELECT wallet_id, account_id, currency, created_at FROM wallet WHERE wallet_id = $1${lock ? " FOR UPDATE" : ""}`,
        [walletId]
    );
    return result.rows[0] || null;
}

// Computes available/held balances from signed ledger entries (never stored columns).
async function getBalances(client, walletId) {
    const result = await db(client).query(
        `SELECT
            COALESCE(SUM(amount) FILTER (
                WHERE entry_type IN ('TOP_UP', 'COMMISSION_CREDIT', 'HOLD', 'RELEASE')
            ), 0) AS available,
            COALESCE(SUM(CASE
                WHEN entry_type = 'HOLD'    THEN -amount
                WHEN entry_type = 'CAPTURE' THEN  amount
                WHEN entry_type = 'RELEASE' THEN -amount
                ELSE 0
            END), 0) AS held
         FROM ledger_entry
         WHERE wallet_id = $1`,
        [walletId]
    );

    return {
        availableEGP: formatEGP(result.rows[0].available),
        heldEGP: formatEGP(result.rows[0].held)
    };
}

// Lists ledger entries for a wallet, newest first.
async function listLedgerEntries(client, walletId, limit, offset) {
    const result = await db(client).query(
        `SELECT entry_id, wallet_id, payment_id, top_up_id, commission_id,
                amount, entry_type, description, created_at
         FROM ledger_entry
         WHERE wallet_id = $1
         ORDER BY created_at DESC, entry_id DESC
         LIMIT $2 OFFSET $3`,
        [walletId, limit, offset]
    );
    return result.rows;
}

// Inserts a wallet_top_up row and returns it.
async function insertTopUp(client, { customerAccountId, agentAccountId, walletId, amountEGP, method, status }) {
    const result = await db(client).query(
        `INSERT INTO wallet_top_up
            (customer_account_id, agent_account_id, wallet_id, amount, method, status)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING top_up_id, customer_account_id, agent_account_id, wallet_id,
                   amount, method, status, created_at`,
        [customerAccountId, agentAccountId, walletId, formatEGP(amountEGP), method, status]
    );
    return result.rows[0];
}

// Inserts one signed ledger entry and returns it.
async function insertLedgerEntry(client, { walletId, paymentId = null, topUpId = null, commissionId = null, amountEGP, entryType, description = null }) {
    const result = await db(client).query(
        `INSERT INTO ledger_entry
            (wallet_id, payment_id, top_up_id, commission_id, amount, entry_type, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING entry_id, wallet_id, payment_id, top_up_id, commission_id,
                   amount, entry_type, description, created_at`,
        [walletId, paymentId, topUpId, commissionId, formatEGP(amountEGP), entryType, description]
    );
    return result.rows[0];
}

module.exports = {
    createWallet,
    findWalletByAccountId,
    findWalletById,
    getBalances,
    listLedgerEntries,
    insertTopUp,
    insertLedgerEntry
};
