'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, PermissionFlagsBits } = require('discord.js');

const { SetupCommand } = require('../commands/setup');
const { SetupThreadCommand } = require('../commands/setupthread');
const { CheckChannelsCommand } = require('../commands/checkchannels');
const { DemoAutoSendCommand } = require('../commands/demoautosend');
const { PostCodeCommand } = require('../commands/postcode');
const languageManager = require('../utils/games/language');

const GUILD_ID = '123456789012345678';

function createConfigStore({ config = null, settings = null } = {}) {
    const store = {
        capturedConfigUpdates: [],
        capturedSettingsUpdates: [],
        async findLatestConfig() {
            return config;
        },
        async findLatestSettings() {
            return settings;
        },
        async upsertConfig(_guildId, update) {
            store.capturedConfigUpdates.push(update);
            const setFields = update.$set || update;
            return { saved: { ...(config || {}), ...setFields }, removed: 0 };
        },
        async upsertSettings(_guildId, update) {
            store.capturedSettingsUpdates.push(update);
            return { saved: { ...(settings || {}), ...(update.$set || update) }, removed: 0 };
        }
    };
    return store;
}

function createPermissions(granted = true) {
    return {
        has(required) {
            if (!granted) return false;
            if (Array.isArray(required)) return true;
            return Boolean(required);
        }
    };
}

function createGuildInteraction({
    options = {},
    channelsById = new Map(),
    modalFields = {},
    guildName = 'Petit Planet Test Guild'
} = {}) {
    const replies = [];
    let shownModal = null;

    const interaction = {
        guildId: GUILD_ID,
        user: { id: '999999999999999999' },
        memberPermissions: createPermissions(true),
        client: {
            user: {
                id: 'bot-1',
                displayAvatarURL: () => 'https://example.com/avatar.png'
            },
            channels: {
                cache: channelsById,
                fetch: async id => channelsById.get(id) || null
            }
        },
        guild: {
            id: GUILD_ID,
            name: guildName,
            members: {
                me: { id: 'bot-1', permissions: createPermissions(true) },
                fetchMe: async () => ({ id: 'bot-1', permissions: createPermissions(true) })
            },
            channels: {
                cache: channelsById,
                fetch: async id => channelsById.get(id) || null
            }
        },
        deferred: false,
        replied: false,
        deferReply: async () => { interaction.deferred = true; },
        editReply: async payload => {
            replies.push(payload);
            return payload;
        },
        reply: async payload => {
            interaction.replied = true;
            replies.push(payload);
            return payload;
        },
        showModal: async modal => {
            shownModal = modal;
        },
        options: {
            getString: key => options[key] ?? null,
            getBoolean: key => options[key] ?? null,
            getRole: key => options[key] ?? null,
            getChannel: key => options[key] ?? null
        },
        fields: {
            getTextInputValue: key => modalFields[key] ?? ''
        },
        _replies: replies,
        getShownModal: () => shownModal
    };

    return interaction;
}

function validateOptionOrder(options = [], contextLabel) {
    let seenOptional = false;
    for (const option of options) {
        if (Array.isArray(option.options) && option.options.length > 0) {
            validateOptionOrder(option.options, `${contextLabel}.${option.name}`);
            continue;
        }
        const isRequired = option.required === true;
        if (isRequired && seenOptional) {
            assert.fail(`Slash command ${contextLabel} has required option "${option.name}" after an optional option`);
        }
        if (!isRequired) {
            seenOptional = true;
        }
    }
}

test('All slash commands place required options before optional options and include Petit Planet', () => {
    const commandsDir = path.join(__dirname, '..', 'commands');
    const files = fs.readdirSync(commandsDir).filter(f => f.endsWith('.js'));
    const commandJsonByName = new Map();

    for (const file of files) {
        const command = require(path.join(commandsDir, file));
        const json = command.data.toJSON();
        validateOptionOrder(json.options, `/${json.name}`);
        commandJsonByName.set(json.name, json);
    }

    const setupOpts = commandJsonByName.get('setup').options.map(o => o.name);
    assert.ok(setupOpts.includes('planet_role'));

    const setupThreadOpts = commandJsonByName.get('setupthread').options.map(o => o.name);
    assert.ok(setupThreadOpts.includes('planet_thread'));
    assert.ok(setupThreadOpts.includes('planet_role'));
    for (const opt of commandJsonByName.get('setupthread').options) {
        assert.equal(Boolean(opt.required), false);
    }

    const listCodesChoices = commandJsonByName.get('listcodes').options[0].choices.map(c => c.value);
    assert.ok(listCodesChoices.includes('hyg'));

    const demoChoices = commandJsonByName.get('demoautosend').options[0].choices.map(c => c.value);
    assert.ok(demoChoices.includes('hyg'));

    const favOpts = commandJsonByName.get('favgames').options.map(o => o.name);
    assert.ok(favOpts.includes('planet'));
});

