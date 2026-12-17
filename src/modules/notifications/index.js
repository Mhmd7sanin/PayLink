const events = require("./events");
const templates = require("./templates");
const { createSystemStatusService } = require("./system-status.service");
const { createNotificationsRouter } = require("./routes");
const { listNotifications } = require("./notifications.service");

// Public notifications surface (core side): shared event constants, pure
// message templates, the system-status factory, and its router. Publishing
// (publisher.js) is owned by Payments and sending lives in
// services/notifications-worker/ (ADR-003).
module.exports = { ...events, ...templates, createSystemStatusService, createNotificationsRouter, listNotifications };
