const test = require('node:test');
const assert = require('node:assert');

const {
  shouldSendGameNotifications
} = require('../utils/guild/notificationPreferences');

test('sends all games when settings do not exist', () => {
  assert.strictEqual(shouldSendGameNotifications(undefined, 'genshin'), true);
  assert.strictEqual(shouldSendGameNotifications(undefined, 'hkrpg'), true);
  assert.strictEqual(shouldSendGameNotifications(undefined, 'nap'), true);
});

test('sends all games when favorite games are not enabled', () => {
  const settings = {
    autoSendEnabled: true,
    favoriteGames: {
      enabled: false,
      games: { genshin: false, hkrpg: false, nap: false }
    }
  };

  assert.strictEqual(shouldSendGameNotifications(settings, 'nap'), true);
});

test('follows each game flag when favorite games are enabled', () => {
  const settings = {
    autoSendEnabled: true,
    favoriteGames: {
      enabled: true,
      games: { genshin: true, hkrpg: false, nap: true }
    }
  };

  assert.strictEqual(shouldSendGameNotifications(settings, 'genshin'), true);
  assert.strictEqual(shouldSendGameNotifications(settings, 'hkrpg'), false);
  assert.strictEqual(shouldSendGameNotifications(settings, 'nap'), true);
});

test('autoSendEnabled false disables every game', () => {
  assert.strictEqual(
    shouldSendGameNotifications({ autoSendEnabled: false }, 'nap'),
    false
  );
  assert.strictEqual(
    shouldSendGameNotifications({ autoSendEnabled: false }, 'hyg'),
    false
  );
});

test('keeps Petit Planet opt-in for existing filtered guilds and enabled for unfiltered guilds', () => {
  const legacyFiltered = {
    autoSendEnabled: true,
    favoriteGames: {
      enabled: true,
      games: { genshin: true, hkrpg: false, nap: false }
    }
  };
  const optedInFiltered = {
    autoSendEnabled: true,
    favoriteGames: {
      enabled: true,
      games: { genshin: true, hkrpg: false, nap: false, hyg: true }
    }
  };
  const unfiltered = {
    autoSendEnabled: true,
    favoriteGames: {
      enabled: false,
      games: { genshin: true, hkrpg: true, nap: true, hyg: false }
    }
  };

  assert.strictEqual(shouldSendGameNotifications(undefined, 'hyg'), true);
  assert.strictEqual(shouldSendGameNotifications(unfiltered, 'hyg'), true);
  assert.strictEqual(shouldSendGameNotifications(legacyFiltered, 'hyg'), false);
  assert.strictEqual(shouldSendGameNotifications(optedInFiltered, 'hyg'), true);
});
