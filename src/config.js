// Central configuration, read from environment variables.
// Defaults are for running the app directly on a laptop.
// Docker Compose overrides these (e.g. DB_HOST=db, RABBITMQ_HOST=rabbitmq).

// AQUACO_MOCK_DELAY_MS=0 is a valid value, so presence is checked explicitly
// instead of relying on `Number(...) || default` (which would discard 0).
const aquacoMockDelayMs =
    process.env.AQUACO_MOCK_DELAY_MS !== undefined &&
    Number.isFinite(Number(process.env.AQUACO_MOCK_DELAY_MS)) &&
    Number(process.env.AQUACO_MOCK_DELAY_MS) >= 0
        ? Number(process.env.AQUACO_MOCK_DELAY_MS)
        : 2500;

const config = {
    port: Number(process.env.PORT) || 3000,

    db: {
        host: process.env.DB_HOST || "localhost",
        port: Number(process.env.DB_PORT) || 5432,
        database: process.env.DB_NAME || "paylink",
        user: process.env.DB_USER || "paylink",
        password: process.env.DB_PASSWORD || ""
    },

    rabbitmq: {
        host: process.env.RABBITMQ_HOST || "localhost",
        port: Number(process.env.RABBITMQ_PORT) || 5672,
        user: process.env.RABBITMQ_USER || "paylink",
        password: process.env.RABBITMQ_PASSWORD || ""
    },

    // Token signing for the accounts module. The fallback is for local
    // development only; always set AUTH_SECRET in any real deployment.
    authSecret: process.env.AUTH_SECRET || "paylink-dev-secret-change-me",
    tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS) || 604800,

    // AquaCo SOAP/XML biller (adapter) and its mock server. Inside Docker
    // Compose the app uses AQUACO_BASE_URL=http://aquaco-mock:3102 (set in
    // compose.yaml); on the laptop the default targets the mock on localhost.
    aquaco: {
        baseUrl: process.env.AQUACO_BASE_URL || "http://localhost:3102",
        timeoutMs: Number(process.env.AQUACO_TIMEOUT_MS) || 10000,
        mockPort: Number(process.env.AQUACO_MOCK_PORT) || 3102,
        mockHostPort: Number(process.env.AQUACO_MOCK_HOST_PORT) || 3102,
        mockMode: process.env.AQUACO_MOCK_MODE || "normal",
        mockDelayMs: aquacoMockDelayMs
    }
};

module.exports = config;
