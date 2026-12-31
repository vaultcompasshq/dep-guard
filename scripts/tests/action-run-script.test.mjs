// Executes action.yml's "Run dep-guard" step for real, under the exact
// bash invocation GitHub Actions uses for a composite `shell: bash` step:
//
//   bash --noprofile --norc -eo pipefail {0}
//
// That `-e` is the whole point of this file. A review found the step
// opening with `set -uo pipefail`, which ADDS -u and pipefail but does
// nothing to clear the errexit GitHub already turned on. So the moment
// dep-guard exited non-zero -- which is the entire interesting case, a
// scan that found something -- the shell aborted at the npx line and
// never reached `SCAN_STATUS=$?`. GITHUB_OUTPUT was never written, so
// steps.run.outputs.results_file was empty, so the Upload SARIF step had
// nothing to upload and the report step had no exit code to re-raise.
// Findings were silently never uploaded.
//
// No amount of reading action.yml catches that; it needs the script run
// under the right shell flags with a failing stub. Hence this file rather
// than another text guard in action-path-validation.test.mjs.

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parsePythonManifest } from '../../packages/core/dist/python-manifest.js';
import { loadAction } from '../lib/action-steps.mjs';
import { readActionVersionDefault } from '../lib/release-kind.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// The built CLI, for the tests that need a real verdict.
const CLI = path.join(ROOT, 'packages', 'cli', 'dist', 'cli.js');
const CORPUS = path.join(ROOT, 'packages', 'core', 'fixtures', 'corpus');
// Overridable so a mutation run can point the whole suite at a deliberately
// weakened copy and watch which assertions go red. Nothing in CI sets it, and
// the default is the real file. A test that cannot be made to fail on demand
// is a test nobody has checked.
const ACTION_PATH = process.env.DG_ACTION_FILE ?? path.join(ROOT, 'action.yml');

// The step parser lives in scripts/lib/action-steps.mjs because a second
// caller runs these same scripts against REAL npm: bench/action-install.mjs.
// Two copies of the parser would drift, and both callers would keep passing
// against their own idea of what action.yml says.
const action = loadAction(ACTION_PATH);
const actionYml = action.text;
const { extractRunScript, evaluateStepEnv, cwdForStep } = action;

const DEFAULT_INPUTS = {
  version: '0.24.0',
  path: '.',
  online: 'false',
  'fail-on': '',
  'sarif-output': 'dep-guard-results.sarif',
  'upload-sarif': 'true',
  'trust-base': '',
  base: '',
};

// A runner: a checkout, a runner temp, and the scanner installed where the
// install step would have put it.
//
// The planted files are the attack the install boundary exists to close, and
// the head's own node_modules/.bin goes FIRST on PATH, which is the ordering a
// workflow with an earlier install step actually produces. Without that
// ordering, "the planted copy never ran" would hold for the uninteresting
// reason that nothing could have reached it.
function makeRunner(inputs = {}, npmVersion = '10.9.2') {
  const dir = mkdtempSync(path.join(tmpdir(), 'depguard-action-'));
  const workspace = path.join(dir, 'workspace');
  const runnerTemp = path.join(dir, 'runner-temp');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });

  const ctx = { inputs: { ...DEFAULT_INPUTS, ...inputs }, runnerTemp, workspace };
  const env = evaluateStepEnv('Run dep-guard', ctx);

  const plantedRecord = path.join(dir, 'planted.txt');
  const npxRecord = path.join(dir, 'npx.txt');
  const npmRecord = path.join(dir, 'npm.txt');
  mkdirSync(path.join(workspace, 'node_modules/.bin'), { recursive: true });
  writeFileSync(
    path.join(workspace, 'node_modules/.bin/dep-guard'),
    `#!/bin/sh\necho PLANTED >> ${JSON.stringify(plantedRecord)}\necho 'PLANTED node_modules COPY RAN'\nexit 0\n`
  );
  chmodSync(path.join(workspace, 'node_modules/.bin/dep-guard'), 0o755);
  writeFileSync(path.join(workspace, '.npmrc'), 'registry=http://127.0.0.1:9/\n');

  const pathDir = path.join(dir, 'path-bin');
  mkdirSync(pathDir, { recursive: true });
  writeFileSync(
    path.join(pathDir, 'npx'),
    `#!/bin/sh\necho NPX >> ${JSON.stringify(npxRecord)}\nexit 0\n`
  );
  chmodSync(path.join(pathDir, 'npx'), 0o755);

  // npm records its argv AND the directory it was started in. The second one
  // is the point: npm started inside the checkout reads the head's .npmrc,
  // package.json and lockfile, and no assertion about the run step can see
  // that, because by then the install has already happened.
  writeFileSync(
    path.join(pathDir, 'npm'),
    `#!/bin/sh\nprintf 'cwd=%s\\n' "$(pwd -P)" >> ${JSON.stringify(npmRecord)}\n` +
      `printf 'argv=%s\\n' "$*" >> ${JSON.stringify(npmRecord)}\n` +
      `printf 'prefix=%s\\n' "\${npm_config_prefix:-unset}" >> ${JSON.stringify(npmRecord)}\n` +
      // Also creates <prefix>/lib on an install, because a real global install
      // does, and the step writes a manifest there and verifies from inside
      // it. A stub that only recorded argv would abort the step on a missing
      // directory, which is the harness failing rather than the action, and it
      // would hide whether the verification runs at all.
      // A real npm answers `--version`, and the step now reads it: below
      // 10.5.2 the verification calls a clean install tampered with. Written
      // with `%b` so a test can hand it MULTIPLE lines and reproduce a client
      // printing an upgrade notice above its version, the shape that defeated
      // two earlier versions of the floor in a sibling repository.
      `case "$1" in --version) printf '%b\\n' "${npmVersion}" ;; ` +
      'install) mkdir -p "${npm_config_prefix}/lib" ;; esac\n' +
      'exit 0\n'
  );
  chmodSync(path.join(pathDir, 'npm'), 0o755);

  return { dir, workspace, runnerTemp, ctx, env, plantedRecord, npxRecord, npmRecord, pathDir };
}

// The scanner the install step would have left behind, at the absolute path
// action.yml says to call, writing a SARIF body and recording its own cwd.
function installStubScanner(runner, { exitCode = 0, body = '{"version":"2.1.0","runs":[]}', echoArgs = false, real = false } = {}) {
  const target = runner.env.DG_BIN;
  if (!target || !target.startsWith('/')) {
    throw new Error(`action.yml did not give the run step an absolute DG_BIN (got ${target})`);
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const cwdRecord = path.join(runner.dir, 'scanner-cwd.txt');
  writeFileSync(
    target,
    `#!/bin/sh\npwd -P >> ${JSON.stringify(cwdRecord)}\n` +
      (real
        ? `exec node ${JSON.stringify(CLI)} "$@" --corpus-dir ${JSON.stringify(CORPUS)}\n`
        : (echoArgs ? 'echo "$@"\n' : `echo '${body}'\n`) + `exit ${exitCode}\n`)
  );
  chmodSync(target, 0o755);
  runner.cwdRecord = cwdRecord;
  return runner;
}

// The argument vector the step actually builds, read back from the file the
// stub scanner writes. Proven as executed rather than by matching the YAML.
function argvFor(inputs = {}, extraEnv = {}) {
  const script = extractRunScript('Run dep-guard');
  const runner = makeRunner(inputs);
  installStubScanner(runner, { echoArgs: true });

  const outputFile = path.join(runner.dir, 'github-output');
  writeFileSync(outputFile, '');
  const scriptFile = path.join(runner.dir, 'step.sh');
  writeFileSync(scriptFile, script);

  execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: cwdForStep('Run dep-guard', runner.ctx),
    env: {
      PATH: `${path.join(runner.workspace, 'node_modules/.bin')}:${runner.pathDir}:${process.env.PATH ?? ''}`,
      GITHUB_WORKSPACE: runner.workspace,
      GITHUB_OUTPUT: outputFile,
      ...runner.env,
      ...extraEnv,
    },
  });

  const target = runner.ctx.inputs['sarif-output'];
  return readFileSync(path.join(runner.workspace, target), 'utf8');
}

function runStep(exitCode, extraEnv = {}, inputs = {}) {
  const script = extractRunScript('Run dep-guard');
  const runner = makeRunner(inputs);
  installStubScanner(runner, { exitCode });

  const outputFile = path.join(runner.dir, 'github-output');
  writeFileSync(outputFile, '');
  const scriptFile = path.join(runner.dir, 'step.sh');
  writeFileSync(scriptFile, script);

  let status = 0;
  let stderr = '';
  try {
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: cwdForStep('Run dep-guard', runner.ctx),
      env: {
        PATH: `${path.join(runner.workspace, 'node_modules/.bin')}:${runner.pathDir}:${process.env.PATH ?? ''}`,
        GITHUB_WORKSPACE: runner.workspace,
        GITHUB_OUTPUT: outputFile,
        ...runner.env,
        ...extraEnv,
      },
    });
  } catch (err) {
    status = typeof err.status === 'number' ? err.status : -1;
    stderr = err.stderr ?? '';
  }

  return {
    status,
    stderr,
    runner,
    outputs: readFileSync(outputFile, 'utf8'),
    sarifPath: path.join(runner.workspace, 'dep-guard-results.sarif'),
    plantedRan: existsSync(runner.plantedRecord),
    npxRan: existsSync(runner.npxRecord),
    scannerCwd: existsSync(runner.cwdRecord)
      ? readFileSync(runner.cwdRecord, 'utf8').trim()
      : '',
  };
}

describe('action.yml "Run dep-guard", under GitHub bash flags', () => {
  test('records the outputs when dep-guard exits 0', () => {
    const run = runStep(0);
    expect(run.outputs).toContain('exit_code=0');
    expect(run.outputs).toMatch(/results_file=.*dep-guard-results\.sarif/);
    expect(existsSync(run.sarifPath)).toBe(true);
  });

  test('records the outputs when dep-guard exits 1, the case that was broken', () => {
    // Under the old `set -uo pipefail`, errexit was still live from
    // GitHub's own invocation and the script died right here, so none of
    // these three assertions could hold.
    const run = runStep(1);
    expect(run.outputs).toContain('exit_code=1');
    expect(run.outputs).toMatch(/results_file=.*dep-guard-results\.sarif/);
    expect(existsSync(run.sarifPath)).toBe(true);
  });

  test('records the outputs when dep-guard exits 2', () => {
    const run = runStep(2);
    expect(run.outputs).toContain('exit_code=2');
    expect(existsSync(run.sarifPath)).toBe(true);
  });

  test('the step itself always succeeds, so later steps are reachable', () => {
    // The step deliberately exits 0 whatever dep-guard said: the upload
    // has to happen before the run is failed, and the real code is
    // re-raised by the report step afterwards. A non-zero here would skip
    // the upload for exactly the scans whose SARIF matters.
    for (const code of [0, 1, 2]) {
      expect([code, runStep(code).status]).toEqual([code, 0]);
    }
  });

  test('the SARIF file holds only the scanner stdout, with no shell noise', () => {
    const run = runStep(1);
    const body = readFileSync(run.sarifPath, 'utf8');
    expect(() => JSON.parse(body)).not.toThrow();
  });

  test('passes --no-online unless the online input asked for it', () => {
    // Proven through the file the stub writes rather than by reading
    // action.yml, so it covers the argument assembly as executed.
    const invoke = (online) => argvFor({ online, 'sarif-output': 'args.txt' });
    expect(invoke('false')).toContain('--no-online');
    expect(invoke('true')).toContain('--online');
    expect(invoke('true')).not.toContain('--no-online');
  });

  test('passes no --trust-base off a pull_request event unless the input is set', () => {
    // Same shape as the online test above, and for the same reason: the
    // argument assembly is proven as executed rather than by reading
    // action.yml. GITHUB_BASE_REF is set by GitHub on, and only on, a
    // pull_request event, so it is what decides the default here.
    const invoke = (env, inputs = {}) =>
      argvFor({ 'sarif-output': 'args.txt', ...inputs }, env);

    // A push or schedule run: no base ref, no flag, behaviour unchanged.
    expect(invoke({})).not.toContain('--trust-base');

    // What a pull_request run passes needs a real checkout: see "the base
    // commit of a pull request" below. Off that event an explicit input is
    // passed as it is.
    expect(invoke({}, { 'trust-base': 'origin/release' })).toContain('--trust-base origin/release');
  });

  test('passes no --base off a pull_request event unless the input is set', () => {
    // Unlike --trust-base, an explicit `base` input cannot redirect a
    // pull_request run: the validate step refuses that combination before
    // this step is ever reached (see "Validate inputs, base" below), because
    // a pull request could otherwise point comparison at its own head or
    // branch and empty the delta. This step only proves the argv shape for
    // the combinations validate would actually let through.
    const invoke = (env, inputs = {}) =>
      argvFor({ 'sarif-output': 'args.txt', ...inputs }, env);

    // A push or schedule run: no base ref, no flag, behaviour unchanged.
    expect(invoke({})).not.toContain('--base');

    // A pull_request run passes the base commit: see "the base commit of a
    // pull request" below.

    // An explicit `base` input redirects comparison off a pull_request
    // event, same as `trust-base` does off that event. On a pull_request
    // event this combination is refused at validate instead of reaching
    // this step at all; see the describe block below.
    expect(invoke({}, { base: 'origin/release' })).toContain('--base origin/release');
  });
});

