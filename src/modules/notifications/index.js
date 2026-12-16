const events = require("./events");
const templates = require("./templates");
const { createSystemStatusService } = require("./system-status.service");

// Public notifications surface (core side): shared event constants, pure
// message templates, and the system-status factory. Publishing
// (publisher.js) is owned by Payments and sending lives in
// services/notifications-worker/ (ADR-003).
module.exports = { ...events, ...templates, createSystemStatusService };
