'use strict';

const Config = require('../models/Config');
const Settings = require('../models/Settings');
const Code = require('../models/Code');
const Language = require('../models/Language');
const LivestreamTracking = require('../models/LivestreamTracking');
const { getState } = require('./hoyolabAPI');
const { reconcileConfiguredRoles } = require('./configuredRoles');
const { LivestreamClaimStore } = require('./livestream/LivestreamClaimStore');
const { LivestreamTargetResolver } = require('./livestream/LivestreamTargetResolver');
const { LivestreamEmbedBuilder } = require('./livestream/LivestreamEmbedBuilder');
const { LivestreamDistributionCoordinator } = require('./livestream/LivestreamDistributionCoordinator');

const defaultClaimStore = new LivestreamClaimStore({ TrackingModel: LivestreamTracking });
const defaultTargetResolver = new LivestreamTargetResolver();
const defaultEmbedBuilder = new LivestreamEmbedBuilder({ TrackingModel: LivestreamTracking });
const defaultDistributionCoordinator = new LivestreamDistributionCoordinator({
    ConfigModel: Config,
    SettingsModel: Settings,
    CodeModel: Code,
    LanguageModel: Language,
    TrackingModel: LivestreamTracking,
    getState,
    reconcileRoles: reconcileConfiguredRoles,
    claimStore: defaultClaimStore,
    targetResolver: defaultTargetResolver,
    embedBuilder: defaultEmbedBuilder
});

module.exports = {
    LivestreamDistributionCoordinator,
    LivestreamClaimStore,
    LivestreamTargetResolver,
    LivestreamEmbedBuilder,
    defaultDistributionCoordinator,
    checkAndDistribute: (client) => defaultDistributionCoordinator.checkAndDistribute(client),
    distributeIfReady: (client, game, version = null, codes = null) =>
        defaultDistributionCoordinator.distributeIfReady(client, game, version, codes),
    summarizeIfReady: (client, tracking) => defaultDistributionCoordinator.summarizeIfReady(client, tracking),
    buildCodesEmbed: (game, tracking, guildId = null, options = {}) =>
        defaultEmbedBuilder.buildCodesEmbed(game, tracking, guildId, options),
    getDeliveryTargets: (configs, settings, game, botId = null, knownGuildIds = null) =>
        defaultTargetResolver.getDeliveryTargets(configs, settings, game, botId, knownGuildIds),
    getPendingDeliveryTargets: (targets, deliveredTargetIds) =>
        defaultTargetResolver.getPendingDeliveryTargets(targets, deliveredTargetIds),
    getDeliveryProgress: (targets, deliveredTargetIds, pendingTargets, results) =>
        defaultTargetResolver.getDeliveryProgress(targets, deliveredTargetIds, pendingTargets, results),
    claimLivestreamDeliveryTarget: (game, version, claimKey, codeDeliveryIds, TrackingModel = LivestreamTracking, now = new Date()) =>
        defaultClaimStore.claim(game, version, claimKey, codeDeliveryIds, TrackingModel, now),
    releaseLivestreamDeliveryTarget: (game, version, claimKey, TrackingModel = LivestreamTracking) =>
        defaultClaimStore.release(game, version, claimKey, TrackingModel),
    completeLivestreamDeliveryTarget: (game, version, claimKey, codeDeliveryIds, TrackingModel = LivestreamTracking) =>
        defaultClaimStore.complete(game, version, claimKey, codeDeliveryIds, TrackingModel)
};
