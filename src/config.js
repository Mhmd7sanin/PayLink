
const Decimal = require("decimal.js");

// Central configuration, read from environment variables.
// Defaults are for running the app directly on a laptop.
// Docker Compose overrides these (e.g. DB_HOST=db, RABBITMQ_HOST=rabbitmq).

// ElectroCo biller timeout: must be a positive integer number of
// milliseconds (the brief's biller timeout); anything else fails fast.
const electrocoTimeoutMs =
    process.env.ELECTROCO_TIMEOUT_MS === undefined
        ? 10000
        : Number(process.env.ELECTROCO_TIMEOUT_MS);

if (!Number.isInteger(electrocoTimeoutMs) || electrocoTimeoutMs <= 0) {
    throw new Error(
        `ELECTROCO_TIMEOUT_MS must be a positive integer, got: ${process.env.ELECTROCO_TIMEOUT_MS}`
    );
}

// Positive-integer millisecond timeouts from the environment, following the
// ElectroCo convention above: anything else fails fast at startup.
// SYSTEM_STATUS_TIMEOUT_MS bounds each system-status dependency check;
// DB_POOL_CONNECTION_TIMEOUT_MS bounds shared-pool connection checkout and
// establishment for every database operation (see src/db/pool.js).
function positiveIntFromEnv(name, fallback) {
    const raw = process.env[name];
    const value = raw === undefined ? fallback : Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive integer, got: ${raw}`);
    }
    return value;
}

const systemStatusTimeoutMs = positiveIntFromEnv("SYSTEM_STATUS_TIMEOUT_MS", 3000);
const dbPoolConnectionTimeoutMs = positiveIntFromEnv("DB_POOL_CONNECTION_TIMEOUT_MS", 5000);

// UNKNOWN-payment re-query interval: a non-negative integer, 0 disables it.
const unknownRetryIntervalMs =
    process.env.UNKNOWN_RETRY_INTERVAL_MS === undefined
        ? 60000
        : Number(process.env.UNKNOWN_RETRY_INTERVAL_MS);
if (!Number.isInteger(unknownRetryIntervalMs) || unknownRetryIntervalMs < 0) {
    throw new Error(
        `UNKNOWN_RETRY_INTERVAL_MS must be a non-negative integer, got: ${process.env.UNKNOWN_RETRY_INTERVAL_MS}`
    );
}

// AQUACO_MOCK_DELAY_MS=0 is a valid value, so presence is checked explicitly
// instead of relying on Number(...) || default (which would discard 0).
const aquacoMockDelayMs =
    process.env.AQUACO_MOCK_DELAY_MS !== undefined &&
    Number.isFinite(Number(process.env.AQUACO_MOCK_DELAY_MS)) &&
    Number(process.env.AQUACO_MOCK_DELAY_MS) >= 0
        ? Number(process.env.AQUACO_MOCK_DELAY_MS)
        : 2500;

// Agent commission rate (fees module): percentage points, 0 to 100 with at
// most 4 decimal places (40 means 40%, stored later as 40.0000). Kept as a
// string so no float arithmetic touches it; validated with Decimal.js and
// fails fast at startup, like ELECTROCO_TIMEOUT_MS above.
const agentCommissionRate =
    process.env.AGENT_COMMISSION_RATE === undefined
        ? "40"
        : process.env.AGENT_COMMISSION_RATE.trim();

let agentCommissionRateDecimal;
try {
    agentCommissionRateDecimal = new Decimal(agentCommissionRate);
} catch {
    agentCommissionRateDecimal = null;
}

if (
    !agentCommissionRateDecimal ||
    !agentCommissionRateDecimal.isFinite() ||
    agentCommissionRateDecimal.isNegative() ||
    agentCommissionRateDecimal.greaterThan(100) ||
    agentCommissionRateDecimal.decimalPlaces() > 4
) {
    throw new Error(
        `AGENT_COMMISSION_RATE must be a decimal between 0 and 100 with at most 4 decimal places, got: ${process.env.AGENT_COMMISSION_RATE}`
    );
}

const config = {
    port: Number(process.env.PORT) || 3000,

    db: {
        host: process.env.DB_HOST || "localhost",
        port: Number(process.env.DB_PORT) || 5432,
        database: process.env.DB_NAME || "paylink",
        user: process.env.DB_USER || "paylink",
        password: process.env.DB_PASSWORD || "",
        connectionTimeoutMillis: dbPoolConnectionTimeoutMs
    },

    rabbitmq: {
        host: process.env.RABBITMQ_HOST || "localhost",
        port: Number(process.env.RABBITMQ_PORT) || 5672,
        user: process.env.RABBITMQ_USER || "paylink",
        password: process.env.RABBITMQ_PASSWORD || ""
    },

    // TopUpNet biller HTTP endpoint (mock server in Docker Compose).
    // Inside Compose this must be the service hostname, never localhost;
    // compose.yaml sets TOPUPNET_BASE_URL accordingly. The secret is the
    // shared callback secret (empty = fail closed in callback verify).
    topupnet: {
        baseUrl: process.env.TOPUPNET_BASE_URL || "http://localhost:4010",
        secret: process.env.TOPUPNET_SECRET || "",
        timeoutMs: Number(process.env.TOPUPNET_TIMEOUT_MS) || 10000
    },

    // Token signing for the accounts module. The fallback is for local
    // development only; always set AUTH_SECRET in any real deployment.
    authSecret: process.env.AUTH_SECRET || "paylink-dev-secret-change-me",
    tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS) || 604800,

    // Agent commission rate in percentage points (string, Decimal-validated
    // above). Read once at startup: changing it requires an app restart.
    agentCommissionRate,

    // ElectroCo v2 biller integration (signed requests; see
    // src/modules/integrations/electroco/signing.js). Dev defaults match
    // the mock's defaults — always set real values outside local dev.
    integrations: {
        electroco: {
            baseUrl: process.env.ELECTROCO_BASE_URL || "http://localhost:9101",
            apiKey: process.env.ELECTROCO_API_KEY || "paylink-dev",
            signingSecret: process.env.ELECTROCO_SIGNING_SECRET || "electroco-dev-secret",
            timeoutMs: electrocoTimeoutMs
        }
    },

    // AquaCo SOAP/XML biller and its mock server.
    aquaco: {
        baseUrl: process.env.AQUACO_BASE_URL || "http://localhost:3102",
        timeoutMs: Number(process.env.AQUACO_TIMEOUT_MS) || 10000,
        mockPort: Number(process.env.AQUACO_MOCK_PORT) || 3102,
        mockHostPort: Number(process.env.AQUACO_MOCK_HOST_PORT) || 3102,
        mockMode: process.env.AQUACO_MOCK_MODE || "normal",
        mockDelayMs: aquacoMockDelayMs
    },

    // System-status endpoint (GET /admin/system/status): per-dependency
    // timeout in milliseconds for the database/RabbitMQ health checks.
    systemStatus: {
        timeoutMs: systemStatusTimeoutMs
    },

    // Payments background sweep: how often to re-query UNKNOWN payments
    // (they are retried at 1/5/15 minutes by the payments service). 0
    // disables the in-process scheduler (tests or an external runner).
    payments: {
        unknownRetryIntervalMs
    }
};

module.exports = config;
