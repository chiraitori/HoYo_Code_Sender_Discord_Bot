'use strict';

require('dotenv').config();
const path = require('path');
const { ShardingManager, fetchRecommendedShardCount } = require('discord.js');
const { ShardSupervisor } = require('./utils/bot/ShardSupervisor');

const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) {
    console.error('❌ DISCORD_TOKEN is required');
    process.exit(1);
}

const manager = new ShardingManager(path.join(__dirname, 'utils', 'bot', 'bot.js'), {
    token: TOKEN,
    totalShards: 'auto',
    respawn: true
});

const supervisor = new ShardSupervisor({
    manager,
    token: TOKEN,
    fetchRecommendedShards: fetchRecommendedShardCount,
    autoReshard: process.env.AUTO_RESHARD === 'true'
});

(async () => {
    try {
        await supervisor.start();
    } catch (error) {
        console.error('[ShardManager] Failed to spawn shards:', error);
        process.exit(1);
    }
})();

function handleSignal(signal) {
    supervisor.shutdown(signal);
    process.exit(0);
}

process.once('SIGTERM', () => handleSignal('SIGTERM'));
process.once('SIGINT', () => handleSignal('SIGINT'));
