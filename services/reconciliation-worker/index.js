const amqplib = require("amqplib");

const config = require("../../src/config");
const reconciliationService = require("../../src/modules/reconciliation/reconciliation.service");
const {
    EXCHANGE_NAME,
    QUEUE_NAME,
    ROUTING_KEY,
    SettlementSubmitted
} = require("../../src/modules/reconciliation/events");
const { handleSettlementSubmitted: defaultHandleSettlementSubmitted } = require("./handler");

// RabbitMQ reconciliation consumer (ADR-003). Importing this module never
// connects; createReconciliationWorker() builds a unit with injectable
// connection/handler dependencies, start() connects and begins consuming,
// and running this file directly wires the real defaults.
//
// ACK/NACK policy (mirrors the notifications worker):
// - Handler resolved: ACK (batch + report already committed atomically).
// - Poison (unparseable JSON, invalid event shape, handler validation
//   TypeError/RangeError, HTTP 4xx from the service, PostgreSQL integrity
//   violations): logged and ACKed/dropped so a bad settlement can never
//   loop forever.
// - Transient handler failure (database/broker down): logged, brief
//   backoff via the injected sleep, then NACK with requeue so the
//   settlement submission is not lost; prefetch 1 prevents hot loops.

const DEFAULT_RECONNECT_BASE_DELAY_MS = 1000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10;

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildRabbitMqUrl() {
    const { host, port, user, password } = config.rabbitmq;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
}

function resolvePositiveNumber(value, fallback, name) {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new TypeError(`${name} must be a positive number`);
    }
    return value;
}

