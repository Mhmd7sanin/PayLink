const express = require("express");

const { requireAuth } = require("../accounts");
const { createSystemStatusService } = require("./system-status.service");

// Wraps an async handler so rejected promises reach the error middleware.
function route(handler) {
    return async (req, res, next) => {
        try {
            await handler(req, res);
        } catch (error) {
            next(error);
        }
    };
}

// Builds the notifications router. An injected getSystemStatus takes
// precedence; otherwise the service is built from systemStatusDependencies
// (creating it performs no I/O — checks run only inside the handler,
// after authentication).
function createNotificationsRouter({ getSystemStatus, systemStatusDependencies } = {}) {
    const router = express.Router();
    const resolveGetSystemStatus =
        getSystemStatus ?? createSystemStatusService(systemStatusDependencies || {}).getSystemStatus;

    // GET /admin/system/status — aggregated DB/RabbitMQ health for the
    // Admin Console. SUPPORT_EMPLOYEE/ADMIN only; a DEGRADED dependency
    // result is still HTTP 200 (see the service contract).
    router.get(
        "/admin/system/status",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            void req;
            res.status(200).json(await resolveGetSystemStatus());
        })
    );

    // GET /admin/notifications — notifications with delivery attempts
    // for the Admin Console trace view (SUPPORT/ADMIN only).
    router.get(
        "/admin/notifications",
        requireAuth("SUPPORT_EMPLOYEE", "ADMIN"),
        route(async (req, res) => {
            const { listNotifications } = require("./notifications.service");
            res.json(await listNotifications(req.query));
        })
    );

    return router;
}

module.exports = { createNotificationsRouter };
