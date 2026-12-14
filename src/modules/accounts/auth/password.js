const crypto = require("node:crypto");
const { promisify } = require("node:util");

const scryptAsync = promisify(crypto.scrypt);

// Hashes a plain password with scrypt and a random salt (scrypt:salt:hash).
async function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString("hex");
    const derivedKey = await scryptAsync(password, salt, 64);
    return `scrypt:${salt}:${derivedKey.toString("hex")}`;
}

// Checks a plain password against a stored scrypt hash in constant time.
async function verifyPassword(password, storedHash) {
    if (typeof storedHash !== "string") {
        return false;
    }

    const [scheme, salt, hashHex] = storedHash.split(":");
    if (scheme !== "scrypt" || !salt || !hashHex) {
        return false;
    }

    const derivedKey = await scryptAsync(password, salt, 64);
    const expected = Buffer.from(hashHex, "hex");

    return derivedKey.length === expected.length && crypto.timingSafeEqual(derivedKey, expected);
}

module.exports = { hashPassword, verifyPassword };
