const { performance } = require("node:perf_hooks");

const amqplib = require("amqplib");

const config = require("../../config");
const { QUEUE_NAME } = require("./events");

// Same URL convention as the notifications worker: credentials are
// percent-encoded, the host comes from config (Compose overrides it to
// the rabbitmq service name). The URL is never logged or returned.
function buildRabbitMqUrl() {
    const { host, port, user, password } = config.rabbitmq;
    return `amqp://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}`;
}

// Emergency socket termination, used only after the service deadline has
// expired. amqplib's close() methods wait for protocol CloseOk replies
// with no timeout of their own, so a wedged broker could otherwise keep
// the socket (and the abandoned operation) alive indefinitely. Verified
// against the installed amqplib 2.4.3: connect() resolves a ChannelModel
// whose .connection is the raw Connection (lib/channel_model.js), and
// that Connection's .stream is the underlying net/tls socket passed
// through wrapStream unchanged (lib/connection.js). Injected fakes have
// no such path and are simply skipped.
function destroyUnderlyingSocket(connection) {
    try {
        const stream = connection?.connection?.stream;
        if (stream && typeof stream.destroy === "function" && !stream.destroyed) {
            stream.destroy();
        }
    } catch {
        // Socket already gone or not the real amqplib shape: nothing to do.
    }
}

