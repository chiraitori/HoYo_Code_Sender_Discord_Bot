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

    async claim(game, version, claimKey, codeDeliveryIds, TrackingModel = this.TrackingModel, now = new Date()) {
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
            { new: true }
        );

        return Boolean(claimed);
    }

    async release(game, version, claimKey, TrackingModel = this.TrackingModel) {
        await TrackingModel.updateOne(
            { game, version },
            { $pull: { distributedCodeClaims: { claimKey } } }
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
}

module.exports = {
    LivestreamClaimStore,
    LIVESTREAM_CLAIM_TTL_MS
};
