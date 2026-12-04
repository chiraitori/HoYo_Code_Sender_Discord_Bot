'use strict';

const { EmbedBuilder } = require('discord.js');
const { setTimeout: sleep } = require('timers/promises');
const { defaultGameCatalog } = require('../games/games');

const DEFAULT_DASHBOARD_URL = 'https://hoyocode.chiraitori.dev';
const DEFAULT_CAMPAIGN_ID = 'petit-planet-support-2026-12';

const PETIT_PLANET_COPY = Object.freeze({
    en: {
        title: (emoji) => `${emoji} New Game Supported: Petit Planet!`,
        description: (redeemUrl) =>
            `HoYo Code Sender now officially supports **Petit Planet**! Automatic redemption codes, direct web redeem links ([Redeem Page](${redeemUrl})), and Special Program livestream tracking are ready.`,
        setupTitle: '⚙️ How to Configure Petit Planet',
        setupValue: (dashboardUrl) => [
            '• Run `/setupgame game:Petit Planet` to set a dedicated ping role or forum thread.',
            '• Or manage channels, roles, and threads in the **[Web Dashboard](' + dashboardUrl + ')**.',
            '• Check active codes anytime with `/listcodes game:Petit Planet`.'
        ].join('\n'),
        favTitle: '⭐ Using Favorite Games Filter?',
        favValue:
            'If your server enabled `/favgames` filtering, **Petit Planet** starts off by default so we never spam unwanted pings. Run `/favgames` (or toggle it in the Web Dashboard) to opt in!',
        footer: 'HoYo Code Sender • One-time new game support announcement'
    },
    vi: {
        title: (emoji) => `${emoji} Hỗ trợ game mới: Petit Planet!`,
        description: (redeemUrl) =>
            `HoYo Code Sender đã chính thức hỗ trợ **Petit Planet**! Tự động gửi code đổi thưởng, link nhập code trực tiếp ([Trang đổi code](${redeemUrl})) và theo dõi livestream đã sẵn sàng.`,
        setupTitle: '⚙️ Cách thiết lập Petit Planet',
        setupValue: (dashboardUrl) => [
            '• Chạy `/setupgame game:Petit Planet` để gắn role ping hoặc forum thread riêng.',
            '• Hoặc cấu hình nhanh trên **[Web Dashboard](' + dashboardUrl + ')**.',
            '• Xem các code đang hoạt động bất cứ lúc nào với `/listcodes game:Petit Planet`.'
        ].join('\n'),
        favTitle: '⭐ Đang bật lọc Game Yêu Thích (`/favgames`)?',
        favValue:
            'Nếu server đang bật bộ lọc `/favgames`, **Petit Planet** mặc định ở trạng thái tắt để tránh spam ping ngoài ý muốn. Hãy chạy `/favgames` (hoặc bật trong Web Dashboard) để nhận code Petit Planet nhé!',
        footer: 'HoYo Code Sender • Thông báo cập nhật hỗ trợ game mới'
    },
    jp: {
        title: (emoji) => `${emoji} 新規タイトル対応：プチプラネット (Petit Planet)！`,
        description: (redeemUrl) =>
            `HoYo Code Sender が **Petit Planet（プチプラネット）** に正式対応しました！交換コードの自動配信、公式Web交換リンク（[交換ページ](${redeemUrl})）、および予告番組トラッキングをご利用いただけます。`,
        setupTitle: '⚙️ 設定方法',
        setupValue: (dashboardUrl) => [
            '• `/setupgame game:Petit Planet` で通知ロールや専用フォーラムスレッドを設定できます。',
            '• **[Web Dashboard](' + dashboardUrl + ')** からも一括管理できます。',
            '• `/listcodes game:Petit Planet` で有効なコードをいつでも確認できます。'
        ].join('\n'),
        favTitle: '⭐ お気に入りゲームフィルターをご利用の方へ',
        favValue:
            '`/favgames` フィルターが有効なサーバーでは、意図しない通知を防ぐため **Petit Planet** は初期状態でオフになっています。`/favgames` または Web Dashboard からオンにしてください！',
        footer: 'HoYo Code Sender • 新規対応ゲームのお知らせ'
    }
});

function normalizeLang(lang) {
    return lang === 'vi' || lang === 'jp' ? lang : 'en';
}

