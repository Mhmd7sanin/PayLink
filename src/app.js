const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");
const swaggerUi = require("swagger-ui-express");

const openApiSpec = YAML.parse(
    fs.readFileSync(path.join(__dirname, "..", "docs", "openapi.yaml"), "utf8")
);

// Builds the Express application without starting a server,
// so tests can import and exercise it directly.
function createApp() {
    const app = express();

    app.use(express.json());

    app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));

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
