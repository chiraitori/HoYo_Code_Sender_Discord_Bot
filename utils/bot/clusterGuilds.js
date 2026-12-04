'use strict';

function isShardingInProcessError(error) {
    return error?.code === 'ShardingInProcess'
        || error?.name === 'ShardingInProcess'
        || error?.message?.includes('Shards are still being spawned');
}

function wait(delayMs) {
    return new Promise(resolve => setTimeout(resolve, delayMs));
}

async function broadcastEvalWhenReady(
    client,
    evaluator,
    {
        maxAttempts = 60,
        retryDelayMs = 1000,
        context = undefined
    } = {}
) {
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const expectedShardCount = Number(client.shard.count);

            if (Number.isInteger(expectedShardCount) && expectedShardCount > 0) {
                const readyStates = await client.shard.broadcastEval(
                    shardClient => shardClient.isReady()
                );

                if (
                    readyStates.length < expectedShardCount
                    || readyStates.some(isReady => !isReady)
                ) {
                    const readyCount = readyStates.filter(Boolean).length;
                    const error = new Error(
                        `Only ${readyCount}/${expectedShardCount} shards are ready`
                    );
                    error.code = 'ShardingInProcess';
                    throw error;
                }
            }

            const results = await client.shard.broadcastEval(
                evaluator,
                context === undefined ? undefined : { context }
            );

            if (
                Number.isInteger(expectedShardCount)
                && expectedShardCount > 0
                && results.length < expectedShardCount
            ) {
                const error = new Error(
                    `Only ${results.length}/${expectedShardCount} shards are ready`
                );
                error.code = 'ShardingInProcess';
                throw error;
            }

            return results;
        } catch (error) {
            if (!isShardingInProcessError(error)) {
                throw error;
            }

            lastError = error;
            if (attempt === 1 || attempt % 10 === 0) {
                const expected = Number(client.shard?.count);
                const shardLabel = Number.isInteger(expected) && expected > 0
                    ? `all ${expected} shard(s)`
                    : 'all shards';
                console.log(
                    `[ShardManager] Waiting for ${shardLabel} before cross-shard work `
                    + `(${error.message}; attempt ${attempt}/${maxAttempts})...`
                );
            }
            if (attempt < maxAttempts) {
                await wait(retryDelayMs);
            }
        }
    }

    throw lastError;
}

async function getKnownGuildIds(client, retryOptions = undefined) {
    if (!client?.shard) {
        return new Set(client?.guilds?.cache?.keys?.() || []);
    }

    const guildIdsByShard = await broadcastEvalWhenReady(
        client,
        shardClient => Array.from(shardClient.guilds.cache.keys()),
        retryOptions
    );

    return new Set(guildIdsByShard.flat());
}

async function waitForShardsReady(
    client,
    {
        maxAttempts = 60,
        retryDelayMs = 1000
    } = {}
) {
    if (!client?.shard?.broadcastEval) {
        return;
    }

    const expectedShardCount = Number(client.shard.count);
    if (!Number.isInteger(expectedShardCount) || expectedShardCount <= 0) {
        return;
    }

    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const readyStates = await client.shard.broadcastEval(
                shardClient => shardClient.isReady()
            );

            if (
                readyStates.length < expectedShardCount
                || readyStates.some(isReady => !isReady)
            ) {
                const readyCount = readyStates.filter(Boolean).length;
                const error = new Error(
                    `Only ${readyCount}/${expectedShardCount} shards are ready`
                );
                error.code = 'ShardingInProcess';
                throw error;
            }

            return;
        } catch (error) {
            if (!isShardingInProcessError(error)) {
                throw error;
            }

            lastError = error;
            if (attempt === 1 || attempt % 10 === 0) {
                const expected = Number(client.shard?.count);
                const shardLabel = Number.isInteger(expected) && expected > 0
                    ? `all ${expected} shard(s)`
                    : 'all shards';
                console.log(
                    `[ShardManager] Waiting for ${shardLabel} before cross-shard work `
                    + `(${error.message}; attempt ${attempt}/${maxAttempts})...`
                );
            }
            if (attempt < maxAttempts) {
                await wait(retryDelayMs);
            }
        }
    }

    throw lastError;
}

module.exports = {
    getKnownGuildIds,
    broadcastEvalWhenReady,
    waitForShardsReady,
    isShardingInProcessError
};
