const walletsRepository = require("./wallets.repository");
const usersRepository = require("../users/users.repository");
const { withTransaction } = require("../transaction");
const { writeAudit } = require("../audit");
const { toLedgerDto, toTopUpDto } = require("../dto");
const { HttpError } = require("../errors");
const { parseEGP, formatEGP } = require("../../../domain/money");

const MAX_LIMIT = 100;

// Parses an EGP amount or throws a 400 INVALID_AMOUNT error.
function parseAmountOr400(value) {
    try {
        return parseEGP(value);
    } catch {
        throw new HttpError(400, "INVALID_AMOUNT", `Invalid amount: ${String(value)}`);
    }
}

// Normalizes limit/offset query values into safe pagination ints.
function normalizePagination(query = {}) {
    const limit = Number.parseInt(query.limit, 10);
    const offset = Number.parseInt(query.offset, 10);

    return {
        limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIMIT) : 50,
        offset: Number.isInteger(offset) && offset >= 0 ? offset : 0
    };
}

// Loads an account's wallet row or throws a 404 WALLET_NOT_FOUND error.
async function getWalletOr404(accountId, client) {
    const wallet = await walletsRepository.findWalletByAccountId(accountId, client);
    if (!wallet) {
        throw new HttpError(404, "WALLET_NOT_FOUND", "Wallet not found for this account");
    }
    return wallet;
}

// Loads an account row or throws a 404 ACCOUNT_NOT_FOUND error.
async function getAccountRowOr404(accountId) {
    const row = await usersRepository.findAccountById(accountId);
    if (!row) {
        throw new HttpError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }
    return row;
}

// Returns the wallet row belonging to an account (or null).
async function getWalletByAccountId(accountId) {
    return walletsRepository.findWalletByAccountId(accountId);
}

// Returns ledger-derived available/held balances for an account's wallet.
async function getBalances(accountId) {
    const wallet = await getWalletOr404(accountId);
    const balances = await walletsRepository.getBalances(null, wallet.wallet_id);

    return {
        walletId: wallet.wallet_id,
        currency: wallet.currency,
        availableEGP: balances.availableEGP,
        heldEGP: balances.heldEGP
    };
}

// Returns paginated ledger history for an account's wallet.
async function listTransactions(accountId, query = {}) {
    const wallet = await getWalletOr404(accountId);
    const { limit, offset } = normalizePagination(query);
    const rows = await walletsRepository.listLedgerEntries(null, wallet.wallet_id, limit, offset);

    return rows.map(toLedgerDto);
}

// Credits a completed top-up: wallet_top_up row + TOP_UP ledger entry + audit (in caller tx).
async function creditTopUp(client, { actorAccountId, customerAccountId, agentAccountId = null, walletId, amountEGP, method }) {
    const amount = parseAmountOr400(amountEGP);
    if (amount.lessThanOrEqualTo(0)) {
        throw new HttpError(400, "INVALID_AMOUNT", "Top-up amount must be greater than zero");
    }

    const topUp = await walletsRepository.insertTopUp(client, {
        customerAccountId,
        agentAccountId,
        walletId,
        amountEGP: amount,
        method,
        status: "COMPLETED"
    });

    await walletsRepository.insertLedgerEntry(client, {
        walletId,
        topUpId: topUp.top_up_id,
        amountEGP: amount,
        entryType: "TOP_UP",
        description: `Wallet top-up via ${method}`
    });

    await writeAudit(client, {
        actorAccountId,
        action: "WALLET_TOP_UP",
        targetType: "WalletTopUp",
        targetId: topUp.top_up_id,
        reason: `Top-up of ${formatEGP(amount)} EGP via ${method}`
    });

    return toTopUpDto(topUp);
}

// Tops up the caller's own wallet by simulated card (customers only).
async function topUpMyWallet(accountId, { amountEGP, method = "CARD" } = {}) {
    const account = await getAccountRowOr404(accountId);

    if (account.role !== "CUSTOMER") {
        throw new HttpError(403, "FORBIDDEN", "Only customers can top up their own wallet");
    }
    if (method !== "CARD") {
        throw new HttpError(400, "INVALID_METHOD", "Self-service top-up uses a simulated card; cash top-ups go through an agent");
    }

    const wallet = await getWalletOr404(accountId);

    return withTransaction((client) =>
        creditTopUp(client, {
            actorAccountId: accountId,
            customerAccountId: accountId,
            walletId: wallet.wallet_id,
            amountEGP,
            method
        })
    );
}

