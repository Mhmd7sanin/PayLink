const { createAquacoMockApp, MODES } = require("./app");
const { aquaco: aquacoConfig } = require("../../src/config");

// Standalone AquaCo Mock entrypoint. Docker Compose runs this file via a
// command override on the shared app image (service `aquaco-mock`).
function optionsFromConfig() {
    const options = {};
    if (MODES.includes(aquacoConfig.mockMode)) {
        options.mode = aquacoConfig.mockMode;
    }
    // Preserve the app factory's delay-mode default (12000ms) when no delay
    // was explicitly configured; otherwise use the central config value.
    if (options.mode !== "delay" || process.env.AQUACO_MOCK_DELAY_MS !== undefined) {
        options.delayMs = aquacoConfig.mockDelayMs;
    }
    return options;
}

function startAquacoMockServer() {
    const port = aquacoConfig.mockPort;
    const app = createAquacoMockApp(optionsFromConfig());
    const server = app.listen(port, "0.0.0.0", () => {
        console.log(`AquaCo Mock listening on 0.0.0.0:${port} (POST /soap, GET /health)`);
    });
    return server;
}

if (require.main === module) {
    const server = startAquacoMockServer();

    const shutdown = () => {
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(1), 5000).unref();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
}

module.exports = { startAquacoMockServer };
