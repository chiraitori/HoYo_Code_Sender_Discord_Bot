'use strict';

const Config = require('../../models/Config');
const Settings = require('../../models/Settings');
const { broadcastEvalWhenReady } = require('../bot/clusterGuilds');
const { shouldSendGameNotifications } = require('./notificationPreferences');
const { getLatestGuildRecords } = require('./guildRecords');
const { defaultGameCatalog } = require('../games/games');

const ROLE_FIELDS = defaultGameCatalog.getRoleFieldMap();

const ROLE_NAME_SUFFIXES = Object.freeze([
    '',
    'role',
    'code',
    'codes',
    'update',
    'updates',
    'notification',
    'notifications',
    'ping',
    'pings'
]);

function normalizeRoleName(name) {
    return String(name || '')
        .normalize('NFKD')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

function inspectGuildRoles(shardClient, context) {
    const acceptedNames = new Set(context.acceptedNames);
    const results = [];

    for (const request of context.requests) {
        const guild = shardClient.guilds.cache.get(request.guildId);
        if (!guild) {
            continue;
        }

        let role = request.roleId ? guild.roles.cache.get(request.roleId) : null;
        let recovered = false;

        if (!role) {
            const matches = guild.roles.cache.filter(candidate => {
                const normalizedName = String(candidate.name || '')
                    .normalize('NFKD')
                    .toLowerCase()
                    .replace(/[^a-z0-9]/g, '');
                return candidate.name !== '@everyone'
                    && !candidate.managed
                    && acceptedNames.has(normalizedName);
            });

            if (matches.size === 1) {
                role = matches.first();
                recovered = true;
            }
        }

        if (!role) {
            results.push({ guildId: request.guildId, roleId: null });
            continue;
        }

        const botMember = guild.members.me;
        const channelPermissions = request.channelIds
            .map(channelId => guild.channels.cache.get(channelId))
            .filter(Boolean)
            .map(channel => (botMember ? channel.permissionsFor(botMember) : null));
        const canUseRoleMentions = role.mentionable
            || (channelPermissions.length > 0
                ? channelPermissions.every(permissions => permissions?.has('MentionEveryone'))
                : botMember?.permissions?.has('MentionEveryone'));

        results.push({
            guildId: request.guildId,
            roleId: role.id,
            recovered,
            canUseRoleMentions: Boolean(canUseRoleMentions)
        });
    }

    return results;
}

/**
 * Reconciles missing or recovered game notification roles across guilds (SRP / OCP / DIP).
 */
class GuildRoleReconciler {
    constructor({
        ConfigModel = Config,
        SettingsModel = Settings,
        gameCatalog = defaultGameCatalog,
        broadcastEval = broadcastEvalWhenReady
    } = {}) {
        this.ConfigModel = ConfigModel;
        this.SettingsModel = SettingsModel;
        this.gameCatalog = gameCatalog;
        this.broadcastEval = broadcastEval;
    }

    getAcceptedRoleNames(game) {
        const profile = this.gameCatalog.get(game);
        const baseNames = profile?.roleBaseNames || [];
        return new Set(
            baseNames.flatMap(base => ROLE_NAME_SUFFIXES.map(suffix => `${base}${suffix}`))
        );
    }

    findMatchingGameRole(roles, game) {
        const acceptedNames = this.getAcceptedRoleNames(game);
        const matches = [...(roles || [])].filter(role => (
            role
            && role.id
            && role.name !== '@everyone'
            && !role.managed
            && acceptedNames.has(normalizeRoleName(role.name))
        ));
        return matches.length === 1 ? matches[0] : null;
    }

    getDeliveryChannelIds(config, game) {
        const profile = this.gameCatalog.get(game);
        return [
            config.livestreamChannel || config.channel,
            profile ? config.forumThreads?.[profile.threadField] : null
        ].filter(Boolean);
    }

    async reconcileForGame(client, configs, game) {
        const profile = this.gameCatalog.get(game);
        const roleField = profile?.roleField;
        if (!roleField || !client || !Array.isArray(configs) || configs.length === 0) {
            return { recovered: 0, missing: 0, cannotMention: 0 };
        }

        const configsByGuild = new Map(configs.map(config => [config.guildId, config]));
        const requests = configs
            .filter(config => config?.guildId)
            .map(config => ({
                guildId: config.guildId,
                roleId: config[roleField] || null,
                channelIds: this.getDeliveryChannelIds(config, profile.dbKey)
            }));
        const context = {
            requests,
            acceptedNames: [...this.getAcceptedRoleNames(profile.dbKey)]
        };

        const shardResults = client.shard?.broadcastEval
            ? await this.broadcastEval(client, inspectGuildRoles, { context })
            : [inspectGuildRoles(client, context)];
        const results = shardResults.flat();
        const repairs = [];

        for (const result of results) {
            if (!result.recovered || !result.roleId) {
                continue;
            }
            const config = configsByGuild.get(result.guildId);
            if (!config || config[roleField] === result.roleId) {
                continue;
            }

            const previousRoleId = config[roleField] || null;
            config[roleField] = result.roleId;
            const filter = config._id
                ? { _id: config._id, [roleField]: previousRoleId }
                : { guildId: result.guildId, [roleField]: previousRoleId };
            repairs.push({
                updateOne: {
                    filter,
                    update: { $set: { [roleField]: result.roleId } }
                }
            });
        }

        if (repairs.length > 0) {
            await this.ConfigModel.bulkWrite(repairs, { ordered: false });
            console.log(`[Role Config] Recovered ${repairs.length} ${profile.dbKey} role(s) by exact role name`);
        }

        const missingGuilds = results.filter(result => !result.roleId);
        const blockedGuilds = results.filter(result => result.roleId && !result.canUseRoleMentions);
        if (missingGuilds.length > 0) {
            console.warn(
                `[Role Config] ${missingGuilds.length} ${profile.dbKey} guild(s) have no configured or `
                + 'uniquely named notification role; messages will be sent without a role ping. '
                + `Guilds: ${missingGuilds.map(result => result.guildId).join(', ')}`
            );
        }
        if (blockedGuilds.length > 0) {
            console.warn(
                `[Role Config] ${blockedGuilds.length} ${profile.dbKey} role(s) are not mentionable and `
                + 'the bot lacks MentionEveryone in one or more delivery channels. '
                + `Guilds: ${blockedGuilds.map(result => result.guildId).join(', ')}`
            );
        }

        return {
            recovered: repairs.length,
            missing: missingGuilds.length,
            cannotMention: blockedGuilds.length
        };
    }

    async reconcileAll(client) {
        const [rawConfigs, rawSettings] = await Promise.all([
            this.ConfigModel.find({}).sort({ _id: 1 }).lean(),
            this.SettingsModel.find({}).sort({ _id: 1 }).lean()
        ]);
        const configs = getLatestGuildRecords(rawConfigs);
        const settings = getLatestGuildRecords(rawSettings);
        const settingsMap = new Map(settings.map(row => [row.guildId, row]));
        const summaries = {};

        for (const profile of this.gameCatalog.list()) {
            const eligibleConfigs = configs.filter(config => {
                const guildSettings = settingsMap.get(config.guildId);
                const hasChannelTarget = guildSettings?.autoSendOptions?.channel !== false
                    && Boolean(config.livestreamChannel || config.channel);
                const hasThreadTarget = guildSettings?.autoSendOptions?.threads !== false
                    && Boolean(config.forumThreads?.[profile.threadField]);
                return shouldSendGameNotifications(guildSettings, profile.dbKey)
                    && (hasChannelTarget || hasThreadTarget);
            });

            summaries[profile.dbKey] = await this.reconcileForGame(client, eligibleConfigs, profile.dbKey);
        }

        return summaries;
    }
}

const defaultRoleReconciler = new GuildRoleReconciler();

module.exports = {
    ROLE_FIELDS,
    GuildRoleReconciler,
    defaultRoleReconciler,
    normalizeRoleName,
    findMatchingGameRole: (roles, game) => defaultRoleReconciler.findMatchingGameRole(roles, game),
    reconcileConfiguredRoles: (client, configs, game) => defaultRoleReconciler.reconcileForGame(client, configs, game),
    reconcileAllConfiguredRoles: (client) => defaultRoleReconciler.reconcileAll(client)
};
