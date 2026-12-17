// Settlement submission event contract (added with the reconciliation
// worker; see docs/architecture/contracts.md §3 and ADR-003). No settlement
// event existed before: POST /reconciliation/settlements remains the
// synchronous manual trigger, while asynchronous producers (nightly job,
// biller gateway) publish this envelope and the reconciliation worker
// consumes it into the same submitSettlement service path. Envelope shape
// mirrors the notifications events: { name, payload }.

// RabbitMQ routing/exchange names (contract).
const SettlementSubmitted = "SettlementSubmitted";
const EXCHANGE_NAME = "paylink.events";
const QUEUE_NAME = "reconciliation.settlements";
const ROUTING_KEY = SettlementSubmitted;

module.exports = { SettlementSubmitted, EXCHANGE_NAME, QUEUE_NAME, ROUTING_KEY };
