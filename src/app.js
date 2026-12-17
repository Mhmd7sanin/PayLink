const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");
const swaggerUi = require("swagger-ui-express");

const openApiSpec = YAML.parse(
    fs.readFileSync(path.join(__dirname, "..", "docs", "openapi.yaml"), "utf8")
);

const { createAccountsRouter } = require("./modules/accounts");
const { createCatalogRouter } = require("./modules/catalog");
const { createFeesRouter } = require("./modules/fees");
const { createNotificationsRouter } = require("./modules/notifications");
const { createPaymentsRouter } = require("./modules/payments");
const { createReconciliationRouter } = require("./modules/reconciliation");
const publicDir = path.join(__dirname, "..", "public");

// Builds the Express application without starting a server,
// so tests can import and exercise it directly. Dependencies are
// optional: createApp() behaves exactly as before, while tests may
// inject systemStatusDependencies for the status endpoint. Building
// the app performs no database or RabbitMQ I/O.
function createApp({ systemStatusDependencies } = {}) {
    const app = express();

    app.use(express.json());

    app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));

    app.use(createAccountsRouter());
    app.use(createCatalogRouter());
    app.use(createFeesRouter());
    app.use(createPaymentsRouter());
    app.use(createNotificationsRouter({ systemStatusDependencies }));
    app.use(createReconciliationRouter());

    app.get("/health", (req, res) => {
        res.json({
            status: "ok",
            service: "PayLink API"
        });
    });

    // Frontend (vanilla pages in public/); serves index.html at /
    app.use(express.static(publicDir));

    app.use((req, res) => {
        res.status(404).json({
            error: { code: "NOT_FOUND", message: "Not found" }
        });
    });

    // Central error handler: { error: { code, message } } for API errors
    app.use((error, req, res, next) => {
        void next; // 4-argument signature marks this as the error handler
        if (error && error.statusCode && error.code) {
            return res.status(error.statusCode).json({
                error: { code: error.code, message: error.message }
            });
        }

        console.error("Unhandled error:", error);
        return res.status(500).json({
            error: { code: "INTERNAL_ERROR", message: "Internal server error" }
        });
    });

    return app;
}

module.exports = { createApp };