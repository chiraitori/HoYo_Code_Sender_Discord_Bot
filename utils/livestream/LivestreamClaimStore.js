'use strict';

const LIVESTREAM_CLAIM_TTL_MS = 5 * 60 * 1000;

/**
 * Atomic per-target claim/release/completion store for livestream code batches.
 */
class LivestreamClaimStore {
    constructor({ TrackingModel, ttlMs = LIVESTREAM_CLAIM_TTL_MS } = {}) {
        this.TrackingModel = TrackingModel;
        this.ttlMs = ttlMs;
    }

    async purgeExpiredClaims(game, version, TrackingModel = this.TrackingModel, now = new Date()) {
        const expiredBefore = new Date(now.getTime() - this.ttlMs);
        await TrackingModel.updateOne(
            { game, version },
            {
                $pull: {
                    distributedCodeClaims: {
                        claimedAt: { $lte: expiredBefore }
                    }
                }
            }
        );
    }

    async claim(
        game,
        version,
        claimKey,
        codeDeliveryIds,
        TrackingModel = this.TrackingModel,
        now = new Date(),
        { skipExpiredPurge = false } = {}
    ) {
        if (!skipExpiredPurge) {
            const expiredBefore = new Date(now.getTime() - this.ttlMs);
            await TrackingModel.updateOne(
                { game, version },
                {
                    $pull: {
                        distributedCodeClaims: {
                            claimKey,
                            claimedAt: { $lte: expiredBefore }
                        }
                    }
                }
            );
        }

        const claimed = await TrackingModel.findOneAndUpdate(
            {
                game,
                version,
                distributedCodeTargets: { $nin: codeDeliveryIds },
                'distributedCodeClaims.claimKey': { $ne: claimKey }
            },
            {
                $push: {
                    distributedCodeClaims: {
                        claimKey,
                        claimedAt: now
                    }
                }
            },
            { new: true, projection: { _id: 1 } }
        );

        return Boolean(claimed);
    }

    async claimBatch(
        game,
        version,
        entries,
        TrackingModel = this.TrackingModel,
        now = new Date(),
        { skipExpiredPurge = false } = {}
    ) {
        const uniqueEntries = [];
        const seenClaimKeys = new Set();
        for (const entry of entries || []) {
            if (!entry?.claimKey || seenClaimKeys.has(entry.claimKey)) continue;
            seenClaimKeys.add(entry.claimKey);
            uniqueEntries.push(entry);
        }

        const claimedKeys = new Set();
        if (uniqueEntries.length === 0) {
            return claimedKeys;
        }

        if (!skipExpiredPurge) {
            await this.purgeExpiredClaims(game, version, TrackingModel, now);
        }

        if (uniqueEntries.length > 1) {
            const allCodeDeliveryIds = [...new Set(uniqueEntries.flatMap(entry => entry.codeDeliveryIds || []))];
            const allClaimKeys = uniqueEntries.map(entry => entry.claimKey);
            const claimDocs = allClaimKeys.map(claimKey => ({ claimKey, claimedAt: now }));

            const claimed = await TrackingModel.findOneAndUpdate(
                {
                    game,
                    version,
                    distributedCodeTargets: { $nin: allCodeDeliveryIds },
                    'distributedCodeClaims.claimKey': { $nin: allClaimKeys }
                },
                {
                    $push: {
                        distributedCodeClaims: { $each: claimDocs }
                    }
                },
                { new: true, projection: { _id: 1 } }
            );

            if (claimed) {
                for (const claimKey of allClaimKeys) {
                    claimedKeys.add(claimKey);
                }
                return claimedKeys;
            }
        }

        for (const entry of uniqueEntries) {
            const claimed = await this.claim(
                game,
                version,
                entry.claimKey,
                entry.codeDeliveryIds,
                TrackingModel,
                now,
                { skipExpiredPurge: true }
            );
            if (claimed) {
                claimedKeys.add(entry.claimKey);
            }
        }

        return claimedKeys;
    }

    async release(game, version, claimKey, TrackingModel = this.TrackingModel) {
        await TrackingModel.updateOne(
            { game, version },
            { $pull: { distributedCodeClaims: { claimKey } } }
        );
    }

    async releaseBatch(game, version, claimKeys, TrackingModel = this.TrackingModel) {
        const uniqueClaimKeys = [...new Set((claimKeys || []).filter(Boolean))];
        if (uniqueClaimKeys.length === 0) return;

        await TrackingModel.updateOne(
            { game, version },
            { $pull: { distributedCodeClaims: { claimKey: { $in: uniqueClaimKeys } } } }
        );
    }

    async complete(game, version, claimKey, codeDeliveryIds, TrackingModel = this.TrackingModel) {
        await TrackingModel.updateOne(
            { game, version },
            {
                $addToSet: { distributedCodeTargets: { $each: codeDeliveryIds } },
                $pull: { distributedCodeClaims: { claimKey } }
            }
        );
    }

    async completeBatch(game, version, completions, TrackingModel = this.TrackingModel) {
        if (!Array.isArray(completions) || completions.length === 0) return;

        const setFields = {};
        const allCodeDeliveryIds = new Set();
        const allClaimKeys = new Set();

        for (const item of completions) {
            if (item.claimKey) {
                allClaimKeys.add(item.claimKey);
            }
            for (const codeDeliveryId of item.codeDeliveryIds || []) {
                allCodeDeliveryIds.add(codeDeliveryId);
            }
            if (item.targetId && item.codeMessage) {
                setFields[`codeMessages.${item.targetId}`] = item.codeMessage;
            }
        }

        const update = {};
        if (Object.keys(setFields).length > 0) {
            update.$set = setFields;
        }
        if (allCodeDeliveryIds.size > 0) {
            update.$addToSet = { distributedCodeTargets: { $each: [...allCodeDeliveryIds] } };
        }
        if (allClaimKeys.size > 0) {
            update.$pull = { distributedCodeClaims: { claimKey: { $in: [...allClaimKeys] } } };
        }

        if (Object.keys(update).length > 0) {
            await TrackingModel.updateOne({ game, version }, update);
        }
    }
}

module.exports = {
    LivestreamClaimStore,
    LIVESTREAM_CLAIM_TTL_MS
};
