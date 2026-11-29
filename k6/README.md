# clmb gym-management benchmarks

Run the suite from your workstation against the Calgary ALB. Use Node.js 22 or later for the launcher and a current k6 install for the benchmarks. The machine running these commands must be on the ALB's IP allowlist. The current listener uses HTTP, so use only the disposable credentials generated for this suite.

## Quick start

Choose **either** option below. Both prepare disposable data and run the same k6 smoke test. From the Atelier repo root, run `Set-Location .\k6` first. Use your Calgary ALB origin, including `http://` and without a trailing slash or API path.

### Option A — Configure through `.env` (no flags)

**1. Create `.env`.** If you already have one, edit it in place.

```powershell
Copy-Item .env.example .env
```

Replace the example URL in **both** fields. Leave `FIXTURES` blank for prep.

```dotenv
BASE_URL=http://your-allowlisted-alb
CONFIRM_TARGET=http://your-allowlisted-alb
FIXTURES=
JOURNEY=mixed
PROFILE=smoke
```

**2. Prepare fixtures.**

```powershell
node .\cli.mjs prepare
```

**3. Run the smoke test.** Paste the exact path printed in step 2 into `FIXTURES` in `.env`, then run:

```powershell
node .\cli.mjs run
```

That is the complete `.env` workflow. The launcher reads the file automatically. Edit `JOURNEY`, `PROFILE`, or any other settings in `.env` to change the next run.

### Option B — Configure through terminal flags (no `.env` required)

**1. Prepare fixtures.** Replace the example URL once below. `$target` is a local PowerShell variable used to pass the same URL to both required flags.

```powershell
$target = 'http://your-allowlisted-alb'
node .\cli.mjs prepare --base-url $target --confirm-target $target
```

**2. Run the smoke test.** Replace the example fixture path with the exact path printed in step 1.

```powershell
node .\cli.mjs run --base-url $target --confirm-target $target `
  --fixtures .local/fixtures-k6-abc123def456.json --journey mixed --profile smoke
```

Run `node .\cli.mjs --help` for the full flag list. You can also combine the two options by keeping the target and fixture path in `.env` and passing flags for one-off changes. Flags take precedence over shell environment variables, which take precedence over `.env`. The optional `--env-file <path>` flag selects a different config file.

## What prep creates

Prep uses Auth signup and the Atelier APIs to create a fresh fixture set. It creates organizations, gyms, admins, staff, members, pass products, issued passes, and route/grading data. No database credentials are required. Prep is sequential and does its work before k6 starts measuring. A failed prep can leave partial data under the prefix it prints. Successful fixture files contain disposable credentials and IDs but no JWTs. Keep them private. `.local/` is Git-ignored.

Prep defaults to 4 organizations, 2 gyms per organization, 4 staff and 40 members per gym, 8 ten-visit passes per gym, and 12 routes per gym. Change those counts in `.env` or with prep flags such as `--orgs 1 --gyms-per-org 1 --members-per-gym 5`. The members also get unlimited-visit day passes. Pass fixtures expire seven days after prep begins.

These commands write to the deployment's current databases. Check-in history, issued passes, and Auth records accumulate, and the API does not provide a complete fixture reset. Keep the fixture prefix with the run notes so the records can be identified later. Fresh fixtures isolate each run's organizations and passes. Use disposable database branches for fully repeatable database baselines if the deployment is later configured for them.

## Save dashboard charts

`.env` users can add these settings and then run `node .\cli.mjs run`:

```dotenv
K6_WEB_DASHBOARD=true
K6_WEB_DASHBOARD_EXPORT=.local/check-in-10vu.html
```

Flags users can add `--html-report .local/check-in-10vu.html` to their run command. This enables the dashboard and saves the HTML report. Add `--summary-export .local/check-in-10vu.json` if you also want a JSON summary.

Open `http://localhost:5665` during the run. Afterward, open the saved HTML file in your browser. Use a unique filename for each run. With the default dashboard settings, the HTML export includes graphs for runs longer than 30 seconds. Use the terminal summary to check a short smoke run. Close the live dashboard tab when finished so k6 can exit.

## Choose a journey and profile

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

Run smoke once per journey to validate the fixture and API contract. For a single-gym rush, choose the `check-in` journey and `one-gym` scope. To compare issuance at the same VU count, run `issue-pass` with `one-org` scope and then `all` using comparable fresh fixtures. The default `all` distributes VUs across gyms. Issuance holds an organization row lock, which can cause requests in the same organization to queue.

| `PROFILE` | Shape |
| --- | --- |
| `smoke` | One VU and a small fixed number of iterations. |
| `load` | One-minute ramp, three-minute hold, and one-minute ramp-down by default. |
| `stress` | Four one-minute ramps through 25%, 50%, 75%, and 100% of the selected peak, then a hold and ramp-down. |
| `soak` | Ramp up, hold for at least 60 minutes, and ramp down. Defaults to 5,342 VUs. |

Load settings have equivalent `.env` keys and flags.

