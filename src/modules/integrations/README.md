# Biller Integration module

**Responsibility:** one adapter per biller hiding its protocol, format, field names, timeouts and quirks — the **only** biller-aware code in the system. Patterns: **Adapter** (each biller → one interface) + **Factory** (`getAdapter(billerCode)`).

**Subfolders:** `electroco/` (REST/JSON; v2: renamed fields, piasters, HMAC signing), `aquaco/` (SOAP-style XML, its own error codes, over-amount rejection), `topupnet/` (REST async: `accepted` now, callback later).

**Adapter interface (contracts §2):** `inquire(input)`, `pay({ paymentReference, amountEGP, input })`, `queryStatus({ paymentReference, billerReference })` — all returning EGP Decimals/strings internally; protocol conversion (incl. piasters) never leaves the adapter folder.

**Owns tables:** none (stateless translators). Biller config (URLs, secrets, timeouts) comes from env/config, never hardcoded endpoints in payments code.

**Key rules:** 10s timeout → throw a timeout error the payments module maps to `UNKNOWN`; AquaCo refusal reasons are translated to clear customer messages; TopUpNet `accepted` is an acknowledgement, never a success.

**Tests:** adapter unit tests against the mock servers in `mocks/<biller>/` (success, refusal, delay modes); hard cases #2, #3, #6, #8.
