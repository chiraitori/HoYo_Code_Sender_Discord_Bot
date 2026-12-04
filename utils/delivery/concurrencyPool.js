'use strict';

/**
 * Runs an async worker across items using a sliding-window worker pool (no batch barriers),
 * preserving input order in Promise.allSettled-compatible result entries.
 */
async function runWithConcurrency(items, concurrency, workerFn) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }

    const limit = Math.max(1, Math.min(Math.floor(Number(concurrency) || 1), items.length));
    const results = new Array(items.length);
    let nextIndex = 0;

    async function runWorker() {
        while (true) {
            const currentIndex = nextIndex;
            nextIndex += 1;
            if (currentIndex >= items.length) {
                return;
            }

            try {
                const value = await workerFn(items[currentIndex], currentIndex);
                results[currentIndex] = { status: 'fulfilled', value };
            } catch (reason) {
                results[currentIndex] = { status: 'rejected', reason };
            }
        }
    }

    await Promise.all(Array.from({ length: limit }, () => runWorker()));
    return results;
}

module.exports = {
    runWithConcurrency
};
