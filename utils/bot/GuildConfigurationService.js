'use strict';

const { EmbedBuilder } = require('discord.js');
const { removeOtherGuildRecords } = require('../guild/guildRecords');
const defaultLanguageManager = require('../games/language');
const { defaultMessageDispatcher } = require('../discord/discordMessageSender');
const { defaultGameCatalog } = require('../games/games');
const {
    getValidatedLanguage,
    getValidatedConfigPatch,
    configPatchBelongsToGuild,
    getValidatedSettingsPatch,
    getValidatedTestPayload,
    getValidatedPostCodePayload
} = require('../security/dashboardInput');

/**
 * Manages guild Config/Settings/Language CRUD, validation, diagnostics, and manual delivery.
 */
class GuildConfigurationService {
    constructor({
        client,
        topologyService,
        codeFeedService,
        languageManager = defaultLanguageManager,
        messageDispatcher = defaultMessageDispatcher,
        gameCatalog = defaultGameCatalog,
        ConfigModel = null,
        SettingsModel = null,
        LanguageModel = null
    } = {}) {
        this.client = client;
        this.topologyService = topologyService;
        this.codeFeedService = codeFeedService;
        this.languageManager = languageManager;
        this.messageDispatcher = messageDispatcher;
        this.gameCatalog = gameCatalog;
        this.ConfigModel = ConfigModel;
        this.SettingsModel = SettingsModel;
        this.LanguageModel = LanguageModel;
    }

    getModels() {
        return {
            Config: this.ConfigModel || require('../../models/Config'),
            Settings: this.SettingsModel || require('../../models/Settings'),
            Language: this.LanguageModel || require('../../models/Language')
        };
    }

    isBotReady() {
        return Boolean(this.client && this.client.isReady());
    }

    serializeConfig(serverId, config) {
        const result = {
            guildId: config?.guildId || serverId,
            channel: config?.channel || null,
            livestreamChannel: config?.livestreamChannel || null,
            forumThreads: {}
        };

        for (const profile of this.gameCatalog.list()) {
            result[profile.roleField] = config?.[profile.roleField] || null;
            result.forumThreads[profile.threadField] = config?.forumThreads?.[profile.threadField] || null;
        }
        return result;
    }

    serializeSettings(serverId, settings) {
        if (!settings) {
            const defaultGames = Object.fromEntries(
                this.gameCatalog.list().map(profile => [profile.dbKey, !profile.optInWhenFiltered])
            );
            return {
                guildId: serverId,
                autoSendEnabled: true,
                autoSendOptions: { channel: true, threads: true },
                livestreamAnnouncementsEnabled: true,
                favoriteGames: {
                    enabled: false,
                    games: defaultGames
                },
                channelStatus: {
                    isInvalid: false,
                    lastError: null,
                    lastChecked: null
                }
            };
        }

        const favGames = settings.favoriteGames?.games || {};
        const serializedGames = Object.fromEntries(
            this.gameCatalog.list().map(profile => [
                profile.dbKey,
                profile.optInWhenFiltered
                    ? favGames[profile.dbKey] === true
                    : favGames[profile.dbKey] !== false
            ])
        );

        return {
            guildId: settings.guildId,
            autoSendEnabled: settings.autoSendEnabled,
            autoSendOptions: settings.autoSendOptions,
            livestreamAnnouncementsEnabled: settings.livestreamAnnouncementsEnabled,
            favoriteGames: {
                enabled: Boolean(settings.favoriteGames?.enabled),
                games: serializedGames
            },
            channelStatus: {
                isInvalid: Boolean(settings.channelStatus?.isInvalid),
                lastError: settings.channelStatus?.lastError || null,
                lastChecked: settings.channelStatus?.lastChecked
                    ? new Date(settings.channelStatus.lastChecked).toISOString()
                    : null
            }
        };
    }

    applyConfigPatch(config, updateData) {
        for (const profile of this.gameCatalog.list()) {
            if (Object.hasOwn(updateData, profile.roleField)) {
                config[profile.roleField] = updateData[profile.roleField];
            }
        }
        if (Object.hasOwn(updateData, 'channel')) {
            config.channel = updateData.channel;
        }
        if (Object.hasOwn(updateData, 'livestreamChannel')) {
            config.livestreamChannel = updateData.livestreamChannel;
        }
        if (Object.hasOwn(updateData, 'forumThreads')) {
            if (!config.forumThreads) {
                config.forumThreads = {};
            }
            for (const profile of this.gameCatalog.list()) {
                if (Object.hasOwn(updateData.forumThreads, profile.threadField)) {
                    config.forumThreads[profile.threadField] = updateData.forumThreads[profile.threadField];
                }
            }
        }
    }

