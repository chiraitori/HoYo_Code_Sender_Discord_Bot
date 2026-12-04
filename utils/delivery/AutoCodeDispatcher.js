'use strict';

const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getKnownGuildIds } = require('../bot/clusterGuilds');
const { shouldSendGameNotifications } = require('../guild/notificationPreferences');
const { getRoleMention } = require('../guild/roleMention');
const { reconcileConfiguredRoles } = require('../guild/configuredRoles');
const { getLatestGuildRecords, countDuplicateGuildRecords } = require('../guild/guildRecords');
const { defaultMessageDispatcher } = require('../discord/discordMessageSender');
const defaultLanguageManager = require('../games/language');
const { defaultGameCatalog } = require('../games/games');
const { runWithConcurrency } = require('./concurrencyPool');

const DELIVERY_BATCH_SIZE = 45;
const CLAIM_CHUNK_SIZE = 100;
const RELEASE_FLUSH_THRESHOLD = 50;
const OWNER_ALERT_CONCURRENCY = 5;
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
 * Orchestrates code discovery, embed caching, batch claiming, delivery, and failure alerts (DIP / SRP).
 */
class AutoCodeDispatcher {
    constructor({
        ConfigModel,
        SettingsModel,
        LanguageModel,
        syncService,
        targetResolver,
        claimStore,
        embedBuilder,
        languageManager = defaultLanguageManager,
        messageDispatcher = defaultMessageDispatcher,
        gameCatalog = defaultGameCatalog,
        reconcileRoles = reconcileConfiguredRoles,
        fetchKnownGuildIds = getKnownGuildIds,
        batchSize = DELIVERY_BATCH_SIZE,
        claimChunkSize = CLAIM_CHUNK_SIZE
    }) {
        this.ConfigModel = ConfigModel;
        this.SettingsModel = SettingsModel;
        this.LanguageModel = LanguageModel;
        this.syncService = syncService;
        this.targetResolver = targetResolver;
        this.claimStore = claimStore;
        this.embedBuilder = embedBuilder;
        this.languageManager = languageManager;
        this.messageDispatcher = messageDispatcher;
        this.gameCatalog = gameCatalog;
        this.reconcileRoles = reconcileRoles;
        this.fetchKnownGuildIds = fetchKnownGuildIds;
        this.batchSize = batchSize;
        this.claimChunkSize = claimChunkSize;
        this.isRunning = false;
    }

    async processInBatches(tasks, batchSize = this.batchSize) {
        return runWithConcurrency(tasks, batchSize, task => task.run());
    }

    async notifyGuildOwnerIssue(guild, config, issueType, permission = null) {
        try {
            const notifiedState = config.notifications?.[issueType];
            if (notifiedState?.notified && (issueType !== 'permissionMissing' || notifiedState.permission === permission)) {
                return;
            }

            const owner = await guild.fetchOwner();
            if (!owner || !owner.user) return;

            const embed = new EmbedBuilder().setColor('#ff0000').setFooter({ text: 'HoYo Code Sender Bot' }).setTimestamp();
            if (issueType === 'channelMissing') {
                embed
                    .setTitle('⚠️ HoYo Code Sender - Channel Issue')
                    .setDescription(`The notification channel in **${guild.name}** has been deleted or is no longer accessible.`)
                    .addFields(
                        { name: 'Action Required', value: 'Please run `/setup` again to configure a new notification channel.' },
                        { name: 'Server', value: guild.name, inline: true },
                        { name: 'Server ID', value: guild.id, inline: true }
                    );
            } else {
                embed
                    .setTitle('⚠️ HoYo Code Sender - Permission Issue')
                    .setDescription(`The bot is missing the **${permission}** permission in **${guild.name}**.`)
                    .addFields(
                        { name: 'Action Required', value: 'Please grant the bot the required permissions or run `/setup` again.' },
                        { name: 'Missing Permission', value: permission, inline: true },
                        { name: 'Server', value: guild.name, inline: true },
                        { name: 'Server ID', value: guild.id, inline: true }
                    );
            }

            await owner.send({ embeds: [embed] });

            const setFields = {
                [`notifications.${issueType}.notified`]: true,
                [`notifications.${issueType}.lastNotified`]: new Date()
            };
            if (issueType === 'permissionMissing') {
                setFields['notifications.permissionMissing.permission'] = permission;
            }

            const updatePayload = { $set: setFields };
            if (config._id) {
                await this.ConfigModel.updateOne({ _id: config._id }, updatePayload);
            } else {
                await this.ConfigModel.findOneAndUpdate({ guildId: guild.id }, updatePayload, { sort: { _id: -1 } });
            }
        } catch {
            // Silently ignore DM disabled errors
        }
    }