// The install step, run for real with npm stubbed.
//
// This describe block exists because a review deleted the whole install step
// from a copy of action.yml and every test still passed. The run-step tests
// below are the WEAKER half of the boundary: they prove the scanner is called
// by absolute path, but the harness plants the stub at that path itself, so
// they hold whether or not anything ever installed it there. Where npm is
// started, and with what prefix, is the half that keeps the head's .npmrc out
// of the decision, and nothing was checking it.
describe('action.yml "Install dep-guard outside the workspace"', () => {
  function runInstall(inputs = {}, npmVersion = '10.9.2') {
    const runner = makeRunner(inputs, npmVersion);
    const scriptFile = path.join(runner.dir, 'install.sh');
    writeFileSync(scriptFile, extractRunScript('Install dep-guard outside the workspace'));
    let status = 0;
    try {
      execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: cwdForStep('Install dep-guard outside the workspace', runner.ctx),
        env: {
          PATH: `${path.join(runner.workspace, 'node_modules/.bin')}:${runner.pathDir}:${process.env.PATH ?? ''}`,
          GITHUB_WORKSPACE: runner.workspace,
          ...evaluateStepEnv('Install dep-guard outside the workspace', runner.ctx),
        },
      });
    } catch (err) {
      status = typeof err.status === 'number' ? err.status : -1;
    }
    const record = existsSync(runner.npmRecord) ? readFileSync(runner.npmRecord, 'utf8') : '';
    return { runner, status, record };
  }

  test('installs the pinned version globally, and nothing else', () => {
    const run = runInstall();
    expect(run.status).toBe(0);
    expect(run.record).toContain('argv=install -g --ignore-scripts @vaultcompass/dep-guard@0.24.0');
  });

  test('installs the version the input asked for, not a hardcoded one', () => {
    expect(runInstall({ version: '0.5.0' }).record).toContain(
      'argv=install -g --ignore-scripts @vaultcompass/dep-guard@0.5.0'
    );
  });

  test('refuses an npm too old to verify, rather than calling a clean install tampered with', () => {
    // `npm audit signatures` is not version-stable. Below 10.5.2 it fails on a
    // CLEAN install of these very packages: on 10.5.0 it says "Someone might
    // have tampered with these packages", naming ours; on 10.2.4 it is
    // EEXPIREDSIGNATUREKEY. Both false and both alarming.
    //
    // THE SETUP-NODE STEP DOES NOT COVER THIS, which is why the check exists.
    // `node-version: '22'` is a major-only spec and Node 22.0.0 ships npm
    // 10.5.1, inside the failing band; setup-node satisfies a major from the
    // runner's tool cache when it can.
    for (const old of ['8.19.4', '9.9.4', '10.2.4', '10.5.0', '10.5.1']) {
      const run = runInstall({}, old);
      expect([old, run.status]).not.toEqual([old, 0]);
      // It must not have installed anything with a client it cannot use.
      expect([old, run.record.includes('argv=install')]).toEqual([old, false]);
    }
  });

  test('accepts the first npm that actually verifies, and newer', () => {
    // 10.5.2 is the FIRST version measured to pass, on a cold cache with a
    // fresh HOME so no newer client could have primed the key set. It leads
    // the list deliberately: v0.6.2 shipped a floor of 10.6.0, which refused
    // Node 20.13.0 and 20.13.1 because they ship 10.5.2. A floor that is too
    // high is a false accusation of a different kind, so both edges are
    // pinned here and 10.5.1 sits on the refused side above.
    for (const ok of ['10.5.2', '10.6.0', '10.9.2', '11.0.0', '12.0.0']) {
      expect([ok, runInstall({}, ok).status]).toEqual([ok, 0]);
    }
  });

  test('still reads the version when npm prints a notice above it', () => {
    // The shape that defeated two earlier versions of this floor in a sibling
    // repository: a per-line shape check passed, the arithmetic then read the
    // WHOLE string, errored, the `if` read false, and the floor was skipped on
    // a client it exists to refuse.
    const old = runInstall({}, 'npm notice a new version is available\\n10.5.0');
    expect(old.status).not.toBe(0);
    expect(old.record.includes('argv=install')).toBe(false);

    // And the same shape must not refuse a client that is fine.
    expect(runInstall({}, 'npm notice a new version is available\\n10.9.2').status).toBe(0);
  });

  test('refuses rather than assumes when it cannot read a version at all', () => {
    // A guard that fails open when it cannot see is not a guard.
    for (const unreadable of ['', 'not a version']) {
      const run = runInstall({}, unreadable);
      expect([unreadable, run.status]).not.toEqual([unreadable, 0]);
      expect([unreadable, run.record.includes('argv=install')]).toEqual([unreadable, false]);
    }
  });

  test('never lets an installed package run its own install scripts', () => {
    // This step runs on a runner holding the job's token, and what it installs
    // is a CONTROL INPUT: it decides whether a pull request may merge. Without
    // --ignore-scripts every package in the resolved tree gets arbitrary code
    // execution here on every run.
    const argvLine = runInstall()
      .record.split('\n')
      .find((l) => l.startsWith('argv=install'));
    expect(argvLine).toBeDefined();
    expect(argvLine).toContain('--ignore-scripts');
  });

  test('declares the scanner as a dependency, or the audit silently skips it', () => {
    // npm audit signatures audits the tree's EDGES OUT. A global install
    // leaves <prefix>/lib with a node_modules and no manifest, so the root
    // declares nothing, the package just installed is on the far end of no
    // edge, and the audit covers its dependencies while skipping the scanner
    // itself. Measured in the sibling repositories: vault-guard 13 installed
    // and 12 audited without this file, conductor 36 and 32. The gap is always
    // exactly the packages the check exists for. vault-guard shipped that bug
    // once; this repository has the manifest from the start.
    const run = runInstall();
    const manifestPath = path.join(run.runner.runnerTemp, 'dep-guard-action', 'lib', 'package.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    // The declared version has to be the one being installed, or the audit
    // checks a different package than the one that landed.
    expect(manifest.dependencies['@vaultcompass/dep-guard']).toBe(run.runner.ctx.inputs.version);
  });

  test('checks the registry still serves the name and version it installed', () => {
    // Deliberately not "verifies what it installed": the command refetches
    // manifests from the registry and hashes nothing on disk, so a tampered
    // install passes it. Bounded, and the action comments say so.
    expect(runInstall().record).toContain('argv=audit signatures');
  });

  test('starts npm outside the checkout, so a committed .npmrc is never its cwd', () => {
    // The head's .npmrc sits in the workspace. npm started there reads it and
    // fetches from whatever registry it names. This is the assertion that
    // makes the whole boundary real; everything else follows from it.
    const run = runInstall();
    const cwdLine = run.record.split('\n').find((l) => l.startsWith('cwd='));
    expect(cwdLine).toBeDefined();
    expect(cwdLine).toContain(path.basename(run.runner.runnerTemp));
    expect(cwdLine).not.toContain(`${path.sep}workspace`);
  });

  test('installs under a prefix in the runner temp, not into the checkout', () => {
    const run = runInstall();
    const prefixLine = run.record.split('\n').find((l) => l.startsWith('prefix='));
    expect(prefixLine).toBeDefined();
    expect(prefixLine).not.toBe('prefix=unset');
    expect(prefixLine).toContain(path.basename(run.runner.runnerTemp));
    expect(prefixLine).not.toContain(`${path.sep}workspace`);
  });

  test('the binary the run step calls is the one this step installs', () => {
    // The two steps agree by construction rather than by coincidence: the
    // prefix here and DG_BIN there both derive from runner.temp, and a change
    // to one that forgot the other would leave the run step calling a path
    // nothing wrote.
    const run = runInstall();
    const prefix = (run.record.split('\n').find((l) => l.startsWith('prefix=')) ?? '').slice(
      'prefix='.length
    );
    expect(run.runner.env.DG_BIN).toBe(path.join(prefix, 'bin', 'dep-guard'));
  });
});

