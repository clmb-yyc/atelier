import { integer } from './config.js';

// Translate the selected profile into a k6 executor, stage timings, and peak VU count.
export function loadProfile(env, journey, atelierOnly = false) {
  const profile = env.PROFILE || 'smoke';

  if (!['smoke', 'load', 'stress', 'soak'].includes(profile)) {
    throw new Error('PROFILE must be smoke, load, stress, or soak.');
  }

  if (journey === 'double-scan' && profile !== 'smoke') {
    throw new Error('double-scan consumes a one-visit pass and requires the smoke profile.');
  }

  if (profile === 'smoke') {
    // Give smoke enough iterations to cover both branches of each read or onboarding journey.
    const twoIterations = ['onboard-staff', 'pass-reads', 'operations'].includes(journey);
    const mixedIterations = atelierOnly ? 7 : 8;
    const iterations = journey === 'mixed' ? mixedIterations : (twoIterations ? 2 : 1);

    return {
      profile,
      vus: 1,
      rampMs: 0,
      holdMs: Infinity,
      runMs: 210000,
      scenario: {
        executor: 'shared-iterations',
        vus: 1,
        iterations,
        maxDuration: '3m',
      },
    };
  }

  const isSoak = profile === 'soak';
  const vus = integer(env.VUS, 'VUS', isSoak ? 5342 : 10, 1, 5342);
  const requiresHighLoadOptIn = profile === 'stress' || isSoak || vus > 100;

  if (requiresHighLoadOptIn && env.ALLOW_HIGH_LOAD !== 'yes') {
    throw new Error('Set ALLOW_HIGH_LOAD=yes for stress, soak, or a run above 100 VUs.');
  }

  const holdMinutes = integer(
    env.HOLD_MINUTES,
    'HOLD_MINUTES',
    isSoak ? 60 : 3,
    isSoak ? 60 : 1,
    1440,
  );

  // Stress makes several increases before the hold. Load and soak ramp directly to the peak.
  const rampTargets = profile === 'stress'
    ? [Math.ceil(vus / 4), Math.ceil(vus / 2), Math.ceil(vus * 0.75), vus]
    : [vus];

  const rampMs = rampTargets.length * 60000;
  const holdMs = holdMinutes * 60000;
  return {
    profile,
    vus,
    rampMs,
    holdMs,
    runMs: rampMs + holdMs + 80000,
    scenario: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        ...rampTargets.map(target => ({ target, duration: '1m' })),
        { target: vus, duration: `${holdMinutes}m` },
        { target: 0, duration: '1m' },
      ],
      gracefulRampDown: '20s',
      gracefulStop: '20s',
    },
  };
}