    createEmptyConfigDoc(ConfigModel, serverId) {
        const doc = {
            guildId: serverId,
            channel: null,
            livestreamChannel: null,
            forumThreads: {}
        };
        for (const profile of this.gameCatalog.list()) {
            doc[profile.roleField] = null;
            doc.forumThreads[profile.threadField] = null;
        }
        return new ConfigModel(doc);
    }

    async verifyConfigPatchOwnership(serverId, patch, guild) {
        if (configPatchBelongsToGuild(patch, guild)) {
            return true;
        }

        const nonThreadPatch = {};
        for (const [key, value] of Object.entries(patch)) {
            if (key !== 'forumThreads') {
                nonThreadPatch[key] = value;
            }
        }
        if (!configPatchBelongsToGuild(nonThreadPatch, guild)) {
            return false;
        }
        if (!patch.forumThreads || typeof patch.forumThreads !== 'object') {
            return false;
        }

        const cachedThreadIds = new Set((guild.threads || []).map(item => item.id));
        for (const threadId of Object.values(patch.forumThreads)) {
            if (threadId === null || cachedThreadIds.has(threadId)) {
                continue;
            }
            const verifiedThread = await this.topologyService.fetchVerifiedGuildThread(serverId, threadId);
            if (!verifiedThread) {
                return false;
            }
        }

        return true;
    }

    async getSnapshot(serverId) {
        if (!this.isBotReady()) {
            return { status: 503, payload: { error: 'Bot is not ready' } };
        }

        const { Config, Settings, Language } = this.getModels();
        const [guild, config, settings, langConfig] = await Promise.all([
            this.topologyService.getGuildAcrossShards(serverId),
            Config.findOne({ guildId: serverId }).sort({ _id: -1 }),
            Settings.findOne({ guildId: serverId }).sort({ _id: -1 }),
            Language.findOne({ guildId: serverId })
        ]);

        if (!guild) {
            return { status: 404, payload: { error: 'Server not found' } };
        }

        return {
            status: 200,
            payload: {
                guild,
                config: this.serializeConfig(serverId, config),
                settings: this.serializeSettings(serverId, settings),
                language: langConfig ? langConfig.language : 'en',
                fetchedAt: new Date().toISOString()
            }
        };
    }

