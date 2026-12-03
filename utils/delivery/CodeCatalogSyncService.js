'use strict';

const axios = require('axios');
const { defaultGameCatalog } = require('../games/games');
const { enrichCodesWithHoyolabRewards } = require('../games/codeRewardEnricher');
const { getHoyolabExchangeCodes, mergeExchangeCodes } = require('../games/hoyolabExchangeCodes');

const CURRENT_DELIVERY_VERSION = 2;

function normalizeCodeKey(game, code) {
    return `${game}:${String(code || '').trim().toUpperCase()}`;
}

/**
 * Synchronizes active, new, expired, and reactivated redemption codes against external feeds and MongoDB.
 */
class CodeCatalogSyncService {
    constructor({
        CodeModel,
        httpClient = axios,
        gameCatalog = defaultGameCatalog,
        fetchHoyolabCodes = getHoyolabExchangeCodes,
        mergeCodes = mergeExchangeCodes,
        enrichRewards = enrichCodesWithHoyolabRewards,
        now = () => new Date()
    }) {
        this.CodeModel = CodeModel;
        this.httpClient = httpClient;
        this.gameCatalog = gameCatalog;
        this.fetchHoyolabCodes = fetchHoyolabCodes;
        this.mergeCodes = mergeCodes;
        this.enrichRewards = enrichRewards;
        this.now = now;
    }

    getCodesToNotify(gameCodes, existingCodesMap) {
        const selectedKeys = new Set();

        return gameCodes
            .filter(codeData => codeData.status === 'OK')
            .filter(codeData => {
                const key = normalizeCodeKey(codeData.game, codeData.code);
                if (existingCodesMap.has(key) || selectedKeys.has(key)) {
                    return false;
                }
                selectedKeys.add(key);
                return true;
            });
    }

    async insertCodeIfMissing(codeData, botId, CodeModel = this.CodeModel) {
        try {
            await CodeModel.create({
                ...codeData,
                code: String(codeData.code || '').trim().toUpperCase(),
                timestamp: this.now(),
                notifiedBots: [],
                notifiedTargets: [],
                deliveryVersion: CURRENT_DELIVERY_VERSION,
                deliveryBots: [botId]
            });
            return true;
        } catch (error) {
            if (error?.code === 11000) {
                return false;
            }
            throw error;
        }
    }

    async fetchAllGameFeeds(games) {
        const requests = games.map(game => {
            const profile = this.gameCatalog.get(game);
            const apiUrl = profile ? profile.getCodesApiUrl() : null;
            if (!apiUrl) {
                return Promise.resolve({ data: { codes: [] }, skippedPrimary: true });
            }
            return this.httpClient.get(apiUrl, {
                timeout: 15_000,
                headers: { 'User-Agent': 'HoYo-Code-Sender-Bot/1.0' }
            }).catch(error => {
                console.error(`Error fetching codes for ${game}:`, error.message);
                return { data: { codes: [] }, error: true };
            });
        });

        const [allExistingCodes, gameResponses] = await Promise.all([
            this.CodeModel.find({}, { game: 1, code: 1, isExpired: 1 }).lean(),
            Promise.all(requests)
        ]);

        await Promise.all(gameResponses.map(async (response, index) => {
            const game = games[index];
            const primaryCodesAreValid = Array.isArray(response.data?.codes);
            const primaryCodes = primaryCodesAreValid ? response.data.codes : [];
            response.expirationSafe = !response.error && !response.skippedPrimary && primaryCodesAreValid;
            const hoyolabCodes = await this.fetchHoyolabCodes(game);
            response.data = response.data || {};
            response.data.codes = this.mergeCodes(game, primaryCodes, hoyolabCodes);
            response.data.codes = await this.enrichRewards(game, response.data?.codes || []);
        }));

        return { allExistingCodes, gameResponses };
    }

