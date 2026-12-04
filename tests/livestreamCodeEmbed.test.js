const test = require('node:test');
const assert = require('node:assert');
const { buildCodesEmbed } = require('../utils/livestream/livestreamDistribution');

test('livestream rewards use vertical fields and the centralized footer', async () => {
  const embed = await buildCodesEmbed('nap', {
    version: '3.1',
    bannerUrl: null,
    codes: [{
      code: 'ZZZTEST',
      title: "Denny30000;Senior Investigator Log2",
      expireAt: 0
    }]
  }, null, {
    fetchEventsBanner: async () => null
  });
  const data = embed.toJSON();

  assert.strictEqual(data.fields[0].inline, false);
  assert.match(
    data.fields[0].value,
    /\[Click to Redeem\]\(https:\/\/zenless\.hoyoverse\.com\/redemption\?code=ZZZTEST\)/
  );
  assert.match(
    data.fields[0].value,
    /Reward: Denny ×30,000; Senior Investigator Log ×2/
  );
  assert.strictEqual(
    data.footer.text,
    'Support: github.com/sponsors/chiraitori | chiraitori.dev'
  );
});

test('Petit Planet livestream embed shows custom emoji and official web redeem link', async () => {
  const embed = await buildCodesEmbed('hyg', {
    version: '1.0',
    bannerUrl: null,
    codes: [{
      code: 'PTPL1204',
      title: 'Curio Sea Whistle ×10',
      expireAt: 0
    }]
  }, null, {
    fetchEventsBanner: async () => null
  });
  const data = embed.toJSON();

  assert.match(data.title, /<:pp:1577218067455287440>/);
  assert.match(data.title, /Petit Planet/);
  assert.match(data.fields[0].value, /`PTPL1204`/);
  assert.match(data.fields[0].value, /https:\/\/planet\.hoyoverse\.com\/en-us\/redeem\?code=PTPL1204/);
  assert.match(data.fields[0].value, /Curio Sea Whistle ×10/);
  assert.match(data.fields[1].value, /https:\/\/planet\.hoyoverse\.com\/en-us\/redeem/);
});
