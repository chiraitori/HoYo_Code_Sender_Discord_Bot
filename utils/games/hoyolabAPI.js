const axios = require('axios');
const LivestreamTracking = require('../../models/LivestreamTracking');
const { parseIconBonuses } = require('./rewardIconParser');
const { getLegacyCodeDeliveryIds } = require('../livestream/livestreamDeliveryState');
const { isTrackingPastDistributionWindow } = require('../livestream/livestreamWindow');
const {
    EXPECTED_LIVE_CODES,
    getExpectedLivestreamCodeCount
} = require('../livestream/livestreamSummaryState');

/**
 * Hoyolab API Client for Livestream Codes
 * Fetches redemption codes from Hoyolab livestream API
 */

// Game ID mapping for Hoyolab API
const GAME_IDS = {
    'genshin': '2',
    'hkrpg': '6',
    'nap': '8',
    'hyg': '10'
};

// State names for display
const STATE_NAMES = {
    0: 'Disabled',
    1: 'No Schedule',
    2: 'Not yet live',
    3: 'Distributed',
    4: 'Searching',
    5: 'Found'
};

/**
 * Get current state for a game
 * @param {string} game - Game identifier (genshin/hkrpg/nap/hyg)
 * @param {string} version - Game version
 * @returns {Promise<number>} State (0-5)
 */
async function getState(game, version, botId = null) {
    const tracking = await LivestreamTracking.findOne(
        { game, version },
        {
            disabled: 1,
            streamTime: 1,
            found: 1,
            distributed: 1,
            distributedBots: 1,
            codes: 1
        }
    );

    if (!tracking) {
        return 1; // No Schedule
    }

    // CHECK 1: Game disabled?
    if (tracking.disabled) {
        return 0; // Disabled
    }

    // CHECK 2: Has schedule?
    if (tracking.streamTime === 0) {
        return 1; // No Schedule
    }

    // CHECK 3: Stream started?
    const currentTime = Math.floor(Date.now() / 1000);
    if (tracking.streamTime > currentTime) {
        return 2; // Not yet live
    }

    // A newly restored channel must never make an old livestream eligible again.
    if (isTrackingPastDistributionWindow(tracking, currentTime)) {
        return 3; // Closed distribution window
    }

    // CHECK 4: Already distributed?
    const expectedCount = getExpectedLivestreamCodeCount(game);
    const hasCodes = (tracking.codes?.length || 0) >= expectedCount;
    const distributedForBot = botId
        ? tracking.distributedBots?.includes(botId)
        : tracking.distributed;
    if (distributedForBot && hasCodes) {
        return 3; // Distributed
    }

    // CHECK 5: Found all expected codes for this game?
    if (tracking.found && hasCodes) {
        return 5; // Found
    }

    // Default: Searching
    return 4; // Searching
}

/**
 * Fetch livestream codes from Hoyolab API
 * @param {string} game - Game identifier
 * @returns {Promise<Object|null>} API response or null on error
 */
async function fetchLivestreamCodes(game) {
    const gameId = GAME_IDS[game];
    if (!gameId) {
        console.error(`[Hoyolab API] Invalid game: ${game}`);
        return null;
    }

    const url = `https://bbs-api-os.hoyolab.com/community/painter/wapi/circle/channel/guide/material?game_id=${gameId}`;

    try {
        // Headers optimized for Hoyolab API
        const response = await axios.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
                'Referer': 'https://www.hoyolab.com/',
                'Origin': 'https://www.hoyolab.com',
                'x-rpc-client_type': '4'
            },
            timeout: 10000
        });

        return response.data;
    } catch (error) {
        console.error(`[Hoyolab API] Error fetching codes for ${game}:`, error.message);
        return null;
    }
}

/**
 * Parse API response and extract codes
 * Improved parser based on seriaati/hoyo-codes logic
 * Checks ALL modules with exchange_group, not just module_type 7
 * @param {Object} responseData - API response
 * @param {string} game - Game identifier
 * @param {string} version - Game version
 * @returns {Promise<boolean>} True if codes found
 */
