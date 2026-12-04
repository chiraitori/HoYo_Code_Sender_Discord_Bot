'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { runWithConcurrency } = require('../utils/delivery/concurrencyPool');
const { NotificationClaimStore } = require('../utils/delivery/NotificationClaimStore');
const { AutoCodeDispatcher } = require('../utils/delivery/AutoCodeDispatcher');
const { LivestreamClaimStore } = require('../utils/livestream/LivestreamClaimStore');
const {
    claimAnnouncementBatch,
    releaseAnnouncementBatch,
    completeAnnouncementBatch
} = require('../utils/livestream/livestreamAnnouncement');

function createInMemoryCodeModel(initialDocs = []) {
    const docs = initialDocs.map(doc => ({
        ...doc,
        notifiedTargets: [...(doc.notifiedTargets || [])]
    }));
    const stats = { updateOneCalls: 0, updateManyCalls: 0 };

    return {
        docs,
        stats,
        model: {
            async updateOne(filter, update) {
                stats.updateOneCalls += 1;
                const doc = docs.find(item => item.game === filter.game && item.code === filter.code);
                if (!doc) return { matchedCount: 0, modifiedCount: 0 };

                const blocked = filter.notifiedTargets?.$nin || [];
                if (blocked.some(id => doc.notifiedTargets.includes(id))) {
                    return { matchedCount: 0, modifiedCount: 0 };
                }

                const toAdd = update.$addToSet?.notifiedTargets?.$each
                    || (update.$addToSet?.notifiedTargets ? [update.$addToSet.notifiedTargets] : []);
                let modified = 0;
                for (const id of toAdd) {
                    if (!doc.notifiedTargets.includes(id)) {
                        doc.notifiedTargets.push(id);
                        modified = 1;
                    }
                }
                return { matchedCount: 1, modifiedCount: modified };
            },
            async updateMany(filter, update) {
                stats.updateManyCalls += 1;
                const codes = filter.code?.$in || [filter.code];
                const pullValue = update.$pull?.notifiedTargets;
                const pullSet = new Set(pullValue?.$in || (pullValue ? [pullValue] : []));
                let modifiedCount = 0;
                for (const doc of docs) {
                    if (doc.game === filter.game && codes.includes(doc.code)) {
                        const before = doc.notifiedTargets.length;
                        doc.notifiedTargets = doc.notifiedTargets.filter(id => !pullSet.has(id));
                        if (doc.notifiedTargets.length !== before) modifiedCount += 1;
                    }
                }
                return { matchedCount: modifiedCount, modifiedCount };
            }
        }
    };
}

