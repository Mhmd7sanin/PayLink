# Biller Integration module

**Responsibility:** one adapter per biller hiding its protocol, format, field names, timeouts and quirks — the **only** biller-aware code in the system. Patterns: **Adapter** (each biller → one interface) + **Factory** (`getAdapter(billerCode)`).

**Subfolders:** `electroco/` (REST/JSON; v2: renamed fields, piasters, HMAC signing), `aquaco/` (SOAP 1.1-style XML over HTTP, its own error codes, **exact-amount-only** rule — over- and under-payment both refuse; `PENDING` is a non-final signal, never a refusal), `topupnet/` (REST async: `accepted` now, callback later).

**Adapter interface (contracts §2):** `inquire(input)`, `pay({ paymentReference, amountEGP, input })`, `queryStatus({ paymentReference, billerReference })` — all returning EGP Decimals/strings internally; protocol conversion (incl. piasters) never leaves the adapter folder.

**Owns tables:** none (stateless translators). Biller config (URLs, secrets, timeouts) comes from env/config, never hardcoded endpoints in payments code.

**Key rules:** 10s timeout → throw a timeout error the payments module maps to `UNKNOWN`; AquaCo refusal reasons are translated to clear customer messages; TopUpNet `accepted` is an acknowledgement, never a success.

**Tests:** adapter unit tests against the mock servers in `mocks/<biller>/` (success, refusal, delay modes); hard cases #2, #3, #6, #8.

## AquaCo (implemented on `feat/aquaco-adapter`)

- **Code:** `src/modules/integrations/aquaco/` — `adapter.js` (HTTP + `AbortController` timeout, injectable `baseUrl`/`timeoutMs`/`fetchImpl`), `xml.js` (SOAP build/parse/validate), `mapping.js` (AquaCo codes → normalized outcomes + clear customer reasons), `errors.js` (typed `BILLER_TIMEOUT` / `BILLER_UNAVAILABLE` / `BILLER_PROTOCOL` / `BILLER_STATUS_PENDING`), `index.js` (public surface: `createAquacoAdapter`, default `aquacoAdapter`, `AQUACO_CODE`).
- **Config:** central `config.aquaco` in `src/config.js` from `AQUACO_BASE_URL`, `AQUACO_TIMEOUT_MS` (default 10000), `AQUACO_MOCK_PORT`, `AQUACO_MOCK_HOST_PORT`, `AQUACO_MOCK_MODE`, `AQUACO_MOCK_DELAY_MS` (defaults documented in `.env.example` and `.agent/08-runbook.md`). The default adapter instance is built from this config in `aquaco/index.js`; tests inject their own.
- **Mock:** `mocks/aquaco/` (independent Express app factory + `server.js`); Compose service `aquaco-mock` reuses the app image with `node mocks/aquaco/server.js`, health endpoint `GET /health`. Inside Docker the app uses `http://aquaco-mock:3102`. Protocol/fixtures/modes: `mocks/aquaco/README.md`.
- **Rules:** exact-amount-only payment (clarified project rule — the brief specifies over-amount rejection; underpayment refusal is our documented clarification, compared with `decimal.js`, never floats); timeout/network/malformed failures are typed technical errors and are **never** mapped to `REFUSED`; `PENDING` status throws `BILLER_STATUS_PENDING` so Payments keeps the payment `UNKNOWN` and retries itself (1/5/15 min). The adapter performs one request per call: no sleeps, no state transitions, no wallet actions.
- **Factory (not yet created):** registration for the Lead's shared `getAdapter(billerCode)` is `adapters[AQUACO_CODE] = aquacoAdapter` (unknown code throws) — snippet recorded in `aquaco/index.js`. Do not create the Factory in the AquaCo branch.
- **Tests:** `tests/unit/aquaco-xml.test.js`, `tests/unit/aquaco-mapping.test.js`, `tests/integration/aquaco-mock.test.js`, `tests/integration/aquaco-adapter.test.js` (real HTTP against the mock, injected short timeouts).
