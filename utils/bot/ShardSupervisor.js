'use strict';

const { setTimeout: sleep } = require('timers/promises');
const { calculateReshardTarget } = require('./resharding');

const DEFAULT_CONFIG = Object.freeze({
    reshardCheckIntervalMs: 60 * 60 * 1000,
    guildsPerShard: 2500,
    reshardThreshold: 0.8,
    reshardDelayMs: 5500,
    reshardTimeoutMs: 60000,
    maxSpawnRetries: 5
});

/**
 * Supervises Discord ShardingManager lifecycle, retry backoff, auto-resharding, and shutdown.
 */
class ShardSupervisor {
    constructor({
        manager,
        token,
        fetchRecommendedShards,
        sleepFn = sleep,
        calcReshardTarget = calculateReshardTarget,
        autoReshard = false,
        config = {}
    }) {
        this.manager = manager;
        this.token = token;
        this.fetchRecommendedShards = fetchRecommendedShards;
        this.sleep = sleepFn;
        this.calcReshardTarget = calcReshardTarget;
        this.autoReshard = Boolean(autoReshard);
        this.config = { ...DEFAULT_CONFIG, ...config };
        this.reshardingInProgress = false;
        this.shuttingDown = false;
        this.reshardInterval = null;
    }

    attachShardLogging() {
        this.manager.on('shardCreate', shard => {
            console.log(`[ShardManager] Shard ${shard.id} launched (PID will follow)`);

            shard.on('ready', () => console.log(`[ShardManager] Shard ${shard.id} ready`));
            shard.on('disconnect', () => console.warn(`[ShardManager] ⚠️  Shard ${shard.id} disconnected`));
            shard.on('reconnecting', () => console.log(`[ShardManager] Shard ${shard.id} reconnecting...`));
            shard.on('death', proc => {
                console.error(`[ShardManager] ❌ Shard ${shard.id} died (exit ${proc?.exitCode ?? 'unknown'})`);
            });
            shard.on('error', error => console.error(`[ShardManager] Shard ${shard.id} error:`, error));
        });
    }

    getRetryAfterMs(error) {
        const retryAfter = error?.headers?.get?.('retry-after');
        const retryAfterSeconds = Number(retryAfter);
        if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
            return Math.ceil(retryAfterSeconds * 1000);
        }
        return null;
    }

    safeKillShard(shard) {
        if (!shard) return;
        if (!shard.process && !shard.worker) {
            shard.ready = false;
            return;
        }

        try {
            shard.kill();
        } catch (error) {
            console.warn(`[ShardManager] Ignoring error while stopping shard ${shard.id}:`, error.message);
        }
    }

    stopAllManagedShards() {
        for (const [, shard] of this.manager.shards) {
            this.safeKillShard(shard);
        }
        this.manager.shards.clear();
    }

    async spawnWithRetry(options) {
        const { maxSpawnRetries } = this.config;
        for (let attempt = 1; attempt <= maxSpawnRetries; attempt += 1) {
            try {
                return await this.manager.spawn(options);
            } catch (error) {
                const retryAfterMs = this.getRetryAfterMs(error);
                if (error?.status !== 429 || !retryAfterMs || attempt === maxSpawnRetries) {
                    throw error;
                }

                if (this.manager.shards.size > 0) {
                    console.warn(
                        `[ShardManager] Stopping ${this.manager.shards.size} partial shard(s) before retry...`
                    );
                    this.stopAllManagedShards();
                }

                const delayMs = retryAfterMs + 1000;
                console.warn(
                    `[ShardManager] Gateway rate limited while spawning; retrying in ${delayMs}ms `
                    + `(attempt ${attempt}/${maxSpawnRetries})`
                );
                await this.sleep(delayMs);
            }
        }
    }

    async reshardTo(targetShards) {
        console.log(`[AutoScale] Stopping ${this.manager.shards.size} shard(s) before resharding...`);
        this.stopAllManagedShards();
        this.manager.totalShards = targetShards;
        this.manager.shardList = [...Array(targetShards).keys()];

        console.log(`[AutoScale] Spawning ${targetShards} shard(s)...`);
        await this.spawnWithRetry({
            amount: targetShards,
            delay: this.config.reshardDelayMs,
            timeout: this.config.reshardTimeoutMs
        });
    }

    async checkReshardNeeded() {
        if (this.reshardingInProgress || this.shuttingDown) {
            return;
        }

        try {
            const guildCounts = await this.manager.fetchClientValues('guilds.cache.size');
            const totalGuilds = guildCounts.reduce((sum, count) => sum + count, 0);
            const currentShards = this.manager.totalShards;
            const capacity = currentShards * this.config.guildsPerShard;
            const usage = totalGuilds / capacity;

            let discordRecommended = 0;
            try {
                discordRecommended = await this.fetchRecommendedShards(this.token);
            } catch (error) {
                console.warn('[AutoScale] Could not fetch Discord shard recommendation:', error.message || error.status);
            }

            const recommended = this.calcReshardTarget({
                totalGuilds,
                currentShards,
                guildsPerShard: this.config.guildsPerShard,
                threshold: this.config.reshardThreshold,
                discordRecommended
            });

            console.log(
                `[AutoScale] ${totalGuilds} guilds across ${currentShards} shard(s) `
                + `(${Math.round(usage * 100)}% capacity, target ${recommended})`
            );

            if (recommended <= currentShards) {
                return;
            }

            if (this.autoReshard) {
                this.reshardingInProgress = true;
                try {
                    console.log(
                        `[AutoScale] Resharding: ${currentShards} -> ${recommended} shard(s) `
                        + `(${totalGuilds} guilds, Discord recommends ${discordRecommended})`
                    );
                    await this.reshardTo(recommended);
                    console.log('[AutoScale] Reshard complete');
                } finally {
                    this.reshardingInProgress = false;
                }
            } else {
                console.warn(
                    `[AutoScale] Reshard recommended: ${currentShards} -> ${recommended} shard(s) `
                    + `(${totalGuilds} guilds, ${Math.round(usage * 100)}% capacity, `
                    + `Discord recommends ${discordRecommended}). `
                    + 'Restart the bot to apply, or set AUTO_RESHARD=true to auto-reshard.'
                );
            }
        } catch (error) {
            console.error('[AutoScale] Error during reshard check:', error.message);
        }
    }

    async start() {
        this.attachShardLogging();
        console.log('[ShardManager] Spawning shards (totalShards: auto)...');
        await this.spawnWithRetry({ timeout: this.config.reshardTimeoutMs });
        console.log(`[ShardManager] ✅ All ${this.manager.totalShards} shard(s) launched`);

        this.reshardInterval = setInterval(
            () => void this.checkReshardNeeded(),
            this.config.reshardCheckIntervalMs
        );
        this.reshardInterval.unref?.();
    }

    shutdown(signal) {
        if (this.shuttingDown) return;
        this.shuttingDown = true;

        if (this.reshardInterval) {
            clearInterval(this.reshardInterval);
            this.reshardInterval = null;
        }

        console.log(`[ShardManager] Received ${signal}; shutting down all shards...`);
        try {
            this.stopAllManagedShards();
        } catch (error) {
            console.error('[ShardManager] Error during shutdown:', error.message);
        }
    }
}

module.exports = {
    ShardSupervisor,
    DEFAULT_CONFIG
};
