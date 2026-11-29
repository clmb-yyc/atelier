import { sleep } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import { Counter, Rate } from 'k6/metrics';
import { gymIndexesForScope, verifyAtelierJourney, verifyTokenLifetime } from './atelier-config.js';
import { integer, targetUrl, verifyConfirmation } from './config.js';
import { journeys } from './journeys.js';
import { loadProfile } from './profiles.js';

// Validate all run settings before k6 allocates VUs or sends requests.
const baseUrl = targetUrl(__ENV.BASE_URL);
verifyConfirmation(__ENV, baseUrl);
const suite = __ENV.BENCHMARK_SUITE || 'mixed';
if (!['mixed', 'atelier-only'].includes(suite)) {
  throw new Error('BENCHMARK_SUITE must be mixed or atelier-only.');
}
const atelierOnly = suite === 'atelier-only';

const journey = __ENV.JOURNEY || 'mixed';

if (journey !== 'mixed' && !Object.prototype.hasOwnProperty.call(journeys, journey)) {
  throw new Error(`JOURNEY must be mixed or one of: ${Object.keys(journeys).join(', ')}.`);
}
if (atelierOnly) {
  verifyAtelierJourney(journey);
}
const profile = loadProfile(__ENV, journey, atelierOnly);
const selection = __ENV.GYM_SCOPE || 'all';

if (!['all', 'one-gym', 'one-org'].includes(selection)) {
  throw new Error('GYM_SCOPE must be all, one-gym, or one-org.');
}
const thinkMin = integer(__ENV.THINK_MIN_SECONDS, 'THINK_MIN_SECONDS', 2, 1, 300);
const thinkMax = integer(
  __ENV.THINK_MAX_SECONDS,
  'THINK_MAX_SECONDS',
  Math.max(8, thinkMin),
  thinkMin,
  300,
);

const fixturePath = __ENV.FIXTURES || '';

const fixturePattern = atelierOnly
  ? /^\.local\/atelier-tokens-k6-[a-f0-9]{12}-[a-f0-9]{12}\.json$/
  : /^\.local\/fixtures-k6-[a-f0-9]{12}\.json$/;
if (!fixturePattern.test(fixturePath)) {
  throw new Error(atelierOnly ? 'Start the Atelier-only benchmark with cli.mjs run-atelier.'
    : 'Set FIXTURES to the .local/fixtures-k6-<id>.json path printed by fixture prep.');
}

// Share fixtures across VUs. The first item holds run metadata, followed by one item per gym.
const fixtures = new SharedArray('clmb gym fixtures', () => {
  const { baseUrl: preparedUrl, prefix, expiresAt, gyms, tokenExpiresAt } = JSON.parse(open(fixturePath));

  if (preparedUrl !== baseUrl) {
    throw new Error('Fixture target does not match BASE_URL.');
  }

  if (!/^k6-[a-f0-9]{12}$/.test(prefix) || !Array.isArray(gyms) || !gyms.length) {
    throw new Error('Fixture file is missing the generated run prefix or gyms.');
  }
  if (!(Date.parse(expiresAt) > Date.now() + profile.runMs)) {
    throw new Error('Fixture passes will expire before the run finishes. Prepare a new set.');
  }
  // Narrow the same fixture set to one gym or one organization for contention comparisons.
  const selectedIndexes = gymIndexesForScope(gyms, selection);
  return [{ prefix, selectedIndexes, tokenExpiresAt }, ...gyms];
});

const { prefix, selectedIndexes, tokenExpiresAt } = fixtures[0];

// Track end-to-end actions separately from individual HTTP requests. A walk-in uses both endpoints.
const attempted = new Counter('journeys_started');
const completed = new Counter('journeys_completed');
const failures = new Rate('journey_failed');
const budgets = {
  check_in: 500,
  login: 1000,
  issue_pass: 1000,
};

// Evaluate steady traffic independently of ramp-up and cooldown.
const scope = '{phase:plateau}';
const plateauErrorLimit = profile.profile === 'smoke' ? 'rate==0' : 'rate<0.01';
const thresholds = {
  [`http_reqs${scope}`]: ['count>0'],
  [`journeys_started${scope}`]: ['count>0'],
  [`journeys_completed${scope}`]: ['count>0'],
  [`http_req_failed${scope}`]: [plateauErrorLimit],
  [`journey_failed${scope}`]: [plateauErrorLimit],
};
if (atelierOnly) {
  thresholds[`http_req_duration${scope}`] = ['p(95)>=0'];
}
const operations = {
  mixed: [
    'check_in',
    'issue_pass',
    'list_member_passes',
    'list_pass_catalog',
    'list_routes',
    'selected_grading_system',
  ],
  'check-in': ['check_in'],
  'issue-pass': ['issue_pass'],
  'walk-in': ['issue_pass', 'check_in'],
  'pass-reads': ['list_member_passes', 'list_pass_catalog'],
  operations: ['list_routes', 'selected_grading_system'],
  'admin-pass': ['create_pass', 'list_pass_catalog', 'archive_pass'],
  'onboard-staff': ['signup', 'grant_org_admin', 'grant_gym_staff', 'list_routes'],
  'double-scan': ['check_in_last_visit'],
};

