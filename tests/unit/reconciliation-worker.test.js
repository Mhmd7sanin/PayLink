const test = require("node:test");
const assert = require("node:assert/strict");

const { handleSettlementSubmitted } = require("../../services/reconciliation-worker/handler");
const { createReconciliationWorker } = require("../../services/reconciliation-worker/index");

const PAYLOAD = {
    billerId: "10000000-0000-4000-8000-000000000001",
    settlementDate: "2026-12-10",
    entries: [
        { paymentReference: "PAY-20261210-000001", billerReference: "EC-000001", amountEGP: "350.00", paymentResult: "PAID" }
    ]
};

function fakeReport() {
    return {
        reportId: "report-1",
        batchId: "batch-1",
        status: "GENERATED",
        discrepancies: [{ discrepancyType: "AMOUNT_MISMATCH" }]
    };
}

test("handleSettlementSubmitted processes a SettlementSubmitted envelope via the injected submitSettlement", async () => {
    const calls = [];
    const result = await handleSettlementSubmitted(
        { name: "SettlementSubmitted", payload: PAYLOAD },
        {
            submitSettlement: async (payload, options) => {
                calls.push({ payload, options });
                return fakeReport();
            }
        }
    );

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].payload, PAYLOAD);
    assert.deepEqual(result, { outcome: "PROCESSED", reportId: "report-1", batchId: "batch-1", discrepancyCount: 1 });
});

test("handleSettlementSubmitted also accepts a bare settlement payload", async () => {
    const result = await handleSettlementSubmitted(PAYLOAD, {
        submitSettlement: async () => ({ reportId: "r2", batchId: "b2", discrepancies: [] })
    });
    assert.equal(result.outcome, "PROCESSED");
    assert.equal(result.discrepancyCount, 0);
});

test("handleSettlementSubmitted rejects an unknown event name", async () => {
    await assert.rejects(
        handleSettlementSubmitted(
            { name: "PaymentCompleted", payload: PAYLOAD },
            { submitSettlement: async () => fakeReport() }
        ),
        { name: "TypeError", message: /SettlementSubmitted/ }
    );
});

function fakeChannel() {
    return {
        acked: [],
        nacked: [],
        onMessage: null,
        async assertExchange() {},
        async assertQueue() {},
        async bindQueue() {},
        prefetch() {},
        async consume(queue, handler) {
            this.onMessage = handler;
            this.queue = queue;
            return { consumerTag: "consumer-1" };
        },
        ack(message) { this.acked.push(message); },
        nack(message, allUpTo, requeue) { this.nacked.push({ message, allUpTo, requeue }); },
        async cancel() {},
        async close() {}
    };
}

function messageOf(body) {
    return { content: Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8"), fields: { routingKey: "SettlementSubmitted" } };
}

async function startedWorker(channel, submitSettlement, extra = {}) {
    const logs = [];
    const worker = createReconciliationWorker({
        connectionFactory: async () => ({
            on() {},
            async createChannel() { return channel; },
            async close() {}
        }),
        submitSettlement,
        sleep: async () => {},
        logger: { log: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(a.join(" ")) },
        ...extra
    });
    await worker.start();
    return worker;
}

test("worker ACKs a successfully processed settlement message", async () => {
    const channel = fakeChannel();
    const worker = await startedWorker(channel, async () => fakeReport());
    try {
        assert.equal(worker.isRunning(), true);
        const message = messageOf({ name: "SettlementSubmitted", payload: PAYLOAD });
        await channel.onMessage(message);
        assert.equal(channel.acked.length, 1);
        assert.equal(channel.acked[0], message);
        assert.equal(channel.nacked.length, 0);
    } finally {
        await worker.stop();
    }
});

test("worker ACKs and drops poison messages (invalid JSON / validation failures) without looping", async () => {
    const channel = fakeChannel();
    let submitCalls = 0;
    const worker = await startedWorker(channel, async () => {
        submitCalls += 1;
        const error = new Error("billerId must be a UUID");
        error.statusCode = 400;
        throw error;
    });
    try {
        await channel.onMessage(messageOf("{not json"));
        assert.equal(channel.acked.length, 1);
        assert.equal(submitCalls, 0);
        assert.equal(channel.nacked.length, 0);

        await channel.onMessage(messageOf({ name: "SettlementSubmitted", payload: PAYLOAD }));
        assert.equal(submitCalls, 1);
        assert.equal(channel.acked.length, 2);
        assert.equal(channel.nacked.length, 0);
    } finally {
        await worker.stop();
    }
});

test("handler preserves submissionId so redelivery deduplicates in the service", async () => {
    const seen = [];
    await handleSettlementSubmitted(
        { name: "SettlementSubmitted", payload: { ...PAYLOAD, submissionId: "evt-dedup-0001" } },
        {
            submitSettlement: async (payload) => {
                seen.push(payload);
                return fakeReport();
            }
        }
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].submissionId, "evt-dedup-0001");
});

test("publisher stamps a stable submissionId and preserves an explicit one", async () => {
    const { publishSettlementSubmitted } = require("../../src/modules/reconciliation/publisher");
    const published = [];
    const channel = {
        publish(exchange, routingKey, buffer) {
            published.push({ exchange, routingKey, envelope: JSON.parse(buffer.toString("utf8")) });
            return true;
        }
    };

    assert.equal(await publishSettlementSubmitted(PAYLOAD, { channel }), true);
    assert.equal(await publishSettlementSubmitted(PAYLOAD, { channel }), true);
    assert.equal(published.length, 2);
    assert.equal(published[0].envelope.name, "SettlementSubmitted");
    assert.ok(published[0].envelope.payload.submissionId);
    assert.equal(published[1].envelope.payload.submissionId, published[0].envelope.payload.submissionId);

    assert.equal(await publishSettlementSubmitted({ ...PAYLOAD, submissionId: "explicit-0001" }, { channel }), true);
    assert.equal(published[2].envelope.payload.submissionId, "explicit-0001");
    assert.equal(published[2].routingKey, "SettlementSubmitted");
});

test("worker NACKs with requeue on transient failures so the settlement is not lost", async () => {
    const channel = fakeChannel();
    const worker = await startedWorker(channel, async () => {
        throw new Error("database connection lost");
    });
    try {
        const message = messageOf({ name: "SettlementSubmitted", payload: PAYLOAD });
        await channel.onMessage(message);
        assert.equal(channel.acked.length, 0);
        assert.equal(channel.nacked.length, 1);
        assert.equal(channel.nacked[0].message, message);
        assert.equal(channel.nacked[0].requeue, true);
    } finally {
        await worker.stop();
    }
});
