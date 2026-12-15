const amqplib = require("amqplib");

const config = require("../../src/config");
const pool = require("../../src/db/pool");
const { getAccountById: defaultGetAccountById } = require("../../src/modules/accounts");
const {
    PAYMENT_EVENT_NAMES,
    EXCHANGE_NAME,
    QUEUE_NAME
} = require("../../src/modules/notifications/events");
const { createNotificationsRepository } = require("./repository");
const { createLogSenders } = require("./senders");
const {
    handlePaymentEvent: defaultHandlePaymentEvent,
    recoverPendingNotifications: defaultRecoverPendingNotifications
} = require("./handler");

// RabbitMQ notifications consumer (M-N3). Importing this module never
// connects; createNotificationsWorker() builds a unit with injectable
// connection/handler/recovery dependencies, start() connects and begins
// consuming, and running this file directly wires the real defaults.
//
// ACK/NACK policy:
// - Handler resolved (including already-SENT skips and active-claim skips,
//   whose recovery is the periodic sweep's job): ACK.
// - Poison (unparseable JSON, invalid event shape, handler validation
//   TypeError/RangeError): logged and ACKed/dropped so a bad message can
//   never loop forever.
// - Transient handler failure (database/infrastructure): logged, brief
//   backoff via the injected sleep, then NACK with requeue so the event
//   is not lost; prefetch 1 keeps this from becoming a hot loop.
//
// Recovery: recoverPendingNotifications runs once at startup and then on
// an interval (default 60s), guarded against overlap, independently of
// RabbitMQ redelivery — acked messages whose claims later expire are
// still discovered from the database. Exactly-once external delivery is
// not claimed (see handler.js crash-window note).

const DEFAULT_RECOVERY_INTERVAL_MS = 60000;
const DEFAULT_RECOVERY_LIMIT = 20;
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