const authOperations = atelierOnly ? [] : ['login', 'refresh'];
for (const op of [...authOperations, ...(operations[journey] || [])]) {
  const limit = profile.profile !== 'smoke' && budgets[op];

  // Register the tagged submetric with the summary even when no latency budget is set.
  const metric = `http_req_duration{operation:${op},phase:plateau,expected_response:true}`;
  thresholds[metric] = [limit ? `p(95)<${limit}` : 'p(95)>=0'];
}

if (profile.profile === 'smoke') {
  const expected = profile.scenario.iterations;
  thresholds[`journeys_completed${scope}`] = [`count==${expected}`];
} else {
  // Stop a larger run if failures are severe after the first minute.
  thresholds.journey_failed = [{
    threshold: 'rate<0.05',
    abortOnFail: true,
    delayAbortEval: '1m',
  }];
}

// Keep stable operation names in reports and retain response bodies only when a check needs one.
export const options = {
  scenarios: {
    [`${atelierOnly ? 'atelier_only_' : ''}${journey.replaceAll('-', '_')}`]: profile.scenario,
  },
  tags: { suite },
  thresholds,
  discardResponseBodies: true,
  systemTags: ['name', 'method', 'status', 'error_code', 'expected_response', 'scenario', 'check'],
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

// Smoke explicitly visits each branch. Larger runs use a weighted cycle of 100 journey starts.
const allSmokeJourneys = [
  'check-in',
  'issue-pass',
  'walk-in',
  'login',
  'pass-reads',
  'pass-reads',
  'operations',
  'operations',
];
const smokeMix = atelierOnly ? allSmokeJourneys.filter(action => action !== 'login') : allSmokeJourneys;
const mix = [
  ...Array(atelierOnly ? 72 : 65).fill('check-in'),
  ...Array(atelierOnly ? 11 : 10).fill('issue-pass'),
  ...Array(atelierOnly ? 6 : 5).fill('walk-in'),
  ...Array(atelierOnly ? 0 : 10).fill('login'),
  ...Array(atelierOnly ? 8 : 7).fill('pass-reads'),
  ...Array(3).fill('operations'),
];
// k6 keeps these values private to each VU. Cache its gym and limit its use of visit-limited passes.
let gym;
let usedLimited = false;

// Create an ID shared by the run's VUs so onboarding can generate unique usernames across runs.
export function setup() {
  // Recheck after k6 initializes its VUs and before any measured request starts.
  if (atelierOnly) {
    verifyTokenLifetime(tokenExpiresAt, profile);
  }
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  console.log(
    `Run ${runId} | ${suite} | ${profile.profile} | ${journey} | ${profile.vus} peak VUs`
      + ` | ${selectedIndexes.length} gym(s) | fixtures ${prefix}`,
  );

  return runId;
}

// Run one user action, record whether it finished correctly, then pause before the next action.
export default function (runId) {
  const iteration = exec.scenario.iterationInTest;
  const sequence = exec.vu.iterationInScenario;
  const vuIndex = exec.vu.idInTest - 1;

  // Split VUs across gyms, then use their position at the gym to spread staff and member traffic.
  const gymSlot = vuIndex % selectedIndexes.length;
  gym ??= fixtures[selectedIndexes[gymSlot] + 1];
  const slot = Math.floor(vuIndex / selectedIndexes.length);
  const memberIndex = (slot + sequence) % gym.members.length;

  // Tag by the phase when the journey starts. Print the hold's UTC window for CloudWatch.
  const elapsed = Date.now() - exec.scenario.startTime;
  const plateauEndMs = profile.rampMs + profile.holdMs;
  const activePhase = elapsed < plateauEndMs ? 'plateau' : 'cooldown';
  const phase = elapsed < profile.rampMs ? 'ramp' : activePhase;

  if (iteration === 0 && Number.isFinite(profile.holdMs)) {
    const plateauStart = exec.scenario.startTime + profile.rampMs;
    const startUtc = new Date(plateauStart).toISOString();
    const endUtc = new Date(plateauStart + profile.holdMs).toISOString();
    console.log(`Plateau UTC: ${startUtc} to ${endUtc}`);
  }

  // A stride of 37 visits every slot in the 100-entry mix and avoids long runs of the same action.
  const mixedJourney = profile.profile === 'smoke'
    ? smokeMix[sequence]
    : mix[(vuIndex + sequence * 37) % mix.length];
  const selected = journey === 'mixed' ? mixedJourney : journey;

  let scanPassId = gym.unlimited[memberIndex];

  // Use each assigned limited pass once per run during the hold so it does not exhaust mid-run.
  if (selected === 'check-in' && phase === 'plateau' && !usedLimited && slot < gym.limited.length) {
    scanPassId = gym.limited[slot];
    usedLimited = true;
  }

  // Count the whole journey once even if it contains login, issuance, and a scan.
  const tags = { journey: selected, phase };
  attempted.add(1, tags);

  const ok = journeys[selected]({
    baseUrl,
    atelierOnly,
    ...tags,
    sequence,
    gym,
    staff: gym.staff[slot % gym.staff.length],
    member: gym.members[memberIndex],
    scanPassId,
    refreshNow: profile.profile === 'smoke' || (vuIndex + sequence) % 4 === 0,
    uniqueName: `${prefix}-${runId}-${iteration}`,
  });

  completed.add(ok ? 1 : 0, tags);
  failures.add(!ok, tags);

  // Add think time under load. Smoke just verifies the branches as quickly as possible.
  if (profile.profile !== 'smoke') {
    sleep(thinkMin + Math.random() * (thinkMax - thinkMin));
  }
}
