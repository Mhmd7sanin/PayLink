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

    // Biller integrations (src/modules/integrations). Base URL defaults to
    // the ElectroCo mock on the laptop; Docker Compose overrides it with
    // the mock service name.
    integrations: {
        electroco: {
            baseUrl: process.env.ELECTROCO_BASE_URL || "http://localhost:9101",
            timeoutMs: electrocoTimeoutMs
        }
    }
};

module.exports = config;
