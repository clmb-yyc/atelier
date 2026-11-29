import { check } from 'k6';
import http from 'k6/http';
import { passProduct } from './config.js';
import { businessRejections, params, refresh, request, signIn, tokenFor } from './http.js';

// Check the minimum response shape when the journey needs a newly created record ID.
const hasId = data => Boolean(data?.id);

// Resolve the gym-scoped API prefix from the current fixture.
const gymPath = gym => `/api/gyms/${gym.id}`;

// Resolve the pass catalog prefix for the gym's organization.
const passPath = gym => `/api/organizations/${gym.organizationId}/passes`;

// Record a visit and verify the response identifies the scanned pass and gym.
function scan(ctx, gym, userPassId, token) {
  return request(ctx, 'check_in', 'POST', `${gymPath(gym)}/check-ins`, 201, {
    token,
    body: { userPassId },
    validate: data =>
      hasId(data) && data.userPassId === userPassId && data.gymId === gym.id,
  }).ok;
}

// Model a staffer scanning an existing member pass at the front desk.
function checkIn(ctx) {
  const token = tokenFor(ctx, ctx.staff);
  return Boolean(token && scan(ctx, ctx.gym, ctx.scanPassId, token));
}

// Issue an existing pass product. A walk-in immediately checks in using the returned ID.
function issuePass(ctx, walkIn = false) {
  const { gym, staff, member } = ctx;
  const token = tokenFor(ctx, staff);

  if (!token) {
    return false;
  }

  const path = `${gymPath(gym)}/passes/${gym.dayPassId}/user-passes`;
  const result = request(ctx, 'issue_pass', 'POST', path, 201, {
    token,
    body: {
      userId: member.id,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    },
    validate: data => hasId(data) && data.userId === member.id,
  });

  return result.ok && (!walkIn || scan(ctx, gym, result.data.id, token));
}

// Exercise a fresh Auth login and optionally refresh the resulting session.
function login(ctx) {
  const tokens = signIn(ctx, ctx.member);
  return Boolean(tokens && (!ctx.refreshNow || refresh(ctx, tokens)));
}

// Alternate between a member opening their passes and an admin opening the catalog.
function readPasses(ctx) {
  if (ctx.sequence % 2 === 0) {
    const token = tokenFor(ctx, ctx.member);

    if (!token) {
      return false;
    }

    return request(ctx, 'list_member_passes', 'GET', '/api/me/user-passes', 200, {
      token,
      validate: data => Array.isArray(data) && data.length > 0,
    }).ok;
  }

  const token = tokenFor(ctx, ctx.gym.admin);

  if (!token) {
    return false;
  }

  return request(ctx, 'list_pass_catalog', 'GET', passPath(ctx.gym), 200, {
    token,
    validate: data => Array.isArray(data) && data.some(pass => pass.id === ctx.gym.dayPassId),
  }).ok;
}

// Alternate between two staff reads using the routes and grading data prepared for the gym.
function readOperations(ctx) {
  const token = tokenFor(ctx, ctx.staff);

  if (!token) {
    return false;
  }

  const path = gymPath(ctx.gym);

  if (ctx.sequence % 2 === 0) {
    return request(ctx, 'list_routes', 'GET', `${path}/routes`, 200, {
      token,
      validate: data => Array.isArray(data) && data.length > 0,
    }).ok;
  }

  return request(ctx, 'selected_grading_system', 'GET', `${path}/grading-system`, 200, {
    token,
    validate: data => Boolean(data?.gradingSystemId),
  }).ok;
}

// Create a pass product, verify it appears in the catalog, and archive it.
function adminPass(ctx) {
  const token = tokenFor(ctx, ctx.gym.admin);

  if (!token) {
    return false;
  }

  const path = passPath(ctx.gym);
  const created = request(ctx, 'create_pass', 'POST', path, 201, {
    token,
    body: passProduct(ctx.uniqueName, 'DAY_PASS'),
    validate: hasId,
  });

  if (!created.ok) {
    return false;
  }

  const passId = created.data.id;
  const found = request(ctx, 'list_pass_catalog', 'GET', path, 200, {
    token,
    validate: data => Array.isArray(data) && data.some(pass => pass.id === passId && !pass.archivedAt),
  });

  // Archive the product even if the catalog check failed.
  const archived = request(ctx, 'archive_pass', 'DELETE', `${path}/${passId}`, 204, { token });

  return found.ok && archived.ok;
}

// Sign up an account, have an existing admin grant access, then verify the new role.
function onboardStaff(ctx) {
  const { gym } = ctx;
  const adminToken = tokenFor(ctx, gym.admin);

  if (!adminToken) {
    return false;
  }

  const account = {
    username: ctx.uniqueName,
    password: ctx.staff.password,
  };
  const created = request(ctx, 'signup', 'POST', '/api/auth/signup', 201, {
    body: account,
    validate: hasId,
  });

  if (!created.ok) {
    return false;
  }

  const newUserId = created.data.id;
  const organizationAdmin = ctx.sequence % 2 === 1;
  const operation = organizationAdmin ? 'grant_org_admin' : 'grant_gym_staff';
  const path = organizationAdmin
    ? `/api/organizations/${gym.organizationId}/admins/${newUserId}`
    : `${gymPath(gym)}/staff/${newUserId}`;

  const granted = request(ctx, operation, 'PUT', path, 201, {
    token: adminToken,
  });

  if (!granted.ok) {
    return false;
  }

  const tokens = signIn(ctx, account);

  if (!tokens) {
    return false;
  }

  return request(ctx, 'list_routes', 'GET', `${gymPath(gym)}/routes`, 200, {
    token: tokens.accessToken,
    validate: data => Array.isArray(data) && data.length > 0,
  }).ok;
}

// Race two desks for the last visit and verify exactly one check-in succeeds.
function doubleScan(ctx) {
  const first = tokenFor(ctx, ctx.staff);
  const secondAccount = ctx.gym.staff.find(account => account.id !== ctx.staff.id) || ctx.gym.admin;
  const second = tokenFor(ctx, secondAccount);

  if (!first || !second) {
    return false;
  }

  const url = `${ctx.baseUrl}${gymPath(ctx.gym)}/check-ins`;
  const body = JSON.stringify({ userPassId: ctx.gym.lastVisitPassId });

  // Each status is expected on its own. The pair check enforces the overall outcome.
  const responses = http.batch([first, second].map(token => ({
    method: 'POST',
    url,
    body,
    params: params(ctx, 'check_in_last_visit', [201, 409], token),
  })));
  const statuses = responses.map(response => response.status).sort();
  const ok = check(statuses, {
    'last visit returns exactly one 201 and one 409': ([firstStatus, secondStatus]) =>
      firstStatus === 201 && secondStatus === 409,
  });

  if (ok) {
    businessRejections.add(1, {
      operation: 'check_in_last_visit',
      journey: ctx.journey,
      phase: ctx.phase,
    });
  }

  return ok;
}

// Expose the names that can be selected with JOURNEY or scheduled by the mixed workload.
export const journeys = {
  'check-in': checkIn,
  'issue-pass': issuePass,
  // Reuse issuance with the follow-up scan enabled.
  'walk-in': ctx => issuePass(ctx, true),
  login,
  'pass-reads': readPasses,
  operations: readOperations,
  'admin-pass': adminPass,
  'onboard-staff': onboardStaff,
  'double-scan': doubleScan,
};
