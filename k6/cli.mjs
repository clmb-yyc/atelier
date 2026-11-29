import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { preauthenticate } from './fixtures/preauthenticate.mjs';

const suiteDir = new URL('./', import.meta.url);
const commonFlags = {
  'base-url': 'BASE_URL',
  'confirm-target': 'CONFIRM_TARGET',
};
const prepareFlags = {
  orgs: 'ORGS',
  'gyms-per-org': 'GYMS_PER_ORG',
  'staff-per-gym': 'STAFF_PER_GYM',
  'members-per-gym': 'MEMBERS_PER_GYM',
  'limited-passes-per-gym': 'LIMITED_PASSES_PER_GYM',
  'routes-per-gym': 'ROUTES_PER_GYM',
};
const runFlags = {
  fixtures: 'FIXTURES',
  journey: 'JOURNEY',
  profile: 'PROFILE',
  vus: 'VUS',
  'hold-minutes': 'HOLD_MINUTES',
  'gym-scope': 'GYM_SCOPE',
  'think-min-seconds': 'THINK_MIN_SECONDS',
  'think-max-seconds': 'THINK_MAX_SECONDS',
  'html-report': 'K6_WEB_DASHBOARD_EXPORT',
};

// Read only the suite's settings from the optional file. An explicit path must exist.
async function readSettings(path, keys) {
  const source = path ?? new URL('.env', suiteDir);

  try {
    const settings = parseEnv(await readFile(source, 'utf8'));
    return Object.fromEntries(
      keys.filter(key => Object.hasOwn(settings, key)).map(key => [key, settings[key]]),
    );
  } catch (error) {
    if (path === undefined && error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

// List the available options without loading config or starting a child process.
function printHelp() {
  console.log(
    `Usage: node cli.mjs <prepare|run|run-atelier> [options]

All commands:
  --env-file PATH        Defaults to atelier/k6/.env if present
  --base-url URL         Target deployment origin
  --confirm-target URL   Exact origin authorized to receive writes

Prepare:
  --orgs N --gyms-per-org N --staff-per-gym N --members-per-gym N
  --limited-passes-per-gym N --routes-per-gym N

Run or run-atelier:
  --fixtures PATH --journey NAME --profile NAME --vus N --hold-minutes N
  --gym-scope all|one-org|one-gym --think-min-seconds N --think-max-seconds N
  --allow-high-load --dashboard --html-report PATH --summary-export PATH --out SPEC

run-atelier signs in before starting k6 and measures Atelier operations only.

Flags override shell environment variables, which override the .env file.`,
  );
}

// Launch the selected entry point in the suite directory and preserve its exit status.
async function main([command, ...args]) {
  if (!command || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (!['prepare', 'run', 'run-atelier'].includes(command)) {
    throw new Error('Choose prepare, run, or run-atelier. Use --help to see the options.');
  }

  const atelierOnly = command === 'run-atelier';
  const isRun = command !== 'prepare';
  const flags = { ...commonFlags, ...(isRun ? runFlags : prepareFlags) };
  const options = Object.fromEntries(
    [...Object.keys(flags), 'env-file'].map(flag => [flag, { type: 'string' }]),
  );
  options.help = { type: 'boolean', short: 'h' };

  if (isRun) {
    options.dashboard = { type: 'boolean' };
    options['allow-high-load'] = { type: 'boolean' };
    options['summary-export'] = { type: 'string' };
    options.out = { type: 'string' };
  }

  const { values } = parseArgs({ args, options });

  if (values.help) {
    printHelp();
    return;
  }

  const fileKeys = Object.values(flags);
  if (isRun) {
    fileKeys.push('ALLOW_HIGH_LOAD', 'K6_WEB_DASHBOARD');
  }

  const settings = await readSettings(values['env-file'], fileKeys);
  const env = { ...settings, ...process.env };

  for (const [flag, key] of Object.entries(flags)) {
    if (values[flag] !== undefined) {
      env[key] = values[flag];
    }
  }

  const childArgs = isRun ? ['run'] : ['fixtures/prepare.mjs'];

  if (isRun) {
    if (env.FIXTURES) {
      env.FIXTURES = env.FIXTURES.replaceAll('\\', '/').replace(/^\.\//, '');
    }
    if (values['allow-high-load']) {
      env.ALLOW_HIGH_LOAD = 'yes';
    }
    if (values.dashboard || values['html-report'] !== undefined) {
      env.K6_WEB_DASHBOARD = 'true';
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const isolatedSummary = atelierOnly ? `.local/atelier-only-${timestamp}.json` : undefined;
    if (atelierOnly && values['html-report'] === undefined && env.K6_WEB_DASHBOARD_EXPORT) {
      env.K6_WEB_DASHBOARD_EXPORT = `.local/atelier-only-${timestamp}.html`;
    }
    const summary = values['summary-export'] ?? isolatedSummary;
    if (summary !== undefined) {
      childArgs.push('--summary-export', summary);
      if (atelierOnly) {
        console.log(`Atelier-only summary will be written to ${summary}.`);
      }
    }
    if (values.out !== undefined) {
      childArgs.push('--out', values.out);
    }
    childArgs.push('run.js');
  }

  env.BENCHMARK_SUITE = atelierOnly ? 'atelier-only' : 'mixed';
  let tokenFile;
  try {
    if (atelierOnly) {
      tokenFile = await preauthenticate(env);
      env.FIXTURES = tokenFile;
    }

    const executable = isRun ? 'k6' : process.execPath;
    const child = spawn(executable, childArgs, {
      cwd: fileURLToPath(suiteDir),
      env,
      stdio: 'inherit',
    });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    process.exitCode = code ?? 1;
  } catch (error) {
    if (isRun && error.code === 'ENOENT' && error.syscall?.startsWith('spawn')) {
      throw new Error('k6 was not found on PATH.');
    }
    throw error;
  } finally {
    if (tokenFile) {
      await rm(new URL(tokenFile, suiteDir), { force: true });
    }
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
