const test = require('node:test');
const assert = require('node:assert');

const {
  buildEmbedForGameAndLang,
  getCodesToNotify,
  insertCodeIfMissing,
  getCodeNotificationTargetId,
  getPendingCodesForTarget,
  getCodeDeliveryTargets,
  inspectShardChannelPermissions,
  isDefiniteUnsentError
} = require('../utils/delivery/autoCodeSend');

const activeCode = {
  game: 'nap',
  code: 'ZZZY2ANNIV',
  status: 'OK'
};

test('legacy rows are not replayed for any bot', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-07-17T17:49:26Z'),
      notifiedBots: ['production-bot'],
      notifiedTargets: ['production-bot:channel:channel-a']
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot', {
      now: new Date('2026-07-18T00:00:00Z').getTime()
    }),
    []
  );
  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'staging-bot', {
      now: new Date('2026-07-18T00:00:00Z').getTime()
    }),
    []
  );
});

test('an existing DB code is never replayed even when old state says pending', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-01-01T00:00:00Z'),
      deliveryVersion: 2,
      deliveryBots: ['production-bot'],
      notificationPendingBots: ['production-bot']
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot'),
    []
  );
});

test('a completed modern code is not replayed to a newly restored target', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-07-17T17:49:26Z'),
      deliveryVersion: 2,
      deliveryBots: ['production-bot'],
      notificationPendingBots: []
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot', {
      now: new Date('2026-07-18T00:00:00Z').getTime()
    }),
    []
  );
});

test('a second bot does not replay a recently stored code', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-07-17T17:49:26Z'),
      deliveryVersion: 2,
      deliveryBots: ['staging-bot']
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot', {
      now: new Date('2026-07-18T00:00:00Z').getTime(),
      discoveryLookbackHours: 72
    }),
    []
  );
});

test('a second bot does not replay an old modern code', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-01-01T00:00:00Z'),
      deliveryVersion: 2,
      deliveryBots: ['staging-bot']
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot', {
      now: new Date('2026-07-18T00:00:00Z').getTime()
    }),
    []
  );
});

test('globally new codes are sent by the current bot', () => {
  assert.deepStrictEqual(
    getCodesToNotify([activeCode], new Map(), 'production-bot'),
    [activeCode]
  );
});

test('duplicate API entries select a new code only once', () => {
  assert.deepStrictEqual(
    getCodesToNotify([activeCode, { ...activeCode }], new Map()),
    [activeCode]
  );
});

test('only the one newly discovered code is selected from an active code list', () => {
  const completedCode = {
    game: 'nap',
    code: 'ALREADY_SENT',
    status: 'OK'
  };
  const newCode = {
    game: 'nap',
    code: 'ONLY_NEW_CODE',
    status: 'OK'
  };
  const existingCodes = new Map([
    ['nap:ALREADY_SENT', {
      ...completedCode,
      timestamp: new Date('2026-07-29T00:00:00Z'),
      deliveryVersion: 2,
      deliveryBots: ['production-bot'],
      notificationPendingBots: []
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify(
      [completedCode, newCode],
      existingCodes,
      'production-bot'
    ),
    [newCode]
  );
});

test('only the process that inserts a code may notify it', async () => {
  let stored = false;
  const CodeModel = {
    async create() {
      if (stored) {
        const error = new Error('duplicate key');
        error.code = 11000;
        throw error;
      }
      stored = true;
    }
  };

  assert.strictEqual(
    await insertCodeIfMissing(activeCode, 'production-bot', CodeModel),
    true
  );
  assert.strictEqual(
    await insertCodeIfMissing(activeCode, 'staging-bot', CodeModel),
    false
  );
});

test('legacy codes without a delivery version are not replayed', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-01-01T00:00:00Z')
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot'),
    []
  );
});

test('DB reset rows without a delivery version are not treated as new', () => {
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      timestamp: new Date('2026-01-01T00:00:00Z'),
      notifiedBots: []
    }]
  ]);

  assert.deepStrictEqual(
    getCodesToNotify([activeCode], existingCodes, 'production-bot'),
    []
  );
});

test('expired codes from API are filtered out', () => {
  const expiredCode = { ...activeCode, status: 'EXPIRED' };
  assert.deepStrictEqual(
    getCodesToNotify([expiredCode], new Map(), 'production-bot'),
    []
  );
});

