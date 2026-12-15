# Biller Integration module

**Responsibility:** one adapter per biller hiding its protocol, format, field names, timeouts and quirks — the **only** biller-aware code in the system. Patterns: **Adapter** (each biller → one interface) + **Factory** (`getAdapter(billerCode)`).

**Subfolders:** `electroco/` (REST/JSON; v2: renamed fields, piasters, HMAC signing), `aquaco/` (SOAP-style XML, its own error codes, over-amount rejection), `topupnet/` (REST async: `accepted` now, callback later).

**Adapter interface (contracts §2):** `inquire(input)`, `pay({ paymentReference, amountEGP, input })`, `queryStatus({ paymentReference, billerReference })` — all returning EGP Decimals/strings internally; protocol conversion (incl. piasters) never leaves the adapter folder.

**Owns tables:** none (stateless translators). Biller config (URLs, secrets, timeouts) comes from env/config, never hardcoded endpoints in payments code.

**Key rules:** 10s timeout → throw a timeout error the payments module maps to `UNKNOWN`; AquaCo refusal reasons are translated to clear customer messages; TopUpNet `accepted` is an acknowledgement, never a success.

**Tests:** adapter unit tests against the mock servers in `mocks/<biller>/` (success, refusal, delay modes); hard cases #2, #3, #6, #8.

## ElectroCo v1 (implemented)

- **Registration:** `ELECTROCO` is registered in the factory `Map` in `src/modules/integrations/index.js` (`getAdapter("ELECTROCO", overrides?)`), built by `createElectroCoAdapter` from `config.integrations.electroco` (`ELECTROCO_BASE_URL` default `http://localhost:9101`, `ELECTROCO_TIMEOUT_MS` default `10000`, validated positive-integer). AquaCo/TopUpNet register alongside it as their adapters land.
- **Shared contract:** `inquire(input) -> { billAmountEGP }` (Decimal), `pay({ paymentReference, amountEGP, input })` and `queryStatus({ paymentReference, billerReference })` -> `{ outcome: "SUCCEEDED"|"REFUSED", billerReference?, reason? }`, exactly as frozen in `contracts.md` §2. `queryStatus` looks up by `paymentReference` (the key available after a timeout).
- **`amountEGP` semantics:** the **bill amount only**, excluding PayLink's service fee — the fee never enters the integration layer. Wire amounts are validated EGP decimal strings; internal values are Decimals.
- **Errors at the public boundary:** `BillerTimeoutError` (timeout/transport/5xx/202-processing: outcome unknown → `UNKNOWN`, funds stay held) and `BillerProtocolError` (malformed/unexpected biller responses) are re-exported from `index.js` next to `getAdapter`, so Payments never imports ElectroCo internals. Explicit refusals are *returned*, never thrown; a status-lookup 404 returns `REFUSED` (confirmed non-receipt).
- **Wire isolation:** every ElectroCo-specific field name lives in `electroco/dto.js`; endpoint use lives in `electroco/electroco.adapter.js`. The future v2 change (renamed fields, piasters, HMAC signing) is confined to `electroco/` + its mock + config.
- **Mock & Docker:** `mocks/electroco/server.js` (modes: normal/delay/refuse/http500/malformed) runs in Compose as the `electroco-mock` service on port 9101 with a `/health` healthcheck; the app reaches it at `http://electroco-mock:9101` and waits for it via `depends_on: service_healthy`.
- **Detail:** wire contract, amounts, error table, fixtures, and run/test commands are documented in [`electroco/README.md`](electroco/README.md).
