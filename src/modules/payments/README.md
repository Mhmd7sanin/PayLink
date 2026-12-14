# Payment Processing module

**Responsibility:** the payment lifecycle (§2.2 steps 1–9): inquiry → idempotency → fraud → hold → biller call → capture/release → commission → events; Unknown-state retries (1/5/15 min); TopUpNet callbacks; support lookup/history.

**Owns tables:** `payment`, `payment_event`, `bill_inquiry`, `bill_inquiry_input` (and creates `commission` rows, credited via accounts).

**Public interface:** `createInquiry`, `payBill`, `handleBillerResult`, `queryUnknownPayment`, `getPaymentByReference`, `getPaymentHistory` (contracts §2).

**Key rules:** only `domain/paymentState` transitions are legal; funds are held *before* the biller call; `Unknown` is never auto-refunded; duplicate idempotency keys and duplicate callbacks return the original result without re-charging; every state change writes `payment_event` + audit in the same transaction; agent commission = 40% of fee, credited on completion only.

**API:** `/inquiries`, `/payments`, `/payments/{reference}/*`, `/callbacks/top-up-net`, plus Admin Console `GET /admin/payments/{reference}/audit`. The history endpoint feeds the console’s status timeline (durations computed in the UI from `payment_event` timestamps).

**Tests:** integration lifecycle paths; hard cases #1, #2, #3, #4, #6 (with integrations/accounts).
