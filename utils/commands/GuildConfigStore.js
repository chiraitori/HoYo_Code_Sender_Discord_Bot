'use strict';

/**
 * Encapsulates latest-row guild Config/Settings/Language reads, atomic updates,
 * and duplicate-record cleanup across slash commands.
 */
class GuildConfigStore {
    constructor({
        ConfigModel = null,
        SettingsModel = null,
        LanguageModel = null,
        cleanupDuplicates = null,
        languageManager = null
    } = {}) {
        this.ConfigModel = ConfigModel;
        this.SettingsModel = SettingsModel;
        this.LanguageModel = LanguageModel;
        this.cleanupDuplicates = cleanupDuplicates;
        this.languageManager = languageManager;
    }

    get Config() {
        return this.ConfigModel || require('../../models/Config');
    }

    get Settings() {
        return this.SettingsModel || require('../../models/Settings');
    }

    get Language() {
        return this.LanguageModel || require('../../models/Language');
    }

    get removeOthers() {
        return this.cleanupDuplicates || require('../guild/guildRecords').removeOtherGuildRecords;
    }

    async findLatestConfig(guildId) {
        return this.Config.findOne({ guildId }).sort({ _id: -1 });
    }

    async findLatestSettings(guildId) {
        return this.Settings.findOne({ guildId }).sort({ _id: -1 });
    }

    async upsertConfig(guildId, update, options = {}) {
        const saved = await this.Config.findOneAndUpdate(
            { guildId },
            update,
            { upsert: true, new: true, sort: { _id: -1 }, ...options }
        );
        const removed = await this.removeOthers(this.Config, guildId, saved?._id);
        return { saved, removed };
    }

    async upsertSettings(guildId, update, options = {}) {
        const saved = await this.Settings.findOneAndUpdate(
            { guildId },
            update,
            { upsert: true, new: true, sort: { _id: -1 }, ...options }
        );
        const removed = await this.removeOthers(this.Settings, guildId, saved?._id);
        return { saved, removed };
    }

    async setLanguage(guildId, language) {
        await this.Language.findOneAndUpdate(
            { guildId },
            { language },
            { upsert: true }
        );
        this.languageManager?.clearGuildCache(guildId);
    }

    async deleteAllGuildData(guildId) {
        const [configResult, settingsResult, langResult] = await Promise.all([
            this.Config.deleteMany({ guildId }),
            this.Settings.deleteMany({ guildId }),
            this.Language.deleteMany({ guildId })
        ]);
        this.languageManager?.clearGuildCache(guildId);
        return { configResult, settingsResult, langResult };
    }
}

module.exports = {
    GuildConfigStore
};
