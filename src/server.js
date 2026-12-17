const { createApp } = require("./app");
const config = require("./config");
const { runMigrations } = require("./db/migrate");
const pool = require("./db/pool");
const { seedDemoData } = require("../scripts/seed-demo");
const { createUnknownRetryScheduler, retryUnknownPayments } = require("./modules/payments");

// Applies migrations, seeds demo data (unless SEED_DEMO=false), starts the
// UNKNOWN-payment retry sweep, then listens — so a fresh `docker compose up`
// is immediately explorable and timed-out payments keep being re-queried.
async function start() {
    await runMigrations();

    if (process.env.SEED_DEMO !== "false") {
        await seedDemoData(pool);
    }

    // Re-queries UNKNOWN payments at 1/5/15 minutes (interval configurable;
    // 0 disables it). Unref'd timer: it never blocks shutdown.
    const unknownRetries = createUnknownRetryScheduler({
        intervalMs: config.payments.unknownRetryIntervalMs,
        runAll: () => retryUnknownPayments()
    });
    unknownRetries.start();

    const app = createApp();

    app.listen(config.port, "0.0.0.0", () => {
        console.log(`PayLink API listening on port ${config.port}`);
    });
}

start().catch((error) => {
    console.error("Failed to start PayLink API:", error);
    process.exit(1);
});