    async updateSnapshot(serverId, body) {
        if (!this.isBotReady()) {
            return { status: 503, payload: { error: 'Bot is not ready' } };
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return { status: 400, payload: { error: 'Invalid snapshot payload' } };
        }

        const hasConfig = Object.hasOwn(body, 'config');
        const hasSettings = Object.hasOwn(body, 'settings');
        const hasLanguage = Object.hasOwn(body, 'language');
        if (!hasConfig && !hasSettings && !hasLanguage) {
            return { status: 400, payload: { error: 'At least one of config, settings, or language is required' } };
        }

        const configPatch = hasConfig ? getValidatedConfigPatch(body.config) : null;
        if (hasConfig && !configPatch) {
            return { status: 400, payload: { error: 'Invalid channel, thread, or role configuration' } };
        }

        const settingsPatch = hasSettings ? getValidatedSettingsPatch(body.settings) : null;
        if (hasSettings && !settingsPatch) {
            return { status: 400, payload: { error: 'Settings must use boolean values' } };
        }

        const validatedLanguage = hasLanguage ? getValidatedLanguage(body.language) : null;
        if (hasLanguage && !validatedLanguage) {
            return { status: 400, payload: { error: 'Invalid language code' } };
        }

        const guild = await this.topologyService.getGuildAcrossShards(serverId);
        if (!guild) {
            return { status: 404, payload: { error: 'Server not found' } };
        }
        if (hasConfig && !(await this.verifyConfigPatchOwnership(serverId, configPatch, guild))) {
            return { status: 400, payload: { error: 'Channel, threads, and roles must belong to this server' } };
        }

        const { Config, Settings, Language } = this.getModels();
        const tasks = [];
        let savedConfig = null;
        let savedSettings = null;
        let savedLanguage = null;

        if (hasConfig) {
            tasks.push((async () => {
                let config = await Config.findOne({ guildId: serverId }).sort({ _id: -1 });
                if (!config) {
                    config = this.createEmptyConfigDoc(Config, serverId);
                }
                this.applyConfigPatch(config, configPatch);
                await config.save();
                await removeOtherGuildRecords(Config, serverId, config._id);
                savedConfig = config;
            })());
        } else {
            tasks.push(Config.findOne({ guildId: serverId }).sort({ _id: -1 }).then(c => { savedConfig = c; }));
        }

        if (hasSettings) {
            tasks.push((async () => {
                let settings = await Settings.findOne({ guildId: serverId }).sort({ _id: -1 });
                if (!settings) {
                    settings = new Settings({ guildId: serverId });
                }
                for (const [field, value] of Object.entries(settingsPatch)) {
                    settings.set(field, value);
                }
                await settings.save();
                await removeOtherGuildRecords(Settings, serverId, settings._id);
                savedSettings = settings;
            })());
        } else {
            tasks.push(Settings.findOne({ guildId: serverId }).sort({ _id: -1 }).then(s => { savedSettings = s; }));
        }

        if (hasLanguage) {
            tasks.push(
                Language.findOneAndUpdate(
                    { guildId: serverId },
                    { $set: { language: validatedLanguage } },
                    { upsert: true, setDefaultsOnInsert: true, runValidators: true }
                ).then(() => {
                    this.languageManager.clearGuildCache(serverId);
                    savedLanguage = validatedLanguage;
                })
            );
        } else {
            tasks.push(Language.findOne({ guildId: serverId }).then(l => { savedLanguage = l ? l.language : 'en'; }));
        }

        await Promise.all(tasks);

        return {
            status: 200,
            audit: {
                action: 'server.snapshot.update',
                details: {
                    serverId,
                    sections: [hasConfig && 'config', hasSettings && 'settings', hasLanguage && 'language'].filter(Boolean)
                }
            },
            payload: {
                guild,
                config: this.serializeConfig(serverId, savedConfig),
                settings: this.serializeSettings(serverId, savedSettings),
                language: savedLanguage || 'en',
                fetchedAt: new Date().toISOString()
            }
        };
    }

    async getConfig(serverId) {
        const { Config } = this.getModels();
        const config = await Config.findOne({ guildId: serverId }).sort({ _id: -1 });
        return { status: 200, payload: this.serializeConfig(serverId, config) };
    }

    async updateConfig(serverId, body) {
        if (!this.isBotReady()) {
            return { status: 503, payload: { error: 'Bot is not ready' } };
        }
        const updateData = getValidatedConfigPatch(body);
        if (!updateData) {
            return { status: 400, payload: { error: 'Invalid channel, thread, or role configuration' } };
        }

        const guild = await this.topologyService.getGuildAcrossShards(serverId);
        if (!guild) {
            return { status: 404, payload: { error: 'Server not found' } };
        }
        if (!(await this.verifyConfigPatchOwnership(serverId, updateData, guild))) {
            return { status: 400, payload: { error: 'Channel, threads, and roles must belong to this server' } };
        }

        const { Config } = this.getModels();
        let config = await Config.findOne({ guildId: serverId }).sort({ _id: -1 });
        if (!config) {
            config = this.createEmptyConfigDoc(Config, serverId);
        }
        this.applyConfigPatch(config, updateData);
        await config.save();
        await removeOtherGuildRecords(Config, serverId, config._id);

        return {
            status: 200,
            audit: {
                action: 'server.config.update',
                details: { serverId, fields: Object.keys(updateData) }
            },
            payload: this.serializeConfig(serverId, config)
        };
    }

    async getLanguage(serverId) {
        const { Language } = this.getModels();
        const langConfig = await Language.findOne({ guildId: serverId });
        return {
            status: 200,
            payload: {
                guildId: serverId,
                language: langConfig ? langConfig.language : 'en'
            }
        };
    }

    async updateLanguage(serverId, body) {
        const language = getValidatedLanguage(body?.language);
        if (!language) {
            return { status: 400, payload: { error: 'Invalid language code' } };
        }

        const { Language } = this.getModels();
        await Language.findOneAndUpdate(
            { guildId: serverId },
            { $set: { language } },
            { upsert: true, setDefaultsOnInsert: true, runValidators: true }
        );
        this.languageManager.clearGuildCache(serverId);

        return {
            status: 200,
            audit: {
                action: 'server.language.update',
                details: { serverId, language }
            },
            payload: { success: true, language }
        };
    }

