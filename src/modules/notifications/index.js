const events = require("./events");
const templates = require("./templates");

// Public notifications surface (core side): shared event constants and
// pure message templates only. Publishing (publisher.js) is owned by
// Payments (Hassan) and sending lives in services/notifications-worker/
// (ADR-003) — neither is implemented here.
module.exports = { ...events, ...templates };
