const usersRepository = require("./users.repository");
const { withTransaction } = require("../transaction");
const { writeAudit } = require("../audit");
const { toAccountDto } = require("../dto");
const { HttpError } = require("../errors");

const ROLES = ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE", "ADMIN"];
const ACCOUNT_STATUSES = ["ACTIVE", "BLOCKED"];

// Loads an account row or throws a 404 ACCOUNT_NOT_FOUND error. Pass a
// transaction client to read inside the caller's transaction.
async function getAccountRowOr404(accountId, client) {
    const row = await usersRepository.findAccountById(accountId, client);
    if (!row) {
        throw new HttpError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }
    return row;
}

// Returns the public account object for an account id. Pass a transaction
// client to read a consistent in-transaction snapshot.
async function getAccountById(accountId, client) {
    return toAccountDto(await getAccountRowOr404(accountId, client));
}

// Applies a temporary (fraud velocity) block inside the caller's transaction:
// sets blocked_until only (account_status is preserved, so the block expires
// automatically), never overwrites a longer existing block, and writes the
// audit row in the same transaction. This is a system action, so the audit
// actor is null (no invented customer actor).
async function applyTemporaryBlock(client, { accountId, blockedUntil, reason = null, paymentId = null } = {}) {
    if (!client || typeof client.query !== "function") {
        throw new TypeError("applyTemporaryBlock requires a transaction client");
    }
    if (!accountId) {
        throw new TypeError("accountId is required");
    }

    const blockedDate = blockedUntil instanceof Date ? blockedUntil : new Date(blockedUntil);
    if (!blockedUntil || Number.isNaN(blockedDate.getTime())) {
        throw new TypeError(`Invalid blockedUntil: ${String(blockedUntil)}`);
    }

    const existing = await usersRepository.findAccountById(accountId, client);
    if (!existing) {
        throw new HttpError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }

    const applied =
        !existing.blocked_until || new Date(existing.blocked_until).getTime() < blockedDate.getTime();
    const updated = await usersRepository.setBlockedUntil(client, accountId, blockedDate);

    await writeAudit(client, {
        actorAccountId: null,
        paymentId: paymentId || null,
        action: "ACCOUNT_TEMPORARILY_BLOCKED",
        targetType: "Account",
        targetId: accountId,
        reason: reason || "Temporary block applied by fraud velocity check",
        details: JSON.stringify({ blockedUntil: blockedDate.toISOString(), applied })
    });

    return toAccountDto(updated);
}

// Upgrades a BASIC customer to VERIFIED (with audit) and returns the account.
async function verifyUser(accountId) {
    const row = await getAccountRowOr404(accountId);

    if (row.role !== "CUSTOMER") {
        throw new HttpError(400, "NOT_A_CUSTOMER", "Only customer accounts can be verified");
    }
    if (row.verification_level === "VERIFIED") {
        throw new HttpError(409, "ALREADY_VERIFIED", "Account is already verified");
    }

    const updated = await withTransaction(async (client) => {
        const result = await usersRepository.updateVerification(client, accountId, "VERIFIED");
        await writeAudit(client, {
            actorAccountId: accountId,
            action: "ACCOUNT_VERIFIED",
            targetType: "Account",
            targetId: accountId,
            reason: "Customer upgraded to VERIFIED (daily limit 30000 EGP)"
        });
        return result;
    });

    return toAccountDto(updated);
}

// Shared block/unblock implementation: updates status and writes the audit row.
async function setAccountBlocked(actorAccountId, accountId, blocked, reason) {
    await getAccountRowOr404(accountId);

    const updated = await withTransaction(async (client) => {
        const result = await usersRepository.setAccountStatus(
            client,
            accountId,
            blocked ? "BLOCKED" : "ACTIVE",
            null
        );
        await writeAudit(client, {
            actorAccountId,
            action: blocked ? "ACCOUNT_BLOCKED" : "ACCOUNT_UNBLOCKED",
            targetType: "Account",
            targetId: accountId,
            reason: reason || (blocked ? "Blocked by support" : "Unblocked by support")
        });
        return result;
    });

    return toAccountDto(updated);
}

// Blocks an account (support/admin action, audited).
function blockAccount(actorAccountId, accountId, reason) {
    return setAccountBlocked(actorAccountId, accountId, true, reason);
}

// Unblocks an account (support/admin action, audited).
function unblockAccount(actorAccountId, accountId, reason) {
    return setAccountBlocked(actorAccountId, accountId, false, reason);
}

// Lists accounts for the Admin Console (support/admin read; no passwords).
async function listAccountsForAdmin({ role } = {}) {
    if (role !== undefined && role !== null && role !== "" && !ROLES.includes(role)) {
        throw new HttpError(400, "VALIDATION_ERROR", `Invalid role filter: ${String(role)}`);
    }
    const rows = await usersRepository.listAccountsForAdmin({ role: role || null, limit: 200 });
    return rows.map((row) => ({
        ...toAccountDto(row),
        walletId: row.wallet_id || null
    }));
}

// Guards every authenticated request: a blocked account cannot act, even
// with a token issued before the block (a support block takes effect now,
// not when the token expires). One indexed lookup per request.
async function assertAccountActive(accountId) {
    const row = await usersRepository.findAccountById(accountId);
    if (!row) {
        throw new HttpError(401, "ACCOUNT_NOT_FOUND", "Account no longer exists");
    }
    if (row.account_status === "BLOCKED") {
        throw new HttpError(403, "ACCOUNT_BLOCKED", "This account is blocked. Contact customer support to resolve it.");
    }
    return row;
}

// Sets a customer's verification level (support/admin action, audited).
// BASIC lowers the daily limit to 5,000 EGP, VERIFIED raises it to 30,000.
async function setCustomerVerificationLevel(actorAccountId, accountId, level) {
    const cleanLevel = String(level || "").toUpperCase();
    if (!["BASIC", "VERIFIED"].includes(cleanLevel)) {
        throw new HttpError(400, "VALIDATION_ERROR", "level must be BASIC or VERIFIED");
    }
    const row = await getAccountRowOr404(accountId);
    if (row.role !== "CUSTOMER") {
        throw new HttpError(400, "VALIDATION_ERROR", "Only customer accounts have a verification level");
    }

    return withTransaction(async (client) => {
        const updated = await usersRepository.setVerificationLevel(client, accountId, cleanLevel);
        await writeAudit(client, {
            actorAccountId,
            action: "ACCOUNT_VERIFICATION_CHANGED",
            targetType: "Account",
            targetId: accountId,
            reason: `Verification level ${row.verification_level || "BASIC"} -> ${cleanLevel}`
        });
        return toAccountDto(updated);
    });
}

// Resolves the customer an agent is paying for from a phone number.
// Only CUSTOMER accounts can be paid for; anything else is a 404 so the
// agent gets one clear message ("no customer with this number").
async function getCustomerByPhone(phone) {
    const cleanPhone = String(phone ?? "").trim();
    if (!cleanPhone) {
        throw new HttpError(400, "VALIDATION_ERROR", "phone is required");
    }
    const row = await usersRepository.findAccountByPhone(cleanPhone);
    if (!row || row.role !== "CUSTOMER") {
        throw new HttpError(404, "CUSTOMER_NOT_FOUND", "No customer account uses this phone number");
    }
    return toAccountDto(row);
}

module.exports = {
    getCustomerByPhone,
    setCustomerVerificationLevel,
    listAccountsForAdmin,
    ROLES,
    ACCOUNT_STATUSES,
    getAccountById,
    verifyUser,
    blockAccount,
    unblockAccount,
    applyTemporaryBlock,
    assertAccountActive
};
