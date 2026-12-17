// Manual demo-seed runner: npm run db:seed
// The server also seeds automatically on startup when SEED_DEMO=true (default in Docker).
const pool = require("../src/db/pool");
const { seedDemoData } = require("./seed-demo");

// Runs the demo seed against the configured database and closes the pool.
(async () => {
    try {
        await seedDemoData(pool);
    } catch (error) {
        console.error("Demo seed failed:", error);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