    async sync(botId) {
        const games = [...this.gameCatalog.getDbKeys()];
        const { allExistingCodes, gameResponses } = await this.fetchAllGameFeeds(games);
        const existingCodesMap = new Map(
            allExistingCodes.map(code => [normalizeCodeKey(code.game, code.code), code])
        );

        const newCodesForGames = {};
        const codesToSave = [];
        const activeCodesFromAPI = new Set();
        const failedGames = new Set();

        gameResponses.forEach((response, index) => {
            const game = games[index];

            if (!response.expirationSafe) {
                failedGames.add(game);
                if (!response.skippedPrimary) {
                    console.log(`Skipping expiration check for ${game} because the primary API was unavailable or invalid`);
                }
            }

            const gameCodes = response.data?.codes || [];
            gameCodes.forEach(codeData => {
                if (codeData.status === 'OK') {
                    activeCodesFromAPI.add(normalizeCodeKey(codeData.game, codeData.code));
                }
            });

            if (gameCodes.length > 0) {
                const activeCodes = gameCodes.filter(codeData => codeData.status === 'OK');
                const newCodes = this.getCodesToNotify(gameCodes, existingCodesMap);
                if (newCodes.length > 0) {
                    newCodesForGames[game] = newCodes;
                }

                activeCodes
                    .filter(codeData => !existingCodesMap.has(normalizeCodeKey(codeData.game, codeData.code)))
                    .forEach(codeData => {
                        codesToSave.push({
                            game: codeData.game,
                            code: String(codeData.code || '').trim().toUpperCase(),
                            isExpired: false
                        });
                    });
            }
        });

        const expiredCodes = allExistingCodes.filter(code =>
            !code.isExpired
            && !failedGames.has(code.game)
            && !activeCodesFromAPI.has(normalizeCodeKey(code.game, code.code))
        );
        const reactivatedCodes = allExistingCodes.filter(code =>
            code.isExpired
            && !failedGames.has(code.game)
            && activeCodesFromAPI.has(normalizeCodeKey(code.game, code.code))
        );

        let insertedCodes = [];
        if (codesToSave.length > 0) {
            const insertResults = await Promise.all(
                codesToSave.map(codeData => this.insertCodeIfMissing(codeData, botId))
            );
            insertedCodes = codesToSave.filter((_codeData, index) => insertResults[index]);
        }

        const insertedCodeKeys = new Set(
            insertedCodes.map(code => normalizeCodeKey(code.game, code.code))
        );
        for (const game of Object.keys(newCodesForGames)) {
            newCodesForGames[game] = newCodesForGames[game].filter(
                code => insertedCodeKeys.has(normalizeCodeKey(code.game, code.code))
            );
            if (newCodesForGames[game].length === 0) {
                delete newCodesForGames[game];
            }
        }

        const operations = [];
        if (expiredCodes.length > 0) {
            operations.push(
                this.CodeModel.updateMany(
                    { _id: { $in: expiredCodes.map(code => code._id) } },
                    { $set: { isExpired: true } }
                )
            );
            console.log(
                `Marking ${expiredCodes.length} codes as expired:`,
                expiredCodes.map(c => `${c.game}:${c.code}`)
            );
        } else {
            console.log('No codes to mark as expired');
        }

        if (reactivatedCodes.length > 0) {
            operations.push(
                this.CodeModel.updateMany(
                    { _id: { $in: reactivatedCodes.map(code => code._id) } },
                    { $set: { isExpired: false } }
                )
            );
            console.log(
                `Reactivating ${reactivatedCodes.length} codes (marking as active):`,
                reactivatedCodes.map(c => `${c.game}:${c.code}`)
            );
        } else {
            console.log('No codes to reactivate');
        }

        if (failedGames.size > 0) {
            console.log(`API request failed for games: ${Array.from(failedGames).join(', ')}`);
            console.log('Skipped expiration check for failed games to prevent false positives');
        }

        if (operations.length > 0) {
            await Promise.all(operations);
        }

        return {
            insertedCodes,
            expiredCodes,
            reactivatedCodes,
            newCodesForGames,
            existingCodesMap,
            existingCount: allExistingCodes.length
        };
    }
}

module.exports = {
    CodeCatalogSyncService,
    normalizeCodeKey,
    CURRENT_DELIVERY_VERSION
};
