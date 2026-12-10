const { createApp } = require("./app");
const config = require("./config");
const { runMigrations } = require("./db/migrate");

// Apply database migrations first, then start listening.
// This makes a fresh `docker compose up` create the schema and seed data.
async function start() {
    await runMigrations();

    const app = createApp();

    app.listen(config.port, "0.0.0.0", () => {
        console.log(`PayLink API listening on port ${config.port}`);
    });
}

start().catch((error) => {
    console.error("Failed to start PayLink API:", error);
    process.exit(1);
});