test('/setup accepts planet_role alone (or zero ping roles) and enables Petit Planet opt-in', async () => {
    languageManager.languageCache.set(GUILD_ID, { language: 'en', timestamp: Date.now() });
    try {
        const configStore = createConfigStore();
        const cmd = new SetupCommand({
            configStore,
            channelValidator: async () => ({ isValid: true })
        });

        const channel = { id: 'chan-main', toString: () => '<#chan-main>' };
        const planetRole = { id: 'role-pp', toString: () => '<@&role-pp>' };
        const interaction = createGuildInteraction({
            options: { channel, auto_send: true, planet_role: planetRole }
        });

        await cmd.execute(interaction);

        assert.equal(configStore.capturedConfigUpdates.length, 1);
        assert.equal(configStore.capturedConfigUpdates[0].$set.channel, 'chan-main');
        assert.equal(configStore.capturedConfigUpdates[0].$set.planetRole, 'role-pp');
        assert.equal(configStore.capturedConfigUpdates[0].$set.genshinRole, undefined);
        assert.equal(configStore.capturedSettingsUpdates[0].$set['favoriteGames.games.hyg'], true);
        const embedJson = interaction._replies[0].embeds[0].toJSON();
        assert.ok(embedJson.fields[0].value.includes('Petit Planet'));
        assert.ok(embedJson.fields[0].value.includes('<@&role-pp>'));

        const noRolesInteraction = createGuildInteraction({
            options: { channel, auto_send: false }
        });
        await cmd.execute(noRolesInteraction);
        const noRolesEmbed = noRolesInteraction._replies[0].embeds[0].toJSON();
        assert.ok(noRolesEmbed.fields[0].value.length > 0);
    } finally {
        languageManager.clearGuildCache(GUILD_ID);
    }
});

test('/setupthread requires at least one thread and configures planet_thread independently', async () => {
    languageManager.languageCache.set(GUILD_ID, { language: 'en', timestamp: Date.now() });
    try {
        const configStore = createConfigStore();
        const cmd = new SetupThreadCommand({ configStore });

        const emptyInteraction = createGuildInteraction();
        await cmd.execute(emptyInteraction);
        assert.equal(configStore.capturedConfigUpdates.length, 0);
        assert.ok(emptyInteraction._replies[0].embeds[0].toJSON().title.includes('No Forum Threads'));

        const planetThread = {
            id: 'thread-pp',
            type: ChannelType.PublicThread,
            permissionsFor: () => createPermissions(true)
        };
        const planetRole = { id: 'role-pp', toString: () => '<@&role-pp>' };
        const planetInteraction = createGuildInteraction({
            options: { planet_thread: planetThread, planet_role: planetRole }
        });

        await cmd.execute(planetInteraction);
        assert.equal(configStore.capturedConfigUpdates.length, 1);
        assert.equal(configStore.capturedConfigUpdates[0].$set['forumThreads.planet'], 'thread-pp');
        assert.equal(configStore.capturedConfigUpdates[0].$set.planetRole, 'role-pp');
        assert.equal(configStore.capturedSettingsUpdates[0].$set['favoriteGames.games.hyg'], true);
        const successEmbed = planetInteraction._replies[0].embeds[0].toJSON();
        assert.ok(successEmbed.fields.some(f => f.name.includes('Petit Planet')));
    } finally {
        languageManager.clearGuildCache(GUILD_ID);
    }
});

