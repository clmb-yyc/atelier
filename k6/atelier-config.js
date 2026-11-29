const atelierJourneys = ['mixed', 'check-in', 'issue-pass', 'walk-in', 'pass-reads', 'operations', 'admin-pass'];

// Keep the isolated runner limited to Atelier operations.
export function verifyAtelierJourney(journey) {
  if (!atelierJourneys.includes(journey)) {
    throw new Error(`Atelier-only JOURNEY must be one of: ${atelierJourneys.join(', ')}.`);
  }
}

export function gymIndexesForScope(gyms, scope) {
  if (!['all', 'one-gym', 'one-org'].includes(scope)) {
    throw new Error('GYM_SCOPE must be all, one-gym, or one-org.');
  }
  if (!Array.isArray(gyms) || !gyms.length) {
    throw new Error('Fixture file is missing gyms.');
  }
  if (scope === 'one-gym') {
    return [0];
  }
  return gyms.map((_, index) => index).filter(index =>
    scope === 'all' || gyms[index].organizationId === gyms[0].organizationId);
}

// Include the full workload, graceful stop, and a minute for clock skew and startup.
export function jwtDeadline(profile, now = Date.now()) {
  return now + profile.runMs + 60_000;
}

export function verifyTokenLifetime(expiresAt, profile, now = Date.now()) {
  if (!Number.isFinite(expiresAt) || expiresAt <= jwtDeadline(profile, now)) {
    throw new Error('A prepared JWT expires too soon. Start with fresh tokens, a shorter profile, or set '
      + 'AUTH_ACCESS_TOKEN_TTL on the restricted benchmark Auth task for a longer run.');
  }
}
