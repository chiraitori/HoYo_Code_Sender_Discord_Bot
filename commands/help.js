'use strict';

const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');
const { BaseCommand } = require('../utils/commands/BaseCommand');

class HelpCommand extends BaseCommand {
    constructor() {
        super({
            data: new SlashCommandBuilder()
                .setName('help')
                .setDescription('Show setup instructions and available commands'),
            errorKey: 'commands.help.error'
        });
    }

    async run(ctx) {
        const [
            title,
            description,
            setupHeader,
            setupSteps,
            commandsHeader,
            commandsList,
            tipsHeader,
            tipsList,
            footer
        ] = await Promise.all([
            ctx.t('commands.help.title'),
            ctx.t('commands.help.description'),
            ctx.t('commands.help.setupHeader'),
            ctx.t('commands.help.setupSteps'),
            ctx.t('commands.help.commandsHeader'),
            ctx.t('commands.help.commandsList'),
            ctx.t('commands.help.tipsHeader'),
            ctx.t('commands.help.tipsList'),
            ctx.t('commands.help.footer')
        ]);

        const helpEmbed = new EmbedBuilder()
            .setColor('#00AAFF')
            .setTitle(title)
            .setDescription(description)
            .addFields(
                { name: setupHeader, value: setupSteps },
                { name: commandsHeader, value: commandsList },
                { name: tipsHeader, value: tipsList }
            )
            .setFooter({ text: footer || 'HoYo Code Sender - Get HoYoverse game codes automatically!' })
            .setTimestamp();

        const shouldBeEphemeral = Boolean(ctx.guild && ctx.interaction.user.id !== ctx.guild.ownerId);
        await ctx.interaction.reply({
            embeds: [helpEmbed],
            ...(shouldBeEphemeral ? { flags: MessageFlags.Ephemeral } : {})
        });
    }
}

module.exports = new HelpCommand();
module.exports.HelpCommand = HelpCommand;
