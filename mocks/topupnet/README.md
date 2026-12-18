# TopUpNet Mock Server

A small Express test double for the TopUpNet biller, owned by the TopUpNet
integration. It simulates the documented project behaviour — `POST` replies
`ACCEPTED`, the final `SUCCESS`/`FAILED` result arrives later as a callback —
so the adapter and Payments callback handling can be tested without a real
biller. **This is a project-defined simulation, not a real TopUpNet API; no
official TopUpNet specification was supplied or is claimed here.**

Run standalone (later milestones wire it into Docker Compose):

```powershell
$env:TOPUPNET_MOCK_MODE = "accepted-success"   # see modes below
$env:PAYLINK_CALLBACK_URL = "http://localhost:3000/callbacks/top-up-net"
$env:TOPUPNET_SECRET = "<shared secret, local only>"
node mocks/topupnet/server.js                  # listens on TOPUPNET_MOCK_PORT or 4010
```

In tests, use the factory instead of a real port — requiring this module
never starts a server:

```js
const { createTopUpNetMockApp } = require("./server");
const app = createTopUpNetMockApp({
    mode: "accepted-success",
    callbackUrl: "http://paylink.test/callbacks/top-up-net",
    secret: "test-secret",
    callbackDelayMs: 20,
    fetchImpl            // optional; defaults to global fetch. Inject a fake to capture callbacks
});
```

## Endpoints

### `GET /health`
`200 { "status": "ok", "service": "TopUpNet Mock" }`

### `POST /topups`
Request (amounts are EGP strings, exact decimals):

```json
{ "paymentReference": "PAY-20261215-000001", "phone_number": "01012345678", "amountEGP": "350.00" }
```

Responses:

| Situation | HTTP | Body |
|---|---|---|
| Accepted modes (all except `refused-immediately`) | `202` | `{ paymentReference, billerReference, status: "ACCEPTED" }` |
| `refused-immediately` mode | `200` | `{ paymentReference, billerReference, status: "REFUSED", reason }` |
| Missing/invalid fields | `400` | `{ error: { code: "VALIDATION_ERROR", message } }` |
| Same `paymentReference`, different phone/amount | `409` | `{ error: { code: "PAYMENT_REFERENCE_CONFLICT", message } }` |

**Idempotency:** transactions are stored in memory keyed by
`paymentReference`. A repeat request with the same reference and identical
payload (amount compared after EGP normalization, so `"350"` ≡ `"350.00"`)
returns the original response, creates no second transaction, and schedules
no second callback. The same reference with a different `phone_number` or
`amountEGP` is a `409` conflict. Biller references (`TN-000001`, `TN-000002`, …)
are assigned only to genuinely new transactions.

### `GET /topups/:paymentReference/status` — mock-only extension
> **Project-specific mock extension. This is NOT an official TopUpNet API.**
> It exists solely so tests can exercise the shared adapter
> `queryStatus({ paymentReference, billerReference })` contract and the
> Payments UNKNOWN-retry flow (1/5/15 minutes) against the mock.

`200 { paymentReference, billerReference, status }` where `status` is
`PENDING` (accepted, no final result yet), `SUCCEEDED`, or `REFUSED`.
Unknown reference → `404 { error: { code: "NOT_FOUND", message } }`.

## Modes

Selected with the factory `mode` option, or `TOPUPNET_MOCK_MODE` when run
standalone. Unknown modes throw at factory creation.

| Mode | Initial `POST /topups` reply | Final callback |
|---|---|---|
| `accepted-success` (default) | `202 ACCEPTED` | `SUCCESS` after `callbackDelayMs` (default 100) |
| `accepted-failed` | `202 ACCEPTED` | `FAILED` (with `reason`) after `callbackDelayMs` |
| `delayed-callback` | `202 ACCEPTED` | `SUCCESS` after `delayedCallbackMs` (default 5000) |
| `duplicate-callback` | `202 ACCEPTED` | `SUCCESS` twice — the *identical* payload, same `externalEventId` |
| `missing-callback` | `202 ACCEPTED` | Never sent; status stays `PENDING` |
| `refused-immediately` | `200 REFUSED` (with `reason`) | None; status is `REFUSED` immediately |

## Callback

Sent by `POST` to the configured `callbackUrl` (factory option, or
`PAYLINK_CALLBACK_URL` env standalone, default
`http://localhost:3000/callbacks/top-up-net`):

```json
{
  "paymentReference": "PAY-20261215-000001",
  "billerReference": "TN-000001",
  "result": "SUCCESS",
  "externalEventId": "TN-CB-PAY-20261215-000001-1",
  "reason": null
}
```

- `result` is `SUCCESS` or `FAILED`; `reason` is a string on failure, `null` on success.
- Every callback carries the `X-TopUpNet-Secret` header when a secret is
  configured (factory `secret`, or `TOPUPNET_SECRET` env standalone).
- `externalEventId` is deterministic per transaction
  (`TN-CB-<paymentReference>-1`), so `duplicate-callback` mode resends the
  byte-identical payload — this is what Hard Case #6 exercises.
- Callback delivery failures are logged by the mock and not retried.

## Standalone environment variables

| Variable | Default | Meaning |
|---|---|---|
| `TOPUPNET_MOCK_PORT` | `4010` | Listen port |
| `TOPUPNET_MOCK_MODE` | `accepted-success` | One of the modes above |
| `PAYLINK_CALLBACK_URL` | `http://localhost:3000/callbacks/top-up-net` | Where final callbacks are POSTed |
| `TOPUPNET_SECRET` | *(unset — header omitted)* | Shared secret sent as `X-TopUpNet-Secret` |
| `TOPUPNET_CALLBACK_DELAY_MS` | `100` | Delay before the final callback (most modes) |
| `TOPUPNET_DELAYED_CALLBACK_MS` | `5000` | Delay in `delayed-callback` mode |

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
