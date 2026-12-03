const test = require('node:test');
const assert = require('node:assert');

let trackingDocument = null;
let savedUpdate = null;

const trackingPath = require.resolve('../models/LivestreamTracking');
require.cache[trackingPath] = {
  id: trackingPath,
  filename: trackingPath,
  loaded: true,
  exports: {
    findOne: async () => trackingDocument,
    findOneAndUpdate: async (query, update) => {
      savedUpdate = { query, update };
      return { ...query, ...update };
    },
  },
};

delete require.cache[require.resolve('../utils/games/hoyolabAPI')];
const { getState, parseAndSaveCodes } = require('../utils/games/hoyolabAPI');

test.beforeEach(() => {
  trackingDocument = null;
  savedUpdate = null;
});

test('getState keeps searching when a row is marked distributed without found codes', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    streamTime: Math.floor(Date.now() / 1000) - 60,
    disabled: false,
    found: false,
    distributed: true,
    codes: [],
  };

  assert.strictEqual(await getState('nap', '3.1'), 4);
});

test('getState returns distributed after codes were found and distributed', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    streamTime: Math.floor(Date.now() / 1000) - 60,
    disabled: false,
    found: true,
    distributed: true,
    codes: [
      { code: 'ZZZLIVE1' },
      { code: 'ZZZLIVE2' },
      { code: 'ZZZLIVE3' }
    ],
  };

  assert.strictEqual(await getState('nap', '3.1'), 3);
});

test('getState tracks distribution independently for each bot', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    streamTime: Math.floor(Date.now() / 1000) - 60,
    disabled: false,
    found: true,
    distributed: true,
    distributedBots: ['staging-bot'],
    codes: [
      { code: 'ZZZLIVE1' },
      { code: 'ZZZLIVE2' },
      { code: 'ZZZLIVE3' }
    ],
  };

  assert.strictEqual(await getState('nap', '3.1', 'staging-bot'), 3);
  assert.strictEqual(await getState('nap', '3.1', 'production-bot'), 5);
});

test('getState distributes a single newly discovered code', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    streamTime: Math.floor(Date.now() / 1000) - 60,
    disabled: false,
    found: true,
    distributed: false,
    codes: [{ code: 'ZZZY2ANNIV' }]
  };

  assert.strictEqual(await getState('nap', '3.1', 'production-bot'), 5);
});

test('getState never reopens a livestream older than 24 hours for another bot', async () => {
  trackingDocument = {
    game: 'hkrpg',
    version: '4.4',
    streamTime: Math.floor(Date.now() / 1000) - 14 * 24 * 60 * 60,
    disabled: false,
    found: true,
    distributed: true,
    distributedBots: ['staging-bot'],
    codes: [{ code: 'OLDLIVE', expireAt: Math.floor(Date.now() / 1000) - 60 }]
  };

  assert.strictEqual(await getState('hkrpg', '4.4', 'production-bot'), 3);
});

test('parseAndSaveCodes clears stale distributed flag when codes are found', async () => {
  const found = await parseAndSaveCodes({
    data: {
      modules: [{
        exchange_group: {
          bonuses_summary: { code_count: 3 },
          bonuses: [{
            exchange_code: 'ZZZY2ANNIV',
            offline_at: 1784476799,
            icon_bonuses: [],
          }, {
            exchange_code: 'ZZZLIVE2',
            offline_at: 1784476799,
            icon_bonuses: [],
          }, {
            exchange_code: 'ZZZLIVE3',
            offline_at: 1784476799,
            icon_bonuses: [],
          }],
        },
      }],
    },
  }, 'nap', '3.1');

  assert.strictEqual(found, true);
  assert.strictEqual(savedUpdate.update.$set.found, true);
  assert.strictEqual(savedUpdate.update.$set.distributed, false);
  assert.deepStrictEqual(savedUpdate.update.$set.distributedBots, []);
  assert.strictEqual(savedUpdate.update.$set.distributedTargets, undefined);
  assert.deepStrictEqual(savedUpdate.query, { game: 'nap', version: '3.1' });
});

test('parseAndSaveCodes makes one code ready for immediate delivery', async () => {
  const found = await parseAndSaveCodes({
    data: {
      modules: [{
        exchange_group: {
          bonuses_summary: { code_count: 1 },
          bonuses: [{
            exchange_code: 'ZZZY2ANNIV',
            offline_at: 1784476799,
            icon_bonuses: [],
          }],
        },
      }],
    },
  }, 'nap', '3.1');

  assert.strictEqual(found, true);
  assert.strictEqual(savedUpdate.update.$set.found, true);
  assert.strictEqual(savedUpdate.update.$set.distributed, false);
  assert.deepStrictEqual(savedUpdate.update.$set.distributedBots, []);
  assert.strictEqual(savedUpdate.update.$set.distributedTargets, undefined);
});

