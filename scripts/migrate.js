// Manual migration runner: npm run db:migrate
// The server also runs migrations automatically on startup.
const pool = require("../src/db/pool");
const { runMigrations } = require("../src/db/migrate");

(async () => {
    try {
        await runMigrations();
        console.log("Database migrations completed.");
    } catch (error) {
        console.error("Database migration failed:", error);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
