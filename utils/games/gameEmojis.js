'use strict';

const { defaultGameCatalog } = require('./games');

const GAME_EMOJIS = defaultGameCatalog.getEmojiMap();

class GameTitleFormatter {
    constructor(gameCatalog = defaultGameCatalog, fallbackEmoji = '\u{1F3AE}') {
        this.gameCatalog = gameCatalog;
        this.fallbackEmoji = fallbackEmoji;
    }

    format(game, title, { stripLeadingTv = false } = {}) {
        const profile = this.gameCatalog.get(game);
        const gameEmoji = profile?.emoji || this.fallbackEmoji;
        const normalizedTitle = stripLeadingTv
            ? String(title || '').replace(/^\u{1F4FA}\uFE0F?\s*/u, '')
            : String(title || '');

        return `${gameEmoji} ${normalizedTitle}`.trim();
    }
}

const defaultTitleFormatter = new GameTitleFormatter();

function formatGameTitle(game, title, options = {}) {
    return defaultTitleFormatter.format(game, title, options);
}

module.exports = {
    GAME_EMOJIS,
    GameTitleFormatter,
    defaultTitleFormatter,
    formatGameTitle
};
