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

// Registers a user (profile + wallet when applicable) and returns account + token.
async function registerUser({ fullName, phone, password, role = "CUSTOMER" } = {}) {
    const cleanName = requireString(fullName, "Full name");
    const cleanPhone = requireString(phone, "Phone");

    if (typeof password !== "string" || password.length < 8) {
        throw new HttpError(400, "VALIDATION_ERROR", "Password must be at least 8 characters");
    }

    if (!ROLES.includes(role)) {
        throw new HttpError(400, "VALIDATION_ERROR", `Invalid role: ${String(role)}`);
    }

    const passwordHash = await hashPassword(password);

    let accountRow;
    try {
        accountRow = await withTransaction(async (client) => {
            const userId = await usersRepository.createUser(client, {
                fullName: cleanName,
                phone: cleanPhone,
                passwordHash
            });
            const accountId = await usersRepository.createAccount(client, { userId, role });

            if (role === "CUSTOMER") {
                await usersRepository.createCustomerProfile(client, accountId);
            }
            if (role === "CUSTOMER" || role === "AGENT") {
                await walletsRepository.createWallet(client, accountId);
            }

            await writeAudit(client, {
                actorAccountId: accountId,
                action: "ACCOUNT_REGISTERED",
                targetType: "Account",
                targetId: accountId,
                reason: `Registered with role ${role}`
            });

            return usersRepository.findAccountById(accountId, client);
        });
    } catch (error) {
        if (error && error.code === "23505") {
            throw new HttpError(409, "PHONE_ALREADY_REGISTERED", "An account with this phone number already exists");
        }
        throw error;
    }

    const account = toAccountDto(accountRow);
    return { accessToken: signToken(account), tokenType: "Bearer", account };
}

// Authenticates by phone + password and returns account + token.
async function login({ phone, password } = {}) {
    const row = typeof phone === "string" ? await usersRepository.findAccountByPhone(phone.trim()) : null;

    if (!row || !(await verifyPassword(typeof password === "string" ? password : "", row.password_hash))) {
        throw new HttpError(401, "INVALID_CREDENTIALS", "Phone or password is incorrect");
    }

    const account = toAccountDto(row);
    return { accessToken: signToken(account), tokenType: "Bearer", account };
}

module.exports = { registerUser, login };
