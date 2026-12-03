'use strict';

const { EmbedBuilder } = require('discord.js');
const { defaultGameCatalog } = require('../games/games');
const { GAME_EMOJIS } = require('../games/gameEmojis');
const defaultLanguageManager = require('../games/language');

const DISCORD_EMBED_DESCRIPTION_LIMIT = 4096;

/**
 * Builds localized Discord embeds for standard redemption code alerts.
 */
class CodeEmbedBuilder {
    constructor({ gameCatalog = defaultGameCatalog, languageManager = defaultLanguageManager } = {}) {
        this.gameCatalog = gameCatalog;
        this.languageManager = languageManager;
        this.embedBuildCounter = 0;
    }

    async buildForGameAndLang(game, lang, codes) {
        const fakeGuildId = `__embed_build_${game}_${lang}_${++this.embedBuildCounter}`;
        this.languageManager.languageCache.set(fakeGuildId, {
            language: lang,
            timestamp: Date.now()
        });

        try {
            const profile = this.gameCatalog.get(game);
            const gameName = profile ? profile.name : game;
            const emoji = GAME_EMOJIS[game] || profile?.emoji || '🎮';

            const [baseTitle, redeemText, inGameRedeemText, noRewardText, supportMsg] = await Promise.all([
                this.languageManager.getString('commands.listcodes.newCodes', fakeGuildId, { game: gameName }),
                this.languageManager.getString('commands.listcodes.redeemButton', fakeGuildId),
                this.languageManager.getString('commands.listcodes.redeemInGame', fakeGuildId),
                this.languageManager.getString('commands.listcodes.noReward', fakeGuildId),
                this.languageManager.getSupportFooter(fakeGuildId)
            ]);

            const descriptions = await Promise.all(codes.map(async code => {
                const rewardString = code.rewards
                    ? await this.languageManager.getRewardString(code.rewards, fakeGuildId)
                    : noRewardText;
                const redeemAction = profile
                    ? profile.formatRedeemAction(code.code, redeemText, inGameRedeemText)
                    : inGameRedeemText;
                return `**${code.code}**\n${redeemAction}\n└ ${rewardString}`;
            }));

            let finalDescription = descriptions.join('\n\n');
            if (finalDescription.length > DISCORD_EMBED_DESCRIPTION_LIMIT) {
                finalDescription = `${finalDescription.slice(0, DISCORD_EMBED_DESCRIPTION_LIMIT - 3)}...`;
            }

            const embed = new EmbedBuilder()
                .setColor('#00ff00')
                .setTitle(`${emoji} ${baseTitle}`.trim())
                .setDescription(finalDescription)
                .setFooter({ text: supportMsg })
                .setTimestamp();

            return { embed, supportMsg };
        } finally {
            this.languageManager.languageCache.delete(fakeGuildId);
        }
    }
}

module.exports = {
    CodeEmbedBuilder
};
