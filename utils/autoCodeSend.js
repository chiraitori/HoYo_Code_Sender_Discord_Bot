'use strict';

const Code = require('../models/Code');
const Config = require('../models/Config');
const Settings = require('../models/Settings');
const Language = require('../models/Language');
const { CodeCatalogSyncService } = require('./delivery/CodeCatalogSyncService');
const { DeliveryTargetResolver, inspectShardChannelPermissions } = require('./delivery/DeliveryTargetResolver');
const { NotificationClaimStore } = require('./delivery/NotificationClaimStore');
const { CodeEmbedBuilder } = require('./delivery/CodeEmbedBuilder');
const { AutoCodeDispatcher, isDefiniteUnsentError } = require('./delivery/AutoCodeDispatcher');

const defaultSyncService = new CodeCatalogSyncService({ CodeModel: Code });
const defaultTargetResolver = new DeliveryTargetResolver();
const defaultClaimStore = new NotificationClaimStore({ CodeModel: Code });
const defaultEmbedBuilder = new CodeEmbedBuilder();
const defaultAutoCodeDispatcher = new AutoCodeDispatcher({
    ConfigModel: Config,
    SettingsModel: Settings,
    LanguageModel: Language,
    syncService: defaultSyncService,
    targetResolver: defaultTargetResolver,
    claimStore: defaultClaimStore,
    embedBuilder: defaultEmbedBuilder
});

module.exports = {
    AutoCodeDispatcher,
    CodeCatalogSyncService,
    DeliveryTargetResolver,
    NotificationClaimStore,
    CodeEmbedBuilder,
    defaultAutoCodeDispatcher,
    checkAndSendNewCodes: (client) => defaultAutoCodeDispatcher.checkAndSendNewCodes(client),
    buildEmbedForGameAndLang: (game, lang, codes) => defaultEmbedBuilder.buildForGameAndLang(game, lang, codes),
    getCodesToNotify: (gameCodes, existingCodesMap) => defaultSyncService.getCodesToNotify(gameCodes, existingCodesMap),
    insertCodeIfMissing: (codeData, botId, CodeModel = Code) =>
        defaultSyncService.insertCodeIfMissing(codeData, botId, CodeModel),
    getCodeNotificationTargetId: (botId, guildId) =>
        defaultTargetResolver.getNotificationTargetId(botId, guildId),
    getPendingCodesForTarget: (codes, existingCodesMap, targetId, legacyTargetId = null) =>
        defaultTargetResolver.getPendingCodesForTarget(codes, existingCodesMap, targetId, legacyTargetId),
    getCodeDeliveryTargets: (config, settings, game, botId) =>
        defaultTargetResolver.resolveTargets(config, settings, game, botId),
    inspectShardChannelPermissions,
    isDefiniteUnsentError
};
