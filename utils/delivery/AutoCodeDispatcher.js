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

const DELIVERY_BATCH_SIZE = 40;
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
        batchSize = DELIVERY_BATCH_SIZE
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
        this.isRunning = false;
    }

    async processInBatches(tasks, batchSize = this.batchSize) {
        const results = [];
        for (let i = 0; i < tasks.length; i += batchSize) {
            const batch = tasks.slice(i, i + batchSize);
            const batchResults = await Promise.allSettled(batch.map(task => task.run()));
            results.push(...batchResults);
        }
        return results;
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

    async sendTarget(client, target, game, codes, cachedEmbed) {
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
                    await this.notifyGuildOwnerIssue(guild, config, 'permissionMissing', 'SendMessages');
                }
                return { sent: false, definiteUnsent: true };
            }
            if (error.code === 10003) {
                const guild = client.guilds.cache.get(guildId);
                if (guild) {
                    await this.notifyGuildOwnerIssue(guild, config, 'channelMissing');
                }
                return { sent: false, definiteUnsent: true };
            }

            return { sent: false, definiteUnsent: isDefiniteUnsentError(error) };
        }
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

            const queuedTasks = rawQueuedTasks.map(task => ({
                ...task,
                run: async () => {
                    const unwritableReason = unwritableChannels.get(task.target.channelId);
                    if (unwritableReason) {
                        console.warn(
                            `[sendNotif] Skip ${task.target.guildId}/${task.target.channelId} `
                            + `(${task.target.type}): ${unwritableReason}`
                        );
                        return false;
                    }

                    const claimedCodes = await this.claimStore.claim(
                        task.game,
                        task.codes,
                        task.target.id,
                        task.target.legacyId
                    );
                    if (claimedCodes.length === 0) {
                        return false;
                    }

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
                            claimedEmbed
                        );
                        if (!delivery.sent && delivery.definiteUnsent) {
                            await this.claimStore.release(task.game, claimedCodes, task.target.id);
                        }
                        return delivery.sent;
                    } catch (error) {
                        if (isDefiniteUnsentError(error)) {
                            await this.claimStore.release(task.game, claimedCodes, task.target.id);
                        }
                        throw error;
                    }
                }
            }));

            const matchingConfiguredGuilds = configs.length - skippedNotInGuild;
            if (configs.length > 0 && matchingConfiguredGuilds === 0) {
                console.error(
                    `[Code Check] None of the ${configs.length} configured guild(s) belong to `
                    + `${client.user.tag} (${botId}). Check DISCORD_TOKEN, CLIENT_ID, and whether `
                    + 'this bot has been set up in its test guild.'
                );
            }
            console.log(
                `Task summary: ${queuedTasks.length} to send, ${skippedNotInGuild} guilds not found, ${skippedAutoSendOff} auto-send disabled`
            );
            if (queuedTasks.length > 0) {
                console.log(
                    `Sending notifications to ${queuedTasks.length} channel/thread target(s) in batches of ${this.batchSize}...`
                );
                const results = await this.processInBatches(queuedTasks, this.batchSize);
                const successCount = results.filter(
                    result => result.status === 'fulfilled' && result.value === true
                ).length;
                console.log(`Code notifications delivered to ${successCount}/${queuedTasks.length} targets`);
            }

            const elapsed = Date.now() - startTime;
            console.log(
                `Code check process completed in ${elapsed}ms. Found ${insertedCodes.length} new codes, ${expiredCodes.length} expired codes, ${reactivatedCodes.length} reactivated codes. Queued ${queuedTasks.length} targets.`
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
