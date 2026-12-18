// Demo seed data for local/Docker visual testing (idempotent).
// Runs after migrations (server startup + `npm run db:seed`).
// Demo passwords (all accounts): DemoPass123!
//   customer  01000000001 — Sara Ahmed (BASIC, funded wallet)
//   customer2 01000000002 — Omar Khalil (VERIFIED)
//   agent     01000000003 — Mina Agent (commission wallet)
//   support   01000000004 — Mona Support
//   admin     01000000005 — Adam Admin
// Sara gets one COMPLETED ElectroCo payment (350.00 + 2.50) with full
// ledger, events, audit and SMS/PUSH notifications so every screen
// (wallet, pay, history timeline, admin console) has data immediately.

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scryptAsync = promisify(crypto.scrypt);

// Hashes a demo password exactly like the accounts module does (scrypt:salt:hash).
async function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString("hex");
    const derivedKey = await scryptAsync(password, salt, 64);
    return `scrypt:${salt}:${derivedKey.toString("hex")}`;
}

// Inserts one demo account (user+account+profile+wallet) if the phone is new.
async function seedAccount(client, { fullName, phone, role, verificationLevel }) {
    const existing = await client.query("SELECT account_id FROM account a JOIN app_user u USING (user_id) WHERE u.phone = $1", [phone]);
    if (existing.rows[0]) {
        return existing.rows[0].account_id;
    }

    const passwordHash = await hashPassword("DemoPass123!");
    const user = await client.query(
        "INSERT INTO app_user (full_name, phone, password_hash) VALUES ($1, $2, $3) RETURNING user_id",
        [fullName, phone, passwordHash]
    );
    const account = await client.query(
        "INSERT INTO account (user_id, role) VALUES ($1, $2) RETURNING account_id",
        [user.rows[0].user_id, role]
    );
    const accountId = account.rows[0].account_id;

    if (role === "CUSTOMER") {
        await client.query(
            "INSERT INTO customer (account_id, verification_level) VALUES ($1, $2)",
            [accountId, verificationLevel || "BASIC"]
        );
    }
    if (role === "CUSTOMER" || role === "AGENT") {
        await client.query("INSERT INTO wallet (account_id) VALUES ($1)", [accountId]);
    }
    return accountId;
}

