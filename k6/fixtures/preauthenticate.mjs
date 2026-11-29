import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { gymIndexesForScope, verifyAtelierJourney, verifyTokenLifetime } from '../atelier-config.js';
import { targetUrl, verifyConfirmation } from '../config.js';
import { loadProfile } from '../profiles.js';

// Prepare one token per disposable account in a separate process phase before k6 starts.
export async function preauthenticate(env) {
  const baseUrl = targetUrl(env.BASE_URL);
  verifyConfirmation(env, baseUrl);
  const journey = env.JOURNEY || 'mixed';
  verifyAtelierJourney(journey);
  const profile = loadProfile(env, journey, true);
  const fixturePath = env.FIXTURES || '';
  if (!/^\.local\/fixtures-k6-[a-f0-9]{12}\.json$/.test(fixturePath)) {
    throw new Error('Set FIXTURES to the disposable fixture file printed by prepare.');
  }

  const fixture = JSON.parse(await readFile(new URL(`../${fixturePath}`, import.meta.url), 'utf8'));
  const { prefix, expiresAt } = fixture;
  if (fixture.baseUrl !== baseUrl || !/^k6-[a-f0-9]{12}$/.test(prefix)) {
    throw new Error('Fixture target or disposable prefix does not match the configured run.');
  }
  if (!(Date.parse(expiresAt) > Date.now() + profile.runMs)) {
    throw new Error('Fixture passes will expire before this benchmark ends. Prepare a fresh set.');
  }

  const gyms = gymIndexesForScope(fixture.gyms, env.GYM_SCOPE || 'all').map(index => fixture.gyms[index]);
  const accounts = new Map();
  for (const gym of gyms) {
    for (const account of [gym.admin, ...gym.staff, ...gym.members]) {
      accounts.set(account.id, account);
    }
  }

  let earliestExpiry = Infinity;
  const tokens = new Map();
  console.log(`Atelier-only prep: signing in ${accounts.size} disposable account(s) before k6 starts.`);

  for (const [id, account] of accounts) {
    const token = await signIn(baseUrl, prefix, account);
    verifyTokenLifetime(token.expiresAt, profile);
    earliestExpiry = Math.min(earliestExpiry, token.expiresAt);
    tokens.set(id, { id, accessToken: token.accessToken });
    if (tokens.size % 25 === 0 || tokens.size === accounts.size) {
      console.log(`Atelier-only prep: ${tokens.size}/${accounts.size} JWTs ready.`);
    }
  }

  // Recheck the oldest token after all logins. Sequential preparation can take several minutes.
  verifyTokenLifetime(earliestExpiry, profile);
  const preparedGyms = gyms.map(({ admin, staff, members, ...gym }) => ({
    ...gym,
    admin: tokens.get(admin.id),
    staff: staff.map(account => tokens.get(account.id)),
    members: members.map(account => tokens.get(account.id)),
  }));
  const path = `.local/atelier-tokens-${prefix}-${randomBytes(6).toString('hex')}.json`;
  const prepared = { baseUrl, prefix, expiresAt, tokenExpiresAt: earliestExpiry, gyms: preparedGyms };
  await writeFile(new URL(`../${path}`, import.meta.url), JSON.stringify(prepared), { flag: 'wx', mode: 0o600 });
  return path;
}

// Read only the JWT claims needed for the local deadline check. Atelier verifies the signature.
async function signIn(baseUrl, prefix, { id, username, password }) {
  if (!username?.startsWith(`${prefix}-`) || typeof password !== 'string') {
    throw new Error('Atelier pre-authentication requires disposable fixture credentials.');
  }

  let response;
  try {
    response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error('Auth could not be reached for fixture login.');
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`Auth returned HTTP ${response.status} during fixture login.`);
  }

  try {
    const { accessToken } = await response.json();
    const parts = accessToken.split('.');
    if (parts.length === 3) {
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (claims.iss === 'clmb-auth' && claims.sub === id && Number.isSafeInteger(claims.exp)) {
        return { accessToken, expiresAt: claims.exp * 1000 };
      }
    }
  } catch {
    // Do not include Auth response bodies, which can contain tokens, in errors.
  }
  throw new Error('Auth did not return a valid access JWT for the fixture account.');
}
