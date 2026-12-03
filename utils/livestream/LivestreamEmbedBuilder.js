'use strict';

const axios = require('axios');
const { EmbedBuilder } = require('discord.js');
const { defaultGameCatalog } = require('../games/games');
const { formatGameTitle } = require('../games/gameEmojis');
const defaultLanguageManager = require('../games/language');

/**
 * Fetches HoYoLAB event banners and builds localized Special Program livestream embeds.
 */
class LivestreamEmbedBuilder {
    constructor({
        TrackingModel,
        gameCatalog = defaultGameCatalog,
        languageManager = defaultLanguageManager,
        httpClient = axios
    }) {
        this.TrackingModel = TrackingModel;
        this.gameCatalog = gameCatalog;
        this.languageManager = languageManager;
        this.httpClient = httpClient;
    }

    async fetchEventsBanner(accountId, game) {
        if (!accountId) return null;

        try {
            const url = `https://bbs-api-os.hoyolab.com/community/post/wapi/userPost?uid=${accountId}`;
            const response = await this.httpClient.get(url, {
                timeout: 10_000,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                    'x-rpc-client_type': '4'
                }
            });

            const posts = response.data?.data?.list || [];
            for (const postData of posts.slice(0, 10)) {
                const post = postData.post;
                const title = (post?.subject || '').toLowerCase();

                if (title.includes('event') && (title.includes('overview') || title.includes('review'))) {
                    const detailUrl = `https://bbs-api-os.hoyolab.com/community/post/wapi/getPostFull?post_id=${post.post_id}`;
                    const detailResponse = await this.httpClient.get(detailUrl, {
                        timeout: 10_000,
                        headers: {
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                            'x-rpc-client_type': '4'
                        }
                    });

                    const postWrapper = detailResponse.data?.data?.post;
                    if (postWrapper && (postWrapper.cover_list?.[0] || postWrapper.image_list?.[0])) {
                        const bannerUrl = postWrapper.cover_list?.[0]?.url || postWrapper.image_list?.[0]?.url;
                        console.log(`[Distribution] 🎨 Found Events Overview banner for ${game}`);
                        return bannerUrl;
                    }
                }
            }

            return null;
        } catch (error) {
            console.error('[Distribution] Error fetching Events banner:', error.message);
            return null;
        }
    }

    async buildCodesEmbed(game, tracking, guildId = null, options = {}) {
        const profile = this.gameCatalog.get(game);
        let finalBanner = tracking.bannerUrl;

        const bannerFetcher = options.fetchEventsBanner
            || ((accountId, gameKey) => this.fetchEventsBanner(accountId, gameKey));
        const officialAccountId = profile?.hoyolabUid || null;
        const eventsBanner = await bannerFetcher(officialAccountId, game);
        if (eventsBanner) {
            finalBanner = eventsBanner;
            await this.TrackingModel.findOneAndUpdate(
                { game, version: tracking.version },
                { $set: { bannerUrl: eventsBanner } }
            );
        }

        const gameName = await this.languageManager.getString(`games.${game}`, guildId);
        const [
            title,
            description,
            expiresLabel,
            unknownExpiry,
            redeemHere,
            redeemText,
            redeemInGameText,
            supportFooter
        ] = await Promise.all([
            this.languageManager.getString('livestream.codes.title', guildId, { game: gameName }),
            this.languageManager.getString('livestream.codes.description', guildId, {
                version: tracking.version || 'N/A',
                count: tracking.codes.length
            }),
            this.languageManager.getString('livestream.codes.expires', guildId),
            this.languageManager.getString('livestream.codes.unknownExpiry', guildId),
            this.languageManager.getString('livestream.codes.redeemHere', guildId),
            this.languageManager.getString('livestream.codes.redeem', guildId),
            this.languageManager.getString('livestream.codes.redeemInGame', guildId),
            this.languageManager.getSupportFooter(guildId)
        ]);

        const embed = new EmbedBuilder()
            .setColor('#FFD700')
            .setTitle(formatGameTitle(game, title))
            .setDescription(description)
            .setTimestamp();

        if (tracking.codes && tracking.codes.length > 0) {
            for (let i = 0; i < tracking.codes.length; i++) {
                const codeData = tracking.codes[i];
                const expireText = (codeData.expireAt && codeData.expireAt > 0)
                    ? `<t:${codeData.expireAt}:R>`
                    : unknownExpiry;
                const rewardText = codeData.title
                    ? `\n${await this.languageManager.getRewardString(codeData.title, guildId)}`
                    : '';
                const codeFieldName = await this.languageManager.getString(
                    'livestream.codes.code',
                    guildId,
                    { number: i + 1 }
                );
                const redeemAction = profile
                    ? profile.formatRedeemAction(codeData.code, redeemText, redeemInGameText)
                    : redeemInGameText;

                embed.addFields({
                    name: codeFieldName,
                    value: `\`${codeData.code}\`\n${redeemAction}${rewardText}\n**${expiresLabel}:** ${expireText}`,
                    inline: false
                });
            }
        }

        const webRedeemUrl = profile ? profile.getWebRedeemUrl() : null;
        const portalUrl = profile ? profile.getRedeemPortalUrl() : '';
        embed.addFields({
            name: redeemHere,
            value: webRedeemUrl
                ? `[${redeemText}](${webRedeemUrl})`
                : `${redeemInGameText}\n[${gameName}](${portalUrl})`,
            inline: false
        });

        const youtubeStreams = tracking.youtubeStreams?.length
            ? tracking.youtubeStreams
            : tracking.youtubeUrl
                ? [{ locale: 'en', url: tracking.youtubeUrl, status: tracking.youtubeStatus }]
                : [];
        const streamLinks = [
            { locale: 'en', label: '🇬🇧 English' },
            { locale: 'ja', label: '🇯🇵 日本語' }
        ].map(({ locale, label }) => {
            const stream = youtubeStreams.find(item => item.locale === locale);
            return stream?.url ? `${label}: [Watch](${stream.url})` : null;
        }).filter(Boolean);

        if (streamLinks.length > 0) {
            embed.addFields({
                name: '▶️ Official Livestream',
                value: streamLinks.join('\n'),
                inline: false
            });
        }

        if (finalBanner) {
            embed.setImage(finalBanner);
        }
        embed.setFooter({ text: supportFooter });

        return embed;
    }
}

module.exports = {
    LivestreamEmbedBuilder
};
