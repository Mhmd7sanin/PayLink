# Biller Integration Module

**Responsibility:** One adapter per biller, hiding its protocol, format, field names, timeouts, and quirks — the **only** biller-aware code in the system.

**Patterns:** **Adapter** (each biller → one interface) + **Factory** (`getAdapter(billerCode)`).

**Subfolders:**
- `electroco/` — REST/JSON; v2: renamed fields, piasters, HMAC signing.
- `aquaco/` — SOAP 1.1-style XML over HTTP, its own error codes, **exact-amount-only** rule — overpayment and underpayment are both refused; `PENDING` is a non-final signal, never a refusal.
- `topupnet/` — REST async: `accepted` now, callback later.

**Adapter interface (contracts §2):**

- `inquire(input)`
- `pay({ paymentReference, amountEGP, input })`
- `queryStatus({ paymentReference, billerReference })`

All adapters use EGP Decimals/strings internally. Protocol conversion, including piasters, never leaves the adapter folder.

**Owns tables:** None. Adapters are stateless translators. Biller configuration (URLs, secrets, timeouts) comes from environment variables and central config, never from hardcoded endpoints in Payments code.

**Key rules:**
- A 10-second timeout must produce a timeout error that the Payments module maps to `UNKNOWN`.
- AquaCo refusal reasons are translated into clear customer messages.
- TopUpNet `accepted` is an acknowledgement, never a confirmed payment success.

**Tests:** Adapter tests against the mock servers in `mocks/<biller>/`, covering success, refusal, and delay modes. Relevant hard cases: #2, #3, #6, and #8.

---

## ElectroCo v1 (implemented)

- **Registration:** `ELECTROCO` is registered in the shared factory `Map` in `src/modules/integrations/index.js` through `getAdapter("ELECTROCO", overrides?)`. The adapter is built by `createElectroCoAdapter` using `config.integrations.electroco`. Configuration defaults: `ELECTROCO_BASE_URL=http://localhost:9101` and `ELECTROCO_TIMEOUT_MS=10000`; the timeout is validated as a positive integer. AquaCo and TopUpNet should be registered alongside ElectroCo as their adapters are integrated.
- **Shared contract:** `inquire(input) -> { billAmountEGP }` (Decimal), `pay({ paymentReference, amountEGP, input })`, and `queryStatus({ paymentReference, billerReference })` return `{ outcome: "SUCCEEDED"|"REFUSED", billerReference?, reason? }`, as defined in `contracts.md` §2. `queryStatus` looks up by `paymentReference`, the key available after a timeout.
- **`amountEGP` semantics:** The bill amount only, excluding PayLink's service fee. The fee never enters the integration layer. Wire amounts are validated EGP decimal strings; internal values are Decimals.
- **Errors at the public boundary:** `BillerTimeoutError` (timeout/transport/5xx/202-processing: outcome unknown → `UNKNOWN`, funds stay held) and `BillerProtocolError` (malformed/unexpected biller responses) are re-exported from `index.js` next to `getAdapter`, so Payments never imports ElectroCo internals. Explicit refusals are returned, never thrown; a status-lookup 404 returns `REFUSED` (confirmed non-receipt).
- **Wire isolation:** Every ElectroCo-specific field name lives in `electroco/dto.js`; endpoint use lives in `electroco/electroco.adapter.js`. Future v2 changes (renamed fields, piasters, HMAC signing) are confined to `electroco/`, its mock, and its configuration.
- **Settlement files from the mocks:** all three mocks can publish the real `SettlementSubmitted` event every N settled payments (`mocks/support/settlement-batch.js`, `SETTLEMENT_*` env), so reconciliation is exercised end to end without hand-written JSON. It is fire-and-forget: it can never fail a payment response.
- **Mock & Docker:** `mocks/electroco/server.js` supports `normal`, `delay`, `refuse`, `http500`, and `malformed` modes. It runs in Compose as `electroco-mock` on port `9101`, with a `/health` health check. The app reaches it at `http://electroco-mock:9101` and waits for it through `depends_on: service_healthy`.
- **Details:** The wire contract, amount handling, error table, fixtures, and run/test commands are documented in [`electroco/README.md`](electroco/README.md).

## AquaCo (implemented on `feat/aquaco-adapter`)

- **Code:** `src/modules/integrations/aquaco/` contains:
  - `adapter.js` — HTTP requests and `AbortController` timeout, with injectable `baseUrl`, `timeoutMs`, and `fetchImpl`.
  - `xml.js` — SOAP request building, response parsing, and XML validation.
  - `mapping.js` — AquaCo response-code mapping to normalized outcomes and clear customer-facing reasons.
  - `errors.js` — typed `BILLER_TIMEOUT`, `BILLER_UNAVAILABLE`, `BILLER_PROTOCOL`, and `BILLER_STATUS_PENDING` errors.
  - `index.js` — public exports: `createAquacoAdapter`, default `aquacoAdapter`, and `AQUACO_CODE`.
- **Configuration:** Central `config.aquaco` in `src/config.js` reads `AQUACO_BASE_URL`, `AQUACO_TIMEOUT_MS` (default `10000`), `AQUACO_MOCK_PORT`, `AQUACO_MOCK_HOST_PORT`, `AQUACO_MOCK_MODE`, and `AQUACO_MOCK_DELAY_MS`. Defaults are documented in `.env.example` and `.agent/08-runbook.md`. The default adapter instance is built from this central configuration; tests can inject their own settings.
- **Mock:** `mocks/aquaco/` contains an independent Express app factory and `server.js`. The Compose service `aquaco-mock` reuses the application image and runs `node mocks/aquaco/server.js`. Its health endpoint is `GET /health`. Inside Docker, the app connects to `http://aquaco-mock:3102`. Protocol, fixtures, and supported modes are documented in [`mocks/aquaco/README.md`](../../mocks/aquaco/README.md).
- **Payment rules:** AquaCo accepts exact-amount payments only. Both overpayment and underpayment are refused. This is the documented project clarification; the brief explicitly specifies overpayment rejection. Amount comparisons use Decimal arithmetic, never floating-point numbers.
- **Error handling:** Timeout, network, and malformed-response failures are typed technical errors and are never mapped to `REFUSED`. A `PENDING` response throws `BILLER_STATUS_PENDING`, allowing Payments to keep the payment `UNKNOWN` and handle its own retries (1, 5, and 15 minutes). The adapter performs one request per call; it does not sleep, change payment states, or perform wallet operations.
- **Factory registration:** The shared `getAdapter(billerCode)` factory is implemented in `src/modules/integrations/index.js` for ElectroCo. AquaCo must be registered in the same factory alongside ElectroCo using `AQUACO_CODE` and `aquacoAdapter`. Preserve existing registrations; do not create a separate AquaCo factory.
- **Tests:** 
  - `tests/unit/aquaco-xml.test.js`
  - `tests/unit/aquaco-mapping.test.js`
  - `tests/integration/aquaco-mock.test.js`
  - `tests/integration/aquaco-adapter.test.js`

  Adapter integration tests use real HTTP requests against the AquaCo Mock, including injected short timeouts. The tests cover XML validation, response mapping, payment outcomes, pending responses, timeout, unavailable service, malformed responses, and duplicate-reference conflicts.

