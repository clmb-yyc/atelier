# clmb gym-management benchmarks

Run the suite from your workstation against the Calgary ALB. Use Node.js 22 or later for fixture prep and a current k6 install for the benchmarks. The machine running these commands must be on the ALB's IP allowlist. The current listener uses HTTP, so use only the disposable credentials generated for this suite.

## Prepare fixtures

Run these commands from the Atelier repo root in PowerShell. Substitute your own URL and use the exact fixture filename printed by prep.

```powershell
Set-Location .\k6
$env:BASE_URL = 'http://your-allowlisted-alb'
$env:CONFIRM_TARGET = $env:BASE_URL
node .\fixtures\prepare.mjs
$env:FIXTURES = '.local/fixtures-k6-<id>.json'
```

Prep uses Auth signup and the Atelier APIs to create a fresh fixture set. It creates organizations, gyms, admins, staff, members, pass products, issued passes, and route/grading data. No database credentials are required. Prep is sequential and does its work before k6 starts measuring. A failed prep can leave partial data under the prefix it prints. Successful fixture files contain disposable credentials and IDs but no JWTs. Keep them private. `.local/` is Git-ignored.

Prep defaults to 4 organizations, 2 gyms per organization, 4 staff and 40 members per gym, 8 ten-visit passes per gym, and 12 routes per gym. Set `ORGS`, `GYMS_PER_ORG`, `STAFF_PER_GYM`, `MEMBERS_PER_GYM`, `LIMITED_PASSES_PER_GYM`, and `ROUTES_PER_GYM` before prep to change those counts. The members also get unlimited-visit day passes. Pass fixtures expire seven days after prep begins.

These commands write to the deployment's current databases. Check-in history, issued passes, and Auth records accumulate, and the API does not provide a complete fixture reset. Keep the fixture prefix with the run notes so the records can be identified later. Fresh fixtures isolate each run's organizations and passes. Use disposable database branches for fully repeatable database baselines if the deployment is later configured for them.

## Choose a journey and profile

```powershell
$env:JOURNEY = 'mixed'
$env:PROFILE = 'smoke'
$env:K6_WEB_DASHBOARD = 'true'
$env:K6_WEB_DASHBOARD_EXPORT = '.local/mixed-smoke.html'
k6 run --summary-export .local/mixed-smoke.json .\run.js
```

Open `http://localhost:5665` while the run is active. Pick a unique report filename per run. Very short smoke runs can finish before the dashboard has enough samples to plot charts. The terminal and JSON summary still contain the checks and counts. Close the live dashboard tab when finished so k6 can exit.

| `JOURNEY` | Behavior |
| --- | --- |
| `mixed` | Approximately 65% desk scans, 10% pass issuance, 5% issue-and-scan walk-ins, 10% login/refresh, 7% pass reads, and 3% route or grading reads by journey starts. Smoke visits each branch deterministically. |
| `check-in` | Scan an active pass using a reusable staff session. Each VU tries its assigned visit-limited pass once during the hold if available and uses unlimited passes for the remaining scans. |
| `issue-pass` / `walk-in` | Issue a day pass to a fixture member. The walk-in uses the new pass ID to check in immediately. |
| `login` | Exercise real logins with fixture member credentials and include token refresh. |
| `pass-reads` / `operations` | Read member passes and the admin catalog, or list routes and read the gym's selected grading system. |
| `admin-pass` | Create a pass product, verify it appears in the catalog, and archive it. |
| `onboard-staff` | Sign up a new account, grant gym staff or org admin access as an existing admin, then use the new credentials to list routes. |
| `double-scan` | Use two authenticated callers to scan the same final-visit pass concurrently. Expect one `201` and one `409`. Smoke only. Use a fresh fixture set each time this journey runs. |

Run smoke once per journey to validate the fixture and API contract. For a single-gym rush, set `JOURNEY=check-in` and `GYM_SCOPE=one-gym`. To compare issuance at the same VU count, run `issue-pass` with `GYM_SCOPE=one-org` and then `GYM_SCOPE=all` using comparable fresh fixtures. The default `GYM_SCOPE=all` distributes VUs across gyms. This comparison isolates a plausible source of queuing because issuance holds an organization row lock.

| `PROFILE` | Shape |
| --- | --- |
| `smoke` | One VU and a small fixed number of iterations. |
| `load` | One-minute ramp, three-minute hold, and one-minute ramp-down by default. |
| `stress` | Four one-minute ramps through 25%, 50%, 75%, and 100% of the selected peak, then a hold and ramp-down. |
| `soak` | Ramp up, hold for at least 60 minutes, and ramp down. Defaults to 5,342 VUs. |

Use separate load runs at **10, 50, 100, 250, 500, 1,000, 2,500, and 5,342 VUs**. Review each run before increasing the peak. Set `VUS` explicitly for each stage. Stress, soak, and any run over 100 VUs require `ALLOW_HIGH_LOAD=yes`. Set `HOLD_MINUTES` for a longer plateau. The profile caps concurrency at 5,342 VUs. VUs wait a random 2–8 seconds between journeys by default. Tune this with `THINK_MIN_SECONDS` and `THINK_MAX_SECONDS`.

At higher loads, fixture staff accounts and member passes are reused unless you increase the fixture pools. Watch for unintended contention on those records. Estimate the expected scans before sizing the pool and use fresh fixtures when comparing runs. A VU is an active script session. Use measured requests and completed journeys per second to describe how much work those sessions actually generated.

## Read the result

- **Client.** Record the UTC plateau window printed by k6. Compare the plateau's `http_reqs` and `journeys_completed` counts divided by the hold duration in seconds for throughput. The headline rates in the terminal include ramp and cooldown. Inspect per-operation p50 (`med`), p95, and p99, and compare request failures with journey failures, which also catch incorrect response bodies. The explicit double-scan conflict is counted separately as a business rejection.
- **Provisional gates.** Smoke requires all scheduled journeys to pass. Larger runs gate plateau request and journey failures under 1%, with p95 below 500 ms for check-in and 1 second for login and pass issuance when those operations are sampled. A sustained high journey failure rate can abort the run. Review per-operation sample counts with the results. For a deeper breakdown, optionally add `--out json=.local/points.json.gz` and filter by `phase`, `journey`, and `operation`. Raw datapoints can be large, so check generator headroom before using this output at scale.
- **Services and generator.** Open CloudWatch in `ca-west-1` for the same UTC window. Compare ECS CPU, memory, running task counts and any restarts for Auth and Atelier. In each ALB target group, compare request volume, `TargetResponseTime`, and target 5xx counts, and check ALB-generated 5xx separately. Compare both Neon databases' connection and query metrics where available. Monitor local CPU, RAM, and networking. A saturated generator invalidates the capacity conclusion.
- **Capacity and cost.** A qualifying run needs a full hour at 5,342 VUs with the documented workload, passing gates and measured throughput, and Fargate compute at or below **$0.33 CAD/hour**. Record the actual task count, vCPU, RAM, platform, and task time per service. Apply Calgary's Fargate rates and a dated CAD conversion if needed. Report ALB, Neon, CloudWatch, and applicable networking charges separately as part of total infrastructure cost. Passing a shorter stage does not establish the one-hour result.
