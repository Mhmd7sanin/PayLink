# biller-channel (how to extend PayLink)

Discussion cheat-sheet: how to add a **new biller (payment channel)** or a
**new notification channel** without breaking the architecture. Both are
seam changes, so the answer is always: touch the edge, prove the core did not
move.

## A. New biller (payment channel)

**The rule first.** A new biller touches only `src/modules/integrations/`,
configuration and catalog data. Never `payments/`, `catalog/`, `fees/` or
`fraud/` code. Hard case #8 (`tests/hard-cases/08-new-biller-integration-only.test.js`)
is the proof expected in the PR.

1. **Adapter folder** `src/modules/integrations/<biller>/` following the
   existing ones (ElectroCo, AquaCo, TopUpNet): `adapter.js`, `mapping.js`,
   `errors.js`, `index.js`.
2. **The contract** (docs/architecture/contracts.md §2):
   - `inquire(input) -> { billAmountEGP }`
   - `pay({ paymentReference, amountEGP, input }) -> { outcome: "SUCCEEDED" | "REFUSED" | "PENDING", billerReference?, reason? }`
   - `queryStatus({ paymentReference, billerReference? }) -> same shape`
   Adapters are stateless translators: no wallet, state or retry logic
   inside. An explicit refusal is **returned**; a timeout/unknown outcome is
   **thrown** as a typed timeout error (Payments maps it to UNKNOWN and keeps
   the hold). Never map a technical failure to REFUSED.
3. **Register it** in the factory Map in `src/modules/integrations/index.js`
   (the only place biller codes exist) using its `config.integrations`
   section.
4. **Configuration**: a section in `src/config.js` and the matching entries
   in `.env.example` (base URL, timeout, secrets). Secrets never get defaults
   in production docs.
5. **Mock server**: `mocks/<biller>/server.js` with normal/refuse/delay
   modes, plus a Compose service with a `/health` check (integration tests
   and the demo need it).
6. **Catalog data**: the biller row (code), service, input fields and a fee
   rule - via a migration/seed or the admin API (`POST /billers`,
   `POST /services`, `POST /admin/fee-rules`). No code knows the biller's
   name; it comes from these rows. Without a deployed adapter the inquiry
   fails with `502 BILLER_NOT_CONFIGURED`; without a fee rule it fails with
   `FEE_RULE_NOT_FOUND` - both are configuration, not code, gaps.
7. **Tests, in this order** (TDD evidence): unit mapping tests with a stubbed
   `fetchImpl`, then integration tests against the real mock (success,
   refusal, delay/timeout, duplicate reference), then the #8 proof - a full
   payment through the unmodified Payments module with the new adapter
   injected.
8. **Verify**: `npm run lint && npm test`.

**If asked "add NetCo" in the discussion**: NetCo is a Phase-1 exclusion
(CSV batch, no online payment), so the honest answer is that it is out of
scope by decision, but a batch biller would be the same seam with a batch
adapter plus a reconciliation file, not a payment adapter.

## B. New notification channel (e.g. WhatsApp)

Notification *sending* lives in `services/notifications-worker/`; the core
side owns the contract.

1. **Channel list**: add it to `CHANNELS` in
   `src/modules/notifications/events.js` and decide whether it joins
   `DEFAULT_CHANNELS` (created for every payment event) or stays opt-in.
2. **Database**: `notification.channel` has a `CHECK` constraint - a new
   channel needs a migration updating it (see `db/migrations/`).
3. **Message template**: `src/modules/notifications/templates.js` builds the
   message per event; keep the same wording contract for every channel.
4. **Sender**: implement `send({ recipient, message, idempotencyKey })` in
   `services/notifications-worker/senders.js` returning
   `{ channel, providerMessageId, simulated }`. The `idempotencyKey` (the
   notification id) stays stable across retries - never invent a new key per
   attempt.
5. **Recipient**: `recipientForChannel` in
   `services/notifications-worker/handler.js` must resolve the address (or
   return null so the notification is skipped safely, never half-sent).
6. **Config**: provider URL/credentials in `src/config.js` + `.env.example`;
   never log secrets or raw provider bodies.
7. **Tests**: unit tests for the sender (stable provider id across retries,
   failure injection) and for the template, then a worker integration test
   proving retry-then-UNDELIVERED does not touch the payment.

## C. What a TA will look for

- You name the **seam** (factory Map / sender interface) and the **rule**
  (core untouched, edge changed).
- You show the **test written first** and the hard-case proof.
- You explain why a technical biller failure is UNKNOWN (money held) and a
  refusal is FAILED (money released) - the two must never be confused.
- You know where the data lives: catalog rows for billers/services, fee
  rules for fees, config for endpoints, migrations for schema.
