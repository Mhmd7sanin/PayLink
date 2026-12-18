const pool = require("../../../db/pool");

// Returns the given transaction client, or the shared pool when none is given.
function db(client) {
    return client || pool;
}

const ACCOUNT_SELECT = `
    SELECT
        a.account_id,
        u.user_id,
        u.full_name,
        u.phone,
        u.password_hash,
        a.role,
        a.account_status,
        a.blocked_until,
        a.created_at,
        c.verification_level
    FROM account a
    JOIN app_user u ON u.user_id = a.user_id
    LEFT JOIN customer c ON c.account_id = a.account_id
`;

// Inserts the app_user row and returns its new user id.
async function createUser(client, { fullName, phone, passwordHash }) {
    const result = await db(client).query(
        "INSERT INTO app_user (full_name, phone, password_hash) VALUES ($1, $2, $3) RETURNING user_id",
        [fullName, phone, passwordHash]
    );
    return result.rows[0].user_id;
}

// Inserts the account row (role/status) for a user and returns its account id.
async function createAccount(client, { userId, role }) {
    const result = await db(client).query(
        "INSERT INTO account (user_id, role) VALUES ($1, $2) RETURNING account_id",
        [userId, role]
    );
    return result.rows[0].account_id;
}

// Creates the customer profile linked to an account (BASIC unless a staff
// member created it as VERIFIED).
async function createCustomerProfile(client, accountId, verificationLevel = "BASIC") {
    await db(client).query(
        "INSERT INTO customer (account_id, verification_level) VALUES ($1, $2)",
        [accountId, verificationLevel]
    );
}

// Finds an account (with user and customer profile) by phone number.
async function findAccountByPhone(phone, client) {
    const result = await db(client).query(`${ACCOUNT_SELECT} WHERE u.phone = $1`, [phone]);
    return result.rows[0] || null;
}

// Sets a customer's verification level and returns the refreshed account row.
async function setVerificationLevel(client, accountId, level) {
    await db(client).query("UPDATE customer SET verification_level = $2 WHERE account_id = $1", [accountId, level]);
    return findAccountById(accountId, client);
}

// Finds an account (with user and customer profile) by account id.
async function findAccountById(accountId, client) {
    const result = await db(client).query(`${ACCOUNT_SELECT} WHERE a.account_id = $1`, [accountId]);
    return result.rows[0] || null;
}

// Sets a customer's verification level and returns the updated account.
async function updateVerification(client, accountId, level) {
    await db(client).query(
        "UPDATE customer SET verification_level = $1 WHERE account_id = $2",
        [level, accountId]
    );
    return findAccountById(accountId, client);
}

// Sets an account's status/blocked-until and returns the updated account.
async function setAccountStatus(client, accountId, status, blockedUntil) {
    await db(client).query(
        "UPDATE account SET account_status = $1, blocked_until = $2 WHERE account_id = $3",
        [status, blockedUntil, accountId]
    );
    return findAccountById(accountId, client);
}

// Sets only blocked_until (a temporary block), preserving account_status.
// An existing later blocked_until is never overwritten by an earlier one.
// Returns the account row (re-read inside the caller's transaction).
async function setBlockedUntil(client, accountId, blockedUntil) {
    await db(client).query(
        `UPDATE account SET blocked_until = $2
         WHERE account_id = $1 AND (blocked_until IS NULL OR blocked_until < $2)`,
        [accountId, blockedUntil]
    );
    return findAccountById(accountId, client);
}

// Lists accounts for the Admin Console customer browser (optionally by
// role), newest first. Password hashes are never selected here.
async function listAccountsForAdmin({ role = null, limit = 100 } = {}, client) {
    const params = [];
    let where = "";
    if (role) {
        params.push(role);
        where = `WHERE a.role = $${params.length}`;
    }
    params.push(limit);

    const result = await db(client).query(
        `SELECT a.account_id, u.user_id, u.full_name, u.phone, a.role,
                a.account_status, a.blocked_until, a.created_at,
                c.verification_level, w.wallet_id
         FROM account a
         JOIN app_user u ON u.user_id = a.user_id
         LEFT JOIN customer c ON c.account_id = a.account_id
         LEFT JOIN wallet w ON w.account_id = a.account_id
         ${where}
         ORDER BY a.created_at DESC, a.account_id DESC
         LIMIT $${params.length}`,
        params
    );
    return result.rows;
}

module.exports = {
    listAccountsForAdmin,
    createUser,
    createAccount,
    createCustomerProfile,
    findAccountByPhone,
    findAccountById,
    updateVerification,
    setAccountStatus,
    setVerificationLevel,
    setBlockedUntil
};
