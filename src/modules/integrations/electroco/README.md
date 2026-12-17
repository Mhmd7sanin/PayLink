# ElectroCo adapter — v2

REST/JSON integration for electricity bills. Implements the shared
contract: `inquire(input)`, `pay({paymentReference, amountEGP, input})`,
`queryStatus({paymentReference, billerReference})` — always EGP
`Decimal`s internally; the service fee never leaves Payments.

## v2 wire contract (change request, branch `feat/electroco-v2`)

| Aspect | v2 |
|---|---|
| Paths | `GET /v2/bills/{meterId}` · `POST /v2/payments` · `GET /v2/payments/{payRef}` |
| Amounts | Integer **piasters** (`amountPiasters`, 1 EGP = 100) |
| Fields | pay: `{ payRef, meterId, amountPiasters }` → `{ payRef, meterId, amountPiasters, state, txRef?, reason? }`, `state: SETTLED \| REJECTED` |
| Signing | Every request: `X-Api-Key`, `X-Timestamp` (unix s), `X-Signature` = hex HMAC-SHA256(secret, `METHOD\nPATH\nTIMESTAMP\nBODY`); mock enforces ±300s freshness |
| Errors | `{ error: { code, message } }`; 401 `UNAUTHORIZED`/`STALE_REQUEST`/`BAD_SIGNATURE` surface as `BillerProtocolError` (never a guessed outcome) |
| Idempotency | `payRef` replay semantics preserved (duplicate = stored result, conflict on different data) |

Files changed for v1→v2 (integration boundary only):
`electroco.adapter.js`, `dto.js`, new `signing.js`, `mocks/electroco/server.js`,
`src/config.js` (`integrations.electroco.apiKey/signingSecret`),
`src/modules/integrations/index.js` (factory wiring), `compose.yaml`,
`.env.example`, ElectroCo tests. **No changes** in payments/accounts/fees/fraud/frontend.

Config: `ELECTROCO_BASE_URL`, `ELECTROCO_API_KEY`, `ELECTROCO_SIGNING_SECRET`,
`ELECTROCO_TIMEOUT_MS` (dev defaults match the mock; set real values outside local dev).

Timeout/transport/5xx/202-processing all map to `BillerTimeoutError` so
Payments holds money in `UNKNOWN` instead of guessing. Mock modes:
`normal | delay | refuse | http500 | malformed` (`ELECTROCO_MOCK_MODE`).
