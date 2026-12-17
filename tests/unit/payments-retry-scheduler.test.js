const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createUnknownRetryScheduler } = require("../../src/modules/payments/retry/retry-scheduler");

// Records the interval registration so tests can fire ticks by hand.
function fakeTimers() {
    const registered = [];
    const cleared = [];
    return {
        registered,
        cleared,
        setIntervalImpl: (fn, ms) => {
            const handle = { fn, ms };
            registered.push(handle);
            return handle;
        },
        clearIntervalImpl: (handle) => cleared.push(handle)
    };
}

test("runs one sweep per tick and stops cleanly", async () => {
    const timers = fakeTimers();
    const runs = [];
    const scheduler = createUnknownRetryScheduler({
        intervalMs: 60000,
        runAll: async () => {
            runs.push("sweep");
            return ["payment-1"];
        },
        ...timers
    });

    scheduler.start();
    assert.equal(timers.registered.length, 1);
    assert.equal(timers.registered[0].ms, 60000);

    const result = await timers.registered[0].fn();
    assert.deepEqual(result, ["payment-1"]);
    assert.equal(runs.length, 1);

    scheduler.stop();
    assert.deepEqual(timers.cleared, [timers.registered[0]]);

    scheduler.stop(); // idempotent
    assert.equal(timers.cleared.length, 1);
});

test("a slow sweep is never overlapped by the next tick", async () => {
    const timers = fakeTimers();
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    let started = 0;
    const scheduler = createUnknownRetryScheduler({
        intervalMs: 1000,
        runAll: async () => {
            started += 1;
            await gate;
            return [];
        },
        ...timers
    });
    scheduler.start();

    const first = timers.registered[0].fn();
    const second = await timers.registered[0].fn(); // while the first is in flight
    assert.deepEqual(second, [], "overlapping tick is skipped");
    assert.equal(started, 1);
    assert.equal(scheduler.isRunning(), true);

    release();
    await first;
    assert.equal(scheduler.isRunning(), false);

    await timers.registered[0].fn(); // after completion the sweep runs again
    assert.equal(started, 2);
});

test("a failing sweep is reported and never crashes the scheduler", async () => {
    const timers = fakeTimers();
    const errors = [];
    let attempts = 0;
    const scheduler = createUnknownRetryScheduler({
        intervalMs: 1000,
        runAll: async () => {
            attempts += 1;
            if (attempts === 1) throw Object.assign(new Error("db down"), { code: "ECONNRESET" });
            return ["ok"];
        },
        onError: (error) => errors.push(error.code),
        ...timers
    });
    scheduler.start();

    assert.deepEqual(await timers.registered[0].fn(), []);
    assert.deepEqual(errors, ["ECONNRESET"]);

    assert.deepEqual(await timers.registered[0].fn(), ["ok"]);
    assert.equal(attempts, 2);
});

test("intervalMs = 0 disables scheduling; invalid options fail fast", () => {
    const timers = fakeTimers();
    const disabled = createUnknownRetryScheduler({ intervalMs: 0, runAll: async () => [], ...timers });
    disabled.start();
    assert.equal(timers.registered.length, 0);

    assert.throws(() => createUnknownRetryScheduler({ intervalMs: -1, runAll: async () => [] }), /intervalMs/);
    assert.throws(() => createUnknownRetryScheduler({ intervalMs: 1.5, runAll: async () => [] }), /intervalMs/);
    assert.throws(() => createUnknownRetryScheduler({ intervalMs: 5000 }), /runAll/);
});
