const crypto = require("node:crypto");
const config = require("../../../config");
const { HttpError } = require("../errors");

// Creates an HMAC-signed access token carrying the account id and role.
function signToken(account, { expiresInSeconds = config.tokenTtlSeconds, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
        JSON.stringify({
            sub: account.accountId || account.account_id,
            role: account.role,
            iat: nowSeconds,
            exp: nowSeconds + expiresInSeconds
        })
    ).toString("base64url");

    const signature = crypto
        .createHmac("sha256", config.authSecret)
        .update(`${header}.${payload}`)
        .digest("base64url");

    return `${header}.${payload}.${signature}`;
}

// Verifies a token's signature and expiry, returning its decoded payload.
function verifyToken(token) {
    const parts = typeof token === "string" ? token.split(".") : [];

    if (parts.length !== 3) {
        throw new HttpError(401, "INVALID_TOKEN", "Invalid authentication token");
    }

    const [header, payload, signature] = parts;
    const expected = crypto.createHmac("sha256", config.authSecret).update(`${header}.${payload}`).digest();

    let provided;
    try {
        provided = Buffer.from(signature, "base64url");
    } catch {
        throw new HttpError(401, "INVALID_TOKEN", "Invalid authentication token");
    }

    if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
        throw new HttpError(401, "INVALID_TOKEN", "Invalid authentication token");
    }

    let decoded;
    try {
        decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
        throw new HttpError(401, "INVALID_TOKEN", "Invalid authentication token");
    }

    if (decoded.exp && Math.floor(Date.now() / 1000) > decoded.exp) {
        throw new HttpError(401, "TOKEN_EXPIRED", "Authentication token has expired");
    }

    return decoded;
}

module.exports = { signToken, verifyToken };
