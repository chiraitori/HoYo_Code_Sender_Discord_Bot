'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    AnnouncementBroadcaster,
    buildPetitPlanetAnnouncementEmbed
} = require('../utils/delivery/AnnouncementBroadcaster');

test('buildPetitPlanetAnnouncementEmbed renders localized en/vi/jp embeds with redeem & dashboard links', () => {
    const en = buildPetitPlanetAnnouncementEmbed('en', { dashboardUrl: 'https://hoyocode.chiraitori.dev' }).toJSON();
    assert.ok(en.title.includes('<:pp:1577218067455287440>'));
    assert.ok(en.description.includes('https://planet.hoyoverse.com/en-us/redeem'));
    assert.ok(en.fields[0].value.includes('/setupgame game:Petit Planet'));
    assert.ok(en.fields[0].value.includes('https://hoyocode.chiraitori.dev'));

    const vi = buildPetitPlanetAnnouncementEmbed('vi').toJSON();
    assert.ok(vi.title.includes('Hỗ trợ game mới: Petit Planet'));
    assert.ok(vi.fields[1].value.includes('/favgames'));

    const jp = buildPetitPlanetAnnouncementEmbed('jp').toJSON();
    assert.ok(jp.title.includes('プチプラネット'));
});

test('AnnouncementBroadcaster deduplicates configs, respects dry-run, skips already-delivered, and isolates failures', async () => {
    const configs = [
        { guildId: 'g1', channel: 'ch-new' },
        { guildId: 'g1', channel: 'ch-old' },
        { guildId: 'g2', channel: 'ch-2' },
        { guildId: 'g3', channel: 'ch-3' },
        { guildId: 'g4', channel: null }
    ];
    const langs = new Map([['g1', 'vi'], ['g2', 'jp']]);

    const targets = AnnouncementBroadcaster.resolveTargets(configs, langs);
    assert.deepEqual(targets, [
        { guildId: 'g1', channelId: 'ch-new', language: 'vi' },
        { guildId: 'g2', channelId: 'ch-2', language: 'jp' },
        { guildId: 'g3', channelId: 'ch-3', language: 'en' }
    ]);

    const onlyG2 = AnnouncementBroadcaster.resolveTargets(configs, langs, { guildId: 'g2' });
    assert.deepEqual(onlyG2, [{ guildId: 'g2', channelId: 'ch-2', language: 'jp' }]);

    const delivered = new Set(['petit-planet-support-2026-12:g2']);
    const sentCalls = [];
    const sleeps = [];

    const broadcaster = new AnnouncementBroadcaster({
        delayMs: 50,
        sleepFn: async (ms) => sleeps.push(ms),
        hasDelivered: async (campaignId, guildId) => delivered.has(`${campaignId}:${guildId}`),
        markDelivered: async ({ campaignId, guildId }) => delivered.add(`${campaignId}:${guildId}`),
        sendEmbed: async (channelId, embed) => {
            if (channelId === 'ch-3') {
                const err = new Error('Missing Access');
                err.code = 50001;
                throw err;
            }
            sentCalls.push({ channelId, title: embed.toJSON().title });
        },
        logger: { warn: () => {} }
    });

    // Dry run never calls sendEmbed
    const dry = await broadcaster.broadcast(targets, { dryRun: true });
    assert.equal(dry.wouldSend, 2);
    assert.equal(dry.skippedAlreadyDelivered, 1);
    assert.equal(sentCalls.length, 0);

    // Live send delivers to g1, skips g2, records failure on g3 without aborting
    const live = await broadcaster.broadcast(targets, { dryRun: false });
    assert.equal(live.sent, 1);
    assert.equal(live.skippedAlreadyDelivered, 1);
    assert.equal(live.failed, 1);
    assert.equal(live.failures[0].guildId, 'g3');
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].channelId, 'ch-new');
    assert.ok(sentCalls[0].title.includes('Hỗ trợ game mới'));
    assert.deepEqual(sleeps, [50]);

    // Second run is idempotent: g1 is now skipped too
    const rerun = await broadcaster.broadcast(targets, { dryRun: false });
    assert.equal(rerun.sent, 0);
    assert.equal(rerun.skippedAlreadyDelivered, 2);
    assert.equal(rerun.failed, 1);
});
