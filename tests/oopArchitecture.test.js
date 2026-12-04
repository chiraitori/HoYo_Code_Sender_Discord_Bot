const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelType, MessageFlags, SlashCommandBuilder } = require('discord.js');

const {
    GameCatalog,
    GameProfile,
    WebRedemptionStrategy,
    InGameRedemptionStrategy,
    defaultGameCatalog
} = require('../utils/games/games');
const { ShardSupervisor } = require('../utils/bot/ShardSupervisor');
const { CodeFeedService } = require('../utils/bot/CodeFeedService');
const { GuildConfigurationService } = require('../utils/bot/GuildConfigurationService');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { GuildConfigStore } = require('../utils/commands/GuildConfigStore');

test('GameCatalog & GameProfile expose strategy-driven redeem behavior and field maps', () => {
    const zzz = defaultGameCatalog.get('nap');
    assert.ok(zzz instanceof GameProfile);
    assert.ok(zzz.redemptionStrategy instanceof WebRedemptionStrategy);
    assert.equal(zzz.getWebRedeemUrl(), 'https://zenless.hoyoverse.com/redemption');
    assert.equal(
        zzz.formatRedeemAction('ZENLESSGIFT', 'Redeem'),
        '[Redeem](https://zenless.hoyoverse.com/redemption?code=ZENLESSGIFT)'
    );

    const planet = defaultGameCatalog.get('ptpl');
    assert.ok(planet instanceof GameProfile);
    assert.ok(planet.redemptionStrategy instanceof WebRedemptionStrategy);
    assert.equal(planet.dbKey, 'hyg');
    assert.equal(planet.shortKey, 'planet');
    assert.equal(planet.getWebRedeemUrl(), 'https://planet.hoyoverse.com/en-us/redeem');
    assert.equal(
        planet.formatRedeemAction('PLANETCODE', 'Redeem', 'Redeem in-game'),
        '[Redeem](https://planet.hoyoverse.com/en-us/redeem?code=PLANETCODE)'
    );

    const inGameOnly = new InGameRedemptionStrategy({ portalUrl: 'https://example.com/' });
    assert.equal(inGameOnly.getWebRedeemUrl(), null);
    assert.equal(inGameOnly.formatAction('TEST', 'Redeem', 'Redeem in-game'), 'Redeem in-game');

    const custom = new GameCatalog([zzz, planet]);
    assert.deepEqual(custom.getRoleFieldMap(), { nap: 'zzzRole', hyg: 'planetRole' });
    assert.deepEqual(custom.getThreadFieldMap(), { nap: 'zzz', hyg: 'planet' });
});

test('ShardSupervisor retries rate-limited spawns after cleaning partial shards and supports auto-reshard', async () => {
    const killed = [];
    const sleeps = [];
    let spawnCalls = 0;

    const fakeShard = {
        id: 0,
        process: {},
        kill() {
            killed.push(this.id);
        }
    };

    const manager = {
        totalShards: 1,
        shardList: [0],
        shards: new Map([[0, fakeShard]]),
        async spawn(opts) {
            spawnCalls += 1;
            if (spawnCalls === 1) {
                const err = new Error('429 rate limit');
                err.status = 429;
                err.headers = { get: (h) => (h === 'retry-after' ? '2.5' : null) };
                throw err;
            }
            return `spawned:${opts.amount ?? 'auto'}`;
        },
        async fetchClientValues() {
            return [2200];
        }
    };

    const supervisor = new ShardSupervisor({
        manager,
        token: 'fake-token',
        fetchRecommendedShards: async () => 2,
        sleepFn: async (ms) => sleeps.push(ms),
        autoReshard: true,
        config: {
            guildsPerShard: 2500,
            reshardThreshold: 0.8,
            maxSpawnRetries: 3
        }
    });

    const first = await supervisor.spawnWithRetry({ timeout: 5000 });
    assert.equal(first, 'spawned:auto');
    assert.deepEqual(killed, [0]);
    assert.equal(manager.shards.size, 0);
    assert.deepEqual(sleeps, [3500]);

    await supervisor.checkReshardNeeded();
    assert.equal(manager.totalShards, 2);
    assert.deepEqual(manager.shardList, [0, 1]);
    assert.equal(supervisor.reshardingInProgress, false);
});

