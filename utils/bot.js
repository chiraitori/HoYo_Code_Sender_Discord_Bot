'use strict';

require('dotenv').config();
const { DiscordBotRuntime } = require('./bot/DiscordBotRuntime');

const modalResolvers = [
    {
        matches: interaction => interaction.customId === 'postcodeModal',
        resolveCommand: client => client.commands.get('postcode')
    }
];

function createRuntime(options = {}) {
    return new DiscordBotRuntime({
        modalResolvers,
        ...options
    });
}

if (require.main === module) {
    const runtime = createRuntime();
    void runtime.start();
}

module.exports = {
    createRuntime,
    DiscordBotRuntime
};
