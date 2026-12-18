# ElectroCo API v2 — change evidence

Proof that the v2 change request (renamed fields, amounts in piasters,
HMAC-signed requests) was absorbed **only** by the ElectroCo integration,
its mock and configuration — no Payments, Fees, Fraud or frontend file
changed.

The v2 work is the two commits `b267db8` (test fixtures for the v2 wire
format and signing) and `c1869d8` (the implementation), merged by PR #11
(`aba13d8`). The range below is the diff from just before the first v2
commit to the last one:

```bash
git diff --name-status b267db8^ c1869d8
git diff --stat b267db8^ c1869d8
```

```text
M	.env.example
M	compose.yaml
M	mocks/electroco/server.js
M	src/config.js
M	src/modules/integrations/electroco/README.md
M	src/modules/integrations/electroco/dto.js
M	src/modules/integrations/electroco/electroco.adapter.js
A	src/modules/integrations/electroco/signing.js
M	src/modules/integrations/index.js
M	tests/integration/electroco-mock.test.js
M	tests/unit/electroco-adapter.test.js
M	tests/unit/electroco-factory.test.js
A	tests/unit/electroco-signing.test.js
```

```text
 .env.example                                       |   6 +-
 compose.yaml                                       |   4 +
 mocks/electroco/server.js                           | 326 ++++++++++----------
 src/config.js                                      |   6 +-
 src/modules/integrations/electroco/README.md        | 337 ++-------------------
 src/modules/integrations/electroco/dto.js           | 101 +++---
 .../integrations/electroco/electroco.adapter.js     |  99 +++---
 src/modules/integrations/electroco/signing.js       |  38 +++
 src/modules/integrations/index.js                  |   2 +
 tests/integration/electroco-mock.test.js            | 138 +++++----
 tests/unit/electroco-adapter.test.js                | 117 +++----
 tests/unit/electroco-factory.test.js                |  26 +-
 tests/unit/electroco-signing.test.js                | 127 ++++++++
 13 files changed, 649 insertions(+), 678 deletions(-)
```

## Reading it

- **Integration only:** every changed source file is under
  `src/modules/integrations/electroco/` (plus its one-line factory
  registration in `integrations/index.js`).
- **Mock + configuration:** `mocks/electroco/server.js`, `src/config.js`,
  `.env.example`, `compose.yaml` (the API key/secret reach both sides).
- **Tests:** the adapter/factory suites were updated and a signing suite
  was added.
- **Untouched:** `src/modules/payments/`, `src/modules/fees/`,
  `src/modules/fraud/`, `src/domain/`, `public/` and `db/` do not appear.

This is the hard case #8 property applied to a real change request: the
biller changed its protocol, and only the biller's edge moved.
