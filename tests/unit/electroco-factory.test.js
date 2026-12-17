const test = require("node:test");
const assert = require("node:assert/strict");

const {
    BillerTimeoutError,
    BillerProtocolError
} = require("../../src/modules/integrations/electroco/errors");
const { formatEGP } = require("../../src/domain/money");

const CONFIG_PATH = require.resolve("../../src/config");
const INDEX_PATH = require.resolve("../../src/modules/integrations/index");
const ENV_KEYS = ["ELECTROCO_BASE_URL", "ELECTROCO_TIMEOUT_MS", "ELECTROCO_API_KEY", "ELECTROCO_SIGNING_SECRET"];

// Drops the cached config/factory modules so the next require re-reads env.
function purgeModules() {
    delete require.cache[CONFIG_PATH];
    delete require.cache[INDEX_PATH];
}

// Loads config + factory fresh under the given ELECTROCO_* env values
// (keys absent from env are deleted), then restores the process env.
function loadModules(env = {}) {
    const saved = {};
    for (const key of ENV_KEYS) {
        saved[key] = process.env[key];
    }
    for (const key of ENV_KEYS) {
        if (Object.prototype.hasOwnProperty.call(env, key)) {
            process.env[key] = env[key];
        } else {
            delete process.env[key];
        }
    }
    purgeModules();
    try {
        return { config: require(CONFIG_PATH), factory: require(INDEX_PATH) };
    } finally {
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
        purgeModules();
    }
}

// Builds a fake fetchImpl that records calls and delegates to responder.
function fakeFetch(responder) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        return responder(url, options);
    };
    return { fetchImpl, calls };
}

// Builds a fetchImpl that resolves after ms unless the request signal
// aborts first, so adapter timeouts are observable without real waits.
function delayedFetch(ms, body) {
    const calls = [];
    const fetchImpl = (url, options) => {
        calls.push({ url, options });
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(jsonResponse(200, body)), ms);
            const signal = options && options.signal;
            if (signal) {
                signal.addEventListener(
                    "abort",
                    () => {
                        clearTimeout(timer);
                        reject(signal.reason);
                    },
                    { once: true }
                );
            }
        });
    };
    return { fetchImpl, calls };
}

// Builds a minimal fetch Response-like object with a JSON body.
function jsonResponse(status, body) {
    return { status, json: async () => body };
}

test("default ElectroCo configuration is used when env vars are absent", () => {
    const { config } = loadModules({});
    assert.deepEqual(config.integrations.electroco, {
        baseUrl: "http://localhost:9101",
        apiKey: "paylink-dev",
        signingSecret: "electroco-dev-secret",
        timeoutMs: 10000
    });
});

test("custom ELECTROCO_* env vars are parsed into the config", () => {
    const { config } = loadModules({
        ELECTROCO_BASE_URL: "http://configured.test:9999",
        ELECTROCO_TIMEOUT_MS: "2500"
    });
    assert.deepEqual(config.integrations.electroco, {
        baseUrl: "http://configured.test:9999",
        apiKey: "paylink-dev",
        signingSecret: "electroco-dev-secret",
        timeoutMs: 2500
    });
});

test("invalid ELECTROCO_TIMEOUT_MS values are rejected at config load", () => {
    for (const value of ["0", "-5", "abc", "1.5"]) {
        assert.throws(
            () => loadModules({ ELECTROCO_TIMEOUT_MS: value }),
            /ELECTROCO_TIMEOUT_MS must be a positive integer/
        );
    }
});

test('getAdapter("ELECTROCO") returns a working adapter with the shared interface', async () => {
    const { factory } = loadModules({});
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "123456789", amountPiasters: 35000 })
    );
    const adapter = factory.getAdapter("ELECTROCO", { fetchImpl });

    assert.equal(typeof adapter.inquire, "function");
    assert.equal(typeof adapter.pay, "function");
    assert.equal(typeof adapter.queryStatus, "function");

    const result = await adapter.inquire({ meter_number: "123456789" });
    assert.equal(formatEGP(result.billAmountEGP), "350.00");
    assert.equal(calls.length, 1);
});