    async getSettings(serverId) {
        const { Settings } = this.getModels();
        const settings = await Settings.findOne({ guildId: serverId }).sort({ _id: -1 });
        return { status: 200, payload: this.serializeSettings(serverId, settings) };
    }

    async updateSettings(serverId, body) {
        const updateData = getValidatedSettingsPatch(body);
        if (!updateData) {
            return { status: 400, payload: { error: 'Settings must use boolean values' } };
        }

        const { Settings } = this.getModels();
        let settings = await Settings.findOne({ guildId: serverId }).sort({ _id: -1 });
        if (!settings) {
            settings = new Settings({ guildId: serverId });
        }
        for (const [field, value] of Object.entries(updateData)) {
            settings.set(field, value);
        }
        await settings.save();
        await removeOtherGuildRecords(Settings, serverId, settings._id);

        return {
            status: 200,
            audit: {
                action: 'server.settings.update',
                details: { serverId, fields: Object.keys(updateData) }
            },
            payload: this.serializeSettings(serverId, settings)
        };
    }

    async sendTestNotification(serverId, body) {
        if (!this.isBotReady()) {
            return { status: 503, payload: { error: 'Bot is not ready' } };
        }
        const testPayload = getValidatedTestPayload(body);
        if (!testPayload) {
            return { status: 400, payload: { error: 'Invalid test game selection' } };
        }

        const { Config } = this.getModels();
        const config = await Config.findOne({ guildId: serverId }).sort({ _id: -1 });
        if (!config || !config.channel) {
            return { status: 400, payload: { error: 'No notification channel configured' } };
        }

        const guild = await this.topologyService.getGuildAcrossShards(serverId);
        if (!guild) {
            return { status: 404, payload: { error: 'Server not found' } };
        }

        const channel = guild.channels.find(item => item.id === config.channel);
        if (!channel) {
            return { status: 400, payload: { error: 'Notification channel not found' } };
        }
        if (channel.canEmbed === false) {
            return { status: 400, payload: { error: 'Bot is missing Embed Links permission in the configured channel' } };
        }

        if (testPayload.game) {
            const profile = this.gameCatalog.get(testPayload.game);
            const roleId = config[profile.roleField] || null;
            const roleValid = Boolean(roleId && guild.roles.some(role => role.id === roleId));
            const feed = await this.codeFeedService.getGameCodes(profile.dbKey).catch(() => null);
            const liveList = Array.isArray(feed?.codes) ? feed.codes : [];
            const liveCode = liveList.find(c => c.status === 'OK' && !c.isExpired && c.code)
                || liveList.find(c => !c.isExpired && c.code)
                || liveList[0]
                || null;

            if (!liveCode) {
                return {
                    status: 404,
                    payload: { error: `No active ${profile.name} codes available right now to test delivery.` }
                };
            }

            const rewardsText = liveCode.rewards ? String(liveCode.rewards).replace(/;/g, ' · ') : 'In-game rewards';
            const inGameRedeemLabel = await this.languageManager.getString('commands.listcodes.redeemInGame', serverId)
                || 'In-game: Settings → Account → Redemption Code';
            const redeemAction = profile.formatRedeemAction(
                liveCode.code,
                'Redeem on HoYoLAB',
                inGameRedeemLabel
            );
            const embed = new EmbedBuilder()
                .setColor(profile.color)
                .setTitle(`🧪 ${profile.name} Test Alert`)
                .setDescription(`**${liveCode.code}** — ${rewardsText}\n${redeemAction}`)
                .addFields(
                    { name: 'Channel', value: `<#${config.channel}>`, inline: true },
                    { name: 'Source', value: 'Live code feed', inline: true }
                )
                .setFooter({ text: 'Dashboard test delivery' })
                .setTimestamp();

            await this.messageDispatcher.sendChannelMessage(this.client, config.channel, {
                content: roleValid ? `<@&${roleId}>` : undefined,
                embeds: [embed],
                allowedMentions: { parse: [], roles: roleValid ? [roleId] : [] }
            }, { guildId: serverId });

            return {
                status: 200,
                audit: {
                    action: 'server.test.live',
                    details: { serverId, channelId: config.channel, game: testPayload.game }
                },
                payload: { success: true, message: `Sent ${profile.name} test (${liveCode.code}) to #${channel.name}.` }
            };
        }

        const embed = new EmbedBuilder()
            .setColor('#FFD700')
            .setTitle('🧪 Test Notification')
            .setDescription('This is a test notification from HoYo Code Sender!')
            .addFields(
                { name: '✅ Channel', value: `<#${config.channel}>`, inline: true },
                { name: '🤖 Bot', value: 'Working correctly!', inline: true }
            )
            .setFooter({ text: 'Test completed successfully' })
            .setTimestamp();

        await this.messageDispatcher.sendChannelMessage(
            this.client,
            config.channel,
            { embeds: [embed] },
            { guildId: serverId }
        );

        return {
            status: 200,
            audit: {
                action: 'server.test.sent',
                details: { serverId, channelId: config.channel }
            },
            payload: { success: true, message: `Test notification sent to #${channel.name}!` }
        };
    }