function createInMemoryTrackingModel() {
    const state = {
        distributedCodeTargets: new Set(),
        distributedCodeClaims: new Map(),
        codeMessages: {},
        announcementTargets: new Set(),
        announcementClaims: new Map(),
        findOneAndUpdateCalls: 0,
        updateOneCalls: 0,
        lastProjection: null
    };

    const model = {
        async updateOne(_filter, update) {
            state.updateOneCalls += 1;
            const setFields = update.$set || {};
            for (const [key, value] of Object.entries(setFields)) {
                if (key.startsWith('codeMessages.')) {
                    state.codeMessages[key.slice('codeMessages.'.length)] = value;
                }
            }

            const addedCodes = update.$addToSet?.distributedCodeTargets?.$each || [];
            for (const id of addedCodes) state.distributedCodeTargets.add(id);

            const addedAnnouncements = update.$addToSet?.announcementTargets?.$each
                || (update.$addToSet?.announcementTargets ? [update.$addToSet.announcementTargets] : []);
            for (const id of addedAnnouncements) state.announcementTargets.add(id);

            const codePull = update.$pull?.distributedCodeClaims;
            if (codePull?.claimKey?.$in) {
                for (const key of codePull.claimKey.$in) state.distributedCodeClaims.delete(key);
            } else if (codePull?.claimKey) {
                state.distributedCodeClaims.delete(codePull.claimKey);
            } else if (codePull?.claimedAt?.$lte) {
                for (const [key, claimedAt] of state.distributedCodeClaims.entries()) {
                    if (claimedAt <= codePull.claimedAt.$lte) state.distributedCodeClaims.delete(key);
                }
            }

            const annPull = update.$pull?.announcementClaims;
            if (annPull?.targetId?.$in) {
                for (const id of annPull.targetId.$in) state.announcementClaims.delete(id);
            } else if (annPull?.targetId) {
                state.announcementClaims.delete(annPull.targetId);
            } else if (annPull?.claimedAt?.$lte) {
                for (const [id, claimedAt] of state.announcementClaims.entries()) {
                    if (claimedAt <= annPull.claimedAt.$lte) state.announcementClaims.delete(id);
                }
            }
        },
        async findOneAndUpdate(filter, update, options) {
            state.findOneAndUpdateCalls += 1;
            state.lastProjection = options?.projection || null;

            if (filter.distributedCodeTargets) {
                const blockedTargets = filter.distributedCodeTargets.$nin || [];
                const claimFilter = filter['distributedCodeClaims.claimKey'];
                const blockedClaims = claimFilter?.$nin || (claimFilter?.$ne ? [claimFilter.$ne] : []);
                if (
                    blockedTargets.some(id => state.distributedCodeTargets.has(id))
                    || blockedClaims.some(key => state.distributedCodeClaims.has(key))
                ) {
                    return null;
                }
                const pushed = update.$push?.distributedCodeClaims?.$each
                    || (update.$push?.distributedCodeClaims ? [update.$push.distributedCodeClaims] : []);
                for (const item of pushed) {
                    state.distributedCodeClaims.set(item.claimKey, item.claimedAt);
                }
                return { _id: 'tracking-1' };
            }

            if (filter.announcementTargets) {
                const blockedTargets = filter.announcementTargets.$nin
                    || (filter.announcementTargets.$ne ? [filter.announcementTargets.$ne] : []);
                const claimFilter = filter['announcementClaims.targetId'];
                const blockedClaims = claimFilter?.$nin || (claimFilter?.$ne ? [claimFilter.$ne] : []);
                if (
                    blockedTargets.some(id => state.announcementTargets.has(id))
                    || blockedClaims.some(id => state.announcementClaims.has(id))
                ) {
                    return null;
                }
                const pushed = update.$push?.announcementClaims?.$each
                    || (update.$push?.announcementClaims ? [update.$push.announcementClaims] : []);
                for (const item of pushed) {
                    state.announcementClaims.set(item.targetId, item.claimedAt);
                }
                return { _id: 'tracking-1' };
            }

            return { _id: 'tracking-1' };
        }
    };

    return { state, model };
}

test('runWithConcurrency streams continuously without batch barriers and preserves result order', async () => {
    let releaseSlow;
    const slowGate = new Promise(resolve => {
        releaseSlow = resolve;
    });
    const items = [
        { id: 'slow', waitGate: slowGate },
        { id: 'fast-1' },
        { id: 'fast-2' },
        { id: 'fail', fail: true },
        { id: 'fast-3', releasesSlow: true }
    ];
    let inFlight = 0;
    let maxInFlight = 0;
    const finishedOrder = [];

    const results = await runWithConcurrency(items, 2, async item => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
            if (item.waitGate) {
                await item.waitGate;
            } else {
                await Promise.resolve();
            }
            if (item.fail) {
                finishedOrder.push(item.id);
                throw new Error('boom');
            }
            finishedOrder.push(item.id);
            if (item.releasesSlow) {
                releaseSlow();
            }
            return item.id;
        } finally {
            inFlight -= 1;
        }
    });

    assert.equal(maxInFlight, 2);
    // All fast items finish BEFORE the slow item in slot 0 finishes (proving no batch barrier)
    assert.equal(finishedOrder.at(-1), 'slow');
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[0].value, 'slow');
    assert.equal(results[3].status, 'rejected');
    assert.match(results[3].reason.message, /boom/);
    assert.equal(results[4].value, 'fast-3');
});

