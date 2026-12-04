'use strict';

const { EmbedBuilder } = require('discord.js');
const { defaultGameCatalog } = require('../games/games');
const {
    getDistributionWindowSeconds,
    isTrackingPastDistributionWindow,
    getActiveLivestreamCodes
} = require('./livestreamWindow');

const DEFAULT_CHECK_INTERVAL_MS = 3 * 60 * 1000;
const ANNOUNCEMENT_MIN_LEAD_SECONDS = 5 * 60;

const STATE_COLORS = Object.freeze({
    0: '#808080',
    1: '#808080',
    2: '#FFA500',
    3: '#00FF00',
    4: '#FFFF00',
    5: '#00FF00'
});

function resolveLookaheadSeconds(env = process.env) {
    const parsedDays = Number.parseInt(env.LIVESTREAM_ANNOUNCEMENT_LOOKAHEAD_DAYS || '7', 10);
    const days = Number.isFinite(parsedDays) ? parsedDays : 7;
    return Math.max(1, days) * 24 * 60 * 60;
}

/**
 * Periodically polls livestream states, saves newly discovered codes, and triggers distribution.
 */
class LivestreamCheckerService {
    constructor({
        TrackingModel,
        CodeModel,
        hoyolabApi,
        distributor,
        announcementService,
        gameCatalog = defaultGameCatalog,
        checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
        announcementLookaheadSeconds = resolveLookaheadSeconds()
    }) {
        this.TrackingModel = TrackingModel;
        this.CodeModel = CodeModel;
        this.hoyolabApi = hoyolabApi;
        this.distributor = distributor;
        this.announcementService = announcementService;
        this.gameCatalog = gameCatalog;
        this.checkIntervalMs = checkIntervalMs;
        this.announcementLookaheadSeconds = announcementLookaheadSeconds;
        this.checkerInterval = null;
        this.checkerRunning = false;
    }

    start(client) {
        if (this.checkerInterval) {
            console.log('[Livestream Checker] Already running');
            return;
        }

        console.log('[Livestream Checker] Starting...');
        this.checkAllGames(client).catch(error => {
            console.error('[Livestream Checker] Initial check failed:', error);
        });

        this.checkerInterval = setInterval(() => {
            this.checkAllGames(client).catch(error => {
                console.error('[Livestream Checker] Scheduled check failed:', error);
            });
        }, this.checkIntervalMs);
    }

    stop() {
        if (this.checkerInterval) {
            clearInterval(this.checkerInterval);
            this.checkerInterval = null;
            console.log('[Livestream Checker] Stopped');
        }
    }

    async checkAllGames(client) {
        if (this.checkerRunning) {
            console.log('[Livestream Checker] Skipping because the previous check is still active');
            return;
        }

        this.checkerRunning = true;
        console.log('[Livestream Checker] Running check...');

        try {
            await Promise.all([...this.gameCatalog.getDbKeys()].map(async game => {
                try {
                    await this.checkGame(client, game);
                } catch (error) {
                    console.error(`[Livestream Checker] Error checking ${game}:`, error);
                }
            }));
        } finally {
            this.checkerRunning = false;
        }
    }

    async announceUpcomingIfNeeded(client, tracking) {
        if (
            !client
            || !tracking
            || tracking.disabled
            || this.announcementService.wasAnnouncementSentForBot(tracking, client.user?.id)
        ) {
            return;
        }

        const currentTime = Math.floor(Date.now() / 1000);
        const secondsUntilStream = tracking.streamTime - currentTime;
        if (
            !tracking.streamTime
            || secondsUntilStream <= ANNOUNCEMENT_MIN_LEAD_SECONDS
            || secondsUntilStream > this.announcementLookaheadSeconds
        ) {
            return;
        }

        console.log(`[Livestream Checker] 📢 Sending missed upcoming announcement for ${tracking.game} ${tracking.version}`);
        await this.announcementService.sendAnnouncement(client, {
            game: tracking.game,
            version: tracking.version,
            streamTime: tracking.streamTime,
            bannerUrl: tracking.bannerUrl,
            streamTimeEstimated: tracking.streamTimeEstimated,
            youtubeStreams: tracking.youtubeStreams || []
        });
    }

