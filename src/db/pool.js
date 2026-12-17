const { Pool } = require("pg");
const config = require("../config");

// One shared connection pool for the whole application.
// The pg driver creates real connections lazily when queries run.
const pool = new Pool({
    host: config.db.host,
    port: config.db.port,
    database: config.db.database,
    user: config.db.user,
    password: config.db.password,
    connectionTimeoutMillis: config.db.connectionTimeoutMillis
});

pool.on("error", (error) => {
    console.error("Unexpected database pool error:", error);
});

module.exports = pool;
