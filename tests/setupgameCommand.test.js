'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType } = require('discord.js');

test('setupgame registers Petit Planet role, thread, and opt-in flag without overwriting other games', async () => {
    const configPath = require.resolve('../models/Config');
    const settingsPath = require.resolve('../models/Settings');
    const guildRecordsPath = require.resolve('../utils/guild/guildRecords');
    const setupgamePath = require.resolve('../commands/setupgame');

    const prevConfig = require.cache[configPath];
    const prevSettings = require.cache[settingsPath];
    const prevGuildRecords = require.cache[guildRecordsPath];

    let capturedConfigUpdate = null;
    let capturedSettingsUpdate = null;

    require.cache[configPath] = {
        id: configPath,
        filename: configPath,
        loaded: true,
        exports: {
            findOne: () => ({
                sort: async () => ({
                    guildId: '123456789012345678',
                    channel: '223456789012345678',
                    genshinRole: '111111111111111111'
                })
            }),
            findOneAndUpdate: async (_filter, update) => {
                capturedConfigUpdate = update;
                return {
                    _id: 'cfg-1',
                    guildId: '123456789012345678',
                    channel: '223456789012345678',
                    genshinRole: '111111111111111111',
                    planetRole: update.$set.planetRole,
                    forumThreads: { planet: update.$set['forumThreads.planet'] }
                };
            }
        }
    };

    require.cache[settingsPath] = {
        id: settingsPath,
        filename: settingsPath,
        loaded: true,
        exports: {
            findOne: () => ({
                sort: async () => ({
                    guildId: '123456789012345678',
                    autoSendEnabled: true,
                    favoriteGames: {
                        enabled: true,
                        games: { genshin: true, hkrpg: false, nap: false }
                    }
                })
            }),
            findOneAndUpdate: async (_filter, update) => {
                capturedSettingsUpdate = update;
                return { _id: 'set-1', guildId: '123456789012345678' };
            }
        }
    };

    require.cache[guildRecordsPath] = {
        id: guildRecordsPath,
        filename: guildRecordsPath,
        loaded: true,
        exports: {
            removeOtherGuildRecords: async () => 0
        }
    };

    const languageManager = require('../utils/games/language');
    languageManager.languageCache.set('123456789012345678', {
        language: 'en',
        timestamp: Date.now()
    });

    delete require.cache[setupgamePath];
    const setupgame = require('../commands/setupgame');

    const replies = [];
    const fakeThread = {
        id: '555555555555555555',
        type: ChannelType.PublicThread,
        permissionsFor: () => ({ has: () => true })
    };

    try {
        const interaction = {
            guildId: '123456789012345678',
            user: { id: '999999999999999999' },
            memberPermissions: { has: () => true },
            guild: {
                id: '123456789012345678',
                name: 'Test Server',
                members: { me: {} }
            },
            deferred: false,
            replied: false,
            deferReply: async () => { interaction.deferred = true; },
            editReply: async payload => { replies.push(payload); },
            reply: async payload => { replies.push(payload); },
            options: {
                getString: key => (key === 'game' ? 'hyg' : null),
                getRole: key => (key === 'role' ? { id: '444444444444444444' } : null),
                getChannel: key => (key === 'thread' ? fakeThread : null),
                getBoolean: () => null
            }
        };

        await setupgame.execute(interaction);

        assert.deepEqual(capturedConfigUpdate.$set, {
            planetRole: '444444444444444444',
            'forumThreads.planet': '555555555555555555'
        });
        assert.deepEqual(capturedSettingsUpdate.$set, {
            'favoriteGames.enabled': true,
            'favoriteGames.games.genshin': true,
            'favoriteGames.games.hkrpg': false,
            'favoriteGames.games.nap': false,
            'favoriteGames.games.hyg': true,
            'autoSendOptions.threads': true
        });
        assert.equal(replies.length, 1);
        const embedJson = replies[0].embeds[0].toJSON();
        assert.ok(embedJson.title.includes('<:pp:1577218067455287440>'));
        assert.ok(embedJson.title.includes('Petit Planet'));
    } finally {
        languageManager.clearGuildCache('123456789012345678');
        delete require.cache[setupgamePath];
        if (prevConfig) require.cache[configPath] = prevConfig; else delete require.cache[configPath];
        if (prevSettings) require.cache[settingsPath] = prevSettings; else delete require.cache[settingsPath];
        if (prevGuildRecords) require.cache[guildRecordsPath] = prevGuildRecords; else delete require.cache[guildRecordsPath];
    }
});