test('/checkchannels validates main channel, livestream channel, and Petit Planet forum thread', async () => {
    const calls = [];
    const configStore = createConfigStore({
        config: {
            channel: 'ch-main',
            livestreamChannel: 'ch-live',
            forumThreads: { planet: 'th-planet' }
        }
    });
    const cmd = new CheckChannelsCommand({
        configStore,
        channelValidator: async (_client, _guildId, options = {}) => {
            calls.push(options.channelId || 'MAIN');
            if (options.channelId === 'ch-live') {
                return { isValid: false, error: 'Missing permissions in channel' };
            }
            return { isValid: true, error: null };
        }
    });

    const interaction = createGuildInteraction();
    await cmd.execute(interaction);

    assert.deepEqual(calls, ['MAIN', 'ch-live', 'th-planet']);
    const content = interaction._replies[0].content;
    assert.ok(content.includes('<#ch-main>'));
    assert.ok(content.includes('<#ch-live>'));
    assert.ok(content.includes('<#th-planet>'));
    assert.ok(content.includes('Petit Planet Thread'));
    assert.ok(content.includes('Missing permissions in channel'));
});

test('/demoautosend delivers Petit Planet sample codes to forum thread even without main config.channel', async () => {
    languageManager.languageCache.set(GUILD_ID, { language: 'en', timestamp: Date.now() });
    try {
        const sentPayloads = [];
        const threadChannel = {
            id: 'th-planet',
            isThread: () => true,
            permissionsFor: () => createPermissions(true),
            send: async payload => {
                sentPayloads.push(payload);
                return { url: 'https://discord.com/channels/123/456/789' };
            }
        };

        const cmd = new DemoAutoSendCommand({
            configStore: createConfigStore({
                config: {
                    planetRole: 'role-pp',
                    forumThreads: { planet: 'th-planet' }
                },
                settings: { autoSendEnabled: true }
            }),
            channelValidator: async () => {
                throw new Error('channelValidator should not run when no main channel exists');
            }
        });

        const interaction = createGuildInteraction({
            options: { game: 'hyg' },
            channelsById: new Map([['th-planet', threadChannel]])
        });

        await cmd.execute(interaction);

        assert.equal(sentPayloads.length, 1);
        assert.equal(sentPayloads[0].content, '<@&role-pp>');
        const desc = sentPayloads[0].embeds[0].toJSON().description;
        assert.ok(desc.includes('https://planet.hoyoverse.com/en-us/redeem?code=PTPLDEMO123'));
        assert.ok(interaction._replies[0].content.includes('Petit Planet (Thread)'));
    } finally {
        languageManager.clearGuildCache(GUILD_ID);
    }
});

test('/postcode shows Petit Planet placeholder in modal and posts to Petit Planet thread without config.channel', async () => {
    languageManager.languageCache.set(GUILD_ID, { language: 'en', timestamp: Date.now() });
    try {
        const sentPayloads = [];
        const threadChannel = {
            id: 'th-planet',
            type: ChannelType.PublicThread,
            isThread: () => true,
            permissionsFor: () => createPermissions(true),
            send: async payload => {
                sentPayloads.push(payload);
                return { id: 'msg-1' };
            }
        };

        const cmd = new PostCodeCommand({
            configStore: createConfigStore({
                config: {
                    planetRole: 'role-pp',
                    forumThreads: { planet: 'th-planet' }
                },
                settings: { autoSendOptions: { channel: true, threads: true } }
            })
        });

        const slashInteraction = createGuildInteraction();
        await cmd.execute(slashInteraction);
        const modalJson = slashInteraction.getShownModal().toJSON();
        const gameInput = modalJson.components[0].components[0];
        assert.ok(String(gameInput.placeholder || '').includes('planet'));

        const modalInteraction = createGuildInteraction({
            channelsById: new Map([['th-planet', threadChannel]]),
            modalFields: {
                game: 'planet',
                code1: 'PTPLLIVE99',
                code2: '',
                code3: '',
                message: 'New Petit Planet launch gift!'
            }
        });

        await cmd.modalSubmit(modalInteraction);

        assert.equal(sentPayloads.length, 1);
        assert.equal(sentPayloads[0].content, '<@&role-pp>');
        const embedJson = sentPayloads[0].embeds[0].toJSON();
        assert.ok(embedJson.title.includes('Petit Planet'));
        assert.ok(embedJson.description.includes('https://planet.hoyoverse.com/en-us/redeem?code=PTPLLIVE99'));
        assert.equal(PermissionFlagsBits.SendMessagesInThreads !== undefined, true);
    } finally {
        languageManager.clearGuildCache(GUILD_ID);
    }
});