test('notification targets are isolated by bot and guild', () => {
  assert.notStrictEqual(
    getCodeNotificationTargetId('bot-a', 'guild-a'),
    getCodeNotificationTargetId('bot-a', 'guild-b')
  );
  assert.notStrictEqual(
    getCodeNotificationTargetId('bot-a', 'guild-a'),
    getCodeNotificationTargetId('bot-b', 'guild-a')
  );
});

test('already delivered guild targets are not queued again', () => {
  const targetId = getCodeNotificationTargetId('bot-a', 'guild-a');
  const existingCodes = new Map([
    ['nap:ZZZY2ANNIV', {
      ...activeCode,
      notifiedBots: [],
      notifiedTargets: [targetId]
    }]
  ]);

  assert.deepStrictEqual(
    getPendingCodesForTarget([activeCode], existingCodes, targetId),
    []
  );
  assert.deepStrictEqual(
    getPendingCodesForTarget(
      [activeCode],
      existingCodes,
      getCodeNotificationTargetId('bot-a', 'guild-b')
    ),
    [activeCode]
  );
});

test('regular code delivery tracks the channel and thread separately', () => {
  const targets = getCodeDeliveryTargets({
    guildId: 'guild-a',
    channel: 'channel-a',
    zzzRole: 'role-a',
    forumThreads: { zzz: 'thread-a' }
  }, {
    autoSendOptions: { channel: true, threads: true }
  }, 'nap', 'bot-a');

  assert.deepStrictEqual(
    targets.map(target => target.id),
    ['bot-a:channel:channel-a', 'bot-a:thread:thread-a']
  );
  assert.deepStrictEqual(targets.map(target => target.roleId), ['role-a', 'role-a']);
});

test('regular code delivery does not duplicate the same channel and thread destination', () => {
  const targets = getCodeDeliveryTargets({
    guildId: 'guild-a',
    channel: 'same-destination',
    forumThreads: { zzz: 'same-destination' }
  }, {
    autoSendOptions: { channel: true, threads: true }
  }, 'nap', 'bot-a');

  assert.deepStrictEqual(targets.map(target => target.id), [
    'bot-a:channel:same-destination'
  ]);
});

test('regular code delivery respects channel and thread options', () => {
  const targets = getCodeDeliveryTargets({
    guildId: 'guild-a',
    channel: 'channel-a',
    forumThreads: { zzz: 'thread-a' }
  }, {
    autoSendOptions: { channel: false, threads: true }
  }, 'nap', 'bot-a');

  assert.deepStrictEqual(targets.map(target => target.id), ['bot-a:thread:thread-a']);
});

test('legacy guild delivery markers suppress a deploy-time replay', () => {
  const legacyTargetId = getCodeNotificationTargetId('bot-a', 'guild-a');
  const existingCodes = new Map([[
    'nap:ZZZY2ANNIV',
    { ...activeCode, notifiedTargets: [legacyTargetId] }
  ]]);

  assert.deepStrictEqual(
    getPendingCodesForTarget(
      [activeCode],
      existingCodes,
      'bot-a:channel:channel-a',
      legacyTargetId
    ),
    []
  );
});

test('case-insensitive codes and padded channel/thread IDs do not duplicate notifications', () => {
  const existingCodes = new Map([['nap:ZZZY2ANNIV', activeCode]]);
  assert.deepStrictEqual(
    getCodesToNotify([{ game: 'nap', code: ' zzzy2anniv ', status: 'OK' }], existingCodes),
    []
  );

  const targets = getCodeDeliveryTargets({
    guildId: 'guild-a',
    channel: ' 123456789012345678 ',
    forumThreads: { zzz: '123456789012345678' }
  }, {
    autoSendOptions: { channel: true, threads: true }
  }, 'nap', 'bot-a');
  assert.deepStrictEqual(targets.map(target => target.id), ['bot-a:channel:123456789012345678']);
});