| Setting | In `.env` | As a flag |
| --- | --- | --- |
| Journey | `JOURNEY=check-in` | `--journey check-in` |
| Profile | `PROFILE=load` | `--profile load` |
| Peak concurrency | `VUS=10` | `--vus 10` |
| Hold time | `HOLD_MINUTES=3` | `--hold-minutes 3` |
| Gym scope | `GYM_SCOPE=one-gym` | `--gym-scope one-gym` |
| Think time between journeys | `THINK_MIN_SECONDS=2` and `THINK_MAX_SECONDS=8` | `--think-min-seconds 2 --think-max-seconds 8` |
| High-load opt-in | `ALLOW_HIGH_LOAD=yes` | `--allow-high-load` |

Use separate load runs at **10, 50, 100, 250, 500, 1,000, 2,500, and 5,342 VUs**. Review each run before increasing the peak. Stress, soak, and any run over 100 VUs require high-load opt-in. The profile caps concurrency at 5,342 VUs.

At higher loads, fixture staff accounts and member passes are reused unless you increase the fixture pools. Watch for unintended contention on those records. Estimate the expected scans before sizing the pool and use fresh fixtures when comparing runs. A VU is an active script session. Use measured requests and completed journeys per second to describe how much work those sessions actually generated.

## Read the result

- **Client.** Record the UTC plateau window printed by k6. Compare the plateau's `http_reqs` and `journeys_completed` counts divided by the hold duration in seconds for throughput. The headline rates in the terminal include ramp and cooldown. Inspect per-operation p50 (`med`), p95, and p99, and compare request failures with journey failures, which also catch incorrect response bodies. The explicit double-scan conflict is counted separately as a business rejection.
- **Provisional gates.** Smoke requires all scheduled journeys to pass. Larger runs gate plateau request and journey failures under 1%, with p95 below 500 ms for check-in and 1 second for login and pass issuance when those operations are sampled. A sustained high journey failure rate can abort the run. Review per-operation sample counts with the results. For a deeper breakdown, optionally add `--out json=.local/points.json.gz` and filter by `phase`, `journey`, and `operation`. Raw datapoints can be large, so check generator headroom before using this output at scale.
- **Services and generator.** Open CloudWatch in `ca-west-1` for the same UTC window. Compare ECS CPU, memory, running task counts and any restarts for Auth and Atelier. In each ALB target group, compare request volume, `TargetResponseTime`, and target 5xx counts, and check ALB-generated 5xx separately. Compare both Neon databases' connection and query metrics where available. Monitor local CPU, RAM, and networking. A saturated generator invalidates the capacity conclusion.
- **Capacity and cost.** A qualifying run needs a full hour at 5,342 VUs with the documented workload, passing gates and measured throughput, and Fargate compute at or below **$0.33 CAD/hour**. Record the actual task count, vCPU, RAM, platform, and task time per service. Apply Calgary's Fargate rates and a dated CAD conversion if needed. Report ALB, Neon, CloudWatch, and applicable networking charges separately as part of total infrastructure cost. Passing a shorter stage does not establish the one-hour result.

## Benchmark Atelier independently

Use `run-atelier` with the same `BASE_URL`, `CONFIRM_TARGET`, and disposable `FIXTURES` settings as the mixed workload. The launcher logs in once per fixture account **before starting k6**. During the benchmark, the VUs reuse those access JWTs for every request. Atelier validates the HS256 signature, issuer, and expiry locally. Signups, logins, and refresh calls are excluded from the measured workload.

```powershell
node .\cli.mjs run-atelier --journey mixed --profile smoke
node .\cli.mjs run-atelier --journey mixed --profile load --vus 10 --hold-minutes 10
node .\cli.mjs run-atelier --journey mixed --profile stress --vus 100 --allow-high-load
node .\cli.mjs run-atelier --journey mixed --profile soak --vus 100 --hold-minutes 60 --allow-high-load
```

For the isolated mixed journey, the starting weights are 72% check-ins, 11% pass issuance, 6% walk-ins, 8% pass reads, and 3% route or grading reads. The suite uses the same gym scopes and think-time settings. Start with the existing task sizing and replica counts.

**JWT lifetime.** Auth's normal 15-minute access tokens cover short runs if prep finishes in time. For a one-hour run, temporarily set `AUTH_ACCESS_TOKEN_TTL=2h` on the restricted benchmark **Auth container** and start a new Auth task with that setting. The launcher checks the earliest actual JWT expiry against the full profile, including ramp-up, ramp-down, graceful stop, and a one-minute margin. k6 checks it again before starting its VUs. Restore the normal TTL after the benchmark. Tokens already issued retain their original expiry. The launcher removes the temporary JWT file after k6 exits. After a forced shutdown, check the Git-ignored `.local/` folder for leftover `atelier-tokens-*.json` files.

Each run saves an `.local/atelier-only-*.json` summary by default. Use the plateau request and successful journey counts divided by the hold duration for throughput. Compare p50 (`med`), p95, p99, HTTP and journey failures, and the VU count on the k6 dashboard. Use an Atelier-specific name with `--html-report` if you want a saved dashboard. Label these results **Atelier-only** in comparisons. The numbers cover Atelier and its dependencies under the isolated workload.