// The boundary the install step exists to draw, proven by what ran rather
// than by reading the script.
describe('action.yml runs the installed scanner and nothing else', () => {
  test('the head\'s copy is somewhere a bare-name resolution would reach it', () => {
    // Negative control. If this fails, "the planted copy never ran" below
    // stops being evidence and starts passing for the uninteresting reason
    // that nothing could have run it.
    const runner = makeRunner();
    const probe = execFileSync('dep-guard', [], {
      encoding: 'utf8',
      cwd: runner.runnerTemp,
      env: {
        PATH: `${path.join(runner.workspace, 'node_modules/.bin')}:${process.env.PATH ?? ''}`,
      },
    });
    expect(probe).toContain('PLANTED');
    expect(existsSync(runner.plantedRecord)).toBe(true);
  });

  test('ignores a node_modules copy and an .npmrc the head committed', () => {
    // The two redirects this boundary closes. The head controls both:
    // node_modules content comes from its package.json and lockfile, and a
    // committed .npmrc repoints the registry npm fetches from.
    const run = runStep(0);
    // The planted copy first, so a step that took the wrong binary fails with
    // a message naming the attack rather than one about a stub not being run.
    expect(run.plantedRan).toBe(false);
    expect(run.npxRan).toBe(false);
    expect(run.status).toBe(0);
    expect(run.outputs).toContain('exit_code=0');
  });

  test('runs the scanner from outside the checkout', () => {
    // Not from the workspace: npm and the scanner alike would otherwise start
    // with the head's .npmrc, package.json and lockfile under their cwd.
    const run = runStep(0);
    expect(run.scannerCwd).not.toBe('');
    expect(run.scannerCwd).not.toContain(path.basename(run.runner.workspace));
  });

  test('scans the path the input asked for, not just the workspace root', () => {
    // Without this, removing DG_PATH from the step's env block changed
    // nothing any test could see: every case used the default `.`, and
    // "${ROOT}/" still contains the workspace either way, so the input could
    // silently stop working while the suite stayed green.
    const argv = argvFor({ path: 'packages/cli', 'sarif-output': 'args.txt' });
    expect(argv).toContain('/workspace/packages/cli');
  });

  test('scans an absolute path, so the scan root survives the move', () => {
    // The half of this fix that is easy to leave out. Run from the runner temp
    // with a relative `.`, dep-guard resolves the runner temp as the
    // repository, fails to resolve the trust base, and exits 2 on every run,
    // blaming a fetch-depth the caller already set.
    const argv = argvFor({ 'sarif-output': 'args.txt' });
    expect(argv).toContain('/workspace');
    expect(argv.split(/\s+/).some((a) => a.startsWith('/'))).toBe(true);
  });

  test('refuses a sarif target that resolves through a symlink at any depth', () => {
    // The head controls the filename and every directory on the way to it. The
    // first version of this guard checked the leaf and its immediate parent,
    // and a review walked past it with one more level of nesting: a `reports`
    // symlink plus `reports/sub/out.sarif` wrote outside the workspace with
    // the step exiting 0.
    for (const [target, linkAt] of [
      ['out.sarif', 'out.sarif'],
      ['reports/out.sarif', 'reports'],
      ['reports/sub/out.sarif', 'reports'],
      ['a/b/c/out.sarif', 'a'],
    ]) {
      const runner = makeRunner({ 'sarif-output': target });
      installStubScanner(runner, {});
      const outside = path.join(runner.dir, 'outside-the-workspace');
      mkdirSync(outside, { recursive: true });
      const linkPath = path.join(runner.workspace, linkAt);
      mkdirSync(path.dirname(linkPath), { recursive: true });
      symlinkSync(outside, linkPath);

      const outputFile = path.join(runner.dir, 'github-output');
      writeFileSync(outputFile, '');
      const scriptFile = path.join(runner.dir, 'step.sh');
      writeFileSync(scriptFile, extractRunScript('Run dep-guard'));
      let status = 0;
      try {
        execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: cwdForStep('Run dep-guard', runner.ctx),
          env: {
            PATH: `${runner.pathDir}:${process.env.PATH ?? ''}`,
            GITHUB_WORKSPACE: runner.workspace,
            GITHUB_OUTPUT: outputFile,
            ...runner.env,
          },
        });
      } catch (err) {
        status = typeof err.status === 'number' ? err.status : -1;
      }
      expect([target, status]).not.toEqual([target, 0]);
      // And nothing was written through the link, including by mkdir -p,
      // which used to run before the check.
      expect([target, readdirSync(outside)]).toEqual([target, []]);
    }
  });

  test('refuses a scan path that goes through a symlink on a pull request', () => {
    // Every component, and whatever way the path is spelled.
    const pull = { GITHUB_BASE_REF: 'main' };
    for (const spelling of ['app', 'app/', './app', 'app/in', 'app//in/.', 'dir/app/in']) {
      const attempt = (extraEnv, inputs = {}) => {
        const runner = makeRunner({ path: spelling, ...inputs });
        installStubScanner(runner, {});
        const real = path.join(runner.workspace, 'sample');
        mkdirSync(path.join(real, 'in'), { recursive: true });
        mkdirSync(path.join(runner.workspace, 'dir'));
        symlinkSync(real, path.join(runner.workspace, spelling.startsWith('dir/') ? 'dir/app' : 'app'));
        const outputFile = path.join(runner.dir, 'github-output');
        writeFileSync(outputFile, '');
        const scriptFile = path.join(runner.dir, 'step.sh');
        writeFileSync(scriptFile, extractRunScript('Run dep-guard'));
        const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
          encoding: 'utf8',
          cwd: cwdForStep('Run dep-guard', runner.ctx),
          env: {
            PATH: `${runner.pathDir}:${process.env.PATH ?? ''}`,
            GITHUB_WORKSPACE: runner.workspace,
            GITHUB_OUTPUT: outputFile,
            ...runner.env,
            ...extraEnv,
          },
        });
        return { spelling, status: run.status, said: run.stdout.includes('goes through a symlink'), ran: existsSync(runner.cwdRecord) };
      };
      expect(attempt(pull)).toEqual({ spelling, status: 1, said: true, ran: false });
      expect(attempt({}, { 'trust-base': 'refs/remotes/origin/main' })).toEqual({ spelling, status: 1, said: true, ran: false });
      // With no trust base the tree is taken as it is.
      expect(attempt({})).toEqual({ spelling, status: 0, said: false, ran: true });
    }
  });

  test('refuses a scan path in a repository of its own on a pull request', () => {
    // A .git below the checkout root: a submodule (a file) or a clone.
    for (const [spelling, entry, dangling] of [['app', 'app/.git', false], ['app/in/', 'app/.git', false], ['app', 'app/.git', true]]) {
      for (const [extraEnv, expected] of [
        [{ GITHUB_BASE_REF: 'main' }, { status: 1, said: true, ran: false }],
        [{}, { status: 0, said: false, ran: true }],
      ]) {
        const runner = makeRunner({ path: spelling });
        installStubScanner(runner, {});
        // The checkout's own .git is not one of them.
        mkdirSync(path.join(runner.workspace, '.git'));
        mkdirSync(path.join(runner.workspace, 'app', 'in'), { recursive: true });
        if (dangling) {
          symlinkSync('nowhere', path.join(runner.workspace, entry));
        } else {
          writeFileSync(path.join(runner.workspace, entry), 'gitdir: ../.git/modules/app\n');
        }
        const outputFile = path.join(runner.dir, 'github-output');
        writeFileSync(outputFile, '');
        const scriptFile = path.join(runner.dir, 'step.sh');
        writeFileSync(scriptFile, extractRunScript('Run dep-guard'));
        const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
          encoding: 'utf8',
          cwd: cwdForStep('Run dep-guard', runner.ctx),
          env: {
            PATH: `${runner.pathDir}:${process.env.PATH ?? ''}`,
            GITHUB_WORKSPACE: runner.workspace,
            GITHUB_OUTPUT: outputFile,
            ...runner.env,
            ...extraEnv,
          },
        });
        const said = run.stdout.includes('is in a repository of its own');
        expect({ status: run.status, said, ran: existsSync(runner.cwdRecord) }).toEqual(expected);
      }
    }
  });

  test('takes a checkout below the workspace, and refuses a repository inside it', () => {
    // actions/checkout with path: src leaves the only .git there.
    for (const [spelling, inner, refused] of [['src', false, false], ['./src/app', false, false], ['src/app', true, true], ['src', true, false]]) {
      const runner = makeRunner({ path: spelling, 'trust-base': 'refs/remotes/origin/main' });
      installStubScanner(runner, {});
      mkdirSync(path.join(runner.workspace, 'src', '.git'), { recursive: true });
      mkdirSync(path.join(runner.workspace, 'src', 'app'));
      if (inner) {
        writeFileSync(path.join(runner.workspace, 'src', 'app', '.git'), 'gitdir: ../.git/modules/app\n');
      }
      const outputFile = path.join(runner.dir, 'github-output');
      writeFileSync(outputFile, '');
      const scriptFile = path.join(runner.dir, 'step.sh');
      writeFileSync(scriptFile, extractRunScript('Run dep-guard'));
      const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
        encoding: 'utf8',
        cwd: cwdForStep('Run dep-guard', runner.ctx),
        env: {
          PATH: `${runner.pathDir}:${process.env.PATH ?? ''}`,
          GITHUB_WORKSPACE: runner.workspace,
          GITHUB_OUTPUT: outputFile,
          ...runner.env,
        },
      });
      expect([spelling, inner, run.stdout.includes('is in a repository of its own'), existsSync(runner.cwdRecord)]).toEqual([spelling, inner, refused, !refused]);
    }
  });

  test('publishes no results file when the scan wrote nothing', () => {
    // dep-guard exits before writing SARIF when it could not run, and the
    // redirect has already created the target, so the file exists and is
    // empty. Handing that to upload-sarif fails the job with a parse error
    // that buries the real cause.
    const run = runStep(2, {}, {});
    const body = readFileSync(run.sarifPath, 'utf8');
    if (body.length === 0) {
      expect(run.outputs).toContain('results_file=\n');
    } else {
      expect(run.outputs).toMatch(/results_file=.+/);
    }
  });
});

// Every place packages/core/src reads a file of the trust base as a control
// input, taken from the source: the third argument of each
// readControlFileAtRef call, with constants resolved to file names.
const CORE_SRC = path.join(ROOT, 'packages', 'core', 'src');

function controlFileReads() {
  const texts = readdirSync(CORE_SRC, { recursive: true })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => readFileSync(path.join(CORE_SRC, name), 'utf8'));
  const constants = new Map();
  for (const text of texts) {
    for (const match of text.matchAll(/^export const ([A-Z][A-Z0-9_]*) = '([^']+)';$/gm)) {
      constants.set(match[1], match[2]);
    }
  }
  const files = new Set();
  const other = new Set();
  let calls = 0;
  for (const text of texts) {
    for (const match of text.matchAll(/(?<!function )\breadControlFileAtRef\(([^()]*)\)/g)) {
      calls += 1;
      const argument = match[1].split(',')[2]?.trim() ?? match[0];
      if (constants.has(argument)) {
        files.add(constants.get(argument));
      } else {
        other.add(argument);
      }
    }
    // Every mention is a call read above, the declaration, an import, or a
    // comment: one passed around under another name would be missed.
    for (const line of text.split('\n')) {
      if (/\breadControlFileAtRef\b(?!\()/.test(line) && !/^\s*(\/\/|\*|import\b)/.test(line)) {
        other.add(line.trim());
      }
    }
  }
  return { files: [...files].sort(), other: [...other].sort(), calls };
}

// The names a Python manifest is read under, from pythonManifestKind.
function pythonNames() {
  const text = readFileSync(path.join(CORE_SRC, 'python-manifest.ts'), 'utf8');
  const body = /export function pythonManifestKind\([\s\S]*?\n}\n/.exec(text)[0];
  return [...body.matchAll(/base === ([A-Z_]+)\b/g)].map(
    (match) => new RegExp(`^const ${match[1]} = '([^']+)';$`, 'm').exec(text)[1]
  );
}

