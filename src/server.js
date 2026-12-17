const { createApp } = require("./app");
const config = require("./config");
const { runMigrations } = require("./db/migrate");
const pool = require("./db/pool");
const { seedDemoData } = require("../scripts/seed-demo");

// Applies migrations, seeds demo data (unless SEED_DEMO=false), then starts
// listening — so a fresh `docker compose up` is immediately explorable.
async function start() {
    await runMigrations();

    if (process.env.SEED_DEMO !== "false") {
        await seedDemoData(pool);
    }

    const app = createApp();

    app.listen(config.port, "0.0.0.0", () => {
        console.log(`PayLink API listening on port ${config.port}`);
    });
}

start().catch((error) => {
    console.error("Failed to start PayLink API:", error);
    process.exit(1);
});
