const test = require("node:test");
const assert = require("node:assert/strict");

const { hashPassword, verifyPassword } = require("../../src/modules/accounts/auth/password");
const { signToken, verifyToken } = require("../../src/modules/accounts/auth/token");

test("password hashing accepts the right password and rejects wrong ones", async () => {
    const stored = await hashPassword("correct horse battery staple");

    assert.match(stored, /^scrypt:/);
    assert.notEqual(stored, "correct horse battery staple");
    assert.equal(await verifyPassword("correct horse battery staple", stored), true);
    assert.equal(await verifyPassword("wrong password", stored), false);
    assert.equal(await verifyPassword("anything", "not-a-real-hash"), false);
    assert.equal(await verifyPassword("anything", null), false);
});

test("password hashes are salted (same password hashes differently)", async () => {
    const first = await hashPassword("same-password-123");
    const second = await hashPassword("same-password-123");

    assert.notEqual(first, second);
});

test("tokens round-trip account id and role", () => {
    const token = signToken({ accountId: "account-123", role: "CUSTOMER" });
    const payload = verifyToken(token);

    assert.equal(payload.sub, "account-123");
    assert.equal(payload.role, "CUSTOMER");
});

test("tampered and expired tokens are rejected", () => {
    const token = signToken({ accountId: "account-123", role: "CUSTOMER" });
    const tampered = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;

    assert.throws(() => verifyToken(tampered), (error) => error.code === "INVALID_TOKEN");
    assert.throws(() => verifyToken("not-a-token"), (error) => error.code === "INVALID_TOKEN");

    const expired = signToken({ accountId: "account-123", role: "CUSTOMER" }, { expiresInSeconds: -10 });
    assert.throws(() => verifyToken(expired), (error) => error.code === "TOKEN_EXPIRED");
});
