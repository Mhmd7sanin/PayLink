// Central configuration, read from environment variables.
// Defaults are for running the app directly on a laptop.
// Docker Compose overrides these (e.g. DB_HOST=db, RABBITMQ_HOST=rabbitmq).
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
    tokenTtlSeconds: Number(process.env.TOKEN_TTL_SECONDS) || 604800
};

module.exports = config;
