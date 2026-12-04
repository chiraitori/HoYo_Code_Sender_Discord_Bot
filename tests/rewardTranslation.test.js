const test = require('node:test');
const assert = require('node:assert');
const {
  formatRewardItems,
  parseRewardItems,
  translateRewardItem
} = require('../utils/games/dictionary');
const {
  clearRewardTranslationCache,
  translateRewardWithAi
} = require('../utils/games/aiRewardTranslator');

test('semicolon rewards keep the compact Discord style', () => {
  const items = parseRewardItems(
    "Mora10000;adventurer's experience10;Mystic Enhancement Ore5"
  ).map(item => ({
    ...item,
    name: translateRewardItem(item.name, 'vi').text
  }));

  assert.strictEqual(
    formatRewardItems(items),
    'Mora ×10,000; EXP Nhà Mạo Hiểm ×10; Quặng Cường Hóa Thần Bí ×5'
  );
});

test('commas inside quantities are not treated as reward separators', () => {
  assert.deepStrictEqual(
    parseRewardItems('Denny30,000, Polychrome ×300'),
    [
      { name: 'Denny', quantity: '30,000' },
      { name: 'Polychrome', quantity: '300' }
    ]
  );
  assert.deepStrictEqual(
    parseRewardItems('30,000 Denny, 300 Polychrome, 3 Senior Investigator Log, 2 W-Engine Battery'),
    [
      { name: 'Denny', quantity: '30,000' },
      { name: 'Polychrome', quantity: '300' },
      { name: 'Senior Investigator Log', quantity: '3' },
      { name: 'W-Engine Battery', quantity: '2' }
    ]
  );
  assert.strictEqual(
    formatRewardItems(
      parseRewardItems('100 Primogems, 50,000 Mora').map(item => ({
        ...item,
        name: translateRewardItem(item.name, 'vi').text
      }))
    ),
    'Nguyên Thạch ×100; Mora ×50,000'
  );
});

test('plus-separated rewards are displayed as separate items', () => {
  assert.deepStrictEqual(
    parseRewardItems("Mora ×10,000 + Hero's Wit ×5"),
    [
      { name: 'Mora', quantity: '10,000' },
      { name: "Hero's Wit", quantity: '5' }
    ]
  );
});

test('AI translates only unknown item names and preserves quantities', async () => {
  const previousApiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  clearRewardTranslationCache();
  let requestCount = 0;
  const httpClient = {
    async post(url, body) {
      requestCount++;
      assert.strictEqual(
        url,
        'https://generativelanguage.googleapis.com/v1beta/models/'
          + 'gemini-3.5-flash-lite:generateContent'
      );
      assert.strictEqual(
        body.generationConfig.responseMimeType,
        'application/json'
      );
      assert.strictEqual(
        body.generationConfig.responseJsonSchema.type,
        'object'
      );
      return {
        data: {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  translations: [{
                    source: 'Mystery Token',
                    translated: 'Vé Bí Ẩn'
                  }]
                })
              }]
            }
          }]
        }
      };
    }
  };

  try {
    assert.strictEqual(
      await translateRewardWithAi('Mystery Token2', 'vi', httpClient),
      'Vé Bí Ẩn ×2'
    );
    assert.strictEqual(
      await translateRewardWithAi('Mystery Token2', 'vi', httpClient),
      'Vé Bí Ẩn ×2'
    );
    assert.strictEqual(requestCount, 1);
  } finally {
    if (previousApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = previousApiKey;
    }
    clearRewardTranslationCache();
  }
});

test('missing AI configuration keeps the dictionary fallback usable', async () => {
  const previousApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  clearRewardTranslationCache();

  try {
    assert.strictEqual(
      await translateRewardWithAi('Unknown Material3', 'vi'),
      'Unknown Material ×3'
    );
  } finally {
    if (previousApiKey !== undefined) {
      process.env.GEMINI_API_KEY = previousApiKey;
    }
    clearRewardTranslationCache();
  }
});

test('retries with fallback Gemini model when primary model returns 503 high demand', async () => {
  const previousApiKey = process.env.GEMINI_API_KEY;
  const previousModel = process.env.GEMINI_REWARD_MODEL;
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.GEMINI_REWARD_MODEL = 'gemini-flash-lite-latest';
  clearRewardTranslationCache();

  const calledUrls = [];
  const httpClient = {
    async post(url) {
      calledUrls.push(url);
      if (calledUrls.length === 1) {
        const err = new Error('Request failed with status code 503');
        err.response = { status: 503, data: { error: { message: 'High demand' } } };
        throw err;
      }
      return {
        data: {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  translations: [{ source: 'Fragile Resin', translated: 'Nhựa Dễ Vỡ' }]
                })
              }]
            }
          }]
        }
      };
    }
  };

  try {
    const result = await translateRewardWithAi('Fragile Resin ×2', 'vi', httpClient);
    assert.strictEqual(result, 'Nhựa Dễ Vỡ ×2');
    assert.strictEqual(calledUrls.length, 2);
    assert.ok(calledUrls[0].includes('gemini-flash-lite-latest:generateContent'));
    assert.ok(calledUrls[1].includes('gemini-3.5-flash:generateContent'));
  } finally {
    if (previousApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousApiKey;
    if (previousModel === undefined) delete process.env.GEMINI_REWARD_MODEL;
    else process.env.GEMINI_REWARD_MODEL = previousModel;
    clearRewardTranslationCache();
  }
});
