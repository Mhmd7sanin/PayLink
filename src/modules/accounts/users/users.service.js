const usersRepository = require("./users.repository");
const { withTransaction } = require("../transaction");
const { writeAudit } = require("../audit");
const { toAccountDto } = require("../dto");
const { HttpError } = require("../errors");

const ROLES = ["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE", "ADMIN"];
const ACCOUNT_STATUSES = ["ACTIVE", "BLOCKED"];

// Loads an account row or throws a 404 ACCOUNT_NOT_FOUND error.
async function getAccountRowOr404(accountId) {
    const row = await usersRepository.findAccountById(accountId);
    if (!row) {
        throw new HttpError(404, "ACCOUNT_NOT_FOUND", "Account not found");
    }
    return row;
}

// Returns the public account object for an account id.
async function getAccountById(accountId) {
    return toAccountDto(await getAccountRowOr404(accountId));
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

module.exports = {
    ROLES,
    ACCOUNT_STATUSES,
    getAccountById,
    verifyUser,
    blockAccount,
    unblockAccount
};
