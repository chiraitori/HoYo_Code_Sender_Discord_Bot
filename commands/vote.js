'use strict';

const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { Api } = require('@top-gg/sdk');
const { BaseCommand } = require('../utils/commands/BaseCommand');
const { trackVoteCommand } = require('../utils/security/topggWebhook');

function createTopggApi(token = process.env.TOPGG_TOKEN) {
    if (token) {
        return new Api(token);
    }
    console.warn('Warning: TOPGG_TOKEN not set. Vote command will have limited functionality.');
    return null;
}

class VoteCommand extends BaseCommand {
    constructor({ apiClient = createTopggApi() } = {}) {
        super({
            data: new SlashCommandBuilder()
                .setName('vote')
                .setDescription('Get information about voting for the bot'),
            deferEphemeral: true,
            deferAfterAdminCheck: false,
            errorKey: 'commands.vote.error'
        });
        this.apiClient = apiClient;
    }

    async run(ctx) {
        const { interaction } = ctx;
        void trackVoteCommand(
            interaction.user.id,
            interaction.channelId,
            interaction.guildId,
            interaction.client
        ).catch(error => {
            console.error('Failed to sync vote tracking across shards:', error);
        });

        let hasVoted = false;
        let voteCheckError = false;
        if (this.apiClient) {
            try {
                hasVoted = await this.apiClient.hasVoted(interaction.user.id);
            } catch (voteError) {
                console.error('Error checking vote status:', voteError);
                voteCheckError = true;
            }
        } else {
            voteCheckError = true;
        }

        const [title, description, statusLabel, hasVotedText, hasNotVotedText, linkText, apiErrText, voteAgainText] =
            await Promise.all([
                ctx.t('commands.vote.title'),
                ctx.t('commands.vote.description'),
                ctx.t('commands.vote.status'),
                ctx.t('commands.vote.hasVoted'),
                ctx.t('commands.vote.hasNotVoted'),
                ctx.t('commands.vote.link'),
                ctx.t('errors.api'),
                ctx.t('commands.vote.voteAgain')
            ]);

        const embed = new EmbedBuilder()
            .setColor(hasVoted ? '#00FF00' : '#FF69B4')
            .setTitle(title)
            .setDescription(description)
            .addFields(
                {
                    name: statusLabel,
                    value: voteCheckError ? (apiErrText || 'Could not check vote status.') : (hasVoted ? hasVotedText : hasNotVotedText)
                },
                {
                    name: linkText,
                    value: '[Top.gg](https://top.gg/bot/1124167011585511516/vote)'
                }
            )
            .setTimestamp();

        if (hasVoted) {
            embed.setFooter({
                text: voteAgainText || 'You can vote again in 12 hours.',
                iconURL: interaction.user.displayAvatarURL({ forceStatic: false })
            });
        }

        await interaction.editReply({ embeds: [embed] });
    }
}

module.exports = new VoteCommand();
module.exports.VoteCommand = VoteCommand;