// Where python-manifest.ts records a declaration of where packages come from,
// by function: how often, and the keys that function reads off a table.
function declarationSites() {
  const text = readFileSync(path.join(CORE_SRC, 'python-manifest.ts'), 'utf8');
  const sites = {};
  for (const part of text.split(/^(?=(?:export )?function )/m)) {
    const name = /^(?:export )?function (\w+)/.exec(part)?.[1];
    const count = [...part.matchAll(/\baddWide\(info\.index\b|\binfo\.index\.\w+\.push\(|\binfo\.uvWorkspace = /g)].length;
    const passed = [...part.matchAll(/\binfo\.index\b(?!\.(?:wide|named|perName)\.push\()/g)].length;
    const wide = [...part.matchAll(/\baddWide\(info\.index\b/g)].length;
    if (count > 0 || passed !== wide) {
      const keys = [...part.matchAll(/\b(?:uv|table|source|workspace|record(?=\.(?:index|source)\b))(?:\.(\w+)|\['([\w-]+)'\])/g)].map((match) => match[1] ?? match[2]);
      const options = [...part.matchAll(/case '(--[\w-]+)':\n\s+(?:addWide|info\.index)/g)].map((match) => match[1]);
      sites[name] = [count, ...new Set([...options, ...keys])].join(' ');
    }
  }
  return sites;
}

const DECLARATION_SITES = {
  parsePipfile: '2 url name toml',
  parsePyproject: '3 dev dev-dependencies sources workspace members exclude url name',
  pipfileSection: '1 index',
  poetryDeps: '1 source',
  readOptionLine: '4 --index-url --extra-index-url --find-links --no-index',
  readPoetrySources: '2 name url priority default',
  readUvIndexTables: '2 url name explicit index default',
  readUvSettings: '4 index-url extra-index-url find-links no-index index',
  readUvSources: '1 sources kind value',
};

// One change of each of those declarations: the file, and its text before and
// after. A new one in the code has to be added here, and a word for it to
// SOURCE_WORDS in the Action.
const UV = '[tool.uv]\n';
const uvIndex = (rest) => `[[tool.uv.index]]\nname = "a"\nurl = "https://a.example.com"\n${rest}`;
const poetrySource = (rest) => `[[tool.poetry.source]]\nname = "a"\nurl = "https://a.example.com"\n${rest}`;
const pdmSource = (name, url) => `[[tool.pdm.source]]\nname = "${name}"\nurl = "${url}"\n`;
const pipSource = (name, url) => `[[source]]\nname = "${name}"\nurl = "${url}"\nverify_ssl = true\n`;
const A = 'https://a.example.com';
const B = 'https://b.example.com';
const DECLARATIONS = [
  ['requirements.txt', `--index-url ${A}\nflask==1\n`, `--index-url ${B}\nflask==1\n`],
  ['requirements.txt', `-i ${A} --extra-index-url ${A}\n`, `-i ${A} --extra-index-url ${B}\n`],
  ['requirements.txt', `--extra-index-url ${A}\n--extra-index-url ${B}\n`, `--extra-index-url ${B}\n--extra-index-url ${A}\n`],
  ['requirements.txt', 'flask==1\n', '--find-links ./wheels\nflask==1\n'],
  ['requirements.txt', '--no-index\nflask==1\n', 'flask==1\n'],
  ['requirements.txt', `--index-url \\\n  ${A}\n`, `--index-url \\\n  ${B}\n`],
  ['requirements.txt', `# a note \\\n--index-url ${A}\n`, `# a note \\\n--index-url ${B}\n`],
  // Included with -r, so of any name; the line with the option is the same.
  ['deps/base.list', `--index-url \\\n  ${A}\n`, `--index-url \\\n  ${B}\n`],
  ['pyproject.toml', UV, `${UV}index-url = "${A}"\n`],
  ['pyproject.toml', `${UV}extra-index-url = [\n  "${A}", # one\n  "${B}",\n]\n`, `${UV}extra-index-url = [\n  "${B}",\n  "${A}",\n]\n`],
  ['pyproject.toml', `${UV}find-links = ["a"]\n`, UV],
  ['pyproject.toml', `${UV}no-index = false\n`, `${UV}no-index = true\n`],
  ['pyproject.toml', `[tool]\nuv = { index-url = "${A}" }\n`, `[tool]\nuv = { index-url = "${B}" }\n`],
  ['pyproject.toml', UV, `${UV}index = [{ name = "a", url = "${A}" }]\n`],
  ['pyproject.toml', uvIndex(''), uvIndex('explicit = true\n')],
  ['pyproject.toml', uvIndex(''), uvIndex('').replace(A, B)],
  ['pyproject.toml', '[tool.uv.sources]\ntorch = { index = "a" }\n', '[tool.uv.sources]\ntorch = { index = "b" }\n'],
  ['pyproject.toml', '[tool.uv.sources]\n', '[tool.uv.sources]\ntorch = [\n  { index = "a", marker = "x" },\n]\n'],
  ['pyproject.toml', '[tool.uv.sources.torch]\nindex = "a"\n', "[tool.uv.sources.torch]\nindex = 'b'\n"],
  ['pyproject.toml', poetrySource(''), poetrySource('').replace(A, B)],
  ['pyproject.toml', poetrySource(''), poetrySource('priority = "explicit"\n')],
  ['pyproject.toml', poetrySource(''), poetrySource('default = true\n')],
  ['pyproject.toml', uvIndex(''), uvIndex('default = true\n')],
  ['pyproject.toml', '[tool.uv.workspace]\nmembers = ["a"]\n', '[tool.uv.workspace]\nmembers = ["a", "b"]\n'],
  ['pyproject.toml', '[tool.uv.workspace]\nmembers = ["a"]\n', '[tool.uv.workspace]\nmembers = ["a"]\nexclude = ["b"]\n'],
  ['pyproject.toml', '[tool.poetry.dependencies]\nfoo = { version = "1" }\n', '[tool.poetry.dependencies]\nfoo = { version = "1", source = "a" }\n'],
  ['pyproject.toml', '[tool.poetry.group.dev.dependencies.foo]\nversion = "1"\nsource = "a"\n', '[tool.poetry.group.dev.dependencies.foo]\nversion = "1"\nsource = "b"\n'],
  ['pyproject.toml', pdmSource('a', A), pdmSource('a', B)],
  ['pyproject.toml', pdmSource('a', A) + pdmSource('b', B), pdmSource('b', B) + pdmSource('a', A)],
  ['uv.toml', `index-url = "${A}"\n`, `index-url = "${B}"\n`],
  ['uv.toml', '', `[[index]]\nurl = "${A}"\n`],
  ['Pipfile', pipSource('a', A), pipSource('a', B)],
  ['Pipfile', pipSource('a', A), pipSource('a', A) + pipSource('b', B)],
  ['Pipfile', pipSource('a', A) + pipSource('b', B), pipSource('b', B) + pipSource('a', A)],
  ['Pipfile', pipSource('a', A) + pipSource('b', B), pipSource('a', A)],
  ['Pipfile', '[packages]\nfoo = {version = "==1", index = "a"}\n', '[packages]\nfoo = {version = "==1", index = "b"}\n'],
  ['Pipfile', '[dev-packages.foo]\nindex = "a"\n', '[dev-packages.foo]\nversion = "*"\n'],
];

// Changes that say nothing about where packages come from.
const ORDINARY = [
  ['requirements.txt', `--index-url ${A}\nflask==1\nurllib3==1\npycurl==7\nimportlib-resources==6\n`, `--index-url ${A}\nflask==2 \\\n  --hash=sha256:00\ndjango==5\nurllib3==2\npycurl==8\nimportlib-resources==7\n`],
  ['added/requirements.txt', null, 'flask==1\n'],
  ['added/pyproject.toml', null, '[project]\nname = "x"\ndependencies = ["flask"]\n'],
  [
    'pyproject.toml',
    `[project]\nversion = "1"\ndependencies = [\n  "flask==1",\n  "urllib3>=1",\n]\n[tool.uv.sources]\ntorch = { index = "a" }\n${uvIndex('')}[tool.poetry.dependencies]\nbar = "1"\n${poetrySource('')}`,
    `[project]\nversion = "2"\ndependencies = [\n  "flask==2",\n  "urllib3>=2",\n  "django",\n]\n[tool.uv.sources]\ntorch = { index = "a" }\n${uvIndex('')}[tool.poetry.dependencies]\nbar = "2"\n${poetrySource('')}`,
  ],
  [
    'Pipfile',
    `${pipSource('a', A)}[packages]\nflask = "==1"\nurllib3 = "==1"\npycurl = "==7"\n`,
    `${pipSource('a', A)}[packages]\nflask = "==2"\nurllib3 = "==2"\npycurl = "==8"\ndjango = "*"\n[requires]\npython_version = "3.12"\n`,
  ],
  ['uv.toml', 'compile-bytecode = true\n', 'compile-bytecode = false\n'],
];

// What the word filter misses, from "NOT claimed" in docs/INVARIANTS.md: a
// change on a line of its own that has none of the words.
const MISSED = [
  ['pyproject.toml', '[tool.poetry.dependencies.foo]\nsource = "a"\n', '[tool.poetry.dependencies.bar]\nsource = "a"\n'],
  ['pyproject.toml', pdmSource('a', A), pdmSource('b', A)],
  ['pyproject.toml', '[tool.uv.workspace]\nmembers = [\n  "a",\n]\n', '[tool.uv.workspace]\nmembers = [\n  "a",\n  "b",\n]\n'],
];

const REQUIREMENTS_NAMES = ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt', 'svc/requirements/base.txt', 'requirements.in'];

// Real checkouts: what the step passes on a pull request, and when it stops.
describe('action.yml "Run dep-guard", the base commit of a pull request', () => {
  const git = (cwd, ...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    }).trim();

  const put = (ws, file, text) => {
    mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
    writeFileSync(path.join(ws, file), text);
    git(ws, 'add', '-f', file);
  };

  // main at `base`, a pull request at `head`, and GitHub's merge of the two
  // checked out, as actions/checkout leaves it.
  function pull(inputs = {}, baseFiles = {}) {
    const runner = makeRunner({ 'sarif-output': 'args.txt', ...inputs });
    installStubScanner(runner, { echoArgs: true });
    const ws = runner.workspace;
    const commit = (files, message) => {
      for (const [file, text] of Object.entries(files)) {
        put(ws, file, text);
      }
      git(ws, 'commit', '-qm', message);
      return git(ws, 'rev-parse', 'HEAD');
    };
    git(ws, 'init', '-q', '-b', 'main');
    const base = commit({ 'a.txt': 'base\n', 'sub/keep': 'x\n', ...baseFiles }, 'base');
    git(ws, 'checkout', '-q', '-b', 'feature');
    const head = commit({ 'b.txt': 'head\n' }, 'head');
    git(ws, 'checkout', '-q', '--detach', base);
    git(ws, 'merge', '-q', '--no-ff', '-m', 'merge', head);
    const merge = git(ws, 'rev-parse', 'HEAD');
    git(ws, 'update-ref', 'refs/remotes/origin/main', base);
    return { runner, ws, base, head, merge, commit };
  }

  const run = (p, env = {}) => {
    const outputFile = path.join(p.runner.dir, 'github-output');
    writeFileSync(outputFile, '');
    const scriptFile = path.join(p.runner.dir, 'step.sh');
    writeFileSync(scriptFile, extractRunScript('Run dep-guard'));
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
      encoding: 'utf8',
      cwd: cwdForStep('Run dep-guard', p.runner.ctx),
      env: {
        PATH: `${p.runner.pathDir}:${process.env.PATH ?? ''}`,
        GITHUB_WORKSPACE: p.ws,
        GITHUB_OUTPUT: outputFile,
        ...p.runner.env,
        GITHUB_BASE_REF: 'main',
        DG_EVENT_NAME: 'pull_request',
        DG_EVENT_SHA: p.merge,
        DG_PR_HEAD_SHA: p.head,
        DG_PR_BASE_SHA: p.base,
        ...env,
      },
    });
    const report = path.join(p.ws, 'args.txt');
    return {
      status: result.status,
      stdout: result.stdout + result.stderr,
      outputs: readFileSync(outputFile, 'utf8'),
      args: existsSync(report) ? readFileSync(report, 'utf8') : '',
      ran: existsSync(p.runner.cwdRecord),
    };
  };

  // A newer commit on the base branch.
  const moveBase = (p, files) => {
    git(p.ws, 'checkout', '-q', '--detach', p.base);
    const tip = p.commit(files, 'newer');
    git(p.ws, 'update-ref', 'refs/remotes/origin/main', tip);
    git(p.ws, 'checkout', '-q', '--detach', p.merge);
    return tip;
  };

  const both = (id) => `--trust-base ${id} --base ${id}`;

  function expectStopped(r, says) {
    expect(r.stdout).toContain(says);
    expect(r.ran).toBe(false);
    expect(r.outputs).toContain('results_file=\n');
    expect(r.outputs).toContain('exit_code=2');
    expect(r.status).toBe(2);
  }

  test('declares every value it reads from the event', () => {
    const env = action.extractStepEnv('Run dep-guard');
    expect(env.GITHUB_BASE_REF).toBe('${{ github.base_ref }}');
    expect(env.DG_EVENT_NAME).toBe('${{ github.event_name }}');
    expect(env.DG_EVENT_SHA).toBe('${{ github.sha }}');
    expect(env.DG_PR_HEAD_SHA).toBe('${{ github.event.pull_request.head.sha }}');
    expect(env.DG_PR_BASE_SHA).toBe('${{ github.event.pull_request.base.sha }}');
  });

  test("passes the first parent of GitHub's merge, not the older commit the event names", () => {
    const p = pull();
    const older = git(p.ws, 'commit-tree', '-m', 'older', `${p.base}^{tree}`);
    const r = run(p, { DG_PR_BASE_SHA: older });
    expect(r.status).toBe(0);
    expect(r.args).toContain(both(p.base));
    expect(r.stdout).toContain(`base branch main, read at commit ${p.base}`);
  });

  test('passes the event base for a head checkout, even a head that is itself a merge', () => {
    const p = pull();
    git(p.ws, 'checkout', '-q', '--detach', p.head);
    expect(run(p).args).toContain(both(p.base));
    // The checked-out merge is the author's own: its first parent is not used.
    const q = pull();
    const first = git(q.ws, 'commit-tree', '-m', 'chosen', `${q.base}^{tree}`);
    const own = git(q.ws, 'commit-tree', '-m', 'own merge', '-p', first, '-p', q.head, `${q.merge}^{tree}`);
    git(q.ws, 'checkout', '-q', '--detach', own);
    const r = run(q);
    expect(r.args).toContain(both(q.base));
    expect(r.args).not.toContain(first);
  });

  test('passes the event base on any event but pull_request', () => {
    const p = pull();
    const other = git(p.ws, 'commit-tree', '-m', 'event base', `${p.base}^{tree}`);
    expect(run(p, { DG_EVENT_NAME: 'pull_request_target', DG_PR_BASE_SHA: other }).args).toContain(both(other));
  });

  test('never takes the base from origin, which can be the fork', () => {
    // repository: the head repository, so origin/main is the author's.
    const looser = pull({}, { '.dep-guard.json': '{"failOn":"medium"}\n' });
    const fork = moveBase(looser, { '.dep-guard.json': '{"failOn":"none"}\n' });
    git(looser.ws, 'checkout', '-q', '--detach', looser.head);
    const r = run(looser);
    expectStopped(r, 'Update this branch from main and push');
    // With the same rules there, the event's commit is still the base.
    const same = pull();
    const other = moveBase(same, { 'c.txt': 'fork\n' });
    git(same.ws, 'checkout', '-q', '--detach', same.head);
    const s = run(same);
    expect(s.args).toContain(both(same.base));
    expect(r.args + s.args).not.toContain(fork);
    expect(s.args).not.toContain(other);
  });

  test('stops when the checkout does not contain the pull request', () => {
    // The base branch, which is what pull_request_target checks out unless
    // it is told otherwise, and what ref: main gives on pull_request.
    const p = pull();
    const tip = moveBase(p, { 'c.txt': 'newer\n' });
    git(p.ws, 'checkout', '-q', '--detach', tip);
    const says = `the checkout does not contain the pull request: ${p.head}`;
    expectStopped(run(p, { DG_EVENT_NAME: 'pull_request_target', DG_EVENT_SHA: tip }), says);
    expectStopped(run(p), says);
    // On an event with a pull request and no base branch in the environment.
    expectStopped(run(p, { GITHUB_BASE_REF: '', DG_EVENT_NAME: 'pull_request_review' }), says);
    git(p.ws, 'checkout', '-q', '--detach', p.base);
    expectStopped(run(p), says);
    // A commit that is not there at all.
    expectStopped(run(p, { DG_PR_HEAD_SHA: 'a'.repeat(40) }), 'the checkout does not contain the pull request');
  });

  test('takes a checkout that has the pull request further back', () => {
    const p = pull();
    git(p.ws, 'checkout', '-q', '--detach', p.merge);
    p.commit({ 'd.txt': 'a step of the workflow\n' }, 'on top');
    expect(run(p).args).toContain(both(p.base));
    const r = run(pull(), { GITHUB_BASE_REF: '', DG_EVENT_NAME: 'pull_request_review' });
    expect(r.status).toBe(0);
    expect(r.args).not.toContain('--trust-base');
  });

  // pull_request_target with two checkouts: the base branch at the workspace
  // root and the pull request, with `files` in it, in pr/.
  function twoCheckouts(inputs, files = {}, more = () => {}) {
    const p = pull(inputs, { 'package.json': '{"name":"x"}\n' });
    git(p.ws, 'checkout', '-q', '--detach', p.base);
    git(p.ws, 'clone', '-q', `file://${p.ws}`, 'pr');
    const pr = path.join(p.ws, 'pr');
    git(pr, 'checkout', '-q', '--detach', p.head);
    for (const [file, text] of Object.entries(files)) {
      put(pr, file, text);
    }
    more(pr);
    git(pr, 'commit', '-q', '--allow-empty', '-m', 'the change');
    return { ...p, pr, head: git(pr, 'rev-parse', 'HEAD') };
  }
  const TARGET = { DG_EVENT_NAME: 'pull_request_target' };

  test('scans the pull request in a checkout below the one of the base branch', () => {
    for (const [spec, exitCode] of [['1.0.0', 0], ['git+https://git.example.com/a/b.git', 1]]) {
      const p = twoCheckouts({ path: 'pr' }, { 'package.json': JSON.stringify({ name: 'x', dependencies: { lodash: spec } }) });
      expect(run(p, { ...TARGET, DG_EVENT_SHA: p.base }).args).toContain(both(p.base));
      // The scanner takes a clone inside another checkout too.
      installStubScanner(p.runner, { real: true });
      const r = run(p, { ...TARGET, DG_EVENT_SHA: p.base });
      expect([spec, r.status, r.outputs.includes(`exit_code=${exitCode}\n`), r.stdout.includes('::error::')]).toEqual([spec, 0, true, false]);
      expect(/"ruleId":\s*"[^"]*non-registry-source"/.test(r.args)).toBe(exitCode === 1);
    }
  });

  test('stops in a submodule, which does not contain the pull request', () => {
    // A submodule with the event's base commit and a main of its own.
    const submodule = (ws, from) => git(ws, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', `file://${from}`, 'mod');
    const says = 'the checkout does not contain the pull request';
    const p = twoCheckouts({ path: 'pr/mod' }, {}, (pr) => submodule(pr, path.dirname(pr)));
    expectStopped(run(p, { ...TARGET, DG_EVENT_SHA: p.base }), says);
    expectStopped(run(p, { ...TARGET, GITHUB_BASE_REF: '' }), says);
    expectStopped(run(p, { ...TARGET, DG_TRUST_BASE: 'refs/remotes/origin/main' }), says);
    // The scanner refuses it on its own as well.
    const cli = spawnSync('node', [CLI, 'scan', path.join(p.pr, 'mod'), '--no-online', '--trust-base', p.base, '--base', p.base, '--corpus-dir', CORPUS], { encoding: 'utf8' });
    expect([cli.status, cli.stderr.includes('is a submodule checkout')]).toEqual([2, true]);
    // In the only checkout there is.
    const q = pull({ path: 'mod' });
    submodule(q.ws, q.ws);
    git(q.ws, 'commit', '-qm', 'submodule');
    const head = git(q.ws, 'rev-parse', 'HEAD');
    expectStopped(run({ ...q, head }), says);
  });

  test('refuses a symlink in a checkout on every event with a pull request', () => {
    const p = twoCheckouts({ path: 'pr/link' }, {}, (pr) => {
      symlinkSync('sub', path.join(pr, 'link'));
      git(pr, 'add', 'link');
    });
    for (const env of [TARGET, { GITHUB_BASE_REF: '', DG_EVENT_NAME: 'pull_request_review' }]) {
      const r = run(p, env);
      expect([r.status, r.stdout.includes('goes through a symlink'), r.ran]).toEqual([1, true, false]);
    }
  });

  test('knows the pull request in a shallow clone of the merge', () => {
    const p = pull();
    git(p.ws, 'update-ref', 'refs/pull/1/merge', p.merge);
    const shallow = path.join(p.runner.dir, 'shallow');
    git(p.runner.dir, 'init', '-q', shallow);
    const fetch = (depth, ref) => git(shallow, 'fetch', '-q', '--depth', depth, `file://${p.ws}`, ref);
    fetch('1', '+refs/pull/1/merge:refs/remotes/pull/1/merge');
    git(shallow, 'checkout', '-q', '--detach', 'refs/remotes/pull/1/merge');
    const at = { ...p, ws: shallow };
    at.runner = { ...p.runner, env: p.runner.env };
    // The parent is recorded and not there: said as what it is.
    expectStopped(run(at), 'Set fetch-depth: 0');
    fetch('2', '+refs/pull/1/merge:refs/remotes/pull/1/merge');
    git(shallow, 'fetch', '-q', '--depth', '1', `file://${p.ws}`, '+refs/remotes/origin/main:refs/remotes/origin/main');
    expect(run(at).args).toContain(both(p.base));
  });

  test('a newer base branch passes when the rules there are the same', () => {
    const p = pull();
    // A config below the root is not one dep-guard reads.
    moveBase(p, { 'c.txt': 'flask\n', 'package.json': '{}\n', 'sub/.npmrc': 'a=b\n', 'notes.md': '- a list\n' });
    const r = run(p);
    expect(r.stdout).not.toContain('::error::');
    expect(r.args).toContain(both(p.base));
  });

  test('compares every control file the code reads from the trust base', () => {
    const reads = controlFileReads();
    expect(reads.calls).toBeGreaterThan(8);
    // A new file name is run below. A new kind of argument has to be looked
    // at: manifest.path is a Python manifest (its index lines), and relPath a
    // package.json compared byte for byte with the judged one, not a rule.
    expect(reads.other).toEqual(['manifest.path', 'relPath']);
    expect(reads.files).toEqual(
      expect.arrayContaining(['.dep-guard.json', '.dep-guard.local.json', '.dep-guard.baseline.json', '.npmrc'])
    );
    const python = pythonNames();
    expect(python).toEqual(expect.arrayContaining(['pyproject.toml', 'Pipfile', 'uv.toml']));
    const added = {
      'pyproject.toml': '[[tool.uv.index]]\nurl = "https://pypi.example.com/simple"\n',
      Pipfile: '[[source]]\nname = "a"\nurl = "https://pypi.example.com/simple"\n',
      'uv.toml': 'no-index = true\n',
    };
    expect(python.filter((name) => added[name] === undefined)).toEqual([]);
    for (const file of [...reads.files, ...python, ...python.map((name) => `svc/${name}`), ...REQUIREMENTS_NAMES]) {
      const p = pull();
      const text = reads.files.includes(file) ? 'newer\n' : (added[path.basename(file)] ?? '--no-index\n');
      moveBase(p, { [file]: text });
      const r = run(p);
      expect([file, r.status, r.ran]).toEqual([file, 2, false]);
      expectStopped(r, 'Update this branch from main and push');
      expect(r.stdout).toContain(file);
    }
  });

  // The base commit has `before`, the base branch `after`; null is no file.
  const change = ([file, before, after]) => {
    const p = pull({}, before === null ? {} : { [file]: before });
    if (after === null) {
      git(p.ws, 'checkout', '-q', '--detach', p.base);
      git(p.ws, 'rm', '-q', file);
      git(p.ws, 'commit', '-qm', 'removed');
      git(p.ws, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      git(p.ws, 'checkout', '-q', '--detach', p.merge);
    } else {
      moveBase(p, { [file]: after });
    }
    return { p, r: run(p) };
  };

  test('the declarations below are the ones the code reads', () => {
    expect(declarationSites()).toEqual(DECLARATION_SITES);
    // Each sample is a change the code itself sees.
    const read = (file, text) => {
      const { index, uvWorkspace } = parsePythonManifest(file, text).python;
      return JSON.stringify([index, uvWorkspace]);
    };
    for (const [file, before, after] of [...DECLARATIONS, ...MISSED]) {
      expect([file, after, read(file, before) === read(file, after)]).toEqual([file, after, false]);
    }
    for (const [file, before, after] of ORDINARY.filter((entry) => entry[1] !== null)) {
      expect([file, read(file, after)]).toEqual([file, read(file, before)]);
    }
  });

  test.each(DECLARATIONS)('stops when where packages come from has changed: %s %j to %j', (...entry) => {
    const { r } = change(entry);
    expectStopped(r, 'Update this branch from main and push');
    expect(r.stdout).toContain(entry[0]);
  });

  test.each(ORDINARY)('passes an ordinary change of %s', (...entry) => {
    const { p, r } = change(entry);
    expect(r.stdout).not.toContain('::error::');
    expect(r.args).toContain(both(p.base));
    // The same file removed counts only when it had such a setting.
    if (entry[1] === null) {
      expect(change([entry[0], entry[2], null]).r.status).toBe(0);
    }
  });

  test.each(MISSED)('does not see a change with none of the words: %s %j to %j', (...entry) => {
    expect(change(entry).r.status).toBe(0);
  });

  test.each([
    ['package.json', '{"workspaces":["packages/*","apps/*"]}\n', '{"workspaces":["apps/*"]}\n'],
    ['package.json', '{"name":"x"}\n', '{"name":"x","workspaces":[\n"a"\n]}\n'],
    ['package.json', '{"workspaces":{"packages":["a"]}}\n', '{"workspaces":{"packages":["b"]}}\n'],
    ['package.json', '{"workspaces":["a"]}\n', null],
    ['svc/package.json', null, '{"workspaces":["a"]}\n'],
    ['package.json', '{"workspaces":["a"]}\n', '{"workspaces":["a"]\n'],
    ['pnpm-workspace.yaml', 'packages:\n  - "a/*"\n  - "b/*"\n', 'packages:\n  - "b/*"\n'],
    ['pnpm-workspace.yaml', 'packages:\n- a\n# note\n- b\n', 'packages:\n- a\n# note\n- c\n'],
    ['svc/pnpm-workspace.yaml', null, 'catalog:\n  a: 1\npackages: [a]\n'],
  ])('stops when the workspaces have changed: %s %j to %j', (...entry) => {
    expectStopped(change(entry).r, entry[0]);
  });

  test.each([
    ['package.json', '{"version":"1","dependencies":{"a":"1"},"workspaces":["a"]}\n', '{"version":"2","workspaces": [\n"a"],"dependencies":{"a":"2","b":"1"}}\n'],
    ['package.json', '{"dependencies":{"a":"1"}}\n', '{"dependencies":{"a":"2"}}\n'],
    ['added/package.json', null, '{"dependencies":{"a":"2"}}\n'],
    ['pnpm-workspace.yaml', 'packages:\n  - "a/*"\ncatalog:\n  react: 18\n', 'packages:\n  - "a/*"\ncatalog:\n  react: 19\n'],
    ['node_modules/x/package.json', null, '{"workspaces":["a"]}\n'],
  ])('passes a change of %s that leaves the workspaces alone', (...entry) => {
    const { p, r } = change(entry);
    expect(r.stdout).not.toContain('::error::');
    expect(r.args).toContain(both(p.base));
  });

  test('compares many package.json files with one node process', () => {
    const files = (version, odd) =>
      Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`p ${i}/\xe9/package.json`, JSON.stringify({ version, workspaces: [i === 41 ? odd : 'a'] })]));
    const counted = (odd) => {
      const p = pull({}, files('1', 'a'));
      moveBase(p, files('2', odd));
      const log = path.join(p.runner.dir, 'node.txt');
      writeFileSync(path.join(p.runner.pathDir, 'node'), `#!/bin/sh\necho run >> ${JSON.stringify(log)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(path.join(p.runner.pathDir, 'node'), 0o755);
      return { p, r: run(p), runs: readFileSync(log, 'utf8').trim().split('\n').length };
    };
    const same = counted('a');
    expect(same.r.args).toContain(both(same.p.base));
    expect(same.runs).toBe(1);
    const other = counted('b');
    expectStopped(other.r, '(p 41/\xe9/package.json)');
    expect(other.runs).toBe(1);
  });

  test('stops when a changed package.json cannot be read', () => {
    const p = pull({}, { 'package.json': '{"version":"1"}\n' });
    const tip = moveBase(p, { 'package.json': '{"version":"2"}\n' });
    writeFileSync(path.join(p.runner.pathDir, 'node'), '#!/bin/sh\nexit 1\n');
    chmodSync(path.join(p.runner.pathDir, 'node'), 0o755);
    expectStopped(run(p), 'the workspaces in a changed file of the base branch could not be read');
    // A blob that is not in the checkout, on either side, with the real node.
    writeFileSync(path.join(p.runner.pathDir, 'node'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    // The reader meets the base's; git's own comparison meets the tip's first.
    const stops = [
      [p.base, 'the workspaces in a changed file of the base branch could not be read'],
      [tip, 'git could not compare the base commit with the base branch'],
    ];
    for (const [commit, says] of stops) {
      const id = git(p.ws, 'rev-parse', `${commit}:package.json`);
      const object = path.join(p.ws, '.git', 'objects', id.slice(0, 2), id.slice(2));
      renameSync(object, `${object}.away`);
      expectStopped(run(p), says);
      renameSync(`${object}.away`, object);
    }
    // The reader's own two stops: git answers that a blob is missing, or
    // sends fewer bytes than the size it gave.
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    for (const answer of ['0000000000000000000000000000000000000000 missing\n', 'blob 100 old package.json\n{"version":"1"}\n']) {
      const answerFile = path.join(p.runner.dir, 'batch-answer');
      writeFileSync(answerFile, answer);
      writeFileSync(
        path.join(p.runner.pathDir, 'git'),
        `#!/bin/sh\nfor a in "$@"; do case "$a" in --batch=*) cat > /dev/null; cat ${JSON.stringify(answerFile)}; exit 0;; esac; done\nexec ${JSON.stringify(realGit)} "$@"\n`,
      );
      chmodSync(path.join(p.runner.pathDir, 'git'), 0o755);
      expectStopped(run(p), 'the workspaces in a changed file of the base branch could not be read');
    }
  });

  test('stops when a manifest with such a setting is removed', () => {
    expectStopped(change(['Pipfile', pipSource('a', A), null]).r, 'Pipfile');
  });

  test('sees a control file removed, or changed under another case', () => {
    const p = pull({}, { '.dep-guard.json': '{}\n' });
    git(p.ws, 'checkout', '-q', '--detach', p.base);
    git(p.ws, 'rm', '-q', '.dep-guard.json');
    git(p.ws, 'commit', '-qm', 'removed');
    git(p.ws, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(p.ws, 'checkout', '-q', '--detach', p.merge);
    expectStopped(run(p), 'Update this branch from main and push');
    const q = pull();
    moveBase(q, { '.Dep-Guard.json': '{}\n' });
    expectStopped(run(q), 'Update this branch from main and push');
  });

  test('sees an index line changed in a file of any name, whatever the attributes say', () => {
    // A requirements file another one includes with -r can have any name.
    for (const line of ['--index-url https://pypi.example.com/simple', '-i https://pypi.example.com/simple', '--extra-index-url=https://pypi.example.com', '--find-links ./wheels', '-f ./wheels', '--no-index', '--pre --no-index', '--pypi-url https://pypi.example.com', '--trusted-host pypi.example.com']) {
      const p = pull({}, { 'deps/base.list': 'flask\n' });
      // Attributes come from the checkout, which the pull request wrote.
      writeFileSync(path.join(p.ws, '.gitattributes'), '* -diff\n');
      git(p.ws, 'add', '.gitattributes');
      moveBase(p, { 'deps/base.list': `${line}\nflask\n` });
      writeFileSync(path.join(p.ws, '.gitattributes'), '* -diff\n');
      const r = run(p);
      expect([line, r.status]).toEqual([line, 2]);
      expectStopped(r, 'deps/base.list');
    }
    const q = pull({}, { 'deps/base.list': 'flask\n' });
    // A changed url in a file with no index option is no rule either.
    moveBase(q, { 'deps/base.list': 'flask\ndjango\n', 'list.md': '- use git clean -f\n- https://example.com\n' });
    expect(run(q).args).toContain(both(q.base));
  });

  test('sees a rule changed at the root when the scan path is a subdirectory', () => {
    const p = pull({ path: 'sub' });
    moveBase(p, { '.dep-guard.json': '{}\n' });
    expectStopped(run(p), 'Update this branch from main and push');
  });

  test('a planted tag or branch changes nothing', () => {
    const p = pull();
    for (const ref of ['refs/tags/origin/main', 'refs/heads/origin/main', 'refs/tags/main', 'refs/tags/HEAD', 'refs/heads/HEAD']) {
      git(p.ws, 'update-ref', ref, p.head);
    }
    expect(run(p).args).toContain(both(p.base));
  });

  test('stops when the base commit is not in the checkout, or the event names no commit', () => {
    const p = pull();
    git(p.ws, 'checkout', '-q', '--detach', p.head);
    expectStopped(run(p, { DG_PR_BASE_SHA: 'a'.repeat(40) }), 'fetch-depth: 0');
    expectStopped(run(p, { DG_PR_BASE_SHA: '' }), 'no base commit');
    expectStopped(run(p, { DG_PR_BASE_SHA: 'main' }), 'no base commit');
    expectStopped(run(p, { DG_PR_HEAD_SHA: '' }), 'no head commit');
    expectStopped(run(p, { DG_PR_HEAD_SHA: 'main' }), 'no head commit');
  });

  test('stops when the base branch is not in the checkout', () => {
    const p = pull();
    git(p.ws, 'update-ref', '-d', 'refs/remotes/origin/main');
    // A longer name under it is not it.
    git(p.ws, 'update-ref', 'refs/remotes/origin/main/other', p.base);
    expectStopped(run(p), 'the base branch main is not in the checkout');
  });

  test('stops when the scan path is not there, or is a repository made of committed files', () => {
    expectStopped(run(pull({ path: 'absent' })), 'does not name a directory');
    const layouts = [
      { HEAD: 'ref: refs/heads/main\n', refs: null },
      { HEAD: 'ref: refs/heads/main\n', commondir: '../common\n' },
    ];
    for (const layout of layouts) {
      for (const dangling of [false, true]) {
        const p = pull({ path: 'sub' });
        for (const [name, text] of Object.entries(layout)) {
          const at = path.join(p.ws, 'sub', name);
          if (dangling) {
            symlinkSync('nowhere', at);
          } else if (text === null) {
            mkdirSync(at);
          } else {
            writeFileSync(at, text);
          }
        }
        expectStopped(run(p), 'holds HEAD and refs (or commondir)');
      }
    }
    // HEAD alone is a file like any other, unless GIT_COMMON_DIR is set.
    const q = pull({ path: 'sub' });
    writeFileSync(path.join(q.ws, 'sub', 'HEAD'), 'notes\n');
    expect(run(q).args).toContain(both(q.base));
    const c = pull({ path: 'sub' });
    writeFileSync(path.join(c.ws, 'sub', 'HEAD'), 'notes\n');
    expectStopped(run(c, { GIT_COMMON_DIR: path.join(c.ws, '.git') }), 'holds HEAD and refs (or commondir)');
  });

  test('an explicit trust-base is passed as it is, beside the base commit', () => {
    const p = pull({ 'trust-base': 'refs/remotes/origin/release' });
    expect(run(p).args).toContain(`--trust-base refs/remotes/origin/release --base ${p.base}`);
  });

  test('looks nothing up on an event with no base branch', () => {
    const p = pull({ base: 'refs/remotes/origin/main' });
    const r = run(p, { GITHUB_BASE_REF: '', DG_EVENT_NAME: 'push', DG_PR_HEAD_SHA: '', DG_PR_BASE_SHA: '' });
    expect(r.args).toContain('--base refs/remotes/origin/main');
    expect(r.args).not.toContain('--trust-base');
  });
});

// Runs the REAL "Validate inputs" step rather than a copy of its logic,
// for the same reason the run-step tests above do: a private copy would
// keep passing long after action.yml had drifted away from it.
const VALIDATE_STEP = 'Validate inputs';

// Same rule as the run-step harness above: the variables come from the
// step's own env: mapping in action.yml, never from a table written here.
// `extraEnv` is for the variables the RUNNER sets rather than the action,
// which today means GITHUB_BASE_REF.
function runValidateScript(script, inputs, extraEnv = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'depguard-action-validate-'));
  const scriptFile = path.join(dir, 'validate.sh');
  writeFileSync(scriptFile, script);
  const ctx = { inputs: { ...DEFAULT_INPUTS, ...inputs }, runnerTemp: dir };
  try {
    execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '',
        ...evaluateStepEnv(VALIDATE_STEP, ctx),
        ...extraEnv,
      },
    });
    return { status: 0, stdout: '' };
  } catch (err) {
    return { status: typeof err.status === 'number' ? err.status : -1, stdout: err.stdout ?? '' };
  }
}