test('NotificationClaimStore.claimBatch claims cleanly in 1 write and falls back safely on overlap', async () => {
    const { docs, stats, model } = createInMemoryCodeModel([
        { game: 'genshin', code: 'CODE1', notifiedTargets: ['bot:channel:2'] }
    ]);
    const store = new NotificationClaimStore({ CodeModel: model });

    // 1) Fast path: 3 non-overlapping targets -> 1 updateOne call total
    const freshTargets = [
        { id: 'bot:channel:10', legacyId: 'bot:guild:10' },
        { id: 'bot:channel:11', legacyId: 'bot:guild:11' },
        { id: 'bot:channel:12', legacyId: 'bot:guild:12' }
    ];
    const fastMap = await store.claimBatch('genshin', [{ code: 'CODE1' }], freshTargets);
    assert.equal(stats.updateOneCalls, 1);
    assert.equal(fastMap.get('bot:channel:10').length, 1);
    assert.equal(fastMap.get('bot:channel:11').length, 1);
    assert.equal(fastMap.get('bot:channel:12').length, 1);

    // 2) Collision fallback: bot:channel:2 is already notified -> claims only 1 and 3, skips 2
    const overlapTargets = [
        { id: 'bot:channel:1', legacyId: 'bot:guild:1' },
        { id: 'bot:channel:2', legacyId: 'bot:guild:2' },
        { id: 'bot:channel:3', legacyId: 'bot:guild:3' }
    ];
    const overlapMap = await store.claimBatch('genshin', [{ code: 'CODE1' }], overlapTargets);
    assert.equal(overlapMap.get('bot:channel:1').length, 1);
    assert.equal(overlapMap.get('bot:channel:2').length, 0);
    assert.equal(overlapMap.get('bot:channel:3').length, 1);

    // 3) Batch release pulls multiple targets in 1 updateMany
    await store.releaseBatch('genshin', [{ code: 'CODE1' }], ['bot:channel:1', 'bot:channel:3']);
    assert.equal(stats.updateManyCalls, 1);
    assert.equal(docs[0].notifiedTargets.includes('bot:channel:1'), false);
    assert.equal(docs[0].notifiedTargets.includes('bot:channel:3'), false);
    assert.equal(docs[0].notifiedTargets.includes('bot:channel:2'), true);
});

test('AutoCodeDispatcher delivers with chunked claims, batched releases, and deferred owner alerts', async () => {
    const { docs, stats, model } = createInMemoryCodeModel([
        { game: 'genshin', code: 'FASTCODE', notifiedTargets: [] }
    ]);
    const claimStore = new NotificationClaimStore({ CodeModel: model });
    const events = [];

    const dispatcher = new AutoCodeDispatcher({
        ConfigModel: { updateOne: async () => {} },
        SettingsModel: {},
        LanguageModel: {},
        syncService: {},
        targetResolver: {},
        claimStore,
        embedBuilder: { buildForGameAndLang: async () => ({ embed: {} }) },
        messageDispatcher: {
            sendChannelMessage: async (_client, channelId) => {
                events.push(`send:${channelId}`);
                if (channelId === 'ch-perm') {
                    const err = new Error('Missing Permissions');
                    err.code = 50013;
                    throw err;
                }
                if (channelId === 'ch-500') {
                    const err = new Error('Discord 502');
                    err.status = 502;
                    throw err;
                }
                return true;
            }
        },
        batchSize: 3,
        claimChunkSize: 2
    });
    dispatcher.notifyGuildOwnerIssue = async (guild) => {
        events.push(`ownerAlert:${guild.id}`);
    };

    const client = {
        user: { id: 'bot-1' },
        channels: { cache: new Map() },
        guilds: {
            cache: new Map([
                ['g-perm', { id: 'g-perm', name: 'Perm Guild' }]
            ])
        }
    };

    const codes = [{ code: 'FASTCODE' }];
    const tasks = ['ch-1', 'ch-perm', 'ch-2', 'ch-500', 'ch-3'].map((channelId, i) => ({
        game: 'genshin',
        codes,
        guildLangCode: 'en',
        cachedEmbed: { embed: {} },
        target: {
            id: `bot-1:channel:${channelId}`,
            legacyId: `bot-1:guild:g-${i}`,
            guildId: channelId === 'ch-perm' ? 'g-perm' : `g-${i}`,
            channelId,
            type: 'channel',
            roleId: null,
            config: { guildId: channelId === 'ch-perm' ? 'g-perm' : `g-${i}` }
        }
    }));

    const { successCount } = await dispatcher.deliverQueuedTasks(client, tasks);

    assert.equal(successCount, 3);
    // 5 tasks with chunkSize 2 -> only 3 claimBatch updateOne calls (not 5!)
    assert.equal(stats.updateOneCalls, 3);
    // Definite-unsent (50013) was released; transient 502 stays claimed to prevent duplicates; successes stay claimed
    assert.equal(docs[0].notifiedTargets.includes('bot-1:channel:ch-perm'), false);
    assert.equal(docs[0].notifiedTargets.includes('bot-1:channel:ch-500'), true);
    assert.equal(docs[0].notifiedTargets.includes('bot-1:channel:ch-1'), true);
    assert.equal(docs[0].notifiedTargets.includes('bot-1:channel:ch-3'), true);
    // Owner DM alert ran AFTER all code sends finished
    assert.equal(events.at(-1), 'ownerAlert:g-perm');
});