test('isDefiniteUnsentError keeps claims on ambiguous network or 5xx timeouts', () => {
  assert.strictEqual(isDefiniteUnsentError({ code: 50013 }), true);
  assert.strictEqual(isDefiniteUnsentError({ code: 10003 }), true);
  assert.strictEqual(isDefiniteUnsentError({ code: 50083 }), true);
  assert.strictEqual(isDefiniteUnsentError({ status: 403 }), true);
  assert.strictEqual(isDefiniteUnsentError({ status: 502 }), false);
  assert.strictEqual(isDefiniteUnsentError({ status: 429 }), false);
  assert.strictEqual(isDefiniteUnsentError(new Error('This operation was aborted')), false);
});

test('concurrent buildEmbedForGameAndLang calls for the same non-English language do not race on cache keys', async () => {
  const [genshinResult, hsrResult] = await Promise.all([
    buildEmbedForGameAndLang('genshin', 'vi', [
      { code: 'GENSHIN1', rewards: '60 Primogem' }
    ]),
    buildEmbedForGameAndLang('hkrpg', 'vi', [
      { code: 'HSR1', rewards: '60 Stellar Jade' }
    ])
  ]);

  const genshinJson = genshinResult.embed.toJSON();
  const hsrJson = hsrResult.embed.toJSON();
  assert.ok(genshinJson.title.includes('Mã code mới cho Genshin Impact'));
  assert.ok(hsrJson.title.includes('Mã code mới cho Honkai: Star Rail'));
  assert.ok(genshinJson.description.includes('Nhấn để nhận'));
  assert.ok(hsrJson.description.includes('Nhấn để nhận'));
  assert.ok(genshinJson.footer.text.includes('Hỗ trợ'));
  assert.ok(hsrJson.footer.text.includes('Hỗ trợ'));
});

test('buildEmbedForGameAndLang URL-encodes codes and clamps oversized descriptions to 4096 chars', async () => {
  const manyCodes = Array.from({ length: 80 }, (_, index) => ({
    code: `CODE+${index}`,
    rewards: '60 Primogem; 10,000 Mora'
  }));
  const { embed } = await buildEmbedForGameAndLang('genshin', 'en', manyCodes);
  const json = embed.toJSON();

  assert.ok(json.description.includes('?code=CODE%2B0'));
  assert.ok(json.description.length <= 4096);
  assert.ok(json.description.endsWith('...'));
});

test('inspectShardChannelPermissions flags deleted text channels on owning shard without rejecting swept threads', () => {
  const guild = {
    id: 'guild-1',
    channels: { cache: new Map() },
    members: { me: { id: 'bot-1' } }
  };
  const shardClient = {
    user: { id: 'bot-1' },
    guilds: { cache: new Map([['guild-1', guild]]) },
    channels: { cache: new Map() }
  };

  const result = inspectShardChannelPermissions(shardClient, {
    channels: [
      { guildId: 'guild-1', channelId: 'deleted-channel-1', type: 'channel' },
      { guildId: 'guild-1', channelId: 'swept-thread-1', type: 'thread' },
      { guildId: 'other-shard-guild', channelId: 'remote-channel-1', type: 'channel' }
    ]
  });

  assert.deepStrictEqual(result, [
    { channelId: 'deleted-channel-1', reason: 'missing_channel' }
  ]);
});

test('Petit Planet regular code delivery targets planetRole, planet thread, and in-game embed', async () => {
  const targets = getCodeDeliveryTargets({
    guildId: 'guild-p',
    channel: 'channel-p',
    planetRole: 'role-planet',
    forumThreads: { planet: 'thread-planet' }
  }, {
    autoSendOptions: { channel: true, threads: true }
  }, 'hyg', 'bot-a');

  assert.deepStrictEqual(
    targets.map(target => target.id),
    ['bot-a:channel:channel-p', 'bot-a:thread:thread-planet']
  );
  assert.deepStrictEqual(targets.map(target => target.roleId), ['role-planet', 'role-planet']);

  const { embed } = await buildEmbedForGameAndLang('hyg', 'vi', [
    { code: 'PTPL1204', rewards: 'Curio Sea Whistle ×10' }
  ]);
  const json = embed.toJSON();
  assert.ok(json.title.includes('<:pp:1577218067455287440>'));
  assert.ok(json.title.includes('Petit Planet'));
  assert.ok(json.description.includes('**PTPL1204**'));
  assert.ok(json.description.includes('https://planet.hoyoverse.com/en-us/redeem?code=PTPL1204'));
  assert.ok(json.description.includes('Còi Biển Kỳ Vật ×10'));
});
