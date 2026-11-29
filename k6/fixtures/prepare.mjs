import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { integer, passProduct, targetUrl, verifyConfirmation } from '../config.js';

// Confirm the target before creating any rows, then size the fixture pools.
const baseUrl = targetUrl(process.env.BASE_URL);
verifyConfirmation(process.env, baseUrl);

const orgCount = integer(process.env.ORGS, 'ORGS', 4, 1, 100);
const gymsPerOrg = integer(process.env.GYMS_PER_ORG, 'GYMS_PER_ORG', 2, 1, 100);
const staffPerGym = integer(process.env.STAFF_PER_GYM, 'STAFF_PER_GYM', 4, 1, 5342);
const membersPerGym = integer(process.env.MEMBERS_PER_GYM, 'MEMBERS_PER_GYM', 40, 2, 10000);
const limitedPerGym = integer(
  process.env.LIMITED_PASSES_PER_GYM,
  'LIMITED_PASSES_PER_GYM',
  Math.min(8, membersPerGym),
  1,
  membersPerGym,
);
const routesPerGym = integer(process.env.ROUTES_PER_GYM, 'ROUTES_PER_GYM', 12, 1, 500);

// A unique prefix lets you find this set later, including records from a failed prep.
const prefix = `k6-${randomBytes(6).toString('hex')}`;
const fixtureDir = new URL('../.local/', import.meta.url);
const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();

// Send a prep request and stop at the first unexpected status without logging the response body.
async function request(method, path, expected, body, token) {
  const url = baseUrl + path;
  const authorization = token ? await token() : null;
  let response;

  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error(`${method} ${path} failed to connect or timed out.`);
  }

  if (response.status !== expected) {
    await response.body?.cancel();
    throw new Error(`${method} ${path} returned ${response.status}, expected ${expected}.`);
  }

  const data = await response.text();
  return data ? JSON.parse(data) : undefined;
}

// Let Auth generate the user ID and hash the disposable password.
async function signup(label) {
  const credentials = {
    username: `${prefix}-${label}`,
    password: randomBytes(24).toString('hex'),
  };

  const { id } = await request('POST', '/api/auth/signup', 201, credentials);

  return { id, ...credentials };
}

// Cache an access token for prep and sign in again if setup takes longer than its lifetime.
function session({ username, password }) {
  let cached;
  let renewAt = 0;

  return async () => {
    if (Date.now() >= renewAt) {
      const { accessToken, expiresIn } = await request('POST', '/api/auth/login', 200, {
        username,
        password,
      });

      cached = accessToken;
      renewAt = Date.now() + Math.max(1, expiresIn - 30) * 1000;
    }

    return cached;
  };
}

// Report the first and last item, then update at least every 10 items or after a slow batch.
function countProgress(log, description, total) {
  let lastReport = performance.now();

  return completed => {
    const now = performance.now();

    if (completed === 1 || completed === total || completed % 10 === 0 || now - lastReport >= 5000) {
      log(`${description} ${completed}/${total}.`);
      lastReport = now;
    }
  };
}

