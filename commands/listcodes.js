'use strict';

const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType,
    MessageFlags
} = require('discord.js');
const axios = require('axios');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { enrichCodesWithHoyolabRewards } = require('../utils/games/codeRewardEnricher');
const { getHoyolabExchangeCodes, mergeExchangeCodes } = require('../utils/games/hoyolabExchangeCodes');
const { defaultGameCatalog } = require('../utils/games/games');

const PAGE_CHAR_LIMIT = 4000;
const COLLECTOR_TIMEOUT_MS = 300_000;

class ListCodesCommand extends BaseCommand {
    constructor({
        gameCatalog = defaultGameCatalog,
        httpClient = axios,
        fetchHoyolabCodes = getHoyolabExchangeCodes,
        mergeCodes = mergeExchangeCodes,
        enrichRewards = enrichCodesWithHoyolabRewards
    } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('listcodes')
                .setDescription('List all active codes for a game')
                .addStringOption(option =>
                    option.setName('game')
                        .setDescription('Select game')
                        .setRequired(true)
                        .addChoices(
                            { name: 'Genshin Impact', value: 'genshin' },
                            { name: 'Honkai: Star Rail', value: 'hkrpg' },
                            { name: 'Zenless Zone Zero', value: 'nap' },
                            { name: 'Petit Planet', value: 'hyg' }
                        )),
            errorKey: 'commands.listcodes.error.fetch'
        });
        this.gameCatalog = gameCatalog;
        this.httpClient = httpClient;
        this.fetchHoyolabCodes = fetchHoyolabCodes;
        this.mergeCodes = mergeCodes;
        this.enrichRewards = enrichRewards;
    }

    paginateEntries(entries) {
        const pages = [];
        let currentPage = [];
        let currentLength = 0;

        for (const entry of entries) {
            const entryLength = entry.length + 2;
            if (currentLength + entryLength > PAGE_CHAR_LIMIT && currentPage.length > 0) {
                pages.push(currentPage.join('\n\n'));
                currentPage = [entry];
                currentLength = entryLength;
            } else {
                currentPage.push(entry);
                currentLength += entryLength;
            }
        }
        if (currentPage.length > 0) {
            pages.push(currentPage.join('\n\n'));
        }
        return pages;
    }

    buildPaginationRow(pageIndex, pageCount) {
        return new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('prev')
                .setLabel('◀️')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(pageIndex === 0),
            new ButtonBuilder()
                .setCustomId('page_indicator')
                .setLabel(`${pageIndex + 1}/${pageCount}`)
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true),
            new ButtonBuilder()
                .setCustomId('next')
                .setLabel('▶️')
                .setStyle(ButtonStyle.Primary)
                .setDisabled(pageIndex === pageCount - 1)
        );
    }

    async run(ctx) {
        const { interaction } = ctx;
        const game = interaction.options.getString('game');
        const profile = this.gameCatalog.get(game);
        const loadingMessage = await ctx.t('commands.listcodes.loading');
        await interaction.reply({ content: loadingMessage, flags: MessageFlags.Ephemeral });

        const apiUrl = profile ? profile.getCodesApiUrl() : null;
        const primaryResponse = apiUrl
            ? await this.httpClient.get(apiUrl, {
                timeout: 10_000,
                headers: { 'User-Agent': 'HoYo-Code-Sender-Bot/1.0' }
            }).catch(error => {
                console.error(`[listcodes] Primary API failed for ${game}:`, error.message);
                return { data: { codes: [] }, error: true };
            })
            : { data: { codes: [] }, skippedPrimary: true };

        const primaryCodes = Array.isArray(primaryResponse.data?.codes) ? primaryResponse.data.codes : [];
        const hoyolabCodes = await this.fetchHoyolabCodes(game);
        const mergedCodes = this.mergeCodes(game, primaryCodes, hoyolabCodes);
        const activeCodes = await this.enrichRewards(
            game,
            mergedCodes.filter(code => code.status === 'OK')
        );

        const gameName = profile ? profile.name : game;
        if (!activeCodes.length) {
            if (primaryResponse.error) {
                return interaction.editReply({ content: await ctx.t('commands.listcodes.error.fetch') });
            }
            return interaction.editReply({
                content: await ctx.t('commands.listcodes.noCodes', { game: gameName })
            });
        }

        const [baseTitle, redeemHeader, redeemButtonText, redeemInGameText, noRewardText, supportMsg] =
            await Promise.all([
                ctx.t('commands.listcodes.title', { game: gameName }),
                ctx.t('commands.listcodes.redeemHeader'),
                ctx.t('commands.listcodes.redeemButton'),
                ctx.t('commands.listcodes.redeemInGame'),
                ctx.t('commands.listcodes.noReward'),
                ctx.supportFooter()
            ]);

        const title = `${profile?.emoji || '🎮'} ${baseTitle}`.trim();
        const portalUrl = profile ? profile.getRedeemPortalUrl() : '';
        const webRedeemUrl = profile ? profile.getWebRedeemUrl() : null;

        const codeEntries = await Promise.all(
            activeCodes
                .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))
                .map(async code => {
                    const rewardText = code.rewards
                        ? await ctx.reward(code.rewards)
                        : noRewardText;
                    const redeemAction = profile
                        ? profile.formatRedeemAction(code.code, redeemButtonText, redeemInGameText)
                        : redeemInGameText;
                    return `**${code.code}**\n${rewardText}\n${redeemAction}`;
                })
        );

        const pages = this.paginateEntries(codeEntries);
        const embeds = pages.map((pageContent, index) => {
            const embed = new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle(title)
                .setDescription(pageContent)
                .setFooter({ text: supportMsg })
                .setTimestamp();

            if (index === pages.length - 1) {
                embed.addFields({
                    name: redeemHeader,
                    value: webRedeemUrl ? portalUrl : `${redeemInGameText}\n${portalUrl}`
                });
            }
            return embed;
        });

        if (pages.length === 1) {
            return interaction.editReply({ content: null, embeds: [embeds[0]] });
        }

        let currentPageIndex = 0;
        const message = await interaction.editReply({
            content: null,
            embeds: [embeds[currentPageIndex]],
            components: [this.buildPaginationRow(currentPageIndex, embeds.length)]
        });

        const collector = message.createMessageComponentCollector({
            componentType: ComponentType.Button,
            time: COLLECTOR_TIMEOUT_MS
        });

        collector.on('collect', async i => {
            try {
                if (i.user.id !== interaction.user.id) {
                    const notYours = await ctx.t('common.notYourButton') || 'This button is not for you.';
                    return await i.reply({ content: notYours, flags: MessageFlags.Ephemeral });
                }

                if (i.customId === 'prev') {
                    currentPageIndex = Math.max(0, currentPageIndex - 1);
                } else if (i.customId === 'next') {
                    currentPageIndex = Math.min(embeds.length - 1, currentPageIndex + 1);
                }

                await i.update({
                    embeds: [embeds[currentPageIndex]],
                    components: [this.buildPaginationRow(currentPageIndex, embeds.length)]
                });
            } catch (collectError) {
                console.error('[listcodes] Pagination interaction error:', collectError);
            }
        });

        collector.on('end', async () => {
            try {
                await interaction.editReply({ embeds: [embeds[currentPageIndex]], components: [] });
            } catch {
                // Interaction token may already be expired or dismissed
            }
        });
    }
}

module.exports = new ListCodesCommand();
module.exports.ListCodesCommand = ListCodesCommand;
