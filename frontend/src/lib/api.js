const BASE = '/api';

async function get(path) {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

export function getOrgs({ page = 1, limit = 50, search = '', country = '', alive = false, sort = 'currency', order = 'desc' } = {}) {
  const params = new URLSearchParams({ page, limit, sort, order });
  if (search)  params.set('search', search);
  if (country) params.set('country', country);
  if (alive)   params.set('alive', '1');
  return get(`/orgs?${params}`);
}

export function getOrg(id) {
  return get(`/orgs/${id}`);
}

export function getCountries() {
  return get('/countries');
}

export function getStats() {
  return get('/stats');
}

export function getStatsCountries() {
  return get('/stats/countries');
}

export function getStatsWealth() {
  return get('/stats/wealth');
}

export function getStatsTimeline() {
  return get('/stats/timeline');
}

export async function runSnapshot(password) {
  const res = await fetch(`${BASE}/snapshot/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

export function getSnapshotStatus() {
  return get('/snapshot/status');
}