    async sendTarget(client, target, game, codes, cachedEmbed, { onOwnerIssue = null } = {}) {
        const { guildId, channelId, type, roleId, config } = target;
        if (!guildId || !codes?.length) {
            console.log(`[sendNotif] Skip ${guildId}: missing guildId or codes`);
            return { sent: false, definiteUnsent: true };
        }

        try {
            const channel = client.channels.cache.get(channelId);
            const guild = client.guilds.cache.get(guildId) || channel?.guild || null;
            const botMember = guild?.members?.me || guild?.members?.cache?.get(client.user.id) || null;
            if (channel) {
                if (!channel.isTextBased?.() || typeof channel.send !== 'function') {
                    console.warn(`[sendNotif] ${guildId}/${channelId} is not a sendable text channel`);
                    return { sent: false, definiteUnsent: true };
                }

                const permissions = botMember ? channel.permissionsFor(botMember) : null;
                const sendPermission = type === 'thread'
                    ? PermissionFlagsBits.SendMessagesInThreads
                    : PermissionFlagsBits.SendMessages;
                if (permissions && !permissions.has([
                    PermissionFlagsBits.ViewChannel,
                    sendPermission,
                    PermissionFlagsBits.EmbedLinks
                ])) {
                    console.warn(`[sendNotif] Missing permissions for ${guildId}/${channelId} (${type})`);
                    return { sent: false, definiteUnsent: true };
                }
            }

            const roleMention = getRoleMention(roleId);
            const dedupeKey = `code:${game}:${channelId}:${codes
                .map(code => String(code.code || '').trim().toUpperCase())
                .sort()
                .join(',')}`;

            await this.messageDispatcher.sendChannelMessage(client, channelId, {
                content: roleMention.content,
                embeds: [cachedEmbed.embed],
                allowedMentions: roleMention.allowedMentions
            }, {
                preferRest: true,
                guildId,
                dedupeKey
            });
            return { sent: true, definiteUnsent: false };
        } catch (error) {
            console.error(
                `[sendNotif] Failed ${guildId}/${channelId} (${type}) for ${game} `
                + `[${codes.map(code => code.code).join(', ')}]:`,
                error.code || error.message
            );

            if (error.code === 50001 || error.code === 50013) {
                const guild = client.guilds.cache.get(guildId);
                if (guild) {
                    if (onOwnerIssue) {
                        onOwnerIssue(guild, config, 'permissionMissing', 'SendMessages');
                    } else {
                        await this.notifyGuildOwnerIssue(guild, config, 'permissionMissing', 'SendMessages');
                    }
                }
                return { sent: false, definiteUnsent: true };
            }
            if (error.code === 10003) {
                const guild = client.guilds.cache.get(guildId);
                if (guild) {
                    if (onOwnerIssue) {
                        onOwnerIssue(guild, config, 'channelMissing', null);
                    } else {
                        await this.notifyGuildOwnerIssue(guild, config, 'channelMissing');
                    }
                }
                return { sent: false, definiteUnsent: true };
            }

            return { sent: false, definiteUnsent: isDefiniteUnsentError(error) };
        }
    }

    getCodeSignature(codes) {
        return (codes || [])
            .map(code => String(code.code || '').trim().toUpperCase())
            .sort()
            .join(',');
    }

    async claimTaskChunk(chunk) {
        if (!Array.isArray(chunk) || chunk.length === 0) {
            return [];
        }

        if (typeof this.claimStore.claimBatch !== 'function') {
            const claimedEntries = [];
            for (const task of chunk) {
                const claimedCodes = await this.claimStore.claim(
                    task.game,
                    task.codes,
                    task.target.id,
                    task.target.legacyId
                );
                if (claimedCodes.length > 0) {
                    claimedEntries.push({ task, claimedCodes });
                }
            }
            return claimedEntries;
        }

        const groups = new Map();
        for (const task of chunk) {
            const key = `${task.game}:${this.getCodeSignature(task.codes)}`;
            if (!groups.has(key)) {
                groups.set(key, { game: task.game, codes: task.codes, tasks: [] });
            }
            groups.get(key).tasks.push(task);
        }

        const claimedByTask = new Map();
        for (const group of groups.values()) {
            const batchMap = await this.claimStore.claimBatch(
                group.game,
                group.codes,
                group.tasks.map(task => task.target)
            );
            for (const task of group.tasks) {
                claimedByTask.set(task, batchMap.get(task.target.id) || []);
            }
        }

        const claimedEntries = [];
        for (const task of chunk) {
            const claimedCodes = claimedByTask.get(task) || [];
            if (claimedCodes.length > 0) {
                claimedEntries.push({ task, claimedCodes });
            }
        }
        return claimedEntries;
    }