function buildPetitPlanetAnnouncementEmbed(
    lang = 'en',
    { dashboardUrl = DEFAULT_DASHBOARD_URL, gameCatalog = defaultGameCatalog } = {}
) {
    const profile = gameCatalog.get('hyg');
    const copy = PETIT_PLANET_COPY[normalizeLang(lang)];
    const redeemUrl = profile.getRedeemPortalUrl();

    return new EmbedBuilder()
        .setTitle(copy.title(profile.emoji))
        .setColor(profile.color)
        .setDescription(copy.description(redeemUrl))
        .addFields(
            { name: copy.setupTitle, value: copy.setupValue(dashboardUrl), inline: false },
            { name: copy.favTitle, value: copy.favValue, inline: false }
        )
        .setTimestamp()
        .setFooter({ text: copy.footer });
}

/**
 * Broadcasts one-time localized announcements to configured Discord guild channels
 * with idempotent delivery tracking, dry-run previews, and rate-limit pacing (SRP / DIP).
 */
class AnnouncementBroadcaster {
    constructor({
        sendEmbed,
        hasDelivered = async () => false,
        markDelivered = async () => {},
        embedBuilder = buildPetitPlanetAnnouncementEmbed,
        sleepFn = sleep,
        delayMs = 250,
        logger = console
    }) {
        this.sendEmbed = sendEmbed;
        this.hasDelivered = hasDelivered;
        this.markDelivered = markDelivered;
        this.embedBuilder = embedBuilder;
        this.sleep = sleepFn;
        this.delayMs = delayMs;
        this.logger = logger;
    }

    /**
     * Deduplicates raw Config rows by guildId keeping the latest record with a valid channel.
     */
    static resolveTargets(configs, languageByGuild = new Map(), { guildId = null } = {}) {
        const seenGuilds = new Set();
        const targets = [];

        for (const config of configs) {
            const gid = typeof config?.guildId === 'string' ? config.guildId.trim() : '';
            const channelId = typeof config?.channel === 'string' ? config.channel.trim() : '';
            if (!gid || !channelId) continue;
            if (guildId && gid !== guildId) continue;
            if (seenGuilds.has(gid)) continue;

            seenGuilds.add(gid);
            targets.push({
                guildId: gid,
                channelId,
                language: normalizeLang(languageByGuild.get(gid))
            });
        }

        return targets;
    }

    async broadcast(targets, { campaignId = DEFAULT_CAMPAIGN_ID, dryRun = true, dashboardUrl = DEFAULT_DASHBOARD_URL } = {}) {
        const summary = {
            campaignId,
            dryRun: Boolean(dryRun),
            total: targets.length,
            sent: 0,
            wouldSend: 0,
            skippedAlreadyDelivered: 0,
            failed: 0,
            failures: []
        };

        for (let i = 0; i < targets.length; i += 1) {
            const target = targets[i];
            const alreadySent = await this.hasDelivered(campaignId, target.guildId);
            if (alreadySent) {
                summary.skippedAlreadyDelivered += 1;
                continue;
            }

            const embed = this.embedBuilder(target.language, { dashboardUrl });
            if (dryRun) {
                summary.wouldSend += 1;
                continue;
            }

            try {
                await this.sendEmbed(target.channelId, embed, target);
                await this.markDelivered({
                    campaignId,
                    guildId: target.guildId,
                    channelId: target.channelId,
                    language: target.language
                });
                summary.sent += 1;
            } catch (error) {
                summary.failed += 1;
                summary.failures.push({
                    guildId: target.guildId,
                    channelId: target.channelId,
                    code: error?.code ?? error?.status ?? null,
                    message: error?.message || String(error)
                });
                this.logger.warn(
                    `[Announcement] Failed guild=${target.guildId} channel=${target.channelId}: ${error?.message || error}`
                );
            }

            if (this.delayMs > 0 && i + 1 < targets.length) {
                await this.sleep(this.delayMs);
            }
        }

        return summary;
    }
}

module.exports = {
    AnnouncementBroadcaster,
    DEFAULT_CAMPAIGN_ID,
    DEFAULT_DASHBOARD_URL,
    PETIT_PLANET_COPY,
    buildPetitPlanetAnnouncementEmbed
};
