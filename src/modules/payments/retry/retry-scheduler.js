// Production trigger for the UNKNOWN re-query sweep (brief: re-query at
// 1/5/15 minutes). retryUnknownPayments() decides per payment whether a
// retry is due; this scheduler just runs the sweep every interval.
// One sweep at a time: a slow run never overlaps the next tick.
// intervalMs = 0 disables the scheduler (tests, or a deployment that runs
// the sweep externally). Timer functions are injectable for unit tests.
function createUnknownRetryScheduler({
    intervalMs = 60000,
    runAll,
    onError = (error) => console.error("UNKNOWN retry sweep failed:", error?.code || error?.message || error),
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval
} = {}) {
    if (typeof runAll !== "function") {
        throw new TypeError("runAll must be a function");
    }
    if (!Number.isInteger(intervalMs) || intervalMs < 0) {
        throw new TypeError("intervalMs must be a non-negative integer");
    }

    let timer = null;
    let running = false;

    // Runs one sweep unless one is already in flight; never throws.
    async function runNow() {
        if (running) {
            return [];
        }
        running = true;
        try {
            return await runAll();
        } catch (error) {
            onError(error);
            return [];
        } finally {
            running = false;
        }
    }

    function start() {
        if (timer || intervalMs === 0) {
            return;
        }
        // Returning the promise lets tests observe each tick; setInterval
        // itself ignores the value in production.
        timer = setIntervalImpl(() => runNow(), intervalMs);
        // Never keep the process alive just for retries (server shutdown).
        if (timer && typeof timer.unref === "function") {
            timer.unref();
        }
    }

    function stop() {
        if (timer) {
            clearIntervalImpl(timer);
            timer = null;
        }
    }

    return { start, stop, runNow, isRunning: () => running };
}

module.exports = { createUnknownRetryScheduler };
