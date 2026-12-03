'use strict';

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');

class DashboardCommand extends BaseCommand {
    constructor() {
        super({
            data: new SlashCommandBuilder()
                .setName('dashboard')
                .setDescription('Get the link to the web dashboard'),
            errorKey: 'commands.dashboard.error'
        });
    }

    async run(ctx) {
        const dashboardUrl = process.env.DASHBOARD_URL || 'http://localhost:3001';
        const [title, description, webInterface, openDashboard, features, featuresList, requirements, requirementsList, footer] =
            await Promise.all([
                ctx.t('commands.dashboard.title'),
                ctx.t('commands.dashboard.description'),
                ctx.t('commands.dashboard.webInterface'),
                ctx.t('commands.dashboard.openDashboard'),
                ctx.t('commands.dashboard.features'),
                ctx.t('commands.dashboard.featuresList'),
                ctx.t('commands.dashboard.requirements'),
                ctx.t('commands.dashboard.requirementsList'),
                ctx.t('commands.dashboard.footer')
            ]);

        const embed = new EmbedBuilder()
            .setColor('#6A5ACD')
            .setTitle(title)
            .setDescription(description)
            .addFields(
                { name: webInterface, value: `🌐 [${openDashboard}](${dashboardUrl})`, inline: false },
                { name: features, value: featuresList, inline: false },
                { name: requirements, value: requirementsList, inline: false }
            )
            .setFooter({
                text: footer,
                iconURL: ctx.client.user.displayAvatarURL()
            })
            .setTimestamp();

        await ctx.interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }
}

module.exports = new DashboardCommand();
module.exports.DashboardCommand = DashboardCommand;
