'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    GAME_CONFIG,
    normalizeToDbGame,
    normalizeToShortGame,
    getCodesApiUrl,
    getWebRedeemUrl,
    formatCodeRedeemAction
} = require('../utils/games/games');

test('normalizes Petit Planet aliases to hyg (DB) and planet (short)', () => {
    for (const alias of ['hyg', 'planet', 'petitplanet', 'Petit Planet', 'ptpl', 'pp']) {
        assert.equal(normalizeToDbGame(alias), 'hyg');
        assert.equal(normalizeToShortGame(alias), 'planet');
    }
    assert.equal(GAME_CONFIG.hyg.hoyolabGameId, '10');
    assert.equal(GAME_CONFIG.hyg.hoyolabUid, '471710364');
    assert.equal(GAME_CONFIG.hyg.emoji, '<:pp:1577218067455287440>');
});

test('resolves temporary fork API overrides for Petit Planet and keeps default safe', () => {
    assert.equal(getCodesApiUrl('genshin', {}), 'https://hoyo-codes.seria.moe/codes?game=genshin');
    assert.equal(getCodesApiUrl('hyg', {}), null);

    assert.equal(
        getCodesApiUrl('hyg', { PETIT_PLANET_CODES_API_URL: 'https://fork.example.com/codes?game=hyg' }),
        'https://fork.example.com/codes?game=hyg'
    );
    assert.equal(
        getCodesApiUrl('hyg', {
            PETIT_PLANET_CODES_API_BASE: 'https://fork.example.com/',
            PETIT_PLANET_CODES_API_GAME: 'planet'
        }),
        'https://fork.example.com/codes?game=planet'
    );
    assert.equal(
        getCodesApiUrl('hyg', { CODES_API_BASE_URL: 'https://fork.example.com/' }),
        'https://fork.example.com/codes?game=hyg'
    );
    assert.equal(
        getCodesApiUrl('nap', { CODES_API_BASE_URL: 'https://fork.example.com/' }),
        'https://fork.example.com/codes?game=nap'
    );
});

test('formats official web redeem link for Petit Planet by default and supports env override', () => {
    assert.equal(getWebRedeemUrl('hyg', {}), 'https://planet.hoyoverse.com/en-us/redeem');
    assert.equal(
        formatCodeRedeemAction('hyg', 'PTPL1204', 'Click to Redeem', 'In-game: Settings → Account → Redemption Code', {}),
        '[Click to Redeem](https://planet.hoyoverse.com/en-us/redeem?code=PTPL1204)'
    );
    assert.equal(
        formatCodeRedeemAction(
            'hyg',
            'PTPL1204',
            'Click to Redeem',
            'In-game',
            { PETIT_PLANET_REDEEM_URL: 'https://planet.hoyoverse.com/redemption' }
        ),
        '[Click to Redeem](https://planet.hoyoverse.com/redemption?code=PTPL1204)'
    );
    assert.equal(
        formatCodeRedeemAction('genshin', 'GENSHINGIFT', 'Click to Redeem', 'In-game', {}),
        '[Click to Redeem](https://genshin.hoyoverse.com/en/gift?code=GENSHINGIFT)'
    );
});
