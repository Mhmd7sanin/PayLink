# AquaCo Mock Server

Simulated AquaCo SOAP 1.1-style XML-over-HTTP server for PayLink integration
tests. This is a **project-defined simulation** — the assignment provides no
real AquaCo WSDL/schema, so the element names, namespaces, and codes below are
our internal mock protocol. The mock is implemented independently of the real
adapter (no shared code); they communicate only through this SOAP API.

## Endpoint

```
POST /soap
Content-Type: text/xml; charset=utf-8
SOAPAction: urn:paylink:aquaco:v1/<OperationName>
GET  /health          -> { "status": "ok", "biller": "AQUACO" }
```

- SOAP envelope namespace: `http://schemas.xmlsoap.org/soap/envelope/`
- Application namespace: `urn:paylink:aquaco:v1`
- DOCTYPE/entity declarations are rejected; malformed requests and
  unsupported operations return a SOAP `Fault` with HTTP 400.
- Business outcomes return HTTP 200 with a normal SOAP response.

## Operations

| Operation | Request fields | Success response (`SUCCEEDED`) | Refusal (`REFUSED`) |
|---|---|---|---|
| `InquireBill` | `MeterNumber` | `BillAmountEGP`, `BillerReference` (`AQ-BILL-<meter>`) | `ReasonCode=METER_NOT_FOUND` |
| `PayBill` | `MeterNumber`, `PaymentReference`, `AmountEGP` | `BillerReference` (`AQ-<paymentReference>`) | `AMOUNT_EXCEEDS_BILL` / `AMOUNT_BELOW_BILL` / `METER_NOT_FOUND` / `PAYMENT_REFUSED` |
| `QueryPaymentStatus` | `PaymentReference`, optional `BillerReference` | as `PayBill` | as `PayBill`, or `PENDING` (see below) |

Every response carries `Outcome` (`SUCCEEDED` | `REFUSED` | `PENDING`),
`ReasonCode`, and `ReasonMessage` where relevant. Amounts are EGP decimal
strings with two decimal places, compared with exact `decimal.js` arithmetic.

## Business rules

- **Exact-amount only (clarified project rule):** AquaCo accepts only the
  exact outstanding bill amount. Greater → `REFUSED` (`AMOUNT_EXCEEDS_BILL`);
  lower → `REFUSED` (`AMOUNT_BELOW_BILL`, partial payments are not allowed).
  The written assignment explicitly specifies over-amount rejection;
  underpayment refusal is our documented clarification.
- **Duplicate `paymentReference`:** a duplicate with the **same payload**
  (same meter, Decimal-equal amount) returns the stored outcome replayed; no
  second payment is processed. A duplicate with a **different** meter or
  amount is rejected with an HTTP 409 SOAP Fault
  (`Conflicting paymentReference: …`) and the original payment is left
  unchanged. (PayLink-level idempotency remains Payments' responsibility;
  this guards the mock's own store consistency.)
- **Unknown / unconfirmed status:** `QueryPaymentStatus` returns `PENDING`,
  never a confirmed refusal. Terminal outcomes (`SUCCEEDED`/`REFUSED`) are
  stable once confirmed.
- **Pending mode:** payments start `PENDING`; after
  `pendingConfirmAfterQueries` still-pending status queries they confirm to
  the amount-derived outcome (or a `pendingOutcomes` override). This models
  PayLink `UNKNOWN` payments that later complete or fail, and (with
  `Infinity`) payments that remain pending until reconciliation.

## Meter fixtures (deterministic, in-memory)

| Meter number | Outstanding bill |
|---|---|
| `M-1001` | `350.00` EGP |
| `M-2002` | `125.75` EGP |
| `M-FLOAT` | `0.30` EGP (exact-decimal checks) |

Custom fixtures: pass `bills` to `createAquacoMockApp(options)` (merged over
the defaults).

## Configuration knobs

App-factory options (`createAquacoMockApp(options)`), also settable via env
for the standalone server:

| Option / env var | Values | Default |
|---|---|---|
| `mode` / `AQUACO_MOCK_MODE` | `normal`, `refuse`, `delay`, `malformed`, `http500`, `pending` | `normal` |
| `delayMs` / `AQUACO_MOCK_DELAY_MS` | non-negative milliseconds | `2500` (`12000` in `delay` mode) — normal latency is within AquaCo's documented 2–4s range |
| `pendingConfirmAfterQueries` | number or `Infinity` | `1` |
| `pendingOutcomes` | `{ PAY-...: "SUCCEEDED" \| "REFUSED" }` | amount-derived |
| port / `AQUACO_MOCK_PORT` | container/listen port (server only) | `3102` |

Failure modes: `refuse` refuses every payment (`PAYMENT_REFUSED`);
`malformed` returns invalid XML with HTTP 200; `http500` returns HTTP 500.

## Local startup

```powershell
node mocks/aquaco/server.js
# AquaCo Mock listening on 0.0.0.0:3102 (POST /soap, GET /health)
curl http://localhost:3102/health
```

Tests should construct the app with `delayMs: 0` (or short delays) — never
wait real seconds.

Docker Compose runs the same server as the `aquaco-mock` service (shared app
image, `node mocks/aquaco/server.js`, host port `AQUACO_MOCK_HOST_PORT`
default 3102) with a `GET /health` healthcheck; the app reaches it at
`http://aquaco-mock:3102`. See `.agent/08-runbook.md` (“AquaCo Mock”).

## Settlement files (automatic)

After every `SETTLEMENT_EVERY_N` settled payments the mock publishes the real
`SettlementSubmitted` event (exchange `paylink.events`) containing the payments
it actually recorded. The reconciliation worker then stores the batch and its
report, so reconciliation can be tested without hand-written JSON.

| Variable | Default | Meaning |
|---|---|---|
| `SETTLEMENT_BILLER_ID` | unset = disabled | catalog UUID of this biller (Compose sets it) |
| `SETTLEMENT_EVERY_N` | 3 | one file per N settled payments; 0 disables |
| `SETTLEMENT_MODE` | clean | `clean`, or `mixed` (one impossible entry every second file) |
| `SETTLEMENT_DELAY_MS` | 2000 | wait before publishing so PayLink commits first |
| `RABBITMQ_*` | Compose values | broker connection |

Publishing never affects payment responses (fire-and-forget, errors logged).
Tests inject `settlement: { ... }` into the factory with a fake `publish`.