function createReconciliationWorker(dependencies = {}) {
    const logger = dependencies.logger ?? console;
    const sleep = dependencies.sleep ?? defaultSleep;
    const submitSettlement = dependencies.submitSettlement ?? reconciliationService.submitSettlement;
    const handleSettlementSubmitted = dependencies.handleSettlementSubmitted ?? defaultHandleSettlementSubmitted;
    const connectionFactory = dependencies.connectionFactory ?? (() => amqplib.connect(buildRabbitMqUrl()));

    const reconnectBaseDelayMs = resolvePositiveNumber(
        dependencies.reconnectBaseDelayMs,
        DEFAULT_RECONNECT_BASE_DELAY_MS,
        "reconnectBaseDelayMs"
    );
    const reconnectMaxDelayMs = Math.max(
        reconnectBaseDelayMs,
        resolvePositiveNumber(
            dependencies.reconnectMaxDelayMs,
            DEFAULT_RECONNECT_MAX_DELAY_MS,
            "reconnectMaxDelayMs"
        )
    );
    const maxReconnectAttempts = resolvePositiveNumber(
        dependencies.maxReconnectAttempts,
        DEFAULT_MAX_RECONNECT_ATTEMPTS,
        "maxReconnectAttempts"
    );

    const handlerDependencies = dependencies.handleSettlementSubmitted
        ? (dependencies.handlerDependencies ?? { submitSettlement })
        : { submitSettlement };

    let stopping = false;
    let running = false;
    let connection = null;
    let channel = null;
    let consumerTag = null;
    let startedPromise = null;
    let reconnectAttempts = 0;

    function routingKeyOf(message) {
        return message?.fields?.routingKey ?? "unknown";
    }

    function safeAck(message) {
        try {
            channel?.ack(message);
        } catch (error) {
            logger.error(`Failed to ACK settlement message: ${error?.message ?? error}`);
        }
    }

    function safeNackRequeue(message) {
        try {
            channel?.nack(message, false, true);
        } catch (error) {
            logger.error(`Failed to NACK settlement message: ${error?.message ?? error}`);
        }
    }

    async function onMessage(message) {
        if (!message) {
            return;
        }

        let parsed;
        try {
            parsed = JSON.parse(message.content.toString("utf8"));
        } catch {
            logger.error(
                `Dropping poison settlement message (routingKey=${routingKeyOf(message)}): invalid JSON`
            );
            safeAck(message);
            return;
        }

        const invalidShape =
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            (("name" in parsed || "payload" in parsed) &&
                (parsed.name !== SettlementSubmitted ||
                 !parsed.payload ||
                 typeof parsed.payload !== "object" ||
                 Array.isArray(parsed.payload)));

        if (invalidShape) {
            logger.error(
                `Dropping poison settlement message (routingKey=${routingKeyOf(message)}): invalid event shape`
            );
            safeAck(message);
            return;
        }

        const event = "payload" in parsed ? { name: parsed.name, payload: parsed.payload } : parsed;

        try {
            await handleSettlementSubmitted(event, handlerDependencies);
            safeAck(message);
        } catch (error) {
            const isIntegrityViolation =
                typeof error?.code === "string" && error.code.startsWith("23");
            const isClientError =
                typeof error?.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500;

            if (error instanceof TypeError || error instanceof RangeError || isClientError || isIntegrityViolation) {
                logger.error(
                    `Dropping poison settlement message (routingKey=${routingKeyOf(message)}): ${error.message}`
                );
                safeAck(message);
                return;
            }

            logger.error(
                `Transient settlement handling failure (routingKey=${routingKeyOf(message)}): ${
                    error?.message ?? error
                }; requeueing after backoff`
            );
            await sleep(reconnectBaseDelayMs);
            safeNackRequeue(message);
        }
    }

    function backoffDelayForAttempt(attempt) {
        return Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * 2 ** (attempt - 1));
    }

    function attachConnectionHandlers(candidate) {
        candidate.on("error", (error) => {
            logger.error(`RabbitMQ connection error: ${error?.message ?? error}`);
        });

        candidate.on("close", () => {
            if (stopping || connection !== candidate) {
                return;
            }
            logger.error("RabbitMQ connection closed; will reconnect with backoff");
            channel = null;
            consumerTag = null;
            connection = null;
            running = false;
            connectAndConsume().catch((error) => {
                logger.error(`RabbitMQ reconnect failed: ${error?.message ?? error}`);
            });
        });
    }

    async function connectAndConsume() {
        while (!stopping) {
            try {
                connection = await connectionFactory();
                attachConnectionHandlers(connection);

                channel = await connection.createChannel();
                await channel.assertExchange(EXCHANGE_NAME, "direct", { durable: true });
                await channel.assertQueue(QUEUE_NAME, { durable: true });
                await channel.bindQueue(QUEUE_NAME, EXCHANGE_NAME, ROUTING_KEY);

                channel.prefetch(1);
                const consumeResult = await channel.consume(QUEUE_NAME, onMessage, { noAck: false });
                consumerTag = consumeResult?.consumerTag ?? null;

                reconnectAttempts = 0;
                running = true;
                return;
            } catch (error) {
                channel = null;
                consumerTag = null;
                connection = null;

                if (stopping) {
                    return;
                }

                reconnectAttempts += 1;
                logger.error(
                    `RabbitMQ connection attempt ${reconnectAttempts} failed: ${error?.message ?? error}`
                );

                if (reconnectAttempts > maxReconnectAttempts) {
                    running = false;
                    throw error;
                }

                await sleep(backoffDelayForAttempt(reconnectAttempts));
            }
        }
    }

    async function start() {
        if (startedPromise) {
            return startedPromise;
        }
        stopping = false;
        startedPromise = connectAndConsume().catch((error) => {
            startedPromise = null;
            throw error;
        });
        return startedPromise;
    }

    async function stop() {
        stopping = true;
        const activeChannel = channel;
        const activeConnection = connection;
        const activeConsumerTag = consumerTag;
        channel = null;
        connection = null;
        consumerTag = null;
        running = false;

        if (activeChannel) {
            if (activeConsumerTag && typeof activeChannel.cancel === "function") {
                try {
                    await activeChannel.cancel(activeConsumerTag);
                } catch {
                    // Channel may already be closing; close() below is the backstop.
                }
            }
            try {
                await activeChannel.close();
            } catch {
                // Nothing useful can be done with a broken channel during shutdown.
            }
        }

        if (activeConnection) {
            try {
                await activeConnection.close();
            } catch {
                // Shutdown proceeds regardless.
            }
        }

        startedPromise = null;
    }

    return { start, stop, isRunning: () => running };
}

function parsePositiveIntEnv(value) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

if (require.main === module) {
    const worker = createReconciliationWorker({
        reconnectBaseDelayMs: parsePositiveIntEnv(process.env.RABBITMQ_RECONNECT_BASE_DELAY_MS),
        reconnectMaxDelayMs: parsePositiveIntEnv(process.env.RABBITMQ_RECONNECT_MAX_DELAY_MS)
    });

    let shuttingDown = false;
    const shutdown = async (signal) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.log(`Reconciliation worker received ${signal}; shutting down`);
        try {
            await worker.stop();
        } catch (error) {
            console.error(`Reconciliation worker shutdown error: ${error?.message ?? error}`);
        }
        process.exit(0);
    };

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));

    worker.start().catch((error) => {
        console.error(`Reconciliation worker failed to start: ${error?.message ?? error}`);
        process.exitCode = 1;
    });
}

module.exports = { createReconciliationWorker };