test('a later code preserves old delivery markers and reopens delivery', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    found: true,
    distributed: true,
    distributedBots: ['bot-a'],
    distributedTargets: ['bot-a:channel:one'],
    codes: [{ code: 'ZZZLIVE1' }]
  };

  const found = await parseAndSaveCodes({
    data: {
      modules: [{
        exchange_group: {
          bonuses: ['ZZZLIVE1', 'ZZZLIVE2'].map(exchange_code => ({
            exchange_code,
            icon_bonuses: []
          }))
        }
      }]
    }
  }, 'nap', '3.1');

  assert.strictEqual(found, true);
  assert.strictEqual(savedUpdate.update.$set.distributed, false);
  assert.deepStrictEqual(savedUpdate.update.$set.distributedBots, []);
  assert.deepStrictEqual(savedUpdate.update.$addToSet, {
    distributedCodeTargets: {
      $each: ['bot-a:channel:one:code:ZZZLIVE1']
    }
  });
});

test('the same single code does not reopen delivery', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    found: true,
    distributed: true,
    distributedBots: ['bot-a'],
    distributedCodeTargets: ['bot-a:channel:one:code:ZZZLIVE1'],
    codes: [{ code: 'ZZZLIVE1' }]
  };

  const found = await parseAndSaveCodes({
    data: {
      modules: [{
        exchange_group: {
          bonuses: [{
            exchange_code: 'ZZZLIVE1',
            icon_bonuses: []
          }]
        }
      }]
    }
  }, 'nap', '3.1');

  assert.strictEqual(found, true);
  assert.strictEqual(savedUpdate.update.$set.distributed, undefined);
  assert.strictEqual(savedUpdate.update.$set.distributedBots, undefined);
  assert.strictEqual(savedUpdate.update.$addToSet, undefined);
});

test('repeated complete livestream responses preserve delivery progress', async () => {
  trackingDocument = {
    game: 'nap',
    version: '3.1',
    found: true,
    distributed: true,
    distributedBots: ['bot-a'],
    distributedTargets: ['bot-a:channel:one'],
    codes: [
      { code: 'ZZZLIVE1' },
      { code: 'ZZZLIVE2' },
      { code: 'ZZZLIVE3' }
    ]
  };

  const found = await parseAndSaveCodes({
    data: {
      modules: [{
        exchange_group: {
          bonuses_summary: { code_count: 3 },
          bonuses: ['ZZZLIVE1', 'ZZZLIVE2', 'ZZZLIVE3'].map(exchange_code => ({
            exchange_code,
            icon_bonuses: []
          }))
        }
      }]
    }
  }, 'nap', '3.1');

  assert.strictEqual(found, true);
  assert.strictEqual(savedUpdate.update.$set.distributed, undefined);
  assert.strictEqual(savedUpdate.update.$set.distributedBots, undefined);
  assert.strictEqual(savedUpdate.update.$set.distributedTargets, undefined);
});

test('later HoYoLAB responses retain earlier live codes and their discovery time', async () => {
  trackingDocument = {
    found: false,
    codes: [{ code: 'LIVE1', title: 'first reward', expireAt: 9999999999, discoveredAt: 100 }]
  };
  const found = await parseAndSaveCodes({ data: { modules: [{ exchange_group: {
    bonuses: [{ exchange_code: 'LIVE2', icon_bonuses: [] }]
  } }] } }, 'genshin', '7.0');
  assert.strictEqual(found, false);
  assert.strictEqual(savedUpdate.update.$set.found, false);
  assert.deepStrictEqual(savedUpdate.update.$set.codes.map(c => c.code), ['LIVE1', 'LIVE2']);
  assert.strictEqual(savedUpdate.update.$set.codes[0].discoveredAt, 100);
  assert.strictEqual(savedUpdate.update.$set.codes[0].title, 'first reward');
});

test('Genshin and HSR wait for 3 livestream codes before entering Found state', async () => {
  for (const game of ['genshin', 'hkrpg']) {
    trackingDocument = {
      game,
      version: '7.0',
      streamTime: Math.floor(Date.now() / 1000) - 60,
      disabled: false,
      found: true,
      distributed: false,
      codes: [{ code: 'LIVE1' }, { code: 'LIVE2' }]
    };
    assert.strictEqual(await getState(game, '7.0', 'production-bot'), 4);

    trackingDocument.codes.push({ code: 'LIVE3' });
    assert.strictEqual(await getState(game, '7.0', 'production-bot'), 5);
  }
});

test('parseAndSaveCodes waits for 3 codes for Genshin and HSR before marking found', async () => {
  for (const game of ['genshin', 'hkrpg']) {
    trackingDocument = null;
    const first = await parseAndSaveCodes({
      data: {
        modules: [{
          exchange_group: {
            bonuses_summary: { code_count: 1 },
            bonuses: [{ exchange_code: 'LIVE1', icon_bonuses: [] }]
          }
        }]
      }
    }, game, '7.0');
    assert.strictEqual(first, false);
    assert.strictEqual(savedUpdate.update.$set.found, false);

    trackingDocument = {
      game,
      version: '7.0',
      found: false,
      codes: savedUpdate.update.$set.codes
    };
    const second = await parseAndSaveCodes({
      data: {
        modules: [{
          exchange_group: {
            bonuses: [
              { exchange_code: 'LIVE1', icon_bonuses: [] },
              { exchange_code: 'LIVE2', icon_bonuses: [] },
              { exchange_code: 'LIVE3', icon_bonuses: [] }
            ]
          }
        }]
      }
    }, game, '7.0');
    assert.strictEqual(second, true);
    assert.strictEqual(savedUpdate.update.$set.found, true);
    assert.strictEqual(savedUpdate.update.$set.distributed, false);
  }
});
