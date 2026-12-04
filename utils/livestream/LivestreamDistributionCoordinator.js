'use strict';

const { PermissionFlagsBits } = require('discord.js');
const { defaultGameCatalog } = require('../games/games');
const { GAME_EMOJIS } = require('../games/gameEmojis');
const { getKnownGuildIds } = require('../bot/clusterGuilds');
const { getRoleMention } = require('../guild/roleMention');
const { countDuplicateGuildRecords } = require('../guild/guildRecords');
const { defaultMessageDispatcher } = require('../discord/discordMessageSender');
const defaultLanguageManager = require('../games/language');
const {
    getExpectedLivestreamCodeCount,
    getSummarySignature,
    isReadyForLivestreamSummary
} = require('./livestreamSummaryState');
const {
    isTrackingPastDistributionWindow,
    getActiveLivestreamCodes
} = require('./livestreamWindow');
const {
    getCodeDeliveryId,
    getLegacyCodeDeliveryIds,
    getPendingCodeDeliveries,
    getCodeDeliveryProgress
} = require('./livestreamDeliveryState');
const { normalizeId } = require('./LivestreamTargetResolver');
const { runWithConcurrency } = require('../delivery/concurrencyPool');

const DEFAULT_DELIVERY_CONCURRENCY = 45;
const DEFAULT_CLAIM_CHUNK_SIZE = 100;
const SUMMARY_EDIT_CONCURRENCY = 25;
const DEFINITE_UNSENT_DISCORD_CODES = new Set([10003, 10008, 50001, 50013, 50035, 50083]);

