import { gotScraping } from 'got-scraping';

const API_URL = 'https://www.erepublik.com/en/main/citizen-profile-json-global/';

function isCloudflareResponse(body) {
  if (typeof body !== 'string') return false;
  return body.includes('Cloudflare') || body.includes('cf-browser-verification') || body.includes('challenge-platform');
}

export function parseOrg(data) {
  const accounts = data.organization?.accounts || [];
  const currency = accounts.find((a) => a.type === 'currency')?.amount ?? null;
  const gold = accounts.find((a) => a.type === 'gold')?.amount ?? null;

  return {
    id: data.citizen.id,
    name: data.citizen.name,
    created_at: data.citizen.created_at,
    is_alive: data.citizen.is_alive ? 1 : 0,
    is_banned: data.isBanned ? 1 : 0,
    avatar: data.citizen.avatar || null,
    about_me: data.aboutMe || null,
    country: data.location?.citizenshipCountry?.name || null,
    currency,
    gold,
    newspaper_id: data.newspaper?.id || null,
    newspaper_name: data.newspaper?.name || null,
    friends_count: data.friends?.number ?? null,
  };
}

export async function fetchOrg(id) {
  const response = await gotScraping.get(`${API_URL}${id}`, {
    responseType: 'json',
    timeout: { request: 15000 },
  });

  if (typeof response.body === 'string') {
    if (isCloudflareResponse(response.body)) {
      throw Object.assign(new Error('Cloudflare challenge detected'), { code: 'CLOUDFLARE' });
    }
    throw Object.assign(new Error('Non-JSON response'), { code: 'BAD_RESPONSE' });
  }

  return response.body;
}

export function isRetryableError(err) {
  if (err.code === 'CLOUDFLARE' || err.code === 'BAD_RESPONSE') return true;
  if (err.response) {
    const status = err.response.statusCode;
    return status === 403 || status === 429 || status >= 500;
  }
  return !err.response || err.code === 'ETIMEDOUT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND';
}

export function is404(err) {
  return err.response?.statusCode === 404;
}
