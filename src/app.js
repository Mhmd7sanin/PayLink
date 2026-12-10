const express = require("express");

// Builds the Express application without starting a server,
// so tests can import and exercise it directly.
function createApp() {
    const app = express();

    app.use(express.json());

    app.get("/health", (req, res) => {
        res.json({
            status: "ok",
            service: "PayLink API"
        });
    });

    app.get("/", (req, res) => {
        res.json({
            message: "PayLink application is running"
        });
    });

    app.use((req, res) => {
        res.status(404).json({
            error: "Not found"
        });
    });

    return app;
}

module.exports = { createApp };