test('CodeFeedService caches responses, falls back to stale cache or HoYoLAB, and builds unified ETag payload', async () => {
    let clock = 1000;
    let shouldFailHttp = false;
    let httpCalls = 0;

    const feed = new CodeFeedService({
        httpClient: {
            async get() {
                httpCalls += 1;
                if (shouldFailHttp) {
                    throw new Error('Upstream timeout');
                }
                return { data: { codes: [{ code: 'ALPHA1', rewards: '60 Stellar Jade' }] } };
            }
        },
        fetchHoyolabCodes: async (game) => (game === 'genshin' ? [{ code: 'HOYO1', rewards: '30 Primogems' }] : []),
        mergeCodes: (_game, primary, hoyo) => [...primary, ...hoyo],
        cacheDurationMs: 5000,
        now: () => clock
    });

    const first = await feed.getGameCodes('genshin', 'https://api.example/genshin');
    assert.equal(httpCalls, 1);
    assert.deepEqual(first.codes.map((c) => c.code), ['ALPHA1', 'HOYO1']);

    clock += 1000;
    const cachedHit = await feed.getGameCodes('genshin', 'https://api.example/genshin');
    assert.equal(httpCalls, 1);
    assert.deepEqual(cachedHit, first);

    clock += 10_000;
    shouldFailHttp = true;
    const staleHit = await feed.getGameCodes('genshin', 'https://api.example/genshin');
    assert.equal(httpCalls, 2);
    assert.deepEqual(staleHit, first);

    const unified = await feed.getUnifiedCodesPayload();
    assert.ok(unified.etag.startsWith('W/"'));
    assert.ok(Object.hasOwn(unified.payload.games, 'genshin'));
    assert.deepEqual(unified.payload.games.genshin.codes, first.codes);

    // When upstream API fails with cold cache, HoYoLAB codes still populate the game feed
    const hoyoOnlyFeed = new CodeFeedService({
        httpClient: {
            async get() {
                throw new Error('Upstream unavailable');
            }
        },
        fetchHoyolabCodes: async (game) => (game === 'genshin' ? [{ code: 'HOYO_ONLY', rewards: '50 Primogems' }] : []),
        mergeCodes: (_game, primary, hoyo) => [...primary, ...hoyo],
        cacheDurationMs: 5000,
        now: () => clock
    });
    const hoyoFallback = await hoyoOnlyFeed.getGameCodes('genshin', 'https://api.example/genshin');
    assert.deepEqual(hoyoFallback.codes.map((c) => c.code), ['HOYO_ONLY']);
});

test('GuildConfigurationService handles readiness checks, patch application, and snapshot normalization', async () => {
    const guildObj = { id: 'guild-1', name: 'Astral Express', threads: [], channels: [], roles: [] };
    const ConfigModel = {
        findOne() {
            return { sort: async () => ({ guildId: 'guild-1', channel: 'ch-1', planetRole: 'role-pp', forumThreads: { planet: 'th-1' } }) };
        }
    };
    const SettingsModel = {
        findOne() {
            return { sort: async () => null };
        }
    };
    const LanguageModel = {
        async findOne() {
            return { language: 'vi' };
        }
    };

    const unreadyService = new GuildConfigurationService({
        client: { isReady: () => false },
        topologyService: { getGuildAcrossShards: async () => guildObj },
        codeFeedService: {},
        ConfigModel,
        SettingsModel,
        LanguageModel
    });
    const unreadyRes = await unreadyService.getSnapshot('guild-1');
    assert.equal(unreadyRes.status, 503);

    const service = new GuildConfigurationService({
        client: { isReady: () => true },
        topologyService: { getGuildAcrossShards: async (id) => (id === 'guild-1' ? guildObj : null) },
        codeFeedService: {},
        ConfigModel,
        SettingsModel,
        LanguageModel
    });

    const notFoundRes = await service.getSnapshot('missing');
    assert.equal(notFoundRes.status, 404);

    const okRes = await service.getSnapshot('guild-1');
    assert.equal(okRes.status, 200);
    assert.equal(okRes.payload.language, 'vi');
    assert.equal(okRes.payload.config.planetRole, 'role-pp');
    assert.equal(okRes.payload.config.forumThreads.planet, 'th-1');
    assert.equal(okRes.payload.settings.favoriteGames.games.hyg, false);
    assert.equal(okRes.payload.settings.favoriteGames.games.genshin, true);

    const patchTarget = { channel: null, forumThreads: {} };
    service.applyConfigPatch(patchTarget, {
        channel: 'ch-9',
        planetRole: 'role-new',
        forumThreads: { planet: 'th-9' }
    });
    assert.equal(patchTarget.channel, 'ch-9');
    assert.equal(patchTarget.planetRole, 'role-new');
    assert.equal(patchTarget.forumThreads.planet, 'th-9');
});