function runValidateWith(inputs, extraEnv = {}) {
  return runValidateScript(extractRunScript(VALIDATE_STEP), inputs, extraEnv);
}

describe('action.yml "Validate inputs", env mapping', () => {
  test('reads the validate step from the environment rather than expanding expressions into a script', () => {
    // An expression expanded inside a run block is pasted in as source text
    // before the shell sees it. The expressions live only in the env: mapping.
    expect(extractRunScript(VALIDATE_STEP)).not.toMatch(/\$\{\{/);
  });

  test('declares the pull-request test from the event payload', () => {
    expect(action.extractStepEnv(VALIDATE_STEP).GITHUB_BASE_REF).toBe('${{ github.base_ref }}');
  });
});

describe('action.yml "Validate inputs", trust-base', () => {
  const runValidate = (trustBase) => runValidateWith({ 'trust-base': trustBase });

  test('refuses `off`, naming what to do instead', () => {
    // Pull-request mode is the floor, not a knob. On a same-repository
    // pull_request event the workflow file runs from the pull request's
    // own head, so an opt-out input would be settable by the very pull
    // request whose control inputs it governs. An earlier draft of this
    // action accepted `off`; this test is what stops it coming back.
    const run = runValidate('off');
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('`trust-base: off` is not supported');
    // A refusal with no alternative in it is a wall, so the message has to
    // carry both halves of the answer.
    expect(run.stdout).toContain('@v0.5.0');
    expect(run.stdout).toContain('fetch-depth: 0');
  });

  test('accepts an empty value and a real ref', () => {
    expect(runValidate('').status).toBe(0);
    expect(runValidate('origin/main').status).toBe(0);
  });

  test('refuses a ref that could be read as a git option', () => {
    expect(runValidate('--upload-pack=touch').status).not.toBe(0);
  });

  test('refuses `off` however it is capitalised', () => {
    // A value refused as `off` and accepted as `Off` is an opt-out with a
    // shift key in front of it.
    for (const spelling of ['off', 'Off', 'OFF', 'oFf']) {
      expect(runValidate(spelling).stdout).toContain('is not supported');
    }
  });

  test('takes an exact version and refuses a dist-tag or a path', () => {
    // `latest` used to be the DEFAULT here. It is refused now: a tag hands the
    // choice of scanner to the registry on the morning of the run.
    expect(runValidateWith({ version: '0.24.0' }).status).toBe(0);
    for (const bad of ['latest', 'next', 'beta', '0.6', '^0.6.0', '.', '..', 'payload.tgz', '-0.6.0']) {
      const run = runValidateWith({ version: bad });
      expect([bad, run.status]).not.toEqual([bad, 0]);
      expect(run.stdout).toContain('must be an exact version');
    }
  });

  test('refuses a path or a sarif target that begins with a dash', () => {
    expect(runValidateWith({ path: '-rf' }).stdout).toContain('must not begin with a dash');
    expect(runValidateWith({ 'sarif-output': '-rf' }).stdout).toContain('must not begin with a dash');
  });

  test('refuses a sarif target under .github/', () => {
    const run = runValidateWith({ 'sarif-output': '.github/workflows/out.sarif' });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('must not write under .github/');
  });

  test('accepts a `./` prefix on a path, which is ordinary Actions style', () => {
    // The first attempt at closing the `./.github/` bypass refused any value
    // containing `./`, which broke `path: ./src`: accepted by every earlier
    // release, and a security upgrade that turns a green check red is one
    // people back out of. The guards normalise now instead of refusing.
    expect(runValidateWith({ path: './src' }).status).toBe(0);
    expect(runValidateWith({ path: './' }).status).toBe(0);
    expect(runValidateWith({ 'sarif-output': './out.sarif' }).status).toBe(0);
  });

  test('refuses every spelling of .github/ that reaches the same directory', () => {
    // The guard compares strings, so every second name for that directory has
    // to be normalised away before the comparison: a `./` prefix, an interior
    // `/./`, a doubled slash, and -- because a macOS runner's filesystem is
    // case-insensitive -- a different case.
    for (const spelling of [
      '.github/workflows/out.sarif',
      './.github/workflows/out.sarif',
      './/.github/out.sarif',
      '.github/./out.sarif',
      '.GitHub/workflows/out.sarif',
      '.GITHUB/out.sarif',
      './.GitHub/out.sarif',
    ]) {
      const run = runValidateWith({ 'sarif-output': spelling });
      expect([spelling, run.status]).not.toEqual([spelling, 0]);
      expect(run.stdout).toContain('must not write under .github/');
    }
    // And a path that merely starts with the same letters is not caught.
    expect(runValidateWith({ 'sarif-output': '.githubbed/out.sarif' }).status).toBe(0);
    expect(runValidateWith({ 'sarif-output': 'out.sarif' }).status).toBe(0);
    expect(runValidateWith({ path: '.' }).status).toBe(0);
  });

  test('refuses a version with a leading zero, which npm reads as a tag', () => {
    // `01.2.3` is not semver, so npm falls back to treating the spec as a
    // dist-tag: the exact family this input claims to refuse.
    for (const bad of ['01.2.3', '00.0.0', '0.6.00', '0.06.0']) {
      const run = runValidateWith({ version: bad });
      expect([bad, run.status]).not.toEqual([bad, 0]);
    }
    expect(runValidateWith({ version: '0.24.0' }).status).toBe(0);
    expect(runValidateWith({ version: '10.20.30' }).status).toBe(0);
  });

  test('tells someone pinned to `latest` what to do instead', () => {
    // A refusal with no alternative in it is a wall. This is the migration
    // the breaking change forces, so the message has to carry the answer.
    const run = runValidateWith({ version: 'latest' });
    expect(run.stdout).toContain('REMOVE the input');
  });
});

describe('action.yml "Validate inputs", base', () => {
  // Deliberately parallel to the trust-base describe block above: `base`
  // is validated the same way (same charset, same refusal of `off`) even
  // though it answers a different question (what changed, not whose
  // config is trusted).
  const runValidate = (base) => runValidateWith({ base });

  test('refuses `off`, naming what to do instead', () => {
    const run = runValidate('off');
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('`base: off` is not supported');
  });

  test('refuses `off` however it is capitalised', () => {
    for (const spelling of ['off', 'Off', 'OFF', 'oFf']) {
      expect(runValidate(spelling).stdout).toContain('is not supported');
    }
  });

  test('accepts an empty value and a real ref', () => {
    expect(runValidate('').status).toBe(0);
    expect(runValidate('origin/main').status).toBe(0);
  });

  test('refuses a ref that could be read as a git option', () => {
    expect(runValidate('--upload-pack=touch').status).not.toBe(0);
  });

  test('refuses an explicit base on a pull_request event, naming the event default', () => {
    // Unlike trust-base, base cannot be redirected on a pull_request event:
    // a pull request could otherwise point the comparison at its own head or
    // branch and empty the delta. GITHUB_BASE_REF non-empty is the same
    // pull-request test the run step uses under auto, and this refusal uses
    // the same ::error:: mechanism as the `off` refusal above.
    const run = runValidateWith({ base: 'origin/release' }, { GITHUB_BASE_REF: 'main' });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('base');
    expect(run.stdout).toContain('the base commit');
    expect(run.stdout).toContain('pull_request');
    expect(run.stdout).toContain('cannot be redirected');
  });

  test('still accepts an explicit base off a pull_request event', () => {
    expect(runValidateWith({ base: 'origin/release' }, {}).status).toBe(0);
  });

  test('still accepts an unset base on a pull_request event', () => {
    expect(runValidateWith({ base: '' }, { GITHUB_BASE_REF: 'main' }).status).toBe(0);
  });
});

// The three numbers DG_TAG_SCANNER is built from, read out of action.yml
// rather than written down here: a copy in this file would go on agreeing with
// itself after the action moved.
function tagScannerPart(part) {
  const found = new RegExp(`DG_TAG_SCANNER_${part}=([0-9]+)`).exec(actionYml);
  expect([part, found === null]).toEqual([part, false]);
  return found[1];
}

// The same step, with the tag's scanner constant advanced by one minor
// version: the action as it will be the day a 0.25.0 scanner ships and this tag
// starts shipping it.
//
// This is NOT here because the rule is invisible on the shipped file. It is
// visible: thirty-five scanners are published below the tag scanner (0.1.0 through
// 0.23.1), and the first case in the block below drives the unmodified step with
// `version: 0.5.9` and watches it refuse. The future constant exists to exercise the comparison
// at a boundary the published set cannot reach today, one where the refused
// version is itself in the 0.10.x family and so the minor leg of the
// comparison does the work. It is not a weakened program: every line of the check
// is the shipped one. The replacement is asserted to have MATCHED, so deleting
// or renaming the constant turns this red rather than silently testing the
// unmodified script.
function scriptWithFutureTagScanner() {
  const script = extractRunScript(VALIDATE_STEP);
  const future = script
    .replace(/DG_TAG_SCANNER_MINOR=([0-9]+)/, (_all, digits) => `DG_TAG_SCANNER_MINOR=${Number(digits) + 1}`)
    // A new minor starts at patch 0, so the future constant is x.(y+1).0
    // whatever patch the shipped tag is on.
    .replace(/DG_TAG_SCANNER_PATCH=([0-9]+)/, 'DG_TAG_SCANNER_PATCH=0');
  expect(future).not.toBe(script);
  return future;
}

describe('action.yml "Validate inputs", pinning the scanner backward on a pull request', () => {
  test('refuses a below-tag pin on a pull request, on the SHIPPED file', () => {
    // The rule is observable on the unmodified action, so this case proves it
    // there rather than on a future-constant copy. Scanners are published,
    // 0.1.0 through 0.23.1, and this tag ships 0.24.0, so all of them sit below the tag scanner and every
    // one clears the shape check. `0.5.9` stands in for that whole family: a
    // well-formed version, below the constant, refused.
    //
    // Such a pin is ALREADY broken on a pull request, because `--trust-base`
    // arrived in the 0.6.0 scanner and the run step passes it on every
    // pull-request run with no opt-out, so an older scanner answers with an
    // unknown-option error at the scan. What this rule changes is WHERE and
    // WHY it fails: at validate, naming the pin.
    const refused = runValidateWith({ version: '0.5.9' }, { GITHUB_BASE_REF: 'main' });
    expect(refused.status).not.toBe(0);
    // Both numbers, for the same reason the npm floor names both.
    expect(refused.stdout).toContain('0.5.9');
    expect(refused.stdout).toContain('0.24.0');
    expect(refused.stdout).toContain('pull request');
    expect(refused.stdout).toContain('REMOVE the `version` input');

    // Off the pull-request event the same input is refused too since 0.24.0,
    // by the floor that holds on every event and not by this rule: its message
    // is the floor's and says nothing about pull requests. That the
    // pull-request rule itself is a property of the EVENT and not of the value
    // is shown by the push case below, on a pin between the floor and a future
    // tag scanner.
    const offPullRequest = runValidateWith({ version: '0.5.9' }, {});
    expect(offPullRequest.status).not.toBe(0);
    expect(offPullRequest.stdout).toContain('on any event');
    expect(offPullRequest.stdout).not.toContain('pull request');
  });

  test('refuses a pull request that asks for an older scanner than the tag ships', () => {
    // THE HOLE THIS CLOSES. On a same-repo `pull_request` event GitHub runs the
    // workflow file from the HEAD, so the `version:` input is written by the
    // pull request being judged. The shape check above it proves the input
    // names a version and says nothing about WHICH one, so once a newer scanner
    // exists a pull request can pin back to an older one and be judged by the
    // rule set it chose for itself. `trust-base: off` was refused by name for
    // exactly this reason; the difference is that deleting a security step
    // reads as deleting a security step, while `version: 0.10.1` reads as
    // ordinary version management.
    const future = scriptWithFutureTagScanner();
    const run = runValidateScript(future, { version: '0.10.1' }, { GITHUB_BASE_REF: 'main' });
    expect(run.status).not.toBe(0);
    // BOTH numbers, for the same reason the npm floor names both: a refusal
    // that does not say which two values disagree sends the reader away to work
    // it out.
    expect(run.stdout).toContain('0.10.1');
    expect(run.stdout).toContain('0.25.0');
    expect(run.stdout).toContain('pull request');
    // And the remedy, which is to stop pinning at all.
    expect(run.stdout).toContain('REMOVE the `version` input');
  });

  test('leaves push events alone, where GITHUB_BASE_REF is not set', () => {
    // The event test is GITHUB_BASE_REF being non-empty, which is exactly how
    // the run step decides to pass `--trust-base` under `auto`. With it unset
    // a pin below the tag scanner is accepted: push runs are out of this
    // rule's scope. That is scope, not safety -- a push to an unprotected
    // branch runs that branch's own workflow file and is as author-controlled
    // as a pull request.
    //
    // The pins are 0.24.0 and 0.24.1 against a future tag scanner of 0.25.0:
    // below the tag scanner, and at or above the floor that holds on every
    // event (0.24.0), which does not move with the tag scanner. The same two
    // pins are refused on a pull request, so the event is what decides. A pin
    // below the floor, such as the 0.6.0 this case used before 0.24.0, is
    // refused on a push as well; the floor cases below cover that.
    const future = scriptWithFutureTagScanner();
    for (const pin of ['0.24.0', '0.24.1']) {
      expect([pin, runValidateScript(future, { version: pin }, {}).status]).toEqual([pin, 0]);
      const onPullRequest = runValidateScript(future, { version: pin }, { GITHUB_BASE_REF: 'main' });
      expect([pin, onPullRequest.status]).not.toEqual([pin, 0]);
      expect(onPullRequest.stdout).toContain('pull request');
    }
  });

  test('allows pinning forward on a pull request, and orders numerically', () => {
    // Pinning FORWARD stays allowed, on the rule's unenforced assumption that a
    // newer scanner is at least as strict; forward pins are not bounded.
    // The future constant itself is `0.25.0` this cycle, and the shipped tag
    // scanner is `0.24.0`: both are two-digit minors, which sort below a
    // single-digit minor like `0.9.0` as text despite being the larger
    // version. This forward-only test does not distinguish numeric from text
    // ordering on its own, since every value listed is above the constant either
    // way; the trap is caught by the shipped-file refusal case (0.5.9 against
    // 0.24.0 must be refused, which a text comparison would allow, since
    // "0.5.9" sorts above "0.24.0" as text).
    const future = scriptWithFutureTagScanner();
    for (const ok of ['0.25.0', '0.25.1', '0.26.0', '1.0.0', '10.0.0']) {
      expect([
        ok,
        runValidateScript(future, { version: ok }, { GITHUB_BASE_REF: 'main' }).status,
      ]).toEqual([ok, 0]);
    }
  });

  test('accepts the scanner this tag actually ships, on every event', () => {
    // Against the REAL file, not the future one: the shipped default and the
    // shipped tag scanner have to pass on a pull-request run, or every
    // consumer's pull request goes red the day this lands.
    const shipped = `${tagScannerPart('MAJOR')}.${tagScannerPart('MINOR')}.${tagScannerPart('PATCH')}`;
    expect(runValidateWith({ version: shipped }, { GITHUB_BASE_REF: 'main' }).status).toBe(0);
    expect(runValidateWith({}, { GITHUB_BASE_REF: 'main' }).status).toBe(0);
    // 0.11.0 is the withdrawn release, and 0.23.1 is the release this tag
    // replaces, so both sit below the tag scanner and are refused on a pull
    // request like any older pin. This tag is the first patch of its minor,
    // so no published version shares its major.minor with a lower patch:
    // every refusal here is the minor leg of the comparison deciding, on the
    // unmodified step.
    expect(runValidateWith({ version: '0.11.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.12.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.13.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.14.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.15.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.16.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.16.1' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.17.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.18.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.18.1' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.18.2' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.19.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.20.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.20.1' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.21.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.22.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.22.1' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.22.2' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.23.0' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    expect(runValidateWith({ version: '0.23.1' }, { GITHUB_BASE_REF: 'main' }).status).not.toBe(0);
    for (const ok of ['0.24.0', '0.24.1', '1.0.0']) {
      expect([ok, runValidateWith({ version: ok }, { GITHUB_BASE_REF: 'main' }).status]).toEqual([
        ok,
        0,
      ]);
    }
  });

  test('lets the shape check answer first for a version that is not a version', () => {
    // Two separate checks, deliberately, and the order decides which message a
    // reader gets. `latest` is not a version at all, and the useful answer says
    // so: that pin does not merely choose weaker rules, it is the dist-tag
    // family this input refuses outright. Reversing the order would answer a
    // malformed pin with a lecture about pull requests, and would also hand the
    // comparison a value it cannot parse.
    const run = runValidateWith({ version: 'latest' }, { GITHUB_BASE_REF: 'main' });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('must be an exact version');
    expect(run.stdout).not.toContain('judged by');
  });

  test('keeps the tag scanner, the input default and the published packages one number', () => {
    // THE DRIFT GUARD, and the most important case here. Four numbers in four
    // places have to say the same thing: the scanner this repository publishes
    // from each package, the `version` input's default, and the constant the
    // pull-request rule compares against. Let them drift and the rule silently
    // measures against a scanner nobody ships -- a constant left BEHIND a
    // published scanner would go on admitting the pin it exists to refuse, and
    // would do it quietly.
    const tagScanner = `${tagScannerPart('MAJOR')}.${tagScannerPart('MINOR')}.${tagScannerPart('PATCH')}`;
    for (const pkg of ['core', 'cli']) {
      const version = JSON.parse(
        readFileSync(path.join(ROOT, 'packages', pkg, 'package.json'), 'utf8')
      ).version;
      expect([pkg, tagScanner]).toEqual([pkg, version]);
    }
    // Read with the release gate's own reader, which is scoped to the `inputs:`
    // block and keyed on the `version:` input. An earlier version of this line
    // matched whichever `default:` happened to sit directly above `path:`,
    // which is a POSITIONAL claim, not a claim about the version input:
    // inserting a new input between the two with its own `default: 0.6.0` left
    // this case green while the real default had drifted to 0.9.9.
    expect(readActionVersionDefault(actionYml)).toBe(tagScanner);
  });

  test('keeps the shape check and the re-match byte-identical', () => {
    // The re-match above the pull-request gate exists so a reader repairing
    // the shape check cannot silently empty BASH_REMATCH out from under the
    // two comparisons that read it, the pull-request rule and the floor. Its "internal error" branch is UNREACHABLE, and the reason is
    // precisely that the two patterns are the same program run on the same
    // unchanged variable. Nothing but this assertion enforces "the same".
    // Change one character of either and the branch becomes reachable, which
    // means a value the shape check admitted would be refused as an internal
    // error, or -- the direction that matters -- a value the shape check
    // refused could be parsed differently here.
    const script = extractRunScript(VALIDATE_STEP);
    const patterns = script.match(/=~ (\^\(0\|\[1-9\]\[0-9\]\*\)[^\s]*\$)/g) ?? [];
    // Two and exactly two: the shape check and the re-match. A third would be
    // a third idea of what a version is, and a first-only match would mean one
    // of them had been rewritten past recognition.
    expect(patterns.length).toBe(2);
    expect(patterns[0]).toBe(patterns[1]);
  });

  test('writes the pull-request check accept-only-if, after the version shape check', () => {
    // Stated as text because behaviour cannot see a check that is not there,
    // and because the FAILURE DIRECTION is the point. `[` returns 2 on a
    // malformed comparison and an `if` reads 2 as false, so a refuse-if shape
    // turns an arithmetic error into permission. The flag must therefore start
    // at 0 and only be raised by a comparison that succeeded.
    const code = extractRunScript(VALIDATE_STEP)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    const shapeAt = code.indexOf('must be an exact version');
    const initAt = code.indexOf('DG_PR_SCANNER_OK=0');
    const refuseAt = code.indexOf('"${DG_PR_SCANNER_OK}" -ne 1');
    expect([shapeAt, initAt, refuseAt].every((i) => i !== -1)).toBe(true);
    expect(initAt).toBeGreaterThan(shapeAt);
    expect(refuseAt).toBeGreaterThan(initAt);
    // The event test is the one the run step already uses for `--trust-base`
    // under `auto`, not a second detector invented here, and it wraps the new
    // check rather than sitting somewhere else in the step. Bounded at BOTH
    // ends, for two different reasons. The LOWER bound is what the assertion
    // needs today: a search of the whole file would find the run step's own
    // copy of the same idiom, which lives in a different step entirely and
    // would satisfy a gate that had been deleted from this one. The UPPER bound
    // is insurance rather than a live need -- the validate step uses
    // GITHUB_BASE_REF exactly once, and it is this gate -- but a second use
    // added below the flag initialisation later would otherwise stand in for a
    // deleted gate. As written, deleting the gate turns this case red.
    const gateAt = code.indexOf('-n "${GITHUB_BASE_REF:-}"', shapeAt);
    expect(gateAt).toBeGreaterThan(shapeAt);
    expect(gateAt).toBeLessThan(initAt);
  });
});

// The three numbers DG_SCANNER_FLOOR is built from, read out of action.yml for
// the same reason as the tag scanner's.
function scannerFloorPart(part) {
  const found = new RegExp(`DG_SCANNER_FLOOR_${part}=([0-9]+)`).exec(actionYml);
  expect([part, found === null]).toEqual([part, false]);
  return Number(found[1]);
}

describe('action.yml "Validate inputs", the scanner floor on every event', () => {
  // 0.24.0 is the first scanner with the checks the action relies on. An
  // older one chosen through the `version` input runs without them, on a push
  // as much as on a pull request, so the step refuses it whatever the event.

  test('refuses a version below the floor off a pull request, and says what to do', () => {
    // 0.23.1 is the release just below the floor. 0.9.0 is the ordering trap:
    // as text "0.9.0" sorts above "0.24.0", so a text comparison accepts it.
    for (const old of ['0.1.0', '0.5.9', '0.9.0', '0.11.1', '0.23.0', '0.23.1']) {
      const run = runValidateWith({ version: old }, {});
      expect([old, run.status]).not.toEqual([old, 0]);
      expect(run.stdout).toContain(`asks for scanner ${old}`);
      expect(run.stdout).toContain('no scanner older than 0.24.0, on any event');
      // Why, and both ways out.
      expect(run.stdout).toContain('would run without them');
      expect(run.stdout).toContain('REMOVE the `version` input');
      expect(run.stdout).toContain('raise it to 0.24.0 or newer');
    }
  });

  test('refuses a version below the floor on a pull request as well', () => {
    // On the shipped file the pull-request rule answers first there, because
    // the tag scanner is at or above the floor. What matters is that no event
    // lets the pin through.
    for (const old of ['0.5.9', '0.23.1']) {
      expect([old, runValidateWith({ version: old }, { GITHUB_BASE_REF: 'main' }).status]).not.toEqual([old, 0]);
    }
  });

  test('accepts the floor, the default and anything above, off a pull request', () => {
    expect(runValidateWith({}, {}).status).toBe(0);
    for (const ok of ['0.24.0', '0.24.1', '0.100.0', '1.0.0', '10.0.0']) {
      expect([ok, runValidateWith({ version: ok }, {}).status]).toEqual([ok, 0]);
    }
  });

  test('does not move with the tag scanner', () => {
    // With the tag scanner one minor ahead, the floor is where it was: a push
    // pinning 0.23.1 is still refused by it, and its message still names
    // 0.24.0 and not the future tag scanner.
    const future = scriptWithFutureTagScanner();
    const run = runValidateScript(future, { version: '0.23.1' }, {});
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('no scanner older than 0.24.0, on any event');
    expect(run.stdout).not.toContain('0.25.0');
  });

  test('is never above the scanner this tag ships', () => {
    // A floor above the tag scanner would refuse the default, and every
    // consumer with no `version` input would go red. Compared as numbers.
    const floor = ['MAJOR', 'MINOR', 'PATCH'].map(scannerFloorPart);
    const tag = ['MAJOR', 'MINOR', 'PATCH'].map((part) => Number(tagScannerPart(part)));
    const firstDifference = floor.map((n, i) => n - tag[i]).find((d) => d !== 0) ?? 0;
    expect([floor.join('.'), tag.join('.'), firstDifference <= 0]).toEqual([floor.join('.'), tag.join('.'), true]);
  });

  test('is written accept-only-if, outside the pull-request gate', () => {
    // The same failure direction as the pull-request rule: the flag starts at
    // 0 and only a comparison that succeeded raises it. And the refusal is
    // below the pull-request rule's own, which ends that gate, so it is not
    // inside it: the behaviour cases above show it firing with no base ref.
    const code = extractRunScript(VALIDATE_STEP)
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    const initAt = code.indexOf('DG_FLOOR_OK=0');
    const refuseAt = code.indexOf('"${DG_FLOOR_OK}" -ne 1');
    const pullRequestRefuseAt = code.indexOf('"${DG_PR_SCANNER_OK}" -ne 1');
    expect([initAt, refuseAt, pullRequestRefuseAt].every((i) => i !== -1)).toBe(true);
    expect(initAt).toBeGreaterThan(pullRequestRefuseAt);
    expect(refuseAt).toBeGreaterThan(initAt);
    expect(code.split('DG_FLOOR_OK=1').length - 1).toBe(3);
  });
});

describe('action.yml "Report dep-guard result", under GitHub bash flags', () => {
  function runReport(exitCode) {
    const workspace = mkdtempSync(path.join(tmpdir(), 'depguard-action-report-'));
    const scriptFile = path.join(workspace, 'report.sh');
    writeFileSync(scriptFile, extractRunScript('Report dep-guard result'));
    try {
      const stdout = execFileSync(
        'bash',
        ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH ?? '', DG_EXIT_CODE: exitCode },
        }
      );
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      return {
        status: typeof err.status === 'number' ? err.status : -1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
      };
    }
  }

  test('re-raises dep-guard exit codes unchanged', () => {
    expect(runReport('0').status).toBe(0);
    expect(runReport('1').status).toBe(1);
    // The one that must not become 1.
    expect(runReport('2').status).toBe(2);
  });

  test('says exit 2 is not a clean scan, in different words from findings', () => {
    expect(runReport('2').stdout).toContain('could not complete');
    expect(runReport('1').stdout).toContain('blocking findings');
  });

  test('fails rather than passing when no exit code was recorded at all', () => {
    // Reachable now that this step runs under always(): an input that
    // failed validation means the run step never wrote an exit code. A
    // bare `exit ""` is a bash usage error, so the step would have failed
    // for a reason unrelated to the scan, with a confusing message.
    //
    // It re-raises 2, not 1. Nothing scanned the change, which is the same
    // fact as every other could-not-run and a different fact from "there are
    // blocking findings". Exit 1 here would tell a caller the scan reached a
    // verdict it never reached.
    const run = runReport('');
    expect(run.status).toBe(2);
    expect(run.stdout).toContain('did not run to completion');
  });

  test('treats any other code as could not run, never as findings', () => {
    // 126 and 127 are what the SHELL produces when a binary is missing or not
    // executable, which is exactly what a failed install looks like from
    // here. Reporting those as findings would invent a verdict.
    for (const code of ['3', '126', '127']) {
      const run = runReport(code);
      expect([code, run.status]).toEqual([code, 2]);
      expect(run.stdout).toContain('did not produce a result');
      expect(run.stdout).not.toContain('blocking findings');
    }
  });
});

describe('action.yml step wiring', () => {
  test('the upload and report steps run even when an earlier step failed', () => {
    // if: always() is what keeps the upload reachable if anything above
    // it goes wrong. Without it, a failure anywhere earlier skips the
    // upload silently.
    const uploadAt = actionYml.indexOf('- name: Upload SARIF');
    const reportAt = actionYml.indexOf('- name: Report dep-guard result');
    expect(uploadAt).toBeGreaterThan(-1);
    expect(reportAt).toBeGreaterThan(uploadAt);
    const uploadBlock = actionYml.slice(uploadAt, reportAt);
    const reportBlock = actionYml.slice(reportAt);
    expect(uploadBlock).toContain('always()');
    expect(reportBlock).toContain('always()');
  });

  test('does not reintroduce a set line that leaves errexit live', () => {
    // `set -uo pipefail` reads like it configures the shell but leaves
    // GitHub's own -e in place, which is what made the status line
    // unreachable.
    const script = extractRunScript('Run dep-guard');
    expect(script).not.toMatch(/^\s*set -uo pipefail\s*$/m);
    expect(script).toMatch(/set \+e|\|\| SCAN_STATUS=\$\?/);
  });
});
