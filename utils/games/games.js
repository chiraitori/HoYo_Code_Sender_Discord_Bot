'use strict';

const DEFAULT_CODES_API_BASE = 'https://hoyo-codes.seria.moe';

function trimTrailingSlash(url) {
    return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * Base strategy for code redemption formatting & portal resolution (LSP / Strategy).
 */
class RedemptionStrategy {
    constructor({ portalUrl, webRedeemUrl = null, envOverrideKey = null }) {
        this.portalUrl = portalUrl;
        this.webRedeemUrl = webRedeemUrl;
        this.envOverrideKey = envOverrideKey;
        Object.freeze(this);
    }

    getWebRedeemUrl(env = process.env) {
        if (this.envOverrideKey) {
            const override = String(env?.[this.envOverrideKey] || '').trim();
            if (override) {
                return override;
            }
        }
        return this.webRedeemUrl;
    }

    getPortalUrl(env = process.env) {
        return this.getWebRedeemUrl(env) || this.portalUrl;
    }

    formatAction(code, redeemLabel, inGameRedeemLabel, env = process.env) {
        const webUrl = this.getWebRedeemUrl(env);
        if (webUrl) {
            const separator = webUrl.includes('?') ? '&' : '?';
            return `[${redeemLabel}](${webUrl}${separator}code=${encodeURIComponent(code)})`;
        }
        return inGameRedeemLabel || 'In-game: Settings → Account → Redemption Code';
    }
}

class WebRedemptionStrategy extends RedemptionStrategy {
    constructor({ redeemUrl, portalUrl = redeemUrl, envOverrideKey = null }) {
        super({ portalUrl, webRedeemUrl: redeemUrl, envOverrideKey });
    }
}

class InGameRedemptionStrategy extends RedemptionStrategy {
    constructor({ portalUrl, envOverrideKey = null }) {
        super({ portalUrl, webRedeemUrl: null, envOverrideKey });
    }
}

/**
 * Immutable domain value object describing one supported HoYoverse game (SRP / OCP).
 */
class GameProfile {
    constructor(spec) {
        this.dbKey = spec.dbKey;
        this.shortKey = spec.shortKey;
        this.name = spec.name;
        this.emoji = spec.emoji;
        this.color = spec.color;
        this.roleField = spec.roleField;
        this.threadField = spec.threadField;
        this.hoyolabGameId = spec.hoyolabGameId;
        this.hoyolabUid = spec.hoyolabUid;
        this.expectedLivestreamCodes = spec.expectedLivestreamCodes;
        this.redeemUrl = spec.redeemUrl;
        this.portalUrl = spec.portalUrl;
        this.hasWebRedeem = Boolean(spec.hasWebRedeem);
        this.defaultSeriaSlug = spec.defaultSeriaSlug ?? null;
        this.optInWhenFiltered = Boolean(spec.optInWhenFiltered);
        this.roleBaseNames = Object.freeze([...(spec.roleBaseNames || [])]);
        this.aliases = Object.freeze([...(spec.aliases || [])]);
        this.apiEnvConfig = spec.apiEnvConfig ? Object.freeze({ ...spec.apiEnvConfig }) : null;
        this.redemptionStrategy = spec.redemptionStrategy;
        Object.freeze(this);
    }

    getWebRedeemUrl(env = process.env) {
        return this.redemptionStrategy.getWebRedeemUrl(env);
    }

    getRedeemPortalUrl(env = process.env) {
        return this.redemptionStrategy.getPortalUrl(env);
    }

    formatRedeemAction(code, redeemLabel, inGameRedeemLabel, env = process.env) {
        return this.redemptionStrategy.formatAction(code, redeemLabel, inGameRedeemLabel, env);
    }

    getCodesApiUrl(env = process.env) {
        if (this.apiEnvConfig) {
            const explicitUrl = String(env?.[this.apiEnvConfig.explicitUrlVar] || '').trim();
            if (explicitUrl) {
                return explicitUrl;
            }

            const slug = String(
                env?.[this.apiEnvConfig.gameSlugVar] || this.apiEnvConfig.defaultSlug || this.dbKey
            ).trim();
            const customGameBase = trimTrailingSlash(env?.[this.apiEnvConfig.baseUrlVar]);
            if (customGameBase) {
                return `${customGameBase}/codes?game=${encodeURIComponent(slug)}`;
            }

            const customGlobalBase = trimTrailingSlash(env?.CODES_API_BASE_URL);
            if (customGlobalBase && customGlobalBase !== DEFAULT_CODES_API_BASE) {
                return `${customGlobalBase}/codes?game=${encodeURIComponent(slug)}`;
            }

            if (this.defaultSeriaSlug) {
                return `${DEFAULT_CODES_API_BASE}/codes?game=${encodeURIComponent(this.defaultSeriaSlug)}`;
            }

            return null;
        }

        const base = trimTrailingSlash(env?.CODES_API_BASE_URL) || DEFAULT_CODES_API_BASE;
        const slug = this.defaultSeriaSlug || this.dbKey;
        return `${base}/codes?game=${encodeURIComponent(slug)}`;
    }
}

/**
 * Central registry encapsulating game lookup, aliases, and configuration metadata.
 */
class GameCatalog {
    constructor(profiles = []) {
        this.profiles = Object.freeze([...profiles]);
        this.byDbKey = new Map();
        this.byShortKey = new Map();
        this.byAlias = new Map();

        for (const profile of this.profiles) {
            this.byDbKey.set(profile.dbKey, profile);
            this.byShortKey.set(profile.shortKey, profile);
            this.registerAlias(profile.dbKey, profile);
            this.registerAlias(profile.shortKey, profile);
            for (const alias of profile.aliases) {
                this.registerAlias(alias, profile);
            }
        }
    }

    registerAlias(rawAlias, profile) {
        const cleaned = String(rawAlias || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
        if (cleaned) {
            this.byAlias.set(cleaned, profile);
        }
    }

    list() {
        return this.profiles;
    }

    getDbKeys() {
        return Object.freeze(this.profiles.map(profile => profile.dbKey));
    }

    getShortKeys() {
        return Object.freeze(this.profiles.map(profile => profile.shortKey));
    }

    normalizeToDbKey(raw) {
        if (typeof raw !== 'string') return null;
        const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
        return this.byAlias.get(cleaned)?.dbKey || null;
    }

    normalizeToShortKey(raw) {
        const dbKey = this.normalizeToDbKey(raw);
        return dbKey ? (this.byDbKey.get(dbKey)?.shortKey || null) : null;
    }

    get(raw) {
        const dbKey = this.normalizeToDbKey(raw);
        return dbKey ? (this.byDbKey.get(dbKey) || null) : null;
    }

    getOptInFilteredSet() {
        return Object.freeze(
            new Set(this.profiles.filter(profile => profile.optInWhenFiltered).map(profile => profile.dbKey))
        );
    }

    toRecord(valueSelector, { keyBy = 'dbKey' } = {}) {
        return Object.freeze(
            Object.fromEntries(
                this.profiles.map(profile => [profile[keyBy], valueSelector(profile)])
            )
        );
    }

    getEmojiMap({ keyBy = 'dbKey' } = {}) {
        return this.toRecord(profile => profile.emoji, { keyBy });
    }

    getNameMap({ keyBy = 'dbKey' } = {}) {
        return this.toRecord(profile => profile.name, { keyBy });
    }

    getRoleFieldMap({ keyBy = 'dbKey' } = {}) {
        return this.toRecord(profile => profile.roleField, { keyBy });
    }

    getThreadFieldMap({ keyBy = 'dbKey' } = {}) {
        return this.toRecord(profile => profile.threadField, { keyBy });
    }

    getOfficialAccountMap({ keyBy = 'dbKey' } = {}) {
        return this.toRecord(profile => profile.hoyolabUid, { keyBy });
    }

    getPortalUrlMap({ keyBy = 'dbKey', env = process.env } = {}) {
        return this.toRecord(profile => profile.getRedeemPortalUrl(env), { keyBy });
    }

    getChoiceList({ valueKey = 'dbKey', includeAll = false, allLabel = 'All Games' } = {}) {
        const choices = this.profiles.map(profile => ({
            name: profile.name,
            value: profile[valueKey]
        }));
        if (includeAll) {
            choices.push({ name: allLabel, value: 'all' });
        }
        return choices;
    }
}

const defaultGameCatalog = new GameCatalog([
    new GameProfile({
        dbKey: 'genshin',
        shortKey: 'genshin',
        name: 'Genshin Impact',
        emoji: '<:genshin:1368073403231375430>',
        color: '#8B5CF6',
        roleField: 'genshinRole',
        threadField: 'genshin',
        hoyolabGameId: '2',
        hoyolabUid: '1015537',
        expectedLivestreamCodes: 3,
        redeemUrl: 'https://genshin.hoyoverse.com/en/gift',
        portalUrl: 'https://genshin.hoyoverse.com/en/gift',
        hasWebRedeem: true,
        defaultSeriaSlug: 'genshin',
        roleBaseNames: ['genshin', 'genshinimpact'],
        aliases: ['genshin', 'genshinimpact', 'gi'],
        redemptionStrategy: new WebRedemptionStrategy({
            redeemUrl: 'https://genshin.hoyoverse.com/en/gift'
        })
    }),
    new GameProfile({
        dbKey: 'hkrpg',
        shortKey: 'hsr',
        name: 'Honkai: Star Rail',
        emoji: '<:hsr:1368073099756703794>',
        color: '#3B82F6',
        roleField: 'hsrRole',
        threadField: 'hsr',
        hoyolabGameId: '6',
        hoyolabUid: '172534910',
        expectedLivestreamCodes: 3,
        redeemUrl: 'https://hsr.hoyoverse.com/gift',
        portalUrl: 'https://hsr.hoyoverse.com/gift',
        hasWebRedeem: true,
        defaultSeriaSlug: 'hkrpg',
        roleBaseNames: ['hsr', 'honkaistarrail', 'starrail'],
        aliases: ['hsr', 'hkrpg', 'starrail', 'honkaistarrail'],
        redemptionStrategy: new WebRedemptionStrategy({
            redeemUrl: 'https://hsr.hoyoverse.com/gift'
        })
    }),
    new GameProfile({
        dbKey: 'nap',
        shortKey: 'zzz',
        name: 'Zenless Zone Zero',
        emoji: '<:zzz:1368073452174704763>',
        color: '#FF5D1F',
        roleField: 'zzzRole',
        threadField: 'zzz',
        hoyolabGameId: '8',
        hoyolabUid: '219270333',
        expectedLivestreamCodes: 1,
        redeemUrl: 'https://zenless.hoyoverse.com/redemption',
        portalUrl: 'https://zenless.hoyoverse.com/redemption',
        hasWebRedeem: true,
        defaultSeriaSlug: 'nap',
        roleBaseNames: ['zzz', 'zenlesszonezero'],
        aliases: ['zzz', 'nap', 'zenless', 'zenlesszonezero'],
        redemptionStrategy: new WebRedemptionStrategy({
            redeemUrl: 'https://zenless.hoyoverse.com/redemption'
        })
    }),
    new GameProfile({
        dbKey: 'hyg',
        shortKey: 'planet',
        name: 'Petit Planet',
        emoji: '<:pp:1577218067455287440>',
        color: '#34D399',
        roleField: 'planetRole',
        threadField: 'planet',
        hoyolabGameId: '10',
        hoyolabUid: '471710364',
        expectedLivestreamCodes: 1,
        redeemUrl: 'https://planet.hoyoverse.com/en-us/redeem',
        portalUrl: 'https://planet.hoyoverse.com/en-us/redeem',
        hasWebRedeem: true,
        defaultSeriaSlug: null,
        optInWhenFiltered: true,
        roleBaseNames: ['petitplanet', 'planet', 'ptpl', 'pp', 'hyg'],
        aliases: ['planet', 'petitplanet', 'ptpl', 'pp', 'hyg'],
        apiEnvConfig: {
            explicitUrlVar: 'PETIT_PLANET_CODES_API_URL',
            baseUrlVar: 'PETIT_PLANET_CODES_API_BASE',
            gameSlugVar: 'PETIT_PLANET_CODES_API_GAME',
            defaultSlug: 'hyg'
        },
        redemptionStrategy: new WebRedemptionStrategy({
            redeemUrl: 'https://planet.hoyoverse.com/en-us/redeem',
            portalUrl: 'https://planet.hoyoverse.com/en-us/redeem',
            envOverrideKey: 'PETIT_PLANET_REDEEM_URL'
        })
    })
]);

const GAME_CONFIG = Object.freeze(
    Object.fromEntries(defaultGameCatalog.list().map(profile => [profile.dbKey, profile]))
);
const DB_GAME_KEYS = defaultGameCatalog.getDbKeys();
const SHORT_GAME_KEYS = defaultGameCatalog.getShortKeys();
const OPT_IN_FILTERED_GAMES = defaultGameCatalog.getOptInFilteredSet();
const SHORT_TO_DB = defaultGameCatalog.toRecord(profile => profile.dbKey, { keyBy: 'shortKey' });
const DB_TO_SHORT = defaultGameCatalog.toRecord(profile => profile.shortKey, { keyBy: 'dbKey' });

function normalizeToDbGame(raw) {
    return defaultGameCatalog.normalizeToDbKey(raw);
}

function normalizeToShortGame(raw) {
    return defaultGameCatalog.normalizeToShortKey(raw);
}

function getGameConfig(game) {
    return defaultGameCatalog.get(game);
}

function getCodesApiUrl(game, env = process.env) {
    const profile = defaultGameCatalog.get(game);
    return profile ? profile.getCodesApiUrl(env) : null;
}

function getWebRedeemUrl(game, env = process.env) {
    const profile = defaultGameCatalog.get(game);
    return profile ? profile.getWebRedeemUrl(env) : null;
}

function getRedeemPortalUrl(game, env = process.env) {
    const profile = defaultGameCatalog.get(game);
    return profile ? profile.getRedeemPortalUrl(env) : null;
}

function formatCodeRedeemAction(game, code, redeemLabel, inGameRedeemLabel, env = process.env) {
    const profile = defaultGameCatalog.get(game);
    if (!profile) {
        return inGameRedeemLabel || 'In-game: Settings → Account → Redemption Code';
    }
    return profile.formatRedeemAction(code, redeemLabel, inGameRedeemLabel, env);
}

module.exports = {
    DEFAULT_CODES_API_BASE,
    RedemptionStrategy,
    WebRedemptionStrategy,
    InGameRedemptionStrategy,
    GameProfile,
    GameCatalog,
    defaultGameCatalog,
    GAME_CONFIG,
    DB_GAME_KEYS,
    SHORT_GAME_KEYS,
    OPT_IN_FILTERED_GAMES,
    SHORT_TO_DB,
    DB_TO_SHORT,
    normalizeToDbGame,
    normalizeToShortGame,
    getGameConfig,
    getCodesApiUrl,
    getWebRedeemUrl,
    getRedeemPortalUrl,
    formatCodeRedeemAction
};