function createNotificationsWorker(dependencies = {}) {
    const logger = dependencies.logger ?? console;
    const sleep = dependencies.sleep ?? defaultSleep;
    const repository = dependencies.repository ?? createNotificationsRepository(dependencies.pool ?? pool);
    const senders = dependencies.senders ?? createLogSenders();
    const getAccountById = dependencies.getAccountById ?? defaultGetAccountById;
    const connectionFactory = dependencies.connectionFactory ?? (() => amqplib.connect(buildRabbitMqUrl()));
    const handlePaymentEvent = dependencies.handlePaymentEvent ?? defaultHandlePaymentEvent;
    const recoverPendingNotifications =
        dependencies.recoverPendingNotifications ?? defaultRecoverPendingNotifications;

    const recoveryIntervalMs = resolvePositiveNumber(
        dependencies.recoveryIntervalMs,
        DEFAULT_RECOVERY_INTERVAL_MS,
        "recoveryIntervalMs"
    );
    const recoveryLimit = resolvePositiveNumber(
        dependencies.recoveryLimit,
        DEFAULT_RECOVERY_LIMIT,
        "recoveryLimit"
    );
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

    const handlerDependencies = {
        repository,
        senders,
        getAccountById,
        sleep,
        clock: dependencies.clock,
        maxAttempts: dependencies.maxAttempts,
        retryDelayMs: dependencies.retryDelayMs,
        claimLeaseMs: dependencies.claimLeaseMs
    };

    let stopping = false;
    let running = false;
    let connection = null;
    let channel = null;
    let consumerTag = null;
    let startedPromise = null;
    let reconnectPromise = null;
    let reconnectAttempts = 0;
    let recoveryTimer = null;
    let recoveryRunning = false;
    let recoveryPromise = null;

    function routingKeyOf(message) {
        return message?.fields?.routingKey ?? "unknown";
    }

    function safeAck(message) {
        try {
            channel?.ack(message);
        } catch (error) {
            logger.error(`Failed to ACK notification message: ${error?.message ?? error}`);
        }
    }

    function safeNackRequeue(message) {
        try {
            channel?.nack(message, false, true);
        } catch (error) {
            logger.error(`Failed to NACK notification message: ${error?.message ?? error}`);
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
                `Dropping poison notification message (routingKey=${routingKeyOf(message)}): invalid JSON`
            );
            safeAck(message);
            return;
        }

        const invalidShape =
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            !PAYMENT_EVENT_NAMES.includes(parsed.name) ||
            !parsed.payload ||
            typeof parsed.payload !== "object" ||
            Array.isArray(parsed.payload);

        if (invalidShape) {
            logger.error(
                `Dropping poison notification message (routingKey=${routingKeyOf(message)}): invalid event shape`
            );
            safeAck(message);
            return;
        }

        try {
            await handlePaymentEvent({ name: parsed.name, payload: parsed.payload }, handlerDependencies);
            safeAck(message);
        } catch (error) {
            // Permanent failures are ACKed/dropped: validation errors and
            // PostgreSQL integrity-constraint violations (SQLSTATE 23xxx,
            // e.g. a payment reference that does not exist) can never
            // succeed on redelivery. Everything else is treated as
            // transient and requeued (not lost) after a backoff.
            const isIntegrityViolation =
                typeof error?.code === "string" && error.code.startsWith("23");

            if (error instanceof TypeError || error instanceof RangeError || isIntegrityViolation) {
                logger.error(
                    `Dropping poison notification message (routingKey=${routingKeyOf(message)}): ${error.message}`
                );
                safeAck(message);
                return;
            }

            logger.error(
                `Transient notification handling failure (routingKey=${routingKeyOf(message)}): ${
                    error?.message ?? error
                }; requeueing after backoff`
            );
            await sleep(reconnectBaseDelayMs);
            safeNackRequeue(message);
        }
    }

    function runRecoveryOnce() {
        if (recoveryRunning) {
            return recoveryPromise ?? Promise.resolve();
        }

        recoveryRunning = true;
        recoveryPromise = (async () => {
            try {
                const result = await recoverPendingNotifications(handlerDependencies, { limit: recoveryLimit });
                logger.log(`Notification recovery sweep processed ${result?.recovered ?? 0} notification(s)`);
            } catch (error) {
                logger.error(`Notification recovery failed: ${error?.message ?? error}`);
            } finally {
                recoveryRunning = false;
            }
        })();

        return recoveryPromise;
    }

    function stopRecoveryScheduler() {
        if (recoveryTimer) {
            clearInterval(recoveryTimer);
            recoveryTimer = null;
        }
    }

    function startRecoveryScheduler() {
        if (recoveryTimer || stopping) {
            return;
        }

        void runRecoveryOnce();
        recoveryTimer = setInterval(() => {
            void runRecoveryOnce();
        }, recoveryIntervalMs);

        if (typeof recoveryTimer.unref === "function") {
            recoveryTimer.unref();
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
            stopRecoveryScheduler();

            reconnectPromise = (async () => {
                try {
                    await connectAndConsume();
                } catch (error) {
                    logger.error(`RabbitMQ reconnect failed: ${error?.message ?? error}`);
                } finally {
                    reconnectPromise = null;
                }
            })();
            void reconnectPromise;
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

                for (const routingKey of PAYMENT_EVENT_NAMES) {
                    await channel.bindQueue(QUEUE_NAME, EXCHANGE_NAME, routingKey);
                }

                channel.prefetch(1);
                const consumeResult = await channel.consume(QUEUE_NAME, onMessage, { noAck: false });
                consumerTag = consumeResult?.consumerTag ?? null;

                reconnectAttempts = 0;
                running = true;
                startRecoveryScheduler();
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
        stopRecoveryScheduler();

        // A sweep already in flight must finish before stop() resolves:
        // otherwise it can still be querying the database (holding/taking
        // locks) after shutdown, racing whatever runs next.
        if (recoveryPromise) {
            try {
                await recoveryPromise;
            } catch {
                // runRecoveryOnce already logs its own failures.
            }
            recoveryPromise = null;
        }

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
                // See above: shutdown proceeds regardless.
            }
        }

        startedPromise = null;
    }

    return {
        start,
        stop,
        runRecoveryOnce,
        isRunning: () => running
    };
}

function parsePositiveIntEnv(value) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

if (require.main === module) {
    const worker = createNotificationsWorker({
        recoveryIntervalMs: parsePositiveIntEnv(process.env.NOTIFICATION_RECOVERY_INTERVAL_MS),
        recoveryLimit: parsePositiveIntEnv(process.env.NOTIFICATION_RECOVERY_LIMIT),
        claimLeaseMs: parsePositiveIntEnv(process.env.NOTIFICATION_CLAIM_LEASE_MS),
        retryDelayMs: parsePositiveIntEnv(process.env.NOTIFICATION_RETRY_DELAY_MS),
        maxAttempts: parsePositiveIntEnv(process.env.NOTIFICATION_MAX_ATTEMPTS),
        reconnectBaseDelayMs: parsePositiveIntEnv(process.env.RABBITMQ_RECONNECT_BASE_DELAY_MS),
        reconnectMaxDelayMs: parsePositiveIntEnv(process.env.RABBITMQ_RECONNECT_MAX_DELAY_MS)
    });

    let shuttingDown = false;
    const shutdown = async (signal) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.log(`Notifications worker received ${signal}; shutting down`);
        try {
            await worker.stop();
        } catch (error) {
            console.error(`Notifications worker shutdown error: ${error?.message ?? error}`);
        }
        process.exit(0);
    };

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));

    worker.start().catch((error) => {
        console.error(`Notifications worker failed to start: ${error?.message ?? error}`);
        process.exitCode = 1;
    });
}

module.exports = { createNotificationsWorker };