// Builds the system-status service. Dependencies are injectable for tests;
// the shared pool is loaded lazily (only when none is injected) so
// importing this module never connects to anything.
function createSystemStatusService(dependencies = {}) {
    const timeoutMs = dependencies.timeoutMs ?? config.systemStatus.timeoutMs;

    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError(`timeoutMs must be a positive finite number, got: ${timeoutMs}`);
    }

    const pool = dependencies.pool ?? require("../../db/pool");
    const now = dependencies.now ?? (() => new Date());
    const nowMs = dependencies.nowMs ?? (() => performance.now());
    const connectionFactory =
        dependencies.connectionFactory ??
        ((factoryTimeoutMs) => amqplib.connect(buildRabbitMqUrl(), { timeout: factoryTimeoutMs }));
    const queueNames = Array.isArray(dependencies.queueNames) ? [...dependencies.queueNames] : [QUEUE_NAME];

    // Races an operation against the per-dependency deadline, clearing the
    // timer on settle. This is a backstop alongside pg's query_timeout for
    // the database and the amqplib socket timeout for RabbitMQ.
    async function withDeadline(operation) {
        let timer;
        const deadline = new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("System status dependency check timed out")), timeoutMs);
        });

        try {
            return await Promise.race([operation, deadline]);
        } finally {
            clearTimeout(timer);
        }
    }

    // Pings PostgreSQL with SELECT 1 on the shared pool. Dependency errors
    // are swallowed into a generic DOWN result: raw errors can contain
    // hosts or credentials and must never reach the API response.
    async function checkDatabase() {
        const startedMs = nowMs();

        let query;
        try {
            query = Promise.resolve(pool.query({ text: "SELECT 1", query_timeout: timeoutMs }));
        } catch {
            return { status: "DOWN", latencyMs: null };
        }
        // If the deadline wins, a late rejection must not surface as an
        // unhandled promise rejection.
        query.catch(() => {});

        try {
            await withDeadline(query);
            return { status: "UP", latencyMs: Math.max(0, Math.round(nowMs() - startedMs)) };
        } catch {
            return { status: "DOWN", latencyMs: null };
        }
    }

    // Checks RabbitMQ with one short-lived connection: a separate channel
    // per queue, passive checkQueue only (never assertQueue/assertExchange,
    // so the health check cannot create anything). One deadline bounds the
    // whole check including cleanup. Timeout cleanup is exactly-once per
    // resource: the first close request (timer or finally) wins and later
    // requests reuse the stored promise. On deadline expiry the underlying
    // socket is also destroyed so a wedged graceful close cannot hang.
    // All dependency and cleanup errors collapse into a plain DOWN result.
    async function checkRabbitMq() {
        let connection = null;
        let currentChannel = null;
        let expired = false;
        let connectionClosePromise = null;
        const channelClosePromises = new Map();

        function closeChannelOnce(channel) {
            if (!channel) {
                return Promise.resolve();
            }
            if (!channelClosePromises.has(channel)) {
                channelClosePromises.set(
                    channel,
                    (async () => {
                        try {
                            await channel.close();
                        } catch {
                            // Cleanup errors never mask the health result.
                        }
                    })()
                );
            }
            return channelClosePromises.get(channel);
        }

        function closeConnectionOnce() {
            if (!connection) {
                return Promise.resolve();
            }
            if (!connectionClosePromise) {
                const target = connection;
                connectionClosePromise = (async () => {
                    try {
                        await target.close();
                    } catch {
                        // Cleanup errors never mask the health result.
                    }
                })();
            }
            return connectionClosePromise;
        }

        // Initiates (without awaiting) channel/connection cleanup and then
        // destroys the socket so pending RPCs and closes settle promptly.
        function terminateConnection() {
            if (currentChannel) {
                void closeChannelOnce(currentChannel);
            }
            if (connection) {
                void closeConnectionOnce();
                destroyUnderlyingSocket(connection);
            }
        }

        // A destroyed socket can surface as an 'error' event; this
        // per-request connection has no other handler, and an unhandled
        // 'error' event would crash the process. The RPC outcomes and the
        // deadline already carry the health result.
        function ignoreLateErrors(emitter) {
            if (emitter && typeof emitter.on === "function") {
                emitter.on("error", () => {});
            }
        }

        async function run() {
            try {
                connection = await connectionFactory(timeoutMs);
                ignoreLateErrors(connection);

                if (expired) {
                    terminateConnection();
                    throw new Error("RabbitMQ health check timed out");
                }

                const queues = [];
                for (const queueName of queueNames) {
                    const channel = await connection.createChannel();
                    currentChannel = channel;
                    ignoreLateErrors(channel);

                    if (expired) {
                        terminateConnection();
                        throw new Error("RabbitMQ health check timed out");
                    }

                    try {
                        const info = await channel.checkQueue(queueName);
                        if (
                            !info ||
                            !Number.isInteger(info.messageCount) ||
                            info.messageCount < 0 ||
                            !Number.isInteger(info.consumerCount) ||
                            info.consumerCount < 0
                        ) {
                            throw new Error("RabbitMQ returned malformed queue metrics");
                        }
                        queues.push({
                            name: queueName,
                            messagesReady: info.messageCount,
                            consumers: info.consumerCount
                        });
                    } finally {
                        await closeChannelOnce(channel);
                        if (currentChannel === channel) {
                            currentChannel = null;
                        }
                    }
                }
                return queues;
            } finally {
                await closeConnectionOnce();
            }
        }

        let timer;
        const deadline = new Promise((_resolve, reject) => {
            timer = setTimeout(() => {
                expired = true;
                terminateConnection();
                reject(new Error("RabbitMQ health check timed out"));
            }, timeoutMs);
        });

        const operation = run();
        // If the deadline wins, the operation may settle (or reject) later;
        // keep that late settlement from surfacing as unhandled.
        operation.catch(() => {});

        try {
            const queues = await Promise.race([operation, deadline]);
            return { status: "UP", queues };
        } catch {
            return { status: "DOWN", queues: [] };
        } finally {
            clearTimeout(timer);
        }
    }

    // Aggregates both dependency checks, started in parallel. checkedAt is
    // captured before any check begins.
    async function getSystemStatus() {
        const checkedAt = now().toISOString();
        const [database, rabbitmq] = await Promise.all([checkDatabase(), checkRabbitMq()]);

        return {
            status: database.status === "UP" && rabbitmq.status === "UP" ? "OK" : "DEGRADED",
            checkedAt,
            database,
            rabbitmq
        };
    }

    return { getSystemStatus };
}

module.exports = { createSystemStatusService };