    async checkGame(client, game) {
        const tracking = await this.TrackingModel.findOne({ game }).sort({ streamTime: -1, updatedAt: -1 });
        if (!tracking) return;

        const currentTime = Math.floor(Date.now() / 1000);
        const maxSearchAge = getDistributionWindowSeconds();
        const pastDistributionWindow = isTrackingPastDistributionWindow(tracking, currentTime, maxSearchAge);
        const canRescueEmptyTracking = pastDistributionWindow
            && (tracking.codes?.length || 0) === 0
            && Number(tracking.streamTime || 0) >= currentTime - 7 * 24 * 60 * 60;

        if (pastDistributionWindow && !canRescueEmptyTracking) {
            const botId = client.user?.id;
            const alreadyClosed = Boolean(tracking.distributed)
                && (!botId || tracking.distributedBots?.includes(botId));
            if (!alreadyClosed) {
                console.log(
                    `[Livestream Checker] ${game} tracking is outside the 24-hour window; closing it without distribution`
                );
                tracking.distributed = true;
                if (botId && !tracking.distributedBots?.includes(botId)) {
                    tracking.distributedBots = [...(tracking.distributedBots || []), botId];
                }
                await tracking.save();
            }
            return;
        }

        const version = tracking.version || '1.0';
        await this.announceUpcomingIfNeeded(client, tracking);

        const botId = client.user?.id;
        const state = await this.hoyolabApi.getState(game, version, botId);
        console.log(`[Livestream Checker] ${game} - State: ${state} (${this.hoyolabApi.getStateName(state)})`);

        const withinSearchWindow = tracking.streamTime >= currentTime - maxSearchAge;
        if (((state === 4 || state === 5 || state === 3) && withinSearchWindow) || canRescueEmptyTracking) {
            const response = await this.hoyolabApi.fetchLivestreamCodes(game);
            if (response) {
                const codesFound = await this.hoyolabApi.parseAndSaveCodes(response, game, version);
                const refreshedState = await this.hoyolabApi.getState(game, version, botId);

                if (codesFound && refreshedState === 5) {
                    console.log(`[Livestream Checker] New livestream code delivery ready for ${game}`);
                    const updatedTracking = await this.TrackingModel.findOne({ game, version });
                    if (updatedTracking && updatedTracking.codes) {
                        const distributionCodes = getActiveLivestreamCodes(updatedTracking.codes, currentTime);
                        if (distributionCodes.length > 0) {
                            const timestamp = new Date();
                            await this.CodeModel.bulkWrite(distributionCodes.map(codeData => ({
                                updateOne: {
                                    filter: { game, code: codeData.code },
                                    update: {
                                        $set: { isExpired: false },
                                        $setOnInsert: { game, code: codeData.code, timestamp }
                                    },
                                    upsert: true
                                }
                            })));
                        }
                    }
                }
            }
        }

        if (await this.hoyolabApi.getState(game, version, botId) === 5) {
            console.log(`[Livestream Checker] ${game} codes found but not distributed; triggering distribution...`);
            await this.distributor.distributeIfReady(client, game, version);
        }

        const latestState = await this.hoyolabApi.getState(game, version, botId);
        const latestTracking = await this.TrackingModel.findOne({ game, version });
        if (latestTracking) {
            const summaryTracking = typeof latestTracking.toObject === 'function'
                ? latestTracking.toObject()
                : latestTracking;
            await this.distributor.summarizeIfReady(client, summaryTracking);
        }
        await this.updateTrackingMessage(client, game, latestState, latestTracking || tracking);
    }

    async updateTrackingMessage(client, game, state, tracking) {
        if (!tracking.trackingChannel || !tracking.trackingMessage) {
            return;
        }

        try {
            const channel = await client.channels.fetch(tracking.trackingChannel);
            if (!channel) return;

            const message = await channel.messages.fetch(tracking.trackingMessage);
            if (!message) return;

            const gameName = this.gameCatalog.get(game)?.name || game;
            const embed = new EmbedBuilder()
                .setColor(STATE_COLORS[state] || '#808080')
                .setTitle(`🎮 ${gameName} Livestream Codes`)
                .setDescription(`**State:** ${this.hoyolabApi.getStateName(state)}`)
                .setTimestamp();

            if (tracking.version) {
                embed.addFields({ name: '📦 Version', value: tracking.version, inline: true });
            }
            if (tracking.streamTime && tracking.streamTime > 0) {
                embed.addFields({ name: '⏰ Stream Time', value: `<t:${tracking.streamTime}:F>`, inline: true });
            }
            if ((state === 5 || state === 3) && tracking.codes && tracking.codes.length > 0) {
                embed.addFields({
                    name: `✅ Codes Found (${tracking.codes.length})`,
                    value: tracking.codes.map(c => `\`${c.code}\``).join('\n'),
                    inline: false
                });
            }

            const nextUpdate = Math.floor(Date.now() / 1000) + 180;
            embed.setFooter({ text: 'HoYo Code Sender Livestream Tracker' });
            const content = `State \`${state}\` \`${this.hoyolabApi.getStateName(state)}\` | Next Update <t:${nextUpdate}:R>`;

            await message.edit({ content, embeds: [embed] });
        } catch (error) {
            console.error(`[Livestream Checker] Error updating message for ${game}:`, error);
        }
    }
}

module.exports = {
    LivestreamCheckerService
};
