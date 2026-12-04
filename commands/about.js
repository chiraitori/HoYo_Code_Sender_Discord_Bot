'use strict';

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');

class AboutCommand extends BaseCommand {
    constructor() {
        super({
            data: new SlashCommandBuilder()
                .setName('about')
                .setDescription('Show information about the bot'),
            errorKey: 'commands.about.error'
        });
    }

    async run(ctx) {
        const clientId = process.env.CLIENT_ID;
        const [title, description, versionLbl, sourceLbl, supportLbl, inviteLbl, sponsorLbl, devbioLbl] =
            await Promise.all([
                ctx.t('commands.about.title'),
                ctx.t('commands.about.description'),
                ctx.t('commands.about.version'),
                ctx.t('commands.about.sourceCode'),
                ctx.t('commands.about.supportServer'),
                ctx.t('commands.about.inviteLink'),
                ctx.t('commands.about.sponsor'),
                ctx.t('commands.about.devbio')
            ]);

        const embed = new EmbedBuilder()
            .setColor('#00FF00')
            .setTitle(title)
            .setDescription(description)
            .addFields(
                { name: versionLbl, value: process.env.VERSION || require('../package.json').version },
                { name: sourceLbl, value: '[GitHub](https://github.com/chiraitori/HoYo_Code_Sender_Discord_Bot)' },
                { name: supportLbl, value: '[Support Server](https://discord.gg/DtuKCEkXzY)' },
                { name: inviteLbl, value: `[Invite](https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=2416331856&scope=applications.commands%20bot)` },
                { name: sponsorLbl || 'GitHub Sponsors', value: '[GitHub Sponsors](https://github.com/sponsors/chiraitori)' },
                { name: devbioLbl, value: '[chiraitori.dev](https://chiraitori.dev)' }
            )
            .setTimestamp();

        await ctx.interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
    }
}

module.exports = new AboutCommand();
module.exports.AboutCommand = AboutCommand;