test('LivestreamClaimStore uses minimal projection and batches claim/complete/release safely', async () => {
    const { state, model } = createInMemoryTrackingModel();
    state.distributedCodeTargets.add('bot:channel:already:code:A');
    const store = new LivestreamClaimStore({ TrackingModel: model });

    // Fast path (no overlap) -> 1 findOneAndUpdate with projection {_id: 1}
    const fast = await store.claimBatch('genshin', '7.3', [
        { claimKey: 'k1', codeDeliveryIds: ['bot:channel:1:code:A'] },
        { claimKey: 'k2', codeDeliveryIds: ['bot:channel:2:code:A'] }
    ], model, new Date(), { skipExpiredPurge: true });
    assert.deepEqual([...fast].sort(), ['k1', 'k2']);
    assert.equal(state.findOneAndUpdateCalls, 1);
    assert.deepEqual(state.lastProjection, { _id: 1 });

    // Complete batch writes codeMessages + distributedCodeTargets + pulls claims in 1 updateOne
    await store.completeBatch('genshin', '7.3', [
        {
            claimKey: 'k1',
            codeDeliveryIds: ['bot:channel:1:code:A'],
            targetId: 'bot:channel:1',
            codeMessage: { channelId: '1', messageId: 'm1', summarySignature: 'A' }
        }
    ], model);
    assert.equal(state.updateOneCalls, 1);
    assert.equal(state.codeMessages['bot:channel:1'].messageId, 'm1');
    assert.equal(state.distributedCodeTargets.has('bot:channel:1:code:A'), true);
    assert.equal(state.distributedCodeClaims.has('k1'), false);
    assert.equal(state.distributedCodeClaims.has('k2'), true);

    // Release batch pulls k2
    await store.releaseBatch('genshin', '7.3', ['k2'], model);
    assert.equal(state.distributedCodeClaims.has('k2'), false);

    // Overlap fallback claims non-colliding k3 while skipping already-delivered entry
    const fallback = await store.claimBatch('genshin', '7.3', [
        { claimKey: 'k-already', codeDeliveryIds: ['bot:channel:already:code:A'] },
        { claimKey: 'k3', codeDeliveryIds: ['bot:channel:3:code:A'] }
    ], model, new Date(), { skipExpiredPurge: true });
    assert.deepEqual([...fallback], ['k3']);
});

test('announcement batch claim/complete/release handles fast path and collision fallback', async () => {
    const { state, model } = createInMemoryTrackingModel();
    state.announcementTargets.add('bot:channel:done');

    const fast = await claimAnnouncementBatch(
        'genshin',
        '7.3',
        ['bot:channel:a', 'bot:channel:b'],
        model,
        new Date(),
        { skipExpiredPurge: true }
    );
    assert.deepEqual([...fast].sort(), ['bot:channel:a', 'bot:channel:b']);
    assert.deepEqual(state.lastProjection, { _id: 1 });

    await completeAnnouncementBatch('genshin', '7.3', ['bot:channel:a'], model);
    await releaseAnnouncementBatch('genshin', '7.3', ['bot:channel:b'], model);
    assert.equal(state.announcementTargets.has('bot:channel:a'), true);
    assert.equal(state.announcementClaims.has('bot:channel:a'), false);
    assert.equal(state.announcementClaims.has('bot:channel:b'), false);

    const overlap = await claimAnnouncementBatch(
        'genshin',
        '7.3',
        ['bot:channel:done', 'bot:channel:b'],
        model,
        new Date(),
        { skipExpiredPurge: true }
    );
    assert.deepEqual([...overlap], ['bot:channel:b']);
});