// Credits a customer's wallet with agent cash (agents only).
async function agentTopUpCustomerWallet(agentAccountId, customerAccountId, { amountEGP, method = "AGENT_CASH" } = {}) {
    const agent = await getAccountRowOr404(agentAccountId);
    if (agent.role !== "AGENT") {
        throw new HttpError(403, "FORBIDDEN", "Only agents can complete cash top-ups for customers");
    }
    if (method !== "AGENT_CASH") {
        throw new HttpError(400, "INVALID_METHOD", "Agent top-up must use AGENT_CASH");
    }

    const customer = await getAccountRowOr404(customerAccountId);
    if (customer.role !== "CUSTOMER") {
        throw new HttpError(400, "NOT_A_CUSTOMER", "Target account is not a customer");
    }

    const wallet = await getWalletOr404(customerAccountId);

    return withTransaction((client) =>
        creditTopUp(client, {
            actorAccountId: agentAccountId,
            customerAccountId,
            agentAccountId,
            walletId: wallet.wallet_id,
            amountEGP,
            method
        })
    );
}

// Throws if a wallet operation is called without an open transaction client.
function requireTransactionClient(client, operation) {
    if (!client || typeof client.query !== "function") {
        throw new TypeError(`${operation} requires a transaction client`);
    }
}

// Holds funds for a payment: locks the wallet row and writes the HOLD entry.
async function holdFunds(client, { walletId, paymentId, totalEGP }) {
    requireTransactionClient(client, "holdFunds");

    const wallet = await walletsRepository.findWalletById(walletId, client, { lock: true });
    if (!wallet) {
        throw new HttpError(404, "WALLET_NOT_FOUND", "Wallet not found");
    }

    const total = parseAmountOr400(totalEGP);
    if (total.lessThanOrEqualTo(0)) {
        throw new HttpError(400, "INVALID_AMOUNT", "Held amount must be greater than zero");
    }

    const balances = await walletsRepository.getBalances(client, walletId);
    if (parseEGP(balances.availableEGP).lessThan(total)) {
        throw new HttpError(422, "INSUFFICIENT_FUNDS", "Wallet available balance is insufficient");
    }

    await walletsRepository.insertLedgerEntry(client, {
        walletId,
        paymentId,
        amountEGP: total.negated(),
        entryType: "HOLD",
        description: "Funds held for payment"
    });
}

// Captures held funds after biller confirmation (bill + fee leave the wallet).
async function captureHold(client, { walletId, paymentId, billAmountEGP, serviceFeeEGP }) {
    requireTransactionClient(client, "captureHold");

    const bill = parseAmountOr400(billAmountEGP);
    const fee = parseAmountOr400(serviceFeeEGP);
    if (bill.isNegative() || fee.isNegative()) {
        throw new HttpError(400, "INVALID_AMOUNT", "Captured amounts cannot be negative");
    }

    await walletsRepository.insertLedgerEntry(client, {
        walletId,
        paymentId,
        amountEGP: bill.plus(fee).negated(),
        entryType: "CAPTURE",
        description: "Held funds captured on biller confirmation"
    });
}

// Releases a hold back to available balance (used when a payment fails).
async function releaseHold(client, { walletId, paymentId, totalEGP }) {
    requireTransactionClient(client, "releaseHold");

    const total = parseAmountOr400(totalEGP);
    if (total.lessThanOrEqualTo(0)) {
        throw new HttpError(400, "INVALID_AMOUNT", "Released amount must be greater than zero");
    }

    await walletsRepository.insertLedgerEntry(client, {
        walletId,
        paymentId,
        amountEGP: total,
        entryType: "RELEASE",
        description: "Held funds released after failed payment"
    });
}

// Credits an agent commission: COMMISSION_CREDIT ledger entry linked to
// the commission row, plus audit — inside the caller's transaction.
async function creditCommission(client, { actorAccountId, walletId, paymentId, commissionId, amountEGP }) {
    requireTransactionClient(client, "creditCommission");

    const amount = parseAmountOr400(amountEGP);
    if (amount.lessThanOrEqualTo(0)) {
        throw new HttpError(400, "INVALID_AMOUNT", "Commission amount must be greater than zero");
    }

    await walletsRepository.insertLedgerEntry(client, {
        walletId,
        paymentId,
        commissionId,
        amountEGP: amount,
        entryType: "COMMISSION_CREDIT",
        description: "Agent commission for completed payment"
    });

    await writeAudit(client, {
        actorAccountId,
        paymentId,
        action: "COMMISSION_CREDITED",
        targetType: "Commission",
        targetId: commissionId,
        reason: `Commission of ${formatEGP(amount)} EGP credited to agent`
    });
}

module.exports = {
    getWalletByAccountId,
    getBalances,
    listTransactions,
    creditTopUp,
    creditCommission,
    topUpMyWallet,
    agentTopUpCustomerWallet,
    holdFunds,
    captureHold,
    releaseHold
};
