import { check } from 'k6';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

export const businessRejections = new Counter('business_rejections');

// k6 isolates module state per VU, so refresh tokens stay with their own sessions.
const sessions = new Map();

// Tag requests by operation instead of URL so fixture IDs do not create extra metric series.
export function params(ctx, op, expected, token, needsBody = false) {
  return {
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    redirects: 0,
    timeout: '10s',
    responseType: needsBody ? 'text' : 'none',
    responseCallback: http.expectedStatuses(...expected),
    tags: {
      name: op,
      operation: op,
      journey: ctx.journey,
      phase: ctx.phase,
    },
  };
}

// Send one API request and check its status and, when requested, its JSON body.
export function request(ctx, op, method, path, status, { body, token, validate } = {}) {
  if (ctx.atelierOnly && (!path.startsWith('/api/') || path.startsWith('/api/auth/'))) {
    throw new Error('Only Atelier API requests are allowed in the isolated workload.');
  }

  const payload = body === undefined ? null : JSON.stringify(body);
  const requestParams = params(ctx, op, [status], token, Boolean(validate));
  const response = http.request(method, ctx.baseUrl + path, payload, requestParams);

  let data = null;

  if (response.status === status && validate) {
    try {
      const decoded = response.json();

      if (validate(decoded)) {
        data = decoded;
      }
    } catch {
      // The response check below records malformed JSON as a journey failure.
    }
  }

  const ok = check(response, {
    [op]: () => response.status === status && (!validate || data !== null),
  }, {
    operation: op,
    journey: ctx.journey,
    phase: ctx.phase,
  });

  return { ok, data };
}

// Login and refresh return the same token payload and use the same validation.
function auth(ctx, operation, body) {
  return request(ctx, operation, 'POST', `/api/auth/${operation}`, 200, {
    body,
    validate: data => Boolean(data?.accessToken && data.refreshToken && data.expiresIn > 0),
  });
}

// Start a fresh session so login traffic is measured even if the VU already has a token.
export function signIn(ctx, { username, password }) {
  return auth(ctx, 'login', { username, password }).data;
}

// Exchange the current refresh token for a new token pair.
export function refresh(ctx, { refreshToken }) {
  return auth(ctx, 'refresh', { refreshToken }).data;
}

// Reuse each account's session within this VU and refresh shortly before expiry.
export function tokenFor(ctx, account) {
  if (ctx.atelierOnly) {
    if (!account.accessToken) {
      throw new Error('Missing pre-authenticated JWT for the Atelier journey.');
    }
    return account.accessToken;
  }

  const previous = sessions.get(account.id);

  if (previous && Date.now() < previous.renewAt) {
    return previous.accessToken;
  }

  const tokens = previous ? refresh(ctx, previous) : signIn(ctx, account);

  if (!tokens) {
    // The caller records this journey as failed. The next journey can sign in again.
    sessions.delete(account.id);
    return null;
  }

  sessions.set(account.id, {
    ...tokens,
    renewAt: Date.now() + Math.max(1, tokens.expiresIn - 30) * 1000,
  });

  return tokens.accessToken;
}
