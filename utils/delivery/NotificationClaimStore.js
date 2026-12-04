'use strict';

/**
 * Atomic per-target claim/release persistence against MongoDB Code documents.
 */
class NotificationClaimStore {
    constructor({ CodeModel }) {
        this.CodeModel = CodeModel;
    }

    async claimSingleCode(game, normalizedCode, targetId, guardedTargetIds) {
        const filter = {
            game,
            code: normalizedCode,
            notifiedTargets: { $nin: guardedTargetIds }
        };
        const update = { $addToSet: { notifiedTargets: targetId } };

        if (typeof this.CodeModel.updateOne === 'function') {
            const result = await this.CodeModel.updateOne(filter, update);
            return Boolean(result && (result.modifiedCount > 0 || result.matchedCount > 0));
        }

        const claimed = await this.CodeModel.findOneAndUpdate(
            filter,
            update,
            { new: true, projection: { _id: 1 } }
        );
        return Boolean(claimed);
    }

    async claim(game, codes, targetId, legacyTargetId = null) {
        const claimedCodes = [];
        const guardedTargetIds = legacyTargetId ? [targetId, legacyTargetId] : [targetId];

        for (const codeData of codes) {
            const normalizedCode = String(codeData.code || '').trim().toUpperCase();
            if (!normalizedCode) continue;

            const claimed = await this.claimSingleCode(game, normalizedCode, targetId, guardedTargetIds);
            if (claimed) {
                claimedCodes.push(codeData);
            }
        }

        return claimedCodes;
    }

    async claimBatch(game, codes, targets) {
        const uniqueTargets = [];
        const seenTargetIds = new Set();
        for (const target of targets || []) {
            if (!target?.id || seenTargetIds.has(target.id)) continue;
            seenTargetIds.add(target.id);
            uniqueTargets.push(target);
        }

        const claimedByTarget = new Map(uniqueTargets.map(target => [target.id, []]));
        if (uniqueTargets.length === 0 || !Array.isArray(codes) || codes.length === 0) {
            return claimedByTarget;
        }

        const allTargetIds = uniqueTargets.map(target => target.id);
        const allGuardedIds = [...new Set(
            uniqueTargets.flatMap(target => (target.legacyId ? [target.id, target.legacyId] : [target.id]))
        )];
        const canBatchUpdate = uniqueTargets.length > 1 && typeof this.CodeModel.updateOne === 'function';

        for (const codeData of codes) {
            const normalizedCode = String(codeData.code || '').trim().toUpperCase();
            if (!normalizedCode) continue;

            if (canBatchUpdate) {
                const result = await this.CodeModel.updateOne(
                    {
                        game,
                        code: normalizedCode,
                        notifiedTargets: { $nin: allGuardedIds }
                    },
                    { $addToSet: { notifiedTargets: { $each: allTargetIds } } }
                );
                if (result && (result.modifiedCount > 0 || result.matchedCount > 0)) {
                    for (const targetId of allTargetIds) {
                        claimedByTarget.get(targetId).push(codeData);
                    }
                    continue;
                }
            }

            // Fallback to atomic per-target claims when any target overlapped or only 1 target is queued.
            for (const target of uniqueTargets) {
                const guardedIds = target.legacyId ? [target.id, target.legacyId] : [target.id];
                const claimed = await this.claimSingleCode(game, normalizedCode, target.id, guardedIds);
                if (claimed) {
                    claimedByTarget.get(target.id).push(codeData);
                }
            }
        }

        return claimedByTarget;
    }

    async release(game, codes, targetId) {
        if (!codes.length) return;
        await this.CodeModel.updateMany(
            {
                game,
                code: { $in: codes.map(code => String(code.code || '').trim().toUpperCase()) }
            },
            { $pull: { notifiedTargets: targetId } }
        );
    }

    async releaseBatch(game, codes, targetIds) {
        const uniqueTargetIds = [...new Set((targetIds || []).filter(Boolean))];
        if (!codes.length || uniqueTargetIds.length === 0) return;

        await this.CodeModel.updateMany(
            {
                game,
                code: { $in: codes.map(code => String(code.code || '').trim().toUpperCase()) }
            },
            { $pull: { notifiedTargets: { $in: uniqueTargetIds } } }
        );
    }
}

module.exports = {
    NotificationClaimStore
};
