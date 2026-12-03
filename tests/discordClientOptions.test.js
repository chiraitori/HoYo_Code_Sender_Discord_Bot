const assert = require('node:assert/strict');
const test = require('node:test');
const { GatewayIntentBits } = require('discord.js');
const {
    cacheLimits,
    createDiscordClientOptions,
    sweepers
} = require('../utils/discord/discordClientOptions');

function createCache(managerName) {
    const options = createDiscordClientOptions();
    const manager = { name: managerName };
    return options.makeCache(manager, null, manager);
}

test('subscribes only to guild events required by slash commands', () => {
    const options = createDiscordClientOptions();

    assert.deepEqual(options.intents, [GatewayIntentBits.Guilds]);
    assert.equal(options.intents.includes(GatewayIntentBits.GuildMessages), false);
});

test('does not retain messages, reactions, presence, voice state, or unused guild managers', () => {
    for (const managerName of [
        'ApplicationCommandManager',
        'AutoModerationRuleManager',
        'BaseGuildEmojiManager',
        'DMMessageManager',
        'GuildBanManager',
        'GuildEmojiManager',
        'GuildInviteManager',
        'GuildScheduledEventManager',
        'GuildStickerManager',
        'MessageManager',
        'PresenceManager',
        'ReactionManager',
        'ReactionUserManager',
        'StageInstanceManager',
        'ThreadMemberManager',
        'VoiceStateManager'
    ]) {
        assert.equal(createCache(managerName).maxSize, 0, managerName);
    }
});

test('bounds member, user, and thread caches while retaining the bot identity', () => {
    assert.equal(cacheLimits.GuildMemberManager.maxSize, 25);
    assert.equal(cacheLimits.UserManager.maxSize, 500);
    assert.equal(cacheLimits.ThreadManager, 25);

    const client = { user: { id: 'bot-user' } };
    assert.equal(
        cacheLimits.GuildMemberManager.keepOverLimit({ id: 'bot-user', client }),
        true
    );
    assert.equal(
        cacheLimits.GuildMemberManager.keepOverLimit({ id: 'other-user', client }),
        false
    );
});

test('keeps short fallback sweepers for fetched messages and archived threads', () => {
    assert.deepEqual(sweepers.messages, { interval: 300, lifetime: 300 });
    assert.deepEqual(sweepers.threads, { interval: 900, lifetime: 3600 });
});

test('enables Discord enforceNonce deduplication on the client', () => {
    const options = createDiscordClientOptions();
    assert.equal(options.enforceNonce, true);
});
