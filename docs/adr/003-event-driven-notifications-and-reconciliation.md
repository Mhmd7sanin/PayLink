# ADR-003: Evolve Notifications and Reconciliation through RabbitMQ events

- **Status:** Accepted (2026-12-10) — infrastructure in place; workers land with their modules

## Context

The brief requires evolving at least Notifications and Reconciliation
from in-process calls to a broker/event-driven style, running in
Docker Compose. Notifications must never break a completed payment
(hard case #5: SMS provider down → payment still completes, message
retried 3×, then marked undelivered).

## Options considered

| Option | Pros | Cons |
|---|---|---|
| Direct service calls everywhere | Simplest | SMS outage couples into payment latency/failure; no retry queue |
| Polling a notifications table | No new infrastructure; SQL-explainable | Polling delays, duplication handling is hand-made, weaker “event-driven” evidence |
| **RabbitMQ + worker processes** | Real broker in Compose; messages survive restarts; ack/nack retry semantics; clear demo | One more concept for the team to learn; publish-after-commit failure must be handled honestly |
| Kafka | Industry-standard streaming | Operationally far too heavy for this scope |

## Decision

- The core publishes domain events (`PaymentCompleted`, `PaymentFailed`,
  `PaymentUnknown`) **after** the database transaction commits.
- A separate **notifications worker** (`services/notifications-worker/`)
  consumes them, sends SMS/push/email, records each attempt in
  `notification_attempt`, retries up to 3 times, then marks the
  notification `UNDELIVERED`. The payment is already final — notification
  failure can never roll it back.
- **Reconciliation** runs as its own worker path consuming settlement
  submissions, producing `reconciliation_report` + discrepancies for
  support review (never auto-rewriting payment states).
- RabbitMQ (`rabbitmq:3-management-alpine`) runs in Compose with a
  healthcheck; the app depends on it being healthy.
- Known limitation, accepted for scope: if publishing crashes between
  DB commit and broker send, the event is lost. Mitigation path if time
  allows: a transactional outbox table + relay. This is documented here
  rather than hidden.

## Consequences

- **Availability:** broker/worker outages delay messages, not payments.
- **Performance:** payment path does no SMS I/O; throughput is bounded by Postgres transaction discipline (ADR-002).
- **Modifiability:** a new notification channel = new handler in the worker consuming the same events — the exact shape of a likely live-change task.
- The team must be able to explain ack/nack and retry counting in the discussion; the worker keeps that logic in one small, tested function.