test('BaseCommand enforces DM guard, admin permission, deferral, and error boundary via bound execute', async () => {
    const replies = [];
    class SampleCommand extends BaseCommand {
        constructor(options = {}) {
            super({
                data: new SlashCommandBuilder().setName('sample').setDescription('Sample test command'),
                guildOnly: true,
                adminOnly: true,
                deferEphemeral: true,
                deferAfterAdminCheck: true,
                noPermissionKey: 'commands.sample.noPerm',
                ...options
            });
        }

        async run(ctx) {
            await ctx.interaction.editReply({ content: `ok:${ctx.guildId}` });
        }
    }

    const fakeLang = {
        getString: async (key) => (key === 'commands.sample.noPerm' ? 'Admin only' : 'Something went wrong'),
        getRewardString: (s) => s,
        getSupportFooter: () => 'Support'
    };

    const cmd = new SampleCommand({
        languageManager: fakeLang,
        dmGuard: async (interaction) => !interaction.guildId,
        checkAdmin: (interaction) => Boolean(interaction.isAdmin)
    });

    // Destructured bound execute (like Discord interaction router calls)
    const { execute } = cmd;

    let ranWithoutGuild = true;
    cmd.run = async () => { ranWithoutGuild = false; };
    const origRun = SampleCommand.prototype.run;
    cmd.run = origRun.bind(cmd);

    await execute({ guildId: null });
    assert.equal(ranWithoutGuild, true);

    const nonAdminInteraction = {
        guildId: 'g1',
        isAdmin: false,
        deferred: false,
        replied: false,
        async reply(payload) {
            replies.push(payload);
        }
    };
    await execute(nonAdminInteraction);
    assert.equal(replies.at(-1).content, 'Admin only');
    assert.equal(replies.at(-1).flags, MessageFlags.Ephemeral);

    const adminInteraction = {
        guildId: 'g1',
        isAdmin: true,
        deferred: false,
        replied: false,
        async deferReply(opts) {
            this.deferred = true;
            replies.push({ deferred: opts.flags });
        },
        async editReply(payload) {
            replies.push(payload);
        }
    };
    await execute(adminInteraction);
    assert.equal(replies.at(-1).content, 'ok:g1');

    // Error boundary safely answers when run() throws
    const failingCmd = new SampleCommand({
        languageManager: fakeLang,
        dmGuard: async () => false,
        checkAdmin: () => true
    });
    failingCmd.run = async () => {
        throw new Error('Boom');
    };
    await failingCmd.execute(adminInteraction);
    assert.equal(replies.at(-1).content, 'Something went wrong');
});

test('GuildConfigStore upserts config/settings with duplicate cleanup and deletes all guild state', async () => {
    const ops = [];
    const mockModel = (name) => ({
        findOne: () => ({ sort: async () => ({ guildId: 'g1', source: name }) }),
        findOneAndUpdate: async (_q, update, opts) => {
            ops.push({ name, update, opts });
            return { _id: `${name}-id`, guildId: 'g1' };
        },
        deleteMany: async (q) => {
            ops.push({ deleted: name, q });
            return { deletedCount: 1 };
        }
    });

    const cleared = [];
    const store = new GuildConfigStore({
        ConfigModel: mockModel('Config'),
        SettingsModel: mockModel('Settings'),
        LanguageModel: mockModel('Language'),
        cleanupDuplicates: async (_model, guildId, keepId) => {
            ops.push({ cleanup: { guildId, keepId } });
            return 2;
        },
        languageManager: { clearGuildCache: (guildId) => cleared.push(guildId) }
    });

    const { saved, removed } = await store.upsertConfig('g1', { channel: 'c1', type: ChannelType.GuildText });
    assert.equal(saved._id, 'Config-id');
    assert.equal(removed, 2);

    await store.setLanguage('g1', 'vi');
    const deleted = await store.deleteAllGuildData('g1');
    assert.equal(deleted.configResult.deletedCount, 1);
    assert.deepEqual(cleared, ['g1', 'g1']);
});