function isDefiniteUnsentError(error) {
    if (!error) return false;
    if (DEFINITE_UNSENT_DISCORD_CODES.has(Number(error.code))) {
        return true;
    }
    const status = Number(error.status);
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Coordinates livestream code delivery across guilds and edits summary embeds once complete.
 */
class LivestreamDistributionCoordinator {
    constructor({
        ConfigModel,
        SettingsModel,
        CodeModel,
        LanguageModel,
        TrackingModel,
        getState,
        reconcileRoles,
        claimStore,
        targetResolver,
        embedBuilder,
        languageManager = defaultLanguageManager,
        messageDispatcher = defaultMessageDispatcher,
        gameCatalog = defaultGameCatalog,
        fetchKnownGuildIds = getKnownGuildIds,
        batchSize = DEFAULT_DELIVERY_CONCURRENCY,
        claimChunkSize = DEFAULT_CLAIM_CHUNK_SIZE
    }) {
        this.ConfigModel = ConfigModel;
        this.SettingsModel = SettingsModel;
        this.CodeModel = CodeModel;
        this.LanguageModel = LanguageModel;
        this.TrackingModel = TrackingModel;
        this.getState = getState;
        this.reconcileRoles = reconcileRoles;
        this.claimStore = claimStore;
        this.targetResolver = targetResolver;
        this.embedBuilder = embedBuilder;
        this.languageManager = languageManager;
        this.messageDispatcher = messageDispatcher;
        this.gameCatalog = gameCatalog;
        this.fetchKnownGuildIds = fetchKnownGuildIds;
        this.batchSize = batchSize;
        this.claimChunkSize = claimChunkSize;
        this.activeDistributions = new Set();
    }

    async preloadLanguageCache() {
        if (typeof this.LanguageModel.find !== 'function') {
            return;
        }

        try {
            const languages = await this.LanguageModel.find({}).lean();
            const now = Date.now();
            for (const lang of languages) {
                if (lang?.guildId && lang?.language) {
                    this.languageManager.languageCache.set(lang.guildId, {
                        language: lang.language,
                        timestamp: now
                    });
                }
            }
        } catch (error) {
            console.warn('[Auto-Distribution] Could not preload language cache:', error.message);
        }
    }

    resolveTargetDescriptor(config, game, targetType) {
        const profile = this.gameCatalog.get(game);
        if (targetType === 'thread') {
            return {
                destinationId: normalizeId(profile ? config.forumThreads?.[profile.threadField] : ''),
                sendPermission: PermissionFlagsBits.SendMessagesInThreads
            };
        }
        return {
            destinationId: normalizeId(config.livestreamChannel || config.channel),
            sendPermission: PermissionFlagsBits.SendMessages
        };
    }

    async sendToTarget(client, config, game, embed, targetType, options = {}) {
        const { destinationId, sendPermission } = this.resolveTargetDescriptor(config, game, targetType);
        if (!destinationId) return false;

        const channel = client.channels?.cache?.get(destinationId);
        const guild = channel?.guild || client.guilds?.cache?.get(config.guildId) || null;
        const botMember = guild?.members?.me || client.user;

        const permissions = channel && botMember ? channel.permissionsFor?.(botMember) : null;
        if (permissions && !permissions.has([
            PermissionFlagsBits.ViewChannel,
            sendPermission,
            PermissionFlagsBits.EmbedLinks
        ])) {
            return false;
        }

        const profile = this.gameCatalog.get(game);
        const roleId = profile ? config[profile.roleField] : null;
        const roleMention = getRoleMention(roleId);
        const emoji = GAME_EMOJIS[game] || profile?.emoji || '🎮';
        const gameName = profile ? profile.name : game;

        return this.messageDispatcher.sendChannelMessage(client, destinationId, {
            content: `${roleMention.content}${roleMention.content ? ' ' : ''}${emoji} **New ${gameName} Livestream Codes!**`,
            embeds: [embed],
            allowedMentions: roleMention.allowedMentions
        }, options);
    }

    async checkAndDistribute(client) {
        for (const game of this.gameCatalog.getDbKeys()) {
            try {
                await this.distributeIfReady(client, game);
            } catch (error) {
                console.error(`[Auto-Distribution] Error for ${game}:`, error);
            }
        }
    }

    async closeExpiredTracking(game, trackingVersion, botId) {
        await this.TrackingModel.updateOne(
            { game, version: trackingVersion },
            {
                $set: { distributed: true },
                $addToSet: { distributedBots: botId }
            }
        );
    }

    async syncSharedCodeMarkers(game, batchDeliveries, batchResults) {
        const successfulBatchCodeTargetIds = batchResults.flatMap((result, resultIndex) => (
            result.status === 'fulfilled' && result.value === true
                ? batchDeliveries[resultIndex].codes.map(
                    codeData => getCodeDeliveryId(batchDeliveries[resultIndex].target.id, codeData)
                )
                : []
        ));
        if (successfulBatchCodeTargetIds.length === 0) return;

        const notifiedTargetsByCode = new Map();
        batchResults.forEach((result, resultIndex) => {
            if (result.status !== 'fulfilled' || result.value !== true) return;
            const delivery = batchDeliveries[resultIndex];
            for (const codeData of delivery.codes) {
                if (!notifiedTargetsByCode.has(codeData.code)) {
                    notifiedTargetsByCode.set(codeData.code, new Set());
                }
                notifiedTargetsByCode.get(codeData.code).add(delivery.target.id);
            }
        });

        try {
            await this.CodeModel.bulkWrite([...notifiedTargetsByCode].map(([code, targetIds]) => ({
                updateOne: {
                    filter: { game, code },
                    update: {
                        $setOnInsert: { game, code, isExpired: false, timestamp: new Date() },
                        $addToSet: { notifiedTargets: { $each: [...targetIds] } }
                    },
                    upsert: true
                }
            })), { ordered: false });
        } catch (error) {
            console.error(
                `[Auto-Distribution] Could not synchronize shared delivery markers for ${game}:`,
                error.message
            );
        }
    }

    async distributeIfReady(client, game, version = null, codes = null) {
        const tracking = version
            ? await this.TrackingModel.findOne({ game, version })
            : await this.TrackingModel.findOne({ game }).sort({ streamTime: -1, updatedAt: -1 });

        if (!tracking) return;

        const trackingVersion = tracking.version || '1.0';
        const distributionKey = `${game}:${trackingVersion}`;
        if (this.activeDistributions.has(distributionKey)) {
            console.log(`[Auto-Distribution] Skipping ${distributionKey}; distribution already running`);
            return;
        }

        const botId = client.user?.id;
        if (!botId) {
            throw new Error('Cannot distribute livestream codes before the bot is ready');
        }

        this.activeDistributions.add(distributionKey);
        try {
            const nowSeconds = Math.floor(Date.now() / 1000);
            if (isTrackingPastDistributionWindow(tracking, nowSeconds)) {
                await this.closeExpiredTracking(game, trackingVersion, botId);
                console.log(
                    `[Auto-Distribution] Skipping stale ${game} ${trackingVersion} tracking; the 24-hour delivery window has closed`
                );
                return;
            }

            const state = await this.getState(game, trackingVersion, botId);
            if (state !== 5) return;

            console.log(`[Auto-Distribution] 🚀 Distributing new codes for ${game}...`);
            const baseDistributionData = typeof tracking.toObject === 'function' ? tracking.toObject() : tracking;
            const rawCodes = codes || baseDistributionData.codes || [];
            const distributionCodes = getActiveLivestreamCodes(rawCodes, nowSeconds);

            if (distributionCodes.length === 0) {
                if (rawCodes.length > 0) {
                    await this.closeExpiredTracking(game, trackingVersion, botId);
                    console.log(`[Auto-Distribution] Skipping ${game} ${trackingVersion}; all livestream codes are expired`);
                }
                return;
            }

            const expectedCount = getExpectedLivestreamCodeCount(game);
            if (distributionCodes.length < expectedCount) {
                console.log(
                    `[Auto-Distribution] Waiting for complete livestream set for ${game} ${trackingVersion}: `
                    + `${distributionCodes.length}/${expectedCount} active codes`
                );
                return;
            }

            const distributionData = { ...baseDistributionData, codes: distributionCodes };
            const roleProjection = Object.fromEntries(
                this.gameCatalog.list().map(profile => [profile.roleField, 1])
            );

            const [allConfigs, allSettings] = await Promise.all([
                this.ConfigModel.find({}, {
                    guildId: 1,
                    channel: 1,
                    livestreamChannel: 1,
                    forumThreads: 1,
                    ...roleProjection
                }).sort({ _id: 1 }).lean(),
                this.SettingsModel.find({}, {
                    guildId: 1,
                    autoSendEnabled: 1,
                    autoSendOptions: 1,
                    favoriteGames: 1
                }).sort({ _id: 1 }).lean(),
                this.preloadLanguageCache()
            ]);

            const duplicateConfigs = countDuplicateGuildRecords(allConfigs);
            const duplicateSettings = countDuplicateGuildRecords(allSettings);
            if (duplicateConfigs || duplicateSettings) {
                console.warn(
                    `[Auto-Distribution] Ignoring duplicate DB rows: ${duplicateConfigs} config, `
                    + `${duplicateSettings} settings (newest row per guild wins)`
                );
            }

            const knownGuildIds = await this.fetchKnownGuildIds(client);
            const targets = this.targetResolver.getDeliveryTargets(
                allConfigs,
                allSettings,
                game,
                botId,
                knownGuildIds
            );
            await this.reconcileRoles(client, [...new Set(targets.map(target => target.config))], game);
            if (targets.length === 0) {
                console.warn(`[Auto-Distribution] No eligible delivery targets for ${game}; will retry`);
                return;
            }

            const storedCodeDeliveryIds = tracking.distributedCodeTargets || [];
            const legacyCodeDeliveryIds = storedCodeDeliveryIds.length === 0
                ? getLegacyCodeDeliveryIds(tracking.distributedTargets, distributionCodes)
                : [];
            const deliveredCodeTargetIds = new Set([...storedCodeDeliveryIds, ...legacyCodeDeliveryIds]);
            if (legacyCodeDeliveryIds.length > 0) {
                await this.TrackingModel.updateOne(
                    { game, version: trackingVersion },
                    { $addToSet: { distributedCodeTargets: { $each: legacyCodeDeliveryIds } } }
                );
            }

            const existingMessages = tracking.codeMessages instanceof Map
                ? tracking.codeMessages
                : new Map(Object.entries(tracking.codeMessages || {}));
            const legacyTargets = new Set(tracking.distributedTargets || []);
            const pendingDeliveries = getPendingCodeDeliveries(
                targets,
                distributionCodes,
                deliveredCodeTargetIds
            ).map(delivery => (
                existingMessages.get(delivery.target.id)?.messageId || legacyTargets.has(delivery.target.id)
                    ? delivery
                    : { ...delivery, codes: distributionCodes }
            ));

            if (pendingDeliveries.length === 0) {
                await this.TrackingModel.findOneAndUpdate(
                    { game, version: trackingVersion },
                    { $set: { distributed: true }, $addToSet: { distributedBots: botId } },
                    { upsert: false, projection: { _id: 1 } }
                );
                return;
            }

            const officialAccountId = this.gameCatalog.get(game)?.hoyolabUid || null;
            const cachedEventsBanner = await this.embedBuilder.fetchEventsBanner(officialAccountId, game);
            if (cachedEventsBanner) {
                distributionData.bannerUrl = cachedEventsBanner;
                await this.TrackingModel.findOneAndUpdate(
                    { game, version: trackingVersion },
                    { $set: { bannerUrl: cachedEventsBanner } },
                    { projection: { _id: 1 } }
                );
            }

            const embeds = new Map();
            for (const delivery of pendingDeliveries) {
                const signature = delivery.codes.map(codeData => codeData.code).sort().join(',');
                const guildId = delivery.target.config.guildId;
                const language = await this.languageManager.getGuildLanguage(guildId);
                const embedKey = `${signature}:${language}`;
                if (!embeds.has(embedKey)) {
                    embeds.set(
                        embedKey,
                        await this.embedBuilder.buildCodesEmbed(
                            game,
                            { ...distributionData, codes: delivery.codes },
                            guildId,
                            { fetchEventsBanner: async () => null }
                        )
                    );
                }
                delivery.embed = embeds.get(embedKey);
                delivery.codeSignature = signature;
            }

            if (typeof this.claimStore.purgeExpiredClaims === 'function') {
                await this.claimStore.purgeExpiredClaims(game, trackingVersion);
            }

            const chunkSize = Math.max(1, Number(this.claimChunkSize) || DEFAULT_CLAIM_CHUNK_SIZE);
            const results = [];
            for (let index = 0; index < pendingDeliveries.length; index += chunkSize) {
                const batchDeliveries = pendingDeliveries.slice(index, index + chunkSize);
                const chunkEntries = batchDeliveries.map(delivery => ({
                    delivery,
                    deliveryCodeIds: delivery.codes
                        .map(codeData => getCodeDeliveryId(delivery.target.id, codeData))
                        .filter(Boolean),
                    claimKey: `${delivery.target.id}:${delivery.codeSignature}`
                }));

                let claimedKeys;
                if (typeof this.claimStore.claimBatch === 'function') {
                    claimedKeys = await this.claimStore.claimBatch(
                        game,
                        trackingVersion,
                        chunkEntries,
                        undefined,
                        new Date(),
                        { skipExpiredPurge: true }
                    );
                } else {
                    claimedKeys = new Set();
                    for (const entry of chunkEntries) {
                        const ok = await this.claimStore.claim(
                            game,
                            trackingVersion,
                            entry.claimKey,
                            entry.deliveryCodeIds
                        );
                        if (ok) claimedKeys.add(entry.claimKey);
                    }
                }

                const chunkCompletions = [];
                const chunkReleaseKeys = [];
                const batchResults = await runWithConcurrency(chunkEntries, this.batchSize, async entry => {
                    if (!claimedKeys.has(entry.claimKey)) return false;

                    const { delivery, deliveryCodeIds, claimKey } = entry;
                    const channelId = delivery.target.id.split(':').at(-1);
                    const dedupeKey = `live:${game}:${trackingVersion}:${channelId}:${delivery.codeSignature}`;
                    try {
                        const messageId = await this.sendToTarget(
                            client,
                            delivery.target.config,
                            game,
                            delivery.embed,
                            delivery.target.type,
                            {
                                returnMessageId: true,
                                preferRest: true,
                                guildId: delivery.target.config.guildId,
                                dedupeKey
                            }
                        );
                        if (!messageId) {
                            chunkReleaseKeys.push(claimKey);
                            return false;
                        }

                        chunkCompletions.push({
                            claimKey,
                            codeDeliveryIds: deliveryCodeIds,
                            targetId: delivery.target.id,
                            codeMessage: {
                                channelId,
                                messageId,
                                summarySignature: getSummarySignature(delivery.codes)
                            }
                        });
                        return true;
                    } catch (error) {
                        if (isDefiniteUnsentError(error)) {
                            chunkReleaseKeys.push(claimKey);
                        }
                        throw error;
                    }
                });

                if (chunkCompletions.length > 0) {
                    if (typeof this.claimStore.completeBatch === 'function') {
                        await this.claimStore.completeBatch(game, trackingVersion, chunkCompletions);
                    } else {
                        for (const item of chunkCompletions) {
                            try {
                                await this.TrackingModel.updateOne(
                                    { game, version: trackingVersion },
                                    { $set: { [`codeMessages.${item.targetId}`]: item.codeMessage } }
                                );
                            } catch (error) {
                                console.error(
                                    `[Auto-Distribution] Could not record message ${item.codeMessage?.messageId}:`,
                                    error.message
                                );
                            }
                            await this.claimStore.complete(game, trackingVersion, item.claimKey, item.codeDeliveryIds);
                        }
                    }
                }

                if (chunkReleaseKeys.length > 0) {
                    if (typeof this.claimStore.releaseBatch === 'function') {
                        await this.claimStore.releaseBatch(game, trackingVersion, chunkReleaseKeys);
                    } else {
                        for (const claimKey of chunkReleaseKeys) {
                            await this.claimStore.release(game, trackingVersion, claimKey);
                        }
                    }
                }

                results.push(...batchResults);
                await this.syncSharedCodeMarkers(game, batchDeliveries, batchResults);
            }

            const progress = getCodeDeliveryProgress(
                targets,
                distributionCodes,
                deliveredCodeTargetIds,
                pendingDeliveries,
                results
            );
            const { successfulCodeTargetIds, failCount, distributed } = progress;

            for (let index = 0; index < results.length; index++) {
                const result = results[index];
                if (result.status === 'rejected') {
                    console.error(
                        `[Auto-Distribution] Failed ${pendingDeliveries[index].target.id}:`,
                        result.reason?.message || result.reason
                    );
                }
            }

            const update = { $set: { distributed } };
            if (successfulCodeTargetIds.length > 0) {
                update.$addToSet = { distributedCodeTargets: { $each: successfulCodeTargetIds } };
            }
            if (distributed) {
                update.$addToSet = { ...(update.$addToSet || {}), distributedBots: botId };
            }

            await this.TrackingModel.findOneAndUpdate(
                { game, version: trackingVersion },
                update,
                { upsert: false, projection: { _id: 1 } }
            );
            console.log(
                `[Auto-Distribution] Delivered ${successfulCodeTargetIds.length} new ${game} code-targets `
                + `(${failCount} targets failed, ${progress.deliveredCodeTargetIds.size} total recorded)`
            );
        } finally {
            this.activeDistributions.delete(distributionKey);
        }
    }

    async summarizeIfReady(client, tracking) {
        if (!client.user?.id || !isReadyForLivestreamSummary(tracking)) return;
        const messages = tracking.codeMessages instanceof Map
            ? tracking.codeMessages
            : new Map(Object.entries(tracking.codeMessages || {}));
        if (messages.size === 0) return;

        const [configs, settings, knownGuildIds] = await Promise.all([
            this.ConfigModel.find({}).sort({ _id: 1 }).lean(),
            this.SettingsModel.find({}).sort({ _id: 1 }).lean(),
            this.fetchKnownGuildIds(client),
            this.preloadLanguageCache()
        ]);
        const targets = this.targetResolver.getDeliveryTargets(
            configs,
            settings,
            tracking.game,
            client.user.id,
            knownGuildIds
        );
        const codes = getActiveLivestreamCodes(tracking.codes);
        const signature = getSummarySignature(codes);
        const delivered = new Set(tracking.distributedCodeTargets || []);
        const embeds = new Map();

        const targetsToEdit = [];
        for (const target of targets) {
            const message = messages.get(target.id);
            if (
                !message?.messageId
                || message.summarySignature === signature
                || !codes.every(code => delivered.has(getCodeDeliveryId(target.id, code)))
            ) {
                continue;
            }
            const guildId = target.config.guildId;
            const language = await this.languageManager.getGuildLanguage(guildId);
            if (!embeds.has(language)) {
                embeds.set(
                    language,
                    await this.embedBuilder.buildCodesEmbed(
                        tracking.game,
                        { ...tracking, codes },
                        guildId,
                        { fetchEventsBanner: async () => null }
                    )
                );
            }
            targetsToEdit.push({ target, message, embed: embeds.get(language) });
        }

        await runWithConcurrency(targetsToEdit, SUMMARY_EDIT_CONCURRENCY, async ({ target, message, embed }) => {
            try {
                await this.messageDispatcher.editChannelMessage(client, message.channelId, message.messageId, {
                    embeds: [embed]
                });
                await this.TrackingModel.updateOne(
                    { game: tracking.game, version: tracking.version },
                    { $set: { [`codeMessages.${target.id}.summarySignature`]: signature } }
                );
            } catch (error) {
                if (error?.code === 10008 || error?.code === 10003) {
                    await this.TrackingModel.updateOne(
                        { game: tracking.game, version: tracking.version },
                        { $set: { [`codeMessages.${target.id}.summarySignature`]: signature } }
                    ).catch(() => {});
                }
                console.error(`[Livestream Summary] Failed to update ${target.id}:`, error.message);
            }
        });
    }
}

module.exports = {
    LivestreamDistributionCoordinator,
    isDefiniteUnsentError
};
