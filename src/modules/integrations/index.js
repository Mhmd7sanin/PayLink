const config = require("../../config");
const { createElectroCoAdapter } = require("./electroco/electroco.adapter");
const { BillerTimeoutError, BillerProtocolError } = require("./electroco/errors");
const { createAquacoAdapter } = require("./aquaco/adapter");
const { createTopUpNetAdapter, TopUpNetAdapterError } = require("./topupnet/adapter");

// Integration factory (Adapter + Factory patterns): maps a biller code
// to a builder that creates that biller's adapter from the central
// config, with optional constructor overrides (used by tests). This is
// the only place biller codes are registered — AquaCo and TopUpNet add
// their entries here when their adapters land; no placeholders until then.

// A Map (not a plain object) so biller codes like "constructor" or
// "toString" can never resolve to inherited Object.prototype members.
const adapterFactories = new Map([
    [
        "ELECTROCO",
        (overrides = {}) =>
            createElectroCoAdapter({
                baseUrl: config.integrations.electroco.baseUrl,
                apiKey: config.integrations.electroco.apiKey,
                signingSecret: config.integrations.electroco.signingSecret,
                timeoutMs: config.integrations.electroco.timeoutMs,
                ...overrides
            })
    ],
    [
        "AQUACO",
        (overrides = {}) =>
            createAquacoAdapter({
                baseUrl: config.aquaco.baseUrl,
                timeoutMs: config.aquaco.timeoutMs,
                ...overrides
            })
    ],
    [
        "TOPUPNET",
        (overrides = {}) =>
            createTopUpNetAdapter({
                baseUrl: config.topupnet.baseUrl,
                timeoutMs: config.topupnet.timeoutMs,
                ...overrides
            })
    ]
]);

// Returns the adapter for a biller code (e.g. "ELECTROCO"), applying any
// constructor overrides over the configured defaults. Unknown codes throw.
function getAdapter(billerCode, overrides) {
    const createAdapter = adapterFactories.get(billerCode);
    if (!createAdapter) {
        throw new Error(`No adapter registered for biller code: ${billerCode}`);
    }
    return createAdapter(overrides);
}

module.exports = {
    getAdapter,
    // Biller error classes, re-exported so Payments can branch on them
    // (timeout => UNKNOWN/hold, protocol => contract bug) without
    // importing ElectroCo-internal files.
    BillerTimeoutError,
    BillerProtocolError,
    TopUpNetAdapterError
};
