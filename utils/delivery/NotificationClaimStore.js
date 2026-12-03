'use strict';

/**
 * Atomic per-target claim/release persistence against MongoDB Code documents.
 */
class NotificationClaimStore {
    constructor({ CodeModel }) {
        this.CodeModel = CodeModel;
    }

    async claim(game, codes, targetId, legacyTargetId = null) {
        const claimedCodes = [];
        const guardedTargetIds = legacyTargetId ? [targetId, legacyTargetId] : [targetId];

        for (const codeData of codes) {
            const normalizedCode = String(codeData.code || '').trim().toUpperCase();
            const claimed = await this.CodeModel.findOneAndUpdate(
                {
                    game,
                    code: normalizedCode,
                    notifiedTargets: { $nin: guardedTargetIds }
                },
                { $addToSet: { notifiedTargets: targetId } },
                { new: true }
            );
            if (claimed) {
                claimedCodes.push(codeData);
            }
        }

        return claimedCodes;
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
}

module.exports = {
    NotificationClaimStore
};
