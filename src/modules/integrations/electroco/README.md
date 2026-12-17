# ElectroCo Integration (v1)

## Overview

The ElectroCo integration lets PayLink pay Egyptian electricity bills through
ElectroCo. It is the **only** PayLink code that knows ElectroCo's REST/JSON
wire format — endpoint paths, field names, status values, and error shapes.
Payment Processing (Wave B) talks only to the shared adapter interface
(`inquire` / `pay` / `queryStatus`) and never sees ElectroCo-specific details.

**Responsibilities**

- Translate the shared integration contract to/from ElectroCo wire JSON.
- Validate ElectroCo responses (structure and money) before anything reaches Payment Processing.
- Classify outcomes exactly once: explicit refusal (returned), ambiguous failure (thrown `BillerTimeoutError`), contract violation (thrown `BillerProtocolError`).
- Enforce the 10-second biller timeout (configurable) per request.

**Boundaries — this integration must not**

- Handle wallets, holds, captures, fees, fraud, or any ledger movement (Payments/Accounts own those).
- Own database tables (the adapter is stateless; the mock's in-memory store is test/demo data only).
- Know the PayLink service fee: `amountEGP` sent to ElectroCo is the **bill amount only**.
- Generate payment references: `paymentReference` always comes from Payment Processing.
- Implement ElectroCo **v2** (renamed fields, piasters, HMAC signing) — see the v1/v2 boundary below.

## Architecture and file structure

```text
src/modules/integrations/
  index.js                        Integration factory: getAdapter(billerCode, overrides?)
  electroco/
    electroco.adapter.js          HTTP client + outcome classification (createElectroCoAdapter)
    dto.js                        Wire <-> internal-contract mapping (pure functions)
    errors.js                     BillerTimeoutError / BillerProtocolError
    README.md                     This file
mocks/electroco/
  server.js                       Standalone mock biller (node:http, zero dependencies)
```

- **`electroco.adapter.js`** — `createElectroCoAdapter({ baseUrl, timeoutMs, fetchImpl })`
  returns `{ inquire, pay, queryStatus }`. It builds URLs, sets the
  `AbortSignal.timeout(timeoutMs)` deadline on every request, encodes path
  parameters, and applies the error taxonomy. It contains no wire field names.
- **`dto.js`** — pure translation functions: `extractMeterNumber`,
  `toInquiryResult`, `toPaymentResult`, `toPaymentRequest`,
  `externalErrorCode`. All ElectroCo field names (`meterNumber`, `amountEGP`,
  `status`, `PAID`/`REFUSED`, `billerReference`, `reason`, `error.code`) live
  here, and amounts are validated as decimal strings via `src/domain/money.js`
  (`parseEGP`/`formatEGP`). This file is the v2 change surface.
- **`errors.js`** — the two typed errors (see *Error taxonomy*). Payments
  branches on class/`code`, never on ElectroCo internals.
- **`mocks/electroco/server.js`** — `createElectroCoMock({ mode, delayMs, fixtures })`
  returns an unstarted `http.Server`; run standalone it reads `PORT` and
  `ELECTROCO_MOCK_MODE`. See *Mock server* below.

**Access path:** Payment Processing calls
`getAdapter("ELECTROCO")` from `src/modules/integrations/index.js` (the shared
factory). The factory reads `config.integrations.electroco`, passes it to
`createElectroCoAdapter`, and also re-exports `BillerTimeoutError` /
`BillerProtocolError` so consumers never import ElectroCo-internal files.

## ElectroCo v1 wire contract

Base URL: `ELECTROCO_BASE_URL` (default `http://localhost:9101`; inside
Docker Compose the app uses `http://electroco-mock:9101`). All bodies are
JSON; amounts are EGP decimal **strings** with at most two decimal places
(e.g. `"350.00"`) — never JSON numbers.

### `GET /bills/:meterNumber` — bill inquiry

```http
GET /bills/123456789
```
```json
200 OK
{ "meterNumber": "123456789", "amountEGP": "350.00" }
```
Unknown meter → `404`:
```json
{ "error": { "code": "METER_NOT_FOUND", "message": "No bill found for meter 000000000" } }
```

### `POST /payments` — pay a bill

Request:
```json
{
  "paymentReference": "PAY-20261215-000001",
  "meterNumber": "123456789",
  "amountEGP": "350.00"
}
```

Successful payment → `200`, business outcome carried in `status`:
```json
{
  "paymentReference": "PAY-20261215-000001",
  "meterNumber": "123456789",
  "amountEGP": "350.00",
  "status": "PAID",
  "billerReference": "EC-000001"
}
```

Explicit refusal → also `200`, with `status: "REFUSED"` and a `reason` code.
Reasons emitted by the mock: `AMOUNT_MISMATCH` (amount differs from the bill
for that meter), `METER_NOT_FOUND` (unknown meter), `BILLER_REFUSED`
(refuse failure mode):
```json
{
  "paymentReference": "PAY-20261215-000001",
  "meterNumber": "123456789",
  "amountEGP": "100.00",
  "status": "REFUSED",
  "reason": "AMOUNT_MISMATCH"
}
```

Other `POST /payments` responses:

| Status | Meaning |
|---|---|
| `202` | Payment still processing (delay mode, duplicate submitted while processing): body has `"status": "PROCESSING"` |
| `400` | Validation: invalid JSON, missing/blank `paymentReference`/`meterNumber`, or `amountEGP` not a non-negative decimal string with ≤2dp. Body: `{ "error": { "code": "VALIDATION_ERROR", ... } }` |
| `409` | Same `paymentReference` reused with different meter/amount. Code `PAYMENT_REFERENCE_CONFLICT` |
| `500` | http500 failure mode only (see below) |

Payments are stored in memory by `paymentReference`. An identical repeat
returns the stored result without re-executing; a repeat with different data
is the `409` above.

### `GET /payments/:paymentReference` — payment status lookup

- Settled payment → `200` with the stored body (same shape as the POST result).
- Still processing (delay mode) → `202`:
  ```json
  { "paymentReference": "PAY-20261215-000001", "meterNumber": "123456789", "amountEGP": "350.00", "status": "PROCESSING" }
  ```
- No such payment → `404` `{ "error": { "code": "PAYMENT_NOT_FOUND", ... } }`.
  For the adapter this is *positive evidence of non-receipt* (see taxonomy).

### `GET /health`

`200` → `{ "status": "ok", "service": "ElectroCo (mock)" }`. Used by the
Docker Compose healthcheck. Unmatched routes return `404` `NOT_FOUND`;
malformed percent-encoding in the path returns `400` `VALIDATION_ERROR`.

### Outcome classes at the HTTP layer

| Class | Wire signal | Adapter result |
|---|---|---|
| Success | 200 + `status:"PAID"` (+`billerReference`) | `SUCCEEDED` |
| Business refusal | 200 + `status:"REFUSED"` (+`reason`) | `REFUSED` (returned) |
| Processing | 202 + `status:"PROCESSING"` | thrown `BillerTimeoutError` |
| HTTP/server failure | 5xx; transport error; timeout abort | thrown `BillerTimeoutError` |
| Protocol failure | invalid JSON, missing/invalid fields, unknown `status`, negative or >2dp amounts, unexpected 4xx | thrown `BillerProtocolError` |

## Adapter interface (internal contract)

From `docs/architecture/contracts.md` §2, implemented exactly:

```js
adapter.inquire(input)
  // input: { meter_number: "123456789", ... } (keys are Catalog input-field keys)
  // -> { billAmountEGP }   // decimal.js Decimal

adapter.pay({ paymentReference, amountEGP, input })
  // amountEGP: bill amount ONLY (string or Decimal), excluding the PayLink service fee
  // -> { outcome: "SUCCEEDED", billerReference }
  //  | { outcome: "REFUSED", reason }

adapter.queryStatus({ paymentReference, billerReference })
  // -> same outcome shape as pay
```

Rules:

- `amountEGP` in `pay()` is the **bill amount**. The service fee is never
  computed, known, or sent by this layer; capture/fee split stays in
  Payments/Accounts.
- `queryStatus` looks the payment up by `paymentReference` (the biller's
  record key). `billerReference` is accepted per the shared contract but not
  required — after a timeout it is by definition unknown.
- Monetary values inside PayLink services are `decimal.js` Decimals
  (`contracts.md` §2); the adapter validates wire strings with
  `src/domain/money.js` and returns Decimals. No floating point anywhere.
- Invalid internal input fails **before** any HTTP request: missing/blank
  `meter_number` or `paymentReference` → `TypeError`; amount with >2dp →
  `RangeError` (from `money.js`); negative amount → `RangeError`. Zero is
  allowed at this layer (minimum-payment policy lives in Fraud/Payments).

## Error taxonomy

| Situation | Adapter behavior | Payments meaning |
|---|---|---|
| Explicit refusal (`REFUSED` + reason) | **returns** `{ outcome:"REFUSED", reason }` | Confirmed failure → FAILED → release hold |
| Timeout (`AbortSignal.timeout`), transport/network failure | **throws** `BillerTimeoutError` (`code:"BILLER_TIMEOUT"`, `cause` preserved) | Outcome unknown → `UNKNOWN`, money stays held, re-query later |
| HTTP 5xx | **throws** `BillerTimeoutError` (biller may have processed before failing) | Outcome unknown |
| `queryStatus` / `pay` gets 202 PROCESSING | **throws** `BillerTimeoutError` | Still processing; keep `UNKNOWN` |
| `queryStatus` gets 404 | **returns** `{ outcome:"REFUSED", reason:"PAYMENT_NOT_FOUND" }` (biller's code preserved) | Confirmed non-receipt → safe release path from `UNKNOWN` |
| Malformed response (bad JSON, missing/invalid/negative amount, unknown status, PAID without `billerReference`, REFUSED without `reason`, unexpected 4xx incl. 409) | **throws** `BillerProtocolError` (`code:"BILLER_PROTOCOL_ERROR"`, `externalCode` when the biller sent one, e.g. `METER_NOT_FOUND` on inquiry) | Contract bug — loud failure, never auto-refund |

Cardinal rule: **only an explicit `REFUSED` can release held funds.**
Ambiguous failures never convert to success or refusal inside the adapter.
Inquiry has no refusal channel, so an unknown meter on inquiry throws
`BillerProtocolError` with `externalCode:"METER_NOT_FOUND"` (no money is held
yet at inquiry time; Payments maps it to a customer-facing not-found).

Both error classes are re-exported from `src/modules/integrations/index.js`
alongside `getAdapter`, so Payment Processing catches them without importing
anything from `electroco/` internals.

## Configuration

Central config in `src/config.js` under `config.integrations.electroco`:

| Env var | Default | Notes |
|---|---|---|
| `ELECTROCO_BASE_URL` | `http://localhost:9101` | Laptop/mock default; Compose overrides to `http://electroco-mock:9101` for the app container |
| `ELECTROCO_TIMEOUT_MS` | `10000` | Must be a positive integer; invalid values fail fast at config load |

The factory (`getAdapter("ELECTROCO", overrides?)`) passes these values to
`createElectroCoAdapter`. Overrides — `{ baseUrl, timeoutMs, fetchImpl }` —
replace configured values per instance and are how tests inject fakes.
No secret is configured in v1 (signing is v2).

## Mock server

`mocks/electroco/server.js` — `createElectroCoMock({ mode, delayMs, fixtures })`
returns an unstarted `http.Server` (tests listen on ephemeral ports). Standalone:
`node mocks/electroco/server.js` with `PORT` (default `9101`) and
`ELECTROCO_MOCK_MODE` (default `normal`).

**Default fixtures** (meter → amount owed):

| Meter | Amount |
|---|---|
| `123456789` | `"350.00"` |
| `987654321` | `"125.50"` |
| `555000111` | `"75.25"` |

**Modes**

| Mode | Behavior |
|---|---|
| `normal` | Contract above, exactly |
| `delay` | Payment recorded immediately as PROCESSING; response withheld for `delayMs` (default 12000ms). Status lookups return 202 until it settles to its final result (`PAID` or a business `REFUSED`). A client timeout loses nothing — the record persists and resolves via `GET /payments/:ref`. Identical duplicates during processing get 202 and never re-execute; conflicting data still 409. Timers are cleared when the server closes |
| `refuse` | Every validated payment deterministically returns `REFUSED` / `BILLER_REFUSED` (stored for dedupe/lookup). Inquiry unaffected |
| `http500` | Payment operations (`POST /payments`, `GET /payments/:ref`) return 500 `INTERNAL_ERROR`; nothing is recorded. Inquiry/health unaffected |
| `malformed` | Inquiry and payment operations return HTTP 200 with invalid JSON (`{invalid-json`). Health unaffected |

## Running and testing

Prerequisite: Node.js 22 (repo `package.json` scripts).

```powershell
# Mock standalone (laptop mode, port 9101 unless PORT is set)
node mocks/electroco/server.js
curl.exe http://localhost:9101/health
curl.exe http://localhost:9101/bills/123456789
```

```powershell
# Full Docker stack (requires .env per .env.example: DB_PASSWORD, RABBITMQ_PASSWORD, AUTH_SECRET)
docker compose up --build
curl.exe http://localhost:9101/health
docker compose logs -f electroco-mock
```

Select a failure mode in Docker (recreate applies it; removing the variable
and recreating restores `normal`):

```powershell
$env:ELECTROCO_MOCK_MODE = "delay"   # normal|delay|refuse|http500|malformed
docker compose up -d --force-recreate electroco-mock
Remove-Item Env:ELECTROCO_MOCK_MODE
docker compose up -d --force-recreate electroco-mock   # back to normal
```

Post a payment (bash-style curl; on PowerShell use `curl.exe` and escape as needed):

```bash
curl -s -X POST http://localhost:9101/payments \
  -H "Content-Type: application/json" \
  -d '{"paymentReference":"PAY-DEMO-001","meterNumber":"123456789","amountEGP":"350.00"}'
```

Tests (no database needed for the ElectroCo files):

```powershell
node --test tests/unit/electroco-adapter.test.js     # adapter vs fake fetch (26 tests)
node --test tests/unit/electroco-factory.test.js     # factory + config (12 tests)
node --test tests/integration/electroco-mock.test.js # mock HTTP + adapter<->mock (20 tests)
npm test                                             # full suite (DB-backed tests need Postgres: docker compose up -d db)
npm run lint
```

## ElectroCo v1 vs v2 boundary

**Implemented in v1:** REST/JSON wire contract above; EGP decimal-string
amounts; no request signing; `dto.js` isolation of every wire field name;
typed timeout/protocol errors; mock with delay/refuse/http500/malformed modes.

**Explicitly deferred to the v2 change request (Wave C):**

- Renamed wire fields (v1 `meterNumber`/`amountEGP`/`status`/`billerReference` will change).
- Amounts in **piasters** (integer minor units) instead of EGP decimal strings.
- **HMAC signing** of every request (new secret config, e.g. `ELECTROCO_SECRET`).

**Isolation:** because all field mapping lives in `dto.js` and all request
construction in `electroco.adapter.js`, the v2 switch is confined to
`src/modules/integrations/electroco/` (+ its mock fields and config) — the
shared contract (`inquire/pay/queryStatus`, outcomes, error classes) and every
other module stay unchanged. The graded proof is a git diff limited to those
files. Do not mix v2 concerns (piasters/signing) into v1 code paths.