// Seeds demo accounts and Sara's completed payment (once, by reference).
async function seedDemoData(pool) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        const saraId = await seedAccount(client, { fullName: "Sara Ahmed", phone: "01000000001", role: "CUSTOMER", verificationLevel: "BASIC" });
        const omarId = await seedAccount(client, { fullName: "Omar Khalil", phone: "01000000002", role: "CUSTOMER", verificationLevel: "VERIFIED" });
        const minaId = await seedAccount(client, { fullName: "Mina Agent", phone: "01000000003", role: "AGENT" });
        await seedAccount(client, { fullName: "Mona Support", phone: "01000000004", role: "SUPPORT_EMPLOYEE" });
        const adamId = await seedAccount(client, { fullName: "Adam Admin", phone: "01000000005", role: "ADMIN" });
        void omarId;

        const saraWallet = await client.query("SELECT wallet_id FROM wallet WHERE account_id = $1", [saraId]);
        const saraWalletId = saraWallet.rows[0].wallet_id;

        const existingPayment = await client.query(
            "SELECT payment_id FROM payment WHERE payment_reference = 'PAY-DEMO-0001'"
        );

        if (!existingPayment.rows[0]) {
            // Top-up 1000.00, then a completed 350.00 + 2.50 ElectroCo payment.
            const topUp = await client.query(
                `INSERT INTO wallet_top_up (customer_account_id, wallet_id, amount, method, status)
                 VALUES ($1, $2, 1000.00, 'CARD', 'COMPLETED') RETURNING top_up_id`,
                [saraId, saraWalletId]
            );
            await client.query(
                `INSERT INTO ledger_entry (wallet_id, top_up_id, amount, entry_type, description)
                 VALUES ($1, $2, 1000.00, 'TOP_UP', 'Wallet top-up via CARD (demo seed)')`,
                [saraWalletId, topUp.rows[0].top_up_id]
            );

            const inquiry = await client.query(
                `INSERT INTO bill_inquiry (customer_account_id, service_id, bill_amount, service_fee, total_amount)
                 VALUES ($1, '20000000-0000-4000-8000-000000000001', 350.00, 2.50, 352.50)
                 RETURNING inquiry_id`,
                [saraId]
            );

            const payment = await client.query(
                `INSERT INTO payment
                    (inquiry_id, customer_account_id, agent_account_id, wallet_id, service_id,
                     payment_reference, biller_reference, idempotency_key,
                     bill_amount, service_fee, total_amount, status, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, '20000000-0000-4000-8000-000000000001',
                         'PAY-DEMO-0001', 'EC-DEMO-0001', 'demo-seed-0001',
                         350.00, 2.50, 352.50, 'COMPLETED', now(), now())
                 RETURNING payment_id`,
                [inquiry.rows[0].inquiry_id, saraId, minaId, saraWalletId]
            );
            const paymentId = payment.rows[0].payment_id;

            await client.query(
                `INSERT INTO ledger_entry (wallet_id, payment_id, amount, entry_type, description)
                 VALUES ($1, $2, -352.50, 'HOLD', 'Funds held for payment (demo seed)')`,
                [saraWalletId, paymentId]
            );
            await client.query(
                `INSERT INTO ledger_entry (wallet_id, payment_id, amount, entry_type, description)
                 VALUES ($1, $2, -352.50, 'CAPTURE', 'Held funds captured on biller confirmation (demo seed)')`,
                [saraWalletId, paymentId]
            );

            const commission = await client.query(
                `INSERT INTO commission (payment_id, agent_account_id, rate, amount, status, credited_at)
                 VALUES ($1, $2, 40.0000, 1.00, 'CREDITED', now()) RETURNING commission_id`,
                [paymentId, minaId]
            );
            const minaWallet = await client.query("SELECT wallet_id FROM wallet WHERE account_id = $1", [minaId]);
            await client.query(
                `INSERT INTO ledger_entry (wallet_id, payment_id, commission_id, amount, entry_type, description)
                 VALUES ($1, $2, $3, 1.00, 'COMMISSION_CREDIT', 'Agent commission for completed payment (demo seed)')`,
                [minaWallet.rows[0].wallet_id, paymentId, commission.rows[0].commission_id]
            );

            const steps = [
                ["INITIATED", null, "INITIATED"],
                ["FUNDS_HELD", "INITIATED", "FUNDS_HELD"],
                ["SENT_TO_BILLER", "FUNDS_HELD", "SENT_TO_BILLER"],
                ["COMPLETED", "SENT_TO_BILLER", "COMPLETED"]
            ];
            for (const [eventType, previousStatus, newStatus] of steps) {
                await client.query(
                    `INSERT INTO payment_event (payment_id, event_type, previous_status, new_status, occurred_at)
                     VALUES ($1, $2, $3, $4, now() - interval '2 seconds')`,
                    [paymentId, eventType, previousStatus, newStatus]
                );
            }

            for (const action of ["PAYMENT_INITIATED", "PAYMENT_FUNDS_HELD", "PAYMENT_SENT_TO_BILLER", "PAYMENT_COMPLETED"]) {
                await client.query(
                    `INSERT INTO audit_log (actor_account_id, payment_id, action, target_type, target_id, reason, occurred_at)
                     VALUES ($1, $2, $3, 'Payment', 'PAY-DEMO-0001', 'Demo seed payment', now() - interval '2 seconds')`,
                    [saraId, paymentId, action]
                );
            }

            for (const channel of ["SMS", "PUSH"]) {
                const notification = await client.query(
                    `INSERT INTO notification
                        (payment_id, recipient_account_id, event_type, channel, status, message, retry_count, sent_at)
                     VALUES ($1, $2, 'PAYMENT_COMPLETED', $3, 'SENT',
                             'Payment PAY-DEMO-0001 completed: 350.00 EGP bill + 2.50 EGP fee', 0, now())
                     RETURNING notification_id`,
                    [paymentId, saraId, channel]
                );
                await client.query(
                    `INSERT INTO notification_attempt (notification_id, attempt_number, result, provider_message_id)
                     VALUES ($1, 1, 'SUCCESS', $2)`,
                    [notification.rows[0].notification_id, `demo-${channel.toLowerCase()}-1`]
                );
            }
        }

        await client.query(
            `INSERT INTO audit_log (actor_account_id, action, target_type, target_id, reason)
             VALUES ($1, 'DEMO_SEED_APPLIED', 'Database', 'seed-demo', 'Demo accounts and payment seeded idempotently')`,
            [adamId]
        );

        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }

    // After the commit: the settlement service reads the demo payment on its
    // own connections, so it must already be visible.
    await seedReconciliationDemo();
    console.log("Demo seed applied (accounts 01000000001-01000000005 / DemoPass123!).");
}

// Two settlement batches for the Reconciliation console, one clean and one
// with real problems to solve (wrong amount + unknown reference). Idempotent:
// the submission id is a content hash, so a re-run returns the existing
// reports instead of duplicating them.
async function seedReconciliationDemo() {
    const reconciliation = require("../src/modules/reconciliation");
    const pool = require("../src/db/pool");

    const admin = await pool.query(
        "SELECT a.account_id FROM account a JOIN app_user u ON u.user_id = a.user_id WHERE u.phone = '01000000005'"
    );
    const actorAccountId = admin.rows[0]?.account_id || null;
    const billerId = "10000000-0000-4000-8000-000000000001"; // seeded ElectroCo

    const demoBatches = [
        {
            billerId,
            settlementDate: "2026-12-18",
            fileName: "demo-electroco-clean.json",
            entries: [
                { paymentReference: "PAY-DEMO-0001", billerReference: "EC-DEMO-0001", amountEGP: "350.00", paymentResult: "PAID" }
            ]
        },
        {
            billerId,
            settlementDate: "2026-12-18",
            fileName: "demo-electroco-problems.json",
            entries: [
                { paymentReference: "PAY-DEMO-0001", billerReference: "EC-DEMO-0001", amountEGP: "351.00", paymentResult: "PAID" },
                { paymentReference: "PAY-NOT-A-REAL-REF", billerReference: "EC-999", amountEGP: "10.00", paymentResult: "PAID" }
            ]
        }
    ];

    for (const settlement of demoBatches) {
        try {
            await reconciliation.submitSettlement(settlement, { actorAccountId });
        } catch (error) {
            // A missing demo payment (partial DB) must never stop the app.
            console.error(`Demo reconciliation seed skipped (${settlement.fileName}): ${error.message}`);
        }
    }
}

module.exports = { seedDemoData };