async function parseAndSaveCodes(responseData, game, version) {
    if (!responseData || !responseData.data || !responseData.data.modules) {
        console.log(`[Hoyolab API] Invalid response structure for ${game}`);
        return false;
    }

    const modules = responseData.data.modules;
    console.log(`[Hoyolab API] Found ${modules.length} modules for ${game}`);

    // STEP 1: Parse codes from ALL modules with exchange_group (improved logic)
    const codes = [];
    let expectedCount = getExpectedLivestreamCodeCount(game);

    for (const module of modules) {
        // Check if module has exchange_group with bonuses
        if (module.exchange_group && module.exchange_group.bonuses) {
            const bonuses = module.exchange_group.bonuses;

            if (module.exchange_group.bonuses_summary?.code_count) {
                expectedCount = Math.max(
                    expectedCount,
                    module.exchange_group.bonuses_summary.code_count
                );
            }

            console.log(`[Hoyolab API] Module type ${module.module_type || 'unknown'}: ${bonuses.length} bonuses`);

            // Extract codes from this module
            for (const bonus of bonuses) {
                const isActive = !bonus.code_status || bonus.code_status === 'ON';
                if (bonus.exchange_code && isActive) {
                    const code = String(bonus.exchange_code).trim().toUpperCase();
                    if (!code) {
                        continue;
                    }

                    // Avoid duplicates
                    if (!codes.some(c => c.code === code)) {
                        // Parse icon bonuses to get readable reward description
                        const rewardText = parseIconBonuses(bonus.icon_bonuses, game);

                        codes.push({
                            code: code,
                            title: rewardText,
                            expireAt: bonus.offline_at || module.exchange_group?.offline_at || 0,
                            discoveredAt: Math.floor(Date.now() / 1000)
                        });
                    }
                }
            }
        }
    }

    console.log(`[Hoyolab API] Found ${codes.length} codes for ${game} v${version}`);

    if (codes.length === 0) {
        console.log(`[Hoyolab API] No codes available for ${game} - no active livestream`);
        return false;
    }

    const existing = await LivestreamTracking.findOne({ game, version });
    const nowSec = Math.floor(Date.now() / 1000);
    const hasUnexpiredIncomingCodes = codes.some(
        c => !c.expireAt || Number(c.expireAt) === 0 || Number(c.expireAt) > nowSec
    );
    const existingWasEmpty = (existing?.codes?.length || 0) === 0;
    if (existingWasEmpty && isTrackingPastDistributionWindow(existing, nowSec) && !hasUnexpiredIncomingCodes) {
        console.log(`[Hoyolab API] Ignoring stale expired codes for closed empty tracking ${game} v${version}`);
        return false;
    }

    // Keep codes already seen during this program even if the API stops listing them.
    const mergedCodes = new Map();
    for (const codeData of (existing?.codes || [])) {
        const plainCode = typeof codeData.toObject === 'function' ? codeData.toObject() : codeData;
        const normalizedCode = String(plainCode?.code || '').trim().toUpperCase();
        if (!normalizedCode) {
            continue;
        }
        mergedCodes.set(normalizedCode, {
            ...plainCode,
            code: normalizedCode
        });
    }
    for (const codeData of codes) {
        const previous = mergedCodes.get(codeData.code);
        mergedCodes.set(codeData.code, {
            ...previous,
            ...codeData,
            title: codeData.title || previous?.title || '',
            expireAt: codeData.expireAt || previous?.expireAt || 0,
            discoveredAt: previous?.discoveredAt || codeData.discoveredAt
        });
    }
    const mergedCodeList = [...mergedCodes.values()];
    const allCodesFound = mergedCodeList.length >= expectedCount;
    if (!allCodesFound) {
        console.log(
            `[Hoyolab API] Waiting for livestream set: ${mergedCodeList.length}/${expectedCount} `
            + `codes for ${game} v${version}`
        );
    }

    const existingCodes = (existing?.codes || [])
        .map(codeData => String(codeData.code || '').trim().toUpperCase())
        .filter(Boolean)
        .sort();
    const incomingCodes = mergedCodeList.map(codeData => codeData.code).sort();
    const existingCodeSet = new Set(existingCodes);
    const newlyDiscoveredCodes = incomingCodes.filter(code => !existingCodeSet.has(code));

    const existingCodeDeliveryIds = existing?.distributedCodeTargets || [];
    const existingCodeDeliveryIdSet = new Set(existingCodeDeliveryIds);
    const migratedCodeDeliveryIds = getLegacyCodeDeliveryIds(
        existing?.distributedTargets,
        existing?.codes
    ).filter(deliveryId => !existingCodeDeliveryIdSet.has(deliveryId));

    // STEP 2: Save active codes and mark found only once the expected livestream
    // code count for the game is reached (3 for Genshin/HSR, 1 for ZZZ).
    const update = {
        $set: {
            codes: mergedCodeList,
            lastChecked: new Date(),
            found: allCodesFound
        }
    };
    if (
        hasUnexpiredIncomingCodes
        && existingWasEmpty
        && (existing?.streamTimeEstimated || isTrackingPastDistributionWindow(existing, nowSec))
    ) {
        update.$set.streamTime = nowSec;
        update.$set.streamTimeEstimated = true;
    }
    if (allCodesFound && (newlyDiscoveredCodes.length > 0 || !existing?.found)) {
        update.$set.distributed = false;
        update.$set.distributedBots = [];
    }
    if (migratedCodeDeliveryIds.length > 0) {
        update.$addToSet = {
            distributedCodeTargets: { $each: migratedCodeDeliveryIds }
        };
    }

    await LivestreamTracking.findOneAndUpdate(
        { game, version },
        update,
        { upsert: true, new: true, projection: { _id: 1 } }
    );

    return allCodesFound;
}

/**
 * Get state name from state number
 * @param {number} state - State number (0-5)
 * @returns {string} State name
 */
function getStateName(state) {
    return STATE_NAMES[state] || 'Unknown';
}

module.exports = {
    getState,
    fetchLivestreamCodes,
    parseAndSaveCodes,
    getStateName,
    STATE_NAMES,
    EXPECTED_LIVE_CODES,
    getExpectedLivestreamCodeCount
};
