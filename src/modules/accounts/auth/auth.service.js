const usersRepository = require("../users/users.repository");
const walletsRepository = require("../wallets/wallets.repository");
const { withTransaction } = require("../transaction");
const { writeAudit } = require("../audit");
const { toAccountDto } = require("../dto");
const { HttpError } = require("../errors");
const { hashPassword, verifyPassword } = require("./password");
const { signToken } = require("./token");
const { ROLES } = require("../users/users.service");

// Trims and requires a non-empty string field, or throws a 400 validation error.
function requireString(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, "VALIDATION_ERROR", `${fieldName} is required`);
    }
    return value.trim();
}

const VERIFICATION_LEVELS = Object.freeze(["BASIC", "VERIFIED"]);

// Creates user + account (+ customer profile / wallet when applicable) in one
// transaction and returns the account row. actorAccountId is the staff member
// creating it, or null for self-registration (the audit says which).
async function createAccountRecord({
    fullName,
    phone,
    password,
    role = "CUSTOMER",
    verificationLevel = "BASIC",
    actorAccountId = null
} = {}) {
    const cleanName = requireString(fullName, "Full name");
    const cleanPhone = requireString(phone, "Phone");

    if (typeof password !== "string" || password.length < 8) {
        throw new HttpError(400, "VALIDATION_ERROR", "Password must be at least 8 characters");
    }

    if (!ROLES.includes(role)) {
        throw new HttpError(400, "VALIDATION_ERROR", `Invalid role: ${String(role)}`);
    }

    if (!VERIFICATION_LEVELS.includes(verificationLevel)) {
        throw new HttpError(
            400,
            "VALIDATION_ERROR",
            `Invalid verification level: ${String(verificationLevel)} (${VERIFICATION_LEVELS.join(", ")})`
        );
    }

    const passwordHash = await hashPassword(password);

    try {
        return await withTransaction(async (client) => {
            const userId = await usersRepository.createUser(client, {
                fullName: cleanName,
                phone: cleanPhone,
                passwordHash
            });
            const accountId = await usersRepository.createAccount(client, { userId, role });

            if (role === "CUSTOMER") {
                await usersRepository.createCustomerProfile(client, accountId, verificationLevel);
            }
            if (role === "CUSTOMER" || role === "AGENT") {
                await walletsRepository.createWallet(client, accountId);
            }

            await writeAudit(client, {
                actorAccountId: actorAccountId || accountId,
                action: actorAccountId ? "ACCOUNT_CREATED_BY_STAFF" : "ACCOUNT_REGISTERED",
                targetType: "Account",
                targetId: accountId,
                reason: actorAccountId
                    ? `Created by staff with role ${role}${role === "CUSTOMER" ? ` (${verificationLevel})` : ""}`
                    : `Registered with role ${role}`
            });

            return usersRepository.findAccountById(accountId, client);
        });
    } catch (error) {
        if (error && error.code === "23505") {
            throw new HttpError(409, "PHONE_ALREADY_REGISTERED", "An account with this phone number already exists");
        }
        throw error;
    }
}

// Registers a user (profile + wallet when applicable) and returns account + token.
async function registerUser({ fullName, phone, password, role = "CUSTOMER" } = {}) {
    const accountRow = await createAccountRecord({ fullName, phone, password, role });
    const account = toAccountDto(accountRow);
    return { accessToken: signToken(account), tokenType: "Bearer", account };
}

// What each staff role may create: support onboards customers and agents,
// admin also onboards support. Nobody creates admin accounts this way.
const STAFF_CREATABLE_ROLES = Object.freeze({
    SUPPORT_EMPLOYEE: Object.freeze(["CUSTOMER", "AGENT"]),
    ADMIN: Object.freeze(["CUSTOMER", "AGENT", "SUPPORT_EMPLOYEE"])
});

// Staff-created account (admin console): the actor's role decides which
// roles they may create, and the audit records who did it.
async function createAccountAsStaff(actor, data = {}) {
    const allowed = STAFF_CREATABLE_ROLES[actor?.role] || [];
    const role = data.role || "CUSTOMER";

    if (!allowed.includes(role)) {
        throw new HttpError(403, "FORBIDDEN", `A ${actor?.role} cannot create a ${role} account`);
    }

    const row = await createAccountRecord({
        fullName: data.fullName,
        phone: data.phone,
        password: data.password,
        role,
        verificationLevel: data.verificationLevel || "BASIC",
        actorAccountId: actor.accountId
    });
    return toAccountDto(row);
}

// Authenticates by phone + password and returns account + token. A blocked
// account is refused AFTER the credentials check (so a wrong password never
// reveals the account's state) with a code the UI turns into a support dialog.
async function login({ phone, password } = {}) {
    const row = typeof phone === "string" ? await usersRepository.findAccountByPhone(phone.trim()) : null;

    if (!row || !(await verifyPassword(typeof password === "string" ? password : "", row.password_hash))) {
        throw new HttpError(401, "INVALID_CREDENTIALS", "Phone or password is incorrect");
    }

    if (row.account_status === "BLOCKED") {
        throw new HttpError(
            403,
            "ACCOUNT_BLOCKED",
            "This account is blocked. Contact customer support to resolve it."
        );
    }

    const account = toAccountDto(row);
    return { accessToken: signToken(account), tokenType: "Bearer", account };
}

module.exports = { registerUser, login, createAccountAsStaff, STAFF_CREATABLE_ROLES };
