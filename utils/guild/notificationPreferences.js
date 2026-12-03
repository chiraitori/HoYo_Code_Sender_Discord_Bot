'use strict';

const { OPT_IN_FILTERED_GAMES } = require('../games/games');

function shouldSendGameNotifications(settings, game) {
    if (settings?.autoSendEnabled === false) {
        return false;
    }

    if (settings?.favoriteGames?.enabled) {
        const gameSetting = settings.favoriteGames.games?.[game];
        if (gameSetting === false) {
            return false;
        }
        if (OPT_IN_FILTERED_GAMES.has(game) && gameSetting !== true) {
            return false;
        }
    }

    return true;
}

module.exports = {
    shouldSendGameNotifications
};