    async flushReleases(releases) {
        if (!Array.isArray(releases) || releases.length === 0) {
            return;
        }

        if (typeof this.claimStore.releaseBatch !== 'function') {
            for (const item of releases) {
                await this.claimStore.release(item.game, item.codes, item.targetId);
            }
            return;
        }

        const groups = new Map();
        for (const item of releases) {
            const key = `${item.game}:${this.getCodeSignature(item.codes)}`;
            if (!groups.has(key)) {
                groups.set(key, { game: item.game, codes: item.codes, targetIds: [] });
            }
            groups.get(key).targetIds.push(item.targetId);
        }

        for (const group of groups.values()) {
            await this.claimStore.releaseBatch(group.game, group.codes, group.targetIds);
        }
    }

    async deliverQueuedTasks(client, writableTasks) {
        if (!Array.isArray(writableTasks) || writableTasks.length === 0) {
            return { successCount: 0 };
        }

        let sourceCursor = 0;
        const readyBuffer = [];
        let refillPromise = null;
        const pendingReleases = [];
        let releaseFlushPromise = null;
        const deferredOwnerAlerts = new Map();
        let successCount = 0;

        const scheduleOwnerAlert = (guild, config, issueType, permission) => {
            if (!guild?.id || deferredOwnerAlerts.has(guild.id)) return;
            deferredOwnerAlerts.set(guild.id, () => this.notifyGuildOwnerIssue(guild, config, issueType, permission));
        };

        const maybeFlushReleases = () => {
            if (releaseFlushPromise || pendingReleases.length < RELEASE_FLUSH_THRESHOLD) {
                return;
            }
            const batch = pendingReleases.splice(0, pendingReleases.length);
            releaseFlushPromise = this.flushReleases(batch)
                .catch(error => {
                    console.error('[Code Check] Failed to release unclaimed targets:', error.message || error);
                })
                .finally(() => {
                    releaseFlushPromise = null;
                });
        };

        const refillIfNeeded = () => {
            if (refillPromise || sourceCursor >= writableTasks.length) {
                return refillPromise;
            }
            const chunk = writableTasks.slice(sourceCursor, sourceCursor + this.claimChunkSize);
            sourceCursor += chunk.length;
            refillPromise = this.claimTaskChunk(chunk)
                .then(claimedEntries => {
                    readyBuffer.push(...claimedEntries);
                })
                .catch(error => {
                    console.error('[Code Check] Failed to claim delivery chunk:', error.message || error);
                })
                .finally(() => {
                    refillPromise = null;
                });
            return refillPromise;
        };

        const takeNextClaimed = async () => {
            while (true) {
                if (readyBuffer.length > 0) {
                    const entry = readyBuffer.shift();
                    if (readyBuffer.length < this.batchSize && sourceCursor < writableTasks.length) {
                        void refillIfNeeded();
                    }
                    return entry;
                }
                if (refillPromise) {
                    await refillPromise;
                    continue;
                }
                if (sourceCursor < writableTasks.length) {
                    await refillIfNeeded();
                    continue;
                }
                return null;
            }
        };

        const workerCount = Math.max(1, Math.min(Math.floor(Number(this.batchSize) || 1), writableTasks.length));
        try {
            await Promise.all(Array.from({ length: workerCount }, async () => {
                while (true) {
                    const entry = await takeNextClaimed();
                    if (!entry) return;

                    const { task, claimedCodes } = entry;
                    try {
                        const claimedEmbed = claimedCodes.length === task.codes.length
                            ? task.cachedEmbed
                            : await this.embedBuilder.buildForGameAndLang(
                                task.game,
                                task.guildLangCode,
                                claimedCodes
                            );
                        const delivery = await this.sendTarget(
                            client,
                            task.target,
                            task.game,
                            claimedCodes,
                            claimedEmbed,
                            { onOwnerIssue: scheduleOwnerAlert }
                        );
                        if (delivery.sent) {
                            successCount += 1;
                        } else if (delivery.definiteUnsent) {
                            pendingReleases.push({
                                game: task.game,
                                codes: claimedCodes,
                                targetId: task.target.id
                            });
                            maybeFlushReleases();
                        }
                    } catch (error) {
                        if (isDefiniteUnsentError(error)) {
                            pendingReleases.push({
                                game: task.game,
                                codes: claimedCodes,
                                targetId: task.target.id
                            });
                            maybeFlushReleases();
                        }
                        console.error(
                            `[sendNotif] Unexpected error for ${task.target.guildId}/${task.target.channelId}:`,
                            error.message || error
                        );
                    }
                }
            }));
        } finally {
            if (releaseFlushPromise) {
                await releaseFlushPromise;
            }
            if (pendingReleases.length > 0) {
                await this.flushReleases(pendingReleases.splice(0, pendingReleases.length)).catch(error => {
                    console.error('[Code Check] Failed to release final unclaimed targets:', error.message || error);
                });
            }
        }

        if (deferredOwnerAlerts.size > 0) {
            await runWithConcurrency([...deferredOwnerAlerts.values()], OWNER_ALERT_CONCURRENCY, alertFn => alertFn());
        }

        return { successCount };
    }

