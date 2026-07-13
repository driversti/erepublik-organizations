import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseOrg, is404, isRetryableError } from '../lib/fetch.js';

describe('parseOrg', () => {
  test('maps citizen + org accounts into a flat row', () => {
    const data = {
      citizen: { id: 5, name: 'Org', created_at: '2008-01-01', is_alive: true, avatar: 'a.png' },
      isBanned: false,
      aboutMe: 'hi',
      location: { citizenshipCountry: { name: 'France' } },
      organization: { accounts: [{ type: 'currency', amount: 100 }, { type: 'gold', amount: 2.5 }] },
      newspaper: { id: 7, name: 'News' },
      friends: { number: 4 },
    };
    const org = parseOrg(data);
    assert.equal(org.id, 5);
    assert.equal(org.is_alive, 1);
    assert.equal(org.is_banned, 0);
    assert.equal(org.country, 'France');
    assert.equal(org.currency, 100);
    assert.equal(org.gold, 2.5);
    assert.equal(org.friends_count, 4);
  });

  test('defaults missing accounts to null', () => {
    const org = parseOrg({ citizen: { id: 1, name: 'X', is_alive: false }, organization: {} });
    assert.equal(org.currency, null);
    assert.equal(org.gold, null);
    assert.equal(org.is_alive, 0);
  });
});

describe('error classifiers', () => {
  test('is404 true only for 404 responses', () => {
    assert.equal(is404({ response: { statusCode: 404 } }), true);
    assert.equal(is404({ response: { statusCode: 500 } }), false);
    assert.equal(is404({}), false);
  });

  test('isRetryableError true for 403/429/5xx and network errors', () => {
    assert.equal(isRetryableError({ response: { statusCode: 403 } }), true);
    assert.equal(isRetryableError({ response: { statusCode: 429 } }), true);
    assert.equal(isRetryableError({ response: { statusCode: 503 } }), true);
    assert.equal(isRetryableError({ code: 'ETIMEDOUT' }), true);
    assert.equal(isRetryableError({ response: { statusCode: 404 } }), false);
  });
});
