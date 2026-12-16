const { performance } = require("node:perf_hooks");

const config = require("../../config");

// Builds the system-status service. Dependencies are injectable for tests;
// connectionFactory/queueNames are accepted for the M4 RabbitMQ check and
// are intentionally unused until then. The shared pool is loaded lazily
// (only when none is injected) so importing this module never connects.
function createSystemStatusService(dependencies = {}) {
    const timeoutMs = dependencies.timeoutMs ?? config.systemStatus.timeoutMs;

    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError(`timeoutMs must be a positive finite number, got: ${timeoutMs}`);
    }

    const pool = dependencies.pool ?? require("../../db/pool");
    const now = dependencies.now ?? (() => new Date());
    const nowMs = dependencies.nowMs ?? (() => performance.now());

    // Races an operation against the per-dependency deadline, clearing the
    // timer on settle. This is a backstop alongside pg's query_timeout for
    // the database and the amqplib socket timeout for RabbitMQ (M4).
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

    // TODO(M4): replace this stub with the real RabbitMQ check using the
    // injected connectionFactory and queueNames (passive checkQueue only).
    async function checkRabbitMq() {
        return { status: "DOWN", queues: [] };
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