// Build one gym's staff, members, pass pools, and climbing data in dependency order.
async function prepareGym(organizationId, admin, token, label, log) {
  log('Creating gym.');

  const organizationPath = `/api/organizations/${organizationId}`;
  const gymDetails = {
    name: `${prefix}-${label}`,
    address: '100 Test Street',
    city: 'Calgary',
    postalCode: 'T2P 1J9',
    country: 'CA',
    latitude: 51.045,
    longitude: -114.057,
    timezone: 'America/Edmonton',
  };
  const { id } = await request('POST', `${organizationPath}/gyms`, 201, gymDetails, token);
  const path = `/api/gyms/${id}`;

  // The org admin grants access before staff can issue passes or configure grading.
  log(`Creating and assigning ${staffPerGym} staff account(s).`);
  const staffProgress = countProgress(log, 'Staff accounts ready', staffPerGym);
  const staff = [];

  for (let index = 0; index < staffPerGym; index++) {
    const account = await signup(`${label}-staff-${index}`);
    await request('PUT', `${path}/staff/${account.id}`, 201, undefined, token);
    staff.push(account);
    staffProgress(staff.length);
  }

  log('Creating day-pass, 10-visit, and one-visit products.');

  const staffToken = session(staff[0]);
  const passPath = `${organizationPath}/passes`;
  const dayProduct = passProduct(`${label} Day Pass`, 'DAY_PASS');
  const visitProduct = passProduct(`${label} 10 Visits`, 'VISIT_PASS', 10);
  const lastVisitProduct = passProduct(`${label} One Visit`, 'VISIT_PASS', 1);

  const day = await request('POST', passPath, 201, dayProduct, token);
  const visit = await request('POST', passPath, 201, visitProduct, token);
  const last = await request('POST', passPath, 201, lastVisitProduct, token);

  // Keep the issued user-pass ID, which is what a check-in submits.
  const issue = async (passId, userId) => {
    const issuePath = `${path}/passes/${passId}/user-passes`;
    const pass = await request('POST', issuePath, 201, { userId, expiresAt }, staffToken);

    return pass.id;
  };

  log(`Creating ${membersPerGym} members and issuing their passes.`);
  const memberProgress = countProgress(log, 'Members with passes ready', membersPerGym);
  const members = [];
  const unlimited = [];
  const limited = [];

  // Give every member an unlimited pass and a subset a visit-limited pass.
  for (let index = 0; index < membersPerGym; index++) {
    const member = await signup(`${label}-member-${index}`);
    members.push(member);
    unlimited.push(await issue(day.id, member.id));

    if (index < limitedPerGym) {
      limited.push(await issue(visit.id, member.id));
    }

    memberProgress(members.length);
  }

  // Reserve a separate single-visit pass for the concurrent double-scan journey.
  log('Issuing the final-visit pass for the double-scan journey.');
  const lastVisitPassId = await issue(last.id, members[0].id);

  // Create and select a grading system before adding routes that refer to its grade.
  log('Setting up the grading system and climbing wall.');
  const gradingSystemsPath = `${path}/grading-systems`;
  const gradingSystem = { name: `${label} Boulder Grades` };
  const system = await request('POST', gradingSystemsPath, 201, gradingSystem, staffToken);
  const gradesPath = `${gradingSystemsPath}/${system.id}/grades`;
  const gradeDetails = { label: 'V2', sortOrder: 2 };
  const grade = await request('POST', gradesPath, 201, gradeDetails, staffToken);

  const selection = { gradingSystemId: system.id };
  await request('PUT', `${path}/grading-system`, 200, selection, staffToken);

  const wallDetails = { name: 'Boulder wall', discipline: 'BOULDER' };
  const wall = await request('POST', `${path}/walls`, 201, wallDetails, token);
  const routesPath = `${path}/walls/${wall.id}/routes`;

  log(`Creating ${routesPerGym} climbing route(s).`);
  const routeProgress = countProgress(log, 'Routes ready', routesPerGym);

  for (let index = 0; index < routesPerGym; index++) {
    await request('POST', routesPath, 201, {
      name: `Boulder ${index + 1}`,
      gradeId: grade.id,
      colour: 'Blue',
      setterId: admin.id,
      holdColour: 'Blue',
    }, token);
    routeProgress(index + 1);
  }

  log('Gym fixtures ready.');

  return {
    id,
    organizationId,
    admin,
    staff,
    members,
    unlimited,
    limited,
    lastVisitPassId,
    dayPassId: day.id,
  };
}

// Run prep sequentially outside k6 so fixture writes stay outside the benchmark.
const startedAt = performance.now();

try {
  console.log(`Preparing disposable fixture set ${prefix}.`);
  console.log(`Planned setup: ${orgCount} organization(s), ${gymsPerOrg} gym(s) per organization, `
    + `${staffPerGym} staff and ${membersPerGym} members per gym.`);

  const gyms = [];

  for (let org = 0; org < orgCount; org++) {
    const orgProgress = `Organization ${org + 1}/${orgCount}`;
    console.log(`[${orgProgress}] Creating the admin account and organization.`);

    const admin = await signup(`org-${org}-admin`);
    const token = session(admin);
    const organization = { name: `${prefix}-org-${org}` };
    const { id } = await request('POST', '/api/organizations', 201, organization, token);

    for (let gym = 0; gym < gymsPerOrg; gym++) {
      const logGym = message => console.log(`  [${orgProgress}, gym ${gym + 1}/${gymsPerOrg}] ${message}`);
      gyms.push(await prepareGym(id, admin, token, `o${org}-g${gym}`, logGym));
    }
  }

  // Only publish a fixture file once every gym is ready. It contains credentials and IDs.
  console.log(`All ${gyms.length} gym(s) ready. Writing the local fixture file.`);

  await mkdir(fixtureDir, { recursive: true, mode: 0o700 });
  const filename = `fixtures-${prefix}.json`;
  const fixture = { baseUrl, prefix, expiresAt, gyms };

  await writeFile(new URL(filename, fixtureDir), JSON.stringify(fixture), {
    flag: 'wx',
    mode: 0o600,
  });

  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.log(`Fixture prep finished in ${seconds}s.`);
  console.log(`Fixture file ready at .local/${filename}.`);
} catch (error) {
  console.error(
    `Fixture set ${prefix} is incomplete. Its records may remain in the deployment. ${error.message}`,
  );
  process.exitCode = 1;
}