    buildRoleProjection() {
        const projection = {
            guildId: 1,
            channel: 1,
            forumThreads: 1,
            notifications: 1
        };
        for (const profile of this.gameCatalog.list()) {
            projection[profile.roleField] = 1;
        }
        return projection;
    }

    async buildEmbedCache(newCodesForGames, languages) {
        const uniqueLanguages = new Set(['en']);
        for (const lang of languages) {
            if (lang.language) uniqueLanguages.add(lang.language);
        }

        const embedCache = new Map();
        const promises = [];
        for (const game of Object.keys(newCodesForGames)) {
            for (const lang of uniqueLanguages) {
                promises.push(
                    this.embedBuilder.buildForGameAndLang(game, lang, newCodesForGames[game])
                        .then(result => embedCache.set(`${game}:${lang}`, result))
                );
            }
        }
        await Promise.all(promises);
        console.log(
            `Pre-built ${embedCache.size} embed(s) for ${Object.keys(newCodesForGames).length} game(s) × ${uniqueLanguages.size} language(s)`
        );
        return embedCache;
    }

    async checkAndSendNewCodes(client) {
        if (this.isRunning) {
            console.log('Skipping code check because the previous run is still active');
            return;
        }

        this.isRunning = true;
        console.log('Starting code check process...');
        const startTime = Date.now();

        try {
            const botId = client.user?.id;
            if (!botId) {
                throw new Error('Cannot check codes before the bot is ready');
            }

            const {
                insertedCodes,
                expiredCodes,
                reactivatedCodes,
                newCodesForGames,
                existingCodesMap,
                existingCount
            } = await this.syncService.sync(botId);

            if (Object.keys(newCodesForGames).length === 0) {
                console.log(
                    `Code check completed in ${Date.now() - startTime}ms (${existingCount} existing codes). No new codes found.`
                );
                return;
            }

            const [rawConfigs, rawSettings, languages, knownGuildIds] = await Promise.all([
                this.ConfigModel.find({}, this.buildRoleProjection()).sort({ _id: 1 }).lean(),
                this.SettingsModel.find({}, {
                    guildId: 1,
                    autoSendEnabled: 1,
                    autoSendOptions: 1,
                    favoriteGames: 1
                }).sort({ _id: 1 }).lean(),
                this.LanguageModel.find({}, { guildId: 1, language: 1 }).lean(),
                this.fetchKnownGuildIds(client)
            ]);

            const configs = getLatestGuildRecords(rawConfigs);
            const allSettings = getLatestGuildRecords(rawSettings);
            const duplicateConfigs = countDuplicateGuildRecords(rawConfigs);
            const duplicateSettings = countDuplicateGuildRecords(rawSettings);
            if (duplicateConfigs || duplicateSettings) {
                console.warn(
                    `[Code Check] Ignoring duplicate DB rows: ${duplicateConfigs} config, `
                    + `${duplicateSettings} settings (newest row per guild wins)`
                );
            }
            console.log(
                `Code check: ${insertedCodes.length} new code(s), ${configs.length} configured / ${knownGuildIds.size} known guilds`
            );

            const settingsMap = Object.fromEntries(allSettings.map(setting => [setting.guildId, setting]));
            const languageMap = Object.fromEntries(languages.map(lang => [lang.guildId, lang]));
            for (const lang of languages) {
                this.languageManager.languageCache.set(lang.guildId, {
                    language: lang.language,
                    timestamp: Date.now()
                });
            }

            const embedCache = await this.buildEmbedCache(newCodesForGames, languages);

            for (const game of Object.keys(newCodesForGames)) {
                const profile = this.gameCatalog.get(game);
                const roleField = profile?.roleField;
                if (!roleField) continue;
                const missingRoleConfigs = configs.filter(config => {
                    if (config[roleField]) return false;
                    const settings = settingsMap[config.guildId];
                    return knownGuildIds.has(config.guildId)
                        && shouldSendGameNotifications(settings, game)
                        && this.targetResolver.resolveTargets(config, settings, game, botId).length > 0;
                });
                if (missingRoleConfigs.length > 0) {
                    await this.reconcileRoles(client, missingRoleConfigs, game);
                }
            }

            const messageTasks = new Map();
            let skippedNotInGuild = 0;
            let skippedAutoSendOff = 0;

            for (const config of configs) {
                const guildId = config.guildId;
                const settings = settingsMap[guildId];

                if (!knownGuildIds.has(guildId)) {
                    skippedNotInGuild++;
                    continue;
                }

                for (const game in newCodesForGames) {
                    if (!shouldSendGameNotifications(settings, game)) {
                        skippedAutoSendOff++;
                        continue;
                    }

                    const codes = newCodesForGames[game];
                    const deliveryTargets = this.targetResolver.resolveTargets(config, settings, game, botId);
                    for (const target of deliveryTargets) {
                        const pendingCodes = this.targetResolver.getPendingCodesForTarget(
                            codes,
                            existingCodesMap,
                            target.id,
                            target.legacyId
                        );
                        if (pendingCodes.length === 0) continue;

                        const guildLangCode = languageMap[guildId]?.language || 'en';
                        const cachedEmbed = embedCache.get(`${game}:${guildLangCode}`) || embedCache.get(`${game}:en`);

                        messageTasks.set(`${game}:${target.id}`, {
                            game,
                            codes: pendingCodes,
                            target,
                            targetId: target.id,
                            guildLangCode,
                            cachedEmbed
                        });
                    }
                }
            }

            const rawQueuedTasks = [...messageTasks.values()];
            const unwritableChannels = await this.targetResolver.findUnwritableCachedChannels(client, rawQueuedTasks);

            const writableTasks = [];
            for (const task of rawQueuedTasks) {
                const unwritableReason = unwritableChannels.get(task.target.channelId);
                if (unwritableReason) {
                    console.warn(
                        `[sendNotif] Skip ${task.target.guildId}/${task.target.channelId} `
                        + `(${task.target.type}): ${unwritableReason}`
                    );
                    continue;
                }
                writableTasks.push(task);
            }

            const matchingConfiguredGuilds = configs.length - skippedNotInGuild;
            if (configs.length > 0 && matchingConfiguredGuilds === 0) {
                console.error(
                    `[Code Check] None of the ${configs.length} configured guild(s) belong to `
                    + `${client.user.tag} (${botId}). Check DISCORD_TOKEN, CLIENT_ID, and whether `
                    + 'this bot has been set up in its test guild.'
                );
            }
            console.log(
                `Task summary: ${rawQueuedTasks.length} to send, ${skippedNotInGuild} guilds not found, ${skippedAutoSendOff} auto-send disabled`
            );
            if (writableTasks.length > 0) {
                console.log(
                    `Sending notifications to ${writableTasks.length} channel/thread target(s) `
                    + `with concurrency ${this.batchSize} (claim chunks of ${this.claimChunkSize})...`
                );
                const { successCount } = await this.deliverQueuedTasks(client, writableTasks);
                console.log(`Code notifications delivered to ${successCount}/${rawQueuedTasks.length} targets`);
            }

            const elapsed = Date.now() - startTime;
            console.log(
                `Code check process completed in ${elapsed}ms. Found ${insertedCodes.length} new codes, ${expiredCodes.length} expired codes, ${reactivatedCodes.length} reactivated codes. Queued ${rawQueuedTasks.length} targets.`
            );
        } catch (error) {
            console.error('Error in checkAndSendNewCodes:', error);
        } finally {
            this.isRunning = false;
        }
    }
}

module.exports = {
    AutoCodeDispatcher,
    isDefiniteUnsentError,
    DELIVERY_BATCH_SIZE
};