test("the configured base URL reaches the ElectroCo adapter", async () => {
    const { factory } = loadModules({ ELECTROCO_BASE_URL: "http://configured.test:9999" });
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "123456789", amountPiasters: 35000 })
    );
    const adapter = factory.getAdapter("ELECTROCO", { fetchImpl });

    await adapter.inquire({ meter_number: "123456789" });

    assert.equal(calls[0].url, "http://configured.test:9999/v2/bills/123456789");
});

test("the configured timeout reaches the ElectroCo adapter", async () => {
    const { factory } = loadModules({ ELECTROCO_TIMEOUT_MS: "10" });
    const { fetchImpl } = delayedFetch(80, { meterId: "123456789", amountPiasters: 35000 });
    const adapter = factory.getAdapter("ELECTROCO", { fetchImpl });

    await assert.rejects(adapter.inquire({ meter_number: "123456789" }), BillerTimeoutError);
});

test("constructor overrides are respected over the configured values", async () => {
    const { factory } = loadModules({});
    const { fetchImpl, calls } = delayedFetch(80, {
        meterId: "123456789",
        amountPiasters: 35000
    });
    const adapter = factory.getAdapter("ELECTROCO", {
        baseUrl: "http://override.test",
        timeoutMs: 5000,
        fetchImpl
    });

    const result = await adapter.inquire({ meter_number: "123456789" });

    assert.equal(formatEGP(result.billAmountEGP), "350.00");
    assert.equal(calls[0].url, "http://override.test/v2/bills/123456789");
});

test("an injected fetchImpl reaches the adapter while config defaults apply", async () => {
    const { factory } = loadModules({});
    const { fetchImpl, calls } = fakeFetch(async () =>
        jsonResponse(200, { meterId: "123456789", amountPiasters: 35000 })
    );
    const adapter = factory.getAdapter("ELECTROCO", { fetchImpl });

    await adapter.inquire({ meter_number: "123456789" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://localhost:9101/v2/bills/123456789");
});

test("unsupported biller codes are rejected with a clear error", () => {
    const { factory } = loadModules({});
    // AQUACO/TOPUPNET are registered by the payments integration work;
    // only genuinely unknown codes (and wrong case) are rejected now.
    assert.throws(() => factory.getAdapter("NOPECO"), /No adapter registered for biller code: NOPECO/);
    assert.throws(() => factory.getAdapter("electroco"), /No adapter registered for biller code: electroco/);
    assert.throws(() => factory.getAdapter(""), /No adapter registered for biller code/);
});

test("Object.prototype property names are not mistaken for registrations", () => {
    const { factory } = loadModules({});
    for (const code of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
        assert.throws(
            () => factory.getAdapter(code),
            new RegExp(`No adapter registered for biller code: ${code}`)
        );
    }
});

test("a shorter timeoutMs override takes precedence over the configured timeout", async () => {
    const { factory } = loadModules({ ELECTROCO_TIMEOUT_MS: "10000" });
    const { fetchImpl } = delayedFetch(80, { meterId: "123456789", amountPiasters: 35000 });
    const adapter = factory.getAdapter("ELECTROCO", { fetchImpl, timeoutMs: 10 });

    await assert.rejects(adapter.inquire({ meter_number: "123456789" }), BillerTimeoutError);
});

test("biller error classes are exposed through the factory boundary", async () => {
    const { factory } = loadModules({});
    assert.equal(factory.BillerTimeoutError, BillerTimeoutError);
    assert.equal(factory.BillerProtocolError, BillerProtocolError);

    const { fetchImpl } = fakeFetch(async () => {
        throw new TypeError("fetch failed");
    });
    const adapter = factory.getAdapter("ELECTROCO", { fetchImpl });

    await assert.rejects(
        adapter.pay({
            paymentReference: "PAY-20261215-000001",
            amountEGP: "350.00",
            input: { meter_number: "123456789" }
        }),
        factory.BillerTimeoutError
    );
});
