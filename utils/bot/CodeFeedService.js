'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { defaultGameCatalog } = require('../games/games');
const { getHoyolabExchangeCodes, mergeExchangeCodes } = require('../games/hoyolabExchangeCodes');

const DEFAULT_CACHE_DURATION_MS = 2 * 60 * 1000;

/**
 * Fetches, caches, and merges official HoYoverse game codes and livestream state.
 */
class CodeFeedService {
    constructor({
        gameCatalog = defaultGameCatalog,
        httpClient = axios,
        fetchHoyolabCodes = getHoyolabExchangeCodes,
        mergeCodes = mergeExchangeCodes,
        LivestreamTrackingModel = null,
        cacheDurationMs = DEFAULT_CACHE_DURATION_MS,
        now = () => Date.now()
    } = {}) {
        this.gameCatalog = gameCatalog;
        this.httpClient = httpClient;
        this.fetchHoyolabCodes = fetchHoyolabCodes;
        this.mergeCodes = mergeCodes;
        this.LivestreamTrackingModel = LivestreamTrackingModel;
        this.cacheDurationMs = cacheDurationMs;
        this.now = now;
        this.cache = new Map();
        this.cleanupInterval = null;
    }

    startCleanup(intervalMs = 60 * 60 * 1000) {
        if (this.cleanupInterval) return;
        this.cleanupInterval = setInterval(() => this.pruneCache(), intervalMs);
        this.cleanupInterval.unref?.();
    }

    stopCleanup() {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
            this.cleanupInterval = null;
        }
    }

    pruneCache() {
        const currentTime = this.now();
        for (const [key, value] of this.cache.entries()) {
            if (currentTime - value.timestamp > this.cacheDurationMs * 2) {
                this.cache.delete(key);
            }
        }
    }

    async getGameCodes(rawGame, apiUrl = null) {
        const profile = this.gameCatalog.get(rawGame);
        const game = profile ? profile.dbKey : rawGame;
        const cacheKey = `codes_${game}`;
        const cached = this.cache.get(cacheKey);

        if (cached && this.now() - cached.timestamp < this.cacheDurationMs) {
            return cached.data;
        }

        const resolvedApiUrl = apiUrl || (profile ? profile.getCodesApiUrl() : null);

        try {
            const startTime = this.now();
            let data = { codes: [] };

            if (resolvedApiUrl) {
                const response = await this.httpClient.get(resolvedApiUrl, {
                    timeout: 10_000,
                    headers: { 'User-Agent': 'HoYo-Code-Sender-Bot/1.0' }
                });
                data = (response.data && typeof response.data === 'object') ? response.data : { codes: [] };
            }

            const responseTime = this.now() - startTime;
            if (responseTime > 5000) {
                console.warn(`⚠️  Slow API response for ${game}: ${responseTime}ms`);
            }

            const hoyolabCodes = await this.fetchHoyolabCodes(game);
            data.codes = this.mergeCodes(game, Array.isArray(data.codes) ? data.codes : [], hoyolabCodes);
            this.cache.set(cacheKey, {
                data,
                timestamp: this.now(),
                responseTime
            });

            return data;
        } catch (error) {
            if (cached) {
                console.warn(`API error for ${game}, using cached data:`, error.message);
                console.log(
                    `Using stale cached data for ${game} (age: ${Math.round((this.now() - cached.timestamp) / 1000)}s)`
                );
                return cached.data;
            }

            const hoyolabCodes = await this.fetchHoyolabCodes(game).catch(() => []);
            if (hoyolabCodes.length > 0) {
                const fallbackData = { codes: this.mergeCodes(game, [], hoyolabCodes) };
                this.cache.set(cacheKey, { data: fallbackData, timestamp: this.now(), responseTime: 0 });
                return fallbackData;
            }

            throw error;
        }
    }

    async getUnifiedCodesPayload() {
        const profiles = this.gameCatalog.list();
        const settled = await Promise.allSettled(
            profiles.map(profile => this.getGameCodes(profile.dbKey))
        );

        const games = {};
        profiles.forEach((profile, index) => {
            const result = settled[index];
            games[profile.shortKey] = result.status === 'fulfilled'
                ? result.value
                : { codes: [], error: true };
        });

        const payload = {
            games,
            fetchedAt: new Date(this.now()).toISOString()
        };
        const etag = `W/"${crypto.createHash('sha1').update(JSON.stringify(payload.games)).digest('hex')}"`;
        return { payload, etag };
    }

    getTrackingModel() {
        return this.LivestreamTrackingModel || require('../../models/LivestreamTracking');
    }

    async getLivestreamsStatus() {
        const cached = this.cache.get('livestreams_status');
        if (cached && this.now() - cached.timestamp < this.cacheDurationMs) {
            return cached.data;
        }

        const TrackingModel = this.getTrackingModel();
        const profiles = this.gameCatalog.list();
        const latestDocs = await Promise.all(
            profiles.map(async profile => {
                const doc = await TrackingModel.findOne({ game: profile.dbKey })
                    .sort({ streamTime: -1, _id: -1 })
                    .select('game version streamTime disabled found distributed source codes')
                    .maxTimeMS(3000)
                    .lean();

                if (!doc) {
                    return {
                        game: profile.shortKey,
                        version: null,
                        streamTime: 0,
                        disabled: false,
                        found: false,
                        distributed: false,
                        source: null,
                        codeCount: 0
                    };
                }

                return {
                    game: profile.shortKey,
                    version: doc.version || null,
                    streamTime: Number(doc.streamTime || 0),
                    disabled: Boolean(doc.disabled),
                    found: Boolean(doc.found),
                    distributed: Boolean(doc.distributed),
                    source: doc.source || null,
                    codeCount: Array.isArray(doc.codes) ? doc.codes.length : 0
                };
            })
        );

        const payload = {
            livestreams: latestDocs,
            fetchedAt: new Date(this.now()).toISOString()
        };
        this.cache.set('livestreams_status', { data: payload, timestamp: this.now() });
        return payload;
    }
}

module.exports = {
    CodeFeedService,
    DEFAULT_CACHE_DURATION_MS
};
