const amqplib = require("amqplib");
const config = require("../../config");
const { EXCHANGE_NAME, ROUTING_KEY, SettlementSubmitted } = require("./events");
const { resolveSubmissionId } = require("./submission-id");

// RabbitMQ publisher for settlement submissions (ADR-003): for asynchronous
// producers that hand a batch to the reconciliation worker instead of calling
// the synchronous API. Publishing failures are logged and reported (false),
// never thrown into a payment path — settlement submission moves no money.

// Builds the amqp URL from central config (never hardcode hosts/secrets).
function buildRabbitMqUrl() {
    const { host, port, user, password } = config.rabbitmq;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
}

let cachedChannelPromise = null;
let cachedConnection = null;

// Lazily opens one shared channel (asserts the exchange once).
async function getChannel() {
    if (!cachedChannelPromise) {
        cachedChannelPromise = (async () => {
            cachedConnection = await amqplib.connect(buildRabbitMqUrl());
            const channel = await cachedConnection.createChannel();
            await channel.assertExchange(EXCHANGE_NAME, "direct", { durable: true });
            return channel;
        })().catch((error) => {
            cachedChannelPromise = null;
            cachedConnection = null;
            throw error;
        });
    }
    return cachedChannelPromise;
}

// Publishes one SettlementSubmitted envelope { name, payload } where payload
// is the SettlementSubmitRequest shape { billerId, settlementDate, fileName,
// submissionId, entries }. A stable submissionId is stamped into the payload
// (explicit when supplied, otherwise deterministically derived from the
// content) so publisher retries and broker redelivery deduplicate in the
// service instead of creating duplicate batches.
async function publishSettlementSubmitted(payload, dependencies = {}) {
    try {
        const channel = dependencies.channel || await getChannel();
        const stampedPayload = { ...payload, submissionId: resolveSubmissionId(payload) };
        const envelope = { name: SettlementSubmitted, payload: stampedPayload };
        const published = channel.publish(
            EXCHANGE_NAME,
            ROUTING_KEY,
            Buffer.from(JSON.stringify(envelope)),
            { persistent: true, contentType: "application/json" }
        );
        if (published && typeof published.then === "function") {
            await published;
        }
        return true;
    } catch (error) {
        console.error(`Failed to publish SettlementSubmitted: ${error?.message ?? error}`);
        return false;
    }
}

// Closes the shared channel/connection (shutdown and test teardown).
async function closePublisher() {
    const promise = cachedChannelPromise;
    cachedChannelPromise = null;
    try {
        if (promise) {
            const channel = await promise.catch(() => null);
            if (channel) await channel.close().catch(() => {});
        }
    } finally {
        const connection = cachedConnection;
        cachedConnection = null;
        if (connection) await connection.close().catch(() => {});
    }
}

module.exports = { publishSettlementSubmitted, closePublisher };