    async checkChannels(serverId) {
        if (!this.isBotReady()) {
            return { status: 503, payload: { error: 'Bot is not ready' } };
        }

        const { Config, Settings } = this.getModels();
        const [guild, config] = await Promise.all([
            this.topologyService.getGuildAcrossShards(serverId),
            Config.findOne({ guildId: serverId }).sort({ _id: -1 })
        ]);
        if (!guild) {
            return { status: 404, payload: { error: 'Server not found' } };
        }

        const targets = [];
        const checkTarget = async (label, id, isThread = false) => {
            if (!id) {
                targets.push({ label, id: null, name: null, status: 'unset', canEmbed: null });
                return;
            }
            if (isThread) {
                let thread = guild.threads.find(item => item.id === id);
                if (!thread) {
                    const fetchedThread = await this.topologyService.fetchVerifiedGuildThread(serverId, id);
                    if (fetchedThread && !fetchedThread.archived) {
                        thread = fetchedThread;
                    }
                }
                targets.push(thread
                    ? {
                        label,
                        id,
                        name: thread.name,
                        status: thread.canEmbed === false ? 'missing_embed' : 'ok',
                        canEmbed: thread.canEmbed !== false
                    }
                    : { label, id, name: null, status: 'missing', canEmbed: false });
                return;
            }
            const ch = guild.channels.find(item => item.id === id);
            if (!ch) {
                targets.push({ label, id, name: null, status: 'missing', canEmbed: false });
                return;
            }
            targets.push({
                label,
                id,
                name: ch.name,
                status: ch.canEmbed === false ? 'missing_embed' : 'ok',
                canEmbed: ch.canEmbed !== false
            });
        };

        await checkTarget('Main channel', config?.channel || null, false);
        if (config?.livestreamChannel) {
            await checkTarget('Livestream channel', config.livestreamChannel, false);
        }
        for (const profile of this.gameCatalog.list()) {
            const threadId = config?.forumThreads?.[profile.threadField];
            if (threadId) {
                await checkTarget(`${profile.name} thread`, threadId, true);
            }
        }

        const mainTarget = targets[0];
        const valid = Boolean(config?.channel && mainTarget?.status === 'ok');
        const lastError = !config?.channel
            ? 'No notification channel configured'
            : mainTarget?.status === 'missing'
                ? 'Configured channel not found or missing Send Messages permission'
                : mainTarget?.status === 'missing_embed'
                    ? 'Missing Embed Links permission in main channel'
                    : null;
        const checkedAt = new Date();

        const updatedSettings = await Settings.findOneAndUpdate(
            { guildId: serverId },
            {
                'channelStatus.isInvalid': !valid,
                'channelStatus.lastError': lastError,
                'channelStatus.lastChecked': checkedAt
            },
            { upsert: true, new: true, sort: { _id: -1 } }
        );
        await removeOtherGuildRecords(Settings, serverId, updatedSettings?._id);

        return {
            status: 200,
            audit: {
                action: 'server.channels.checked',
                details: { serverId, valid }
            },
            payload: {
                valid,
                error: lastError,
                checkedAt: checkedAt.toISOString(),
                targets
            }
        };
    }

