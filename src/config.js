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
    }
};

module.exports = config;