    async postManualCodes(serverId, body) {
        const payload = getValidatedPostCodePayload(body);
        if (!payload) {
            return { status: 400, payload: { error: 'Provide a valid game and 1-3 alphanumeric codes.' } };
        }
        if (!this.isBotReady()) {
            return { status: 503, payload: { error: 'Bot is not ready' } };
        }

        const { Config, Settings } = this.getModels();
        const [guild, config, settings] = await Promise.all([
            this.topologyService.getGuildAcrossShards(serverId),
            Config.findOne({ guildId: serverId }).sort({ _id: -1 }),
            Settings.findOne({ guildId: serverId }).sort({ _id: -1 })
        ]);
        if (!guild) {
            return { status: 404, payload: { error: 'Server not found' } };
        }

        const profile = this.gameCatalog.get(payload.game);
        const threadId = config?.forumThreads?.[profile.threadField] || null;
        let threadObj = threadId ? guild.threads.find(item => item.id === threadId) : null;
        if (threadId && !threadObj && (payload.target === 'thread' || payload.target === 'auto')) {
            const fetchedThread = await this.topologyService.fetchVerifiedGuildThread(serverId, threadId);
            if (fetchedThread && !fetchedThread.archived) {
                threadObj = fetchedThread;
            }
        }
        const liveObj = config?.livestreamChannel
            ? guild.channels.find(item => item.id === config.livestreamChannel)
            : null;
        const mainObj = config?.channel
            ? guild.channels.find(item => item.id === config.channel)
            : null;

        let chosenTarget = null;
        if (payload.target === 'thread') chosenTarget = threadObj;
        else if (payload.target === 'livestream') chosenTarget = liveObj || mainObj;
        else if (payload.target === 'channel') chosenTarget = mainObj;
        else chosenTarget = (settings?.autoSendOptions?.threads !== false && threadObj) ? threadObj : mainObj;

        if (!chosenTarget) {
            return { status: 400, payload: { error: 'No valid configured channel or thread found for this destination.' } };
        }
        if (chosenTarget.canEmbed === false) {
            return { status: 400, payload: { error: 'Bot is missing Embed Links permission in the selected destination.' } };
        }

        const [embedTitle, redeemLabel, inGameRedeemLabel, messageLabel] = await Promise.all([
            this.languageManager.getString('commands.postcode.embedTitle', serverId, { game: profile.name })
                .then(val => val || `${profile.name} Redemption Codes`),
            this.languageManager.getString('commands.postcode.postcodeButton', serverId)
                .then(val => val || 'Redeem on HoYoLAB'),
            this.languageManager.getString('commands.listcodes.redeemInGame', serverId)
                .then(val => val || 'In-game: Settings → Account → Redemption Code'),
            this.languageManager.getString('commands.postcode.messageLabel', serverId)
                .then(val => val || 'Note')
        ]);

        const embed = new EmbedBuilder()
            .setColor(profile.color)
            .setTitle(`${profile.emoji || ''} ${embedTitle}`.trim())
            .setDescription(
                payload.codes
                    .map(code => `**${code}**\n${profile.formatRedeemAction(code, redeemLabel, inGameRedeemLabel)}`)
                    .join('\n\n')
            )
            .setTimestamp();

        if (payload.message) {
            embed.addFields({ name: messageLabel, value: payload.message });
        }

        const roleId = payload.mentionRole ? (config?.[profile.roleField] || null) : null;
        const roleValid = Boolean(roleId && guild.roles.some(role => role.id === roleId));

        await this.messageDispatcher.sendChannelMessage(this.client, chosenTarget.id, {
            content: roleValid ? `<@&${roleId}>` : undefined,
            embeds: [embed],
            allowedMentions: { parse: [], roles: roleValid ? [roleId] : [] }
        }, { guildId: serverId });

        return {
            status: 200,
            audit: {
                action: 'server.postcode.sent',
                details: {
                    serverId,
                    game: payload.game,
                    targetId: chosenTarget.id,
                    codeCount: payload.codes.length
                }
            },
            payload: {
                success: true,
                message: `Posted ${payload.codes.length} ${profile.name} code${payload.codes.length > 1 ? 's' : ''} to #${chosenTarget.name}.`,
                targetId: chosenTarget.id,
                targetName: chosenTarget.name
            }
        };
    }

    async resetServer(serverId) {
        const { Config, Settings, Language } = this.getModels();
        await Promise.all([
            Config.deleteMany({ guildId: serverId }),
            Settings.deleteMany({ guildId: serverId }),
            Language.deleteMany({ guildId: serverId })
        ]);
        this.languageManager.clearGuildCache(serverId);

        return {
            status: 200,
            audit: {
                action: 'server.config.reset',
                details: { serverId }
            },
            payload: { success: true, message: 'Configuration reset successfully!' }
        };
    }
}

module.exports = {
    GuildConfigurationService
};
