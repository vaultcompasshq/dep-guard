// A name the repository defines itself is never sent to a public registry.
//
// Before this rule, `--online` in ordinary mode put a private monorepo's
// internal package names on the wire: an npm workspace sibling with no
// lockfile to confirm the link went to registry.npmjs.org (unknown-package
// resolution, registered-squat), and a Python name a uv directory, path or
// workspace source names, a Python project's own name, or a lockfile name
// recorded from an index no trusted declaration covers went to pypi.org.
//
// The lockfile confirmation and the trusted index declarations stay what
// EXEMPTS a name (a manifest can falsely claim a dependency is local to
// dodge the checks), so a name withheld here is not exempt: it is reported
// unchecked online with the reason local-name, which a pull-request run
// does not pass (exit 2 unless "onlineUnchecked": "note"), and every
// offline finding about it stays exactly as the offline checks made it.
//
// Both clients are substituted with jest.unstable_mockModule (see
// scan-online.test.ts for why), so nothing here touches the network; every
// assertion is about what the mocks were asked.
import { jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { scan as ScanFn } from '../src/scan.js';
import type { fetchPackument, fetchWeeklyDownloads } from '../src/online/registry-client.js';
import type { fetchPypiProject } from '../src/online/pypi-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_CORPUS = path.join(__dirname, '..', 'fixtures', 'corpus');

const fetchPypiProjectMock: jest.MockedFunction<typeof fetchPypiProject> = jest.fn();
const fetchPackumentMock: jest.MockedFunction<typeof fetchPackument> = jest.fn();
const fetchWeeklyDownloadsMock: jest.MockedFunction<typeof fetchWeeklyDownloads> = jest.fn();

jest.unstable_mockModule('../src/online/pypi-client.js', () => ({
  fetchPypiProject: fetchPypiProjectMock,
  PYPI_JSON_API: 'https://pypi.org/pypi',
}));
jest.unstable_mockModule('../src/online/registry-client.js', () => ({
  fetchWeeklyDownloads: fetchWeeklyDownloadsMock,
  fetchPackument: fetchPackumentMock,
  DEFAULT_REGISTRY: 'https://registry.npmjs.org',
}));

let scan: typeof ScanFn;

function initRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'depguard-local-names-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir });
  return dir;
}

function write(dir: string, rel: string, content: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
}

function commit(dir: string, message = 'update'): void {
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], { cwd: dir });
}

function tag(dir: string, name: string): void {
  execFileSync('git', ['tag', name], { cwd: dir });
}

// Every name any client was asked about, whichever endpoint.
function sentNames(): string[] {
  return [
    ...fetchPypiProjectMock.mock.calls.map(([name]) => name),
    ...fetchPackumentMock.mock.calls.map(([name]) => name),
    ...fetchWeeklyDownloadsMock.mock.calls.flatMap(([names]) => names),
  ];
}

async function audit(dir: string, extra: Partial<Parameters<typeof ScanFn>[0]> = {}) {
  return scan({ repoRoot: dir, mode: { kind: 'audit' }, corpusDir: FIXTURE_CORPUS, online: true, ...extra });
}

function pullRequest(dir: string, extra: Partial<Parameters<typeof ScanFn>[0]> = {}) {
  return scan({
    repoRoot: dir,
    mode: { kind: 'base', ref: 'base' },
    trustBase: 'base',
    corpusDir: FIXTURE_CORPUS,
    online: true,
    ...extra,
  });
}

function localEntries(result: Awaited<ReturnType<typeof ScanFn>>) {
  return (result.run.online.unchecked?.names ?? []).filter(
    (entry) => entry.reason === 'local-name' || entry.reason === 'local-name-unconfirmed'
  );
}

beforeEach(async () => {
  fetchPypiProjectMock.mockReset();
  fetchPackumentMock.mockReset();
  fetchWeeklyDownloadsMock.mockReset();
  fetchPypiProjectMock.mockResolvedValue('absent');
  fetchPackumentMock.mockResolvedValue(null);
  fetchWeeklyDownloadsMock.mockResolvedValue({ counts: new Map(), noRecord: new Set() });
  process.env.XDG_CACHE_HOME = mkdtempSync(path.join(tmpdir(), 'depguard-local-names-cache-'));
  jest.resetModules();
  ({ scan } = await import('../src/scan.js'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

const SIBLING = 'corp-internal-billing';

function npmWorkspace(dir: string, appDeps: Record<string, string>): void {
  write(dir, 'package.json', JSON.stringify({ name: 'corp-root', private: true, workspaces: ['packages/*'] }));
  write(dir, `packages/billing/package.json`, JSON.stringify({ name: SIBLING, version: '1.0.0' }));
  write(dir, 'packages/app/package.json', JSON.stringify({ name: 'corp-app', version: '1.0.0', dependencies: appDeps }));
}

describe('npm: a workspace sibling with no lockfile', () => {
  test('L1 audit: the sibling name is sent nowhere, and is unchecked with the reason local-name', async () => {
    const dir = initRepo();
    npmWorkspace(dir, { [SIBLING]: '^1.0.0', lodash: '^4.17.21' });
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain(SIBLING);
    // Not a blanket switch-off: an ordinary name is still looked up.
    expect(sentNames()).toContain('lodash');
    // One entry per step that would have sent it.
    expect(localEntries(result).map((entry) => [entry.name, entry.ecosystem, entry.step])).toEqual([
      [SIBLING, 'npm', 'registered-squat'],
      [SIBLING, 'npm', 'unknown-package'],
    ]);
    // The offline finding about it is not cleared, lowered or escalated.
    const finding = result.findings.find((entry) => entry.packageName === SIBLING && entry.ruleId === 'unknown-package');
    expect(finding?.severity).toBe('high');
    expect(finding?.details?.onlineResolution).toBe('local-name');
    expect(result.run.diagnostics.map((entry) => entry.code)).toContain('online-local-name-not-sent');
  });

  test('L2 pull request: the sibling is not sent and the run does not pass (exit 2)', async () => {
    // The base defines the sibling, but no read lockfile confirms the link,
    // and registered-squat needs the lockfile: the hard stop.
    const dir = initRepo();
    npmWorkspace(dir, {});
    commit(dir, 'base');
    tag(dir, 'base');
    npmWorkspace(dir, { [SIBLING]: '^1.0.0' });
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain(SIBLING);
    expect(result.exitCode).toBe(2);
    expect(result.run.couldNotRun?.code).toBe('online-local-name-unconfirmed');
    expect(localEntries(result).map((entry) => [entry.step, entry.reason])).toEqual([
      ['registered-squat', 'local-name-unconfirmed'],
      ['unknown-package', 'local-name'],
    ]);
  });

  test('L3 a name only a package.json outside any workspace defines is withheld too', async () => {
    const dir = initRepo();
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'corp-tooling': '^1.0.0' } }));
    write(dir, 'tools/corp-tooling/package.json', JSON.stringify({ name: 'corp-tooling', version: '1.0.0' }));
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-tooling');
    expect(localEntries(result).map((entry) => entry.name)).toContain('corp-tooling');
  });

  test('L4 control: a sibling a read npm lockfile confirms is exempt, sent nowhere and not counted', async () => {
    const dir = initRepo();
    npmWorkspace(dir, { [SIBLING]: '^1.0.0' });
    write(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: 'corp-root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-root', workspaces: ['packages/*'] },
          'packages/app': { name: 'corp-app', version: '1.0.0', dependencies: { [SIBLING]: '^1.0.0' } },
          'packages/billing': { name: SIBLING, version: '1.0.0' },
          [`node_modules/${SIBLING}`]: { resolved: 'packages/billing', link: true },
          'node_modules/corp-app': { resolved: 'packages/app', link: true },
        },
      })
    );
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain(SIBLING);
    expect(localEntries(result)).toEqual([]);
    expect(result.findings.filter((entry) => entry.packageName === SIBLING)).toEqual([]);
  });
});

describe('Python: names the repository defines locally', () => {
  test('L5 a uv path source whose target this side cannot confirm is not sent to PyPI', async () => {
    const dir = initRepo();
    write(
      dir,
      'pyproject.toml',
      ['[project]', 'name = "app"', 'dependencies = ["corp-ledger"]', '[tool.uv.sources]', 'corp-ledger = { path = "../vendor/corp-ledger" }', ''].join(
        '\n'
      )
    );
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-ledger');
    expect(localEntries(result).map((entry) => [entry.name, entry.ecosystem, entry.step])).toEqual([
      ['corp-ledger', 'pypi', 'pypi-existence'],
    ]);
  });

  test('L6 a uv workspace source whose member is not covered is not sent to PyPI', async () => {
    const dir = initRepo();
    write(dir, 'libs/corp-auth/pyproject.toml', '[project]\nname = "corp-auth"\n');
    write(
      dir,
      'pyproject.toml',
      ['[project]', 'name = "app"', 'dependencies = ["corp-auth"]', '[tool.uv.sources]', 'corp-auth = { workspace = true }', ''].join('\n')
    );
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-auth');
    expect(localEntries(result).map((entry) => entry.name)).toEqual(['corp-auth']);
  });

  test('L7 a project name a pyproject.toml in the repository declares is not sent from another manifest', async () => {
    const dir = initRepo();
    write(dir, 'libs/corp-lib/pyproject.toml', '[project]\nname = "Corp_Lib"\n');
    write(dir, 'services/api/requirements.txt', 'corp-lib==1.0\nflask\n');
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-lib');
    expect(sentNames()).toContain('flask');
    expect(localEntries(result).map((entry) => entry.name)).toEqual(['corp-lib']);
  });

  test('L8 a lockfile name recorded from an index no manifest declares is not sent to PyPI', async () => {
    const dir = initRepo();
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    write(
      dir,
      'uv.lock',
      ['version = 1', '[[package]]', 'name = "corp-secret"', 'version = "1.0"', 'source = { registry = "https://pypi.corp.example/simple" }', ''].join(
        '\n'
      )
    );
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-secret');
    expect(localEntries(result).map((entry) => entry.name)).toEqual(['corp-secret']);
  });

  test('L9 a per-name mapping onto an index no file declares is not sent to PyPI', async () => {
    const dir = initRepo();
    write(
      dir,
      'pyproject.toml',
      ['[project]', 'name = "app"', 'dependencies = ["corp-thing"]', '[tool.uv.sources]', 'corp-thing = { index = "corp" }', ''].join('\n')
    );
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-thing');
    expect(localEntries(result).map((entry) => entry.name)).toEqual(['corp-thing']);
  });

  test('L10 an index only the head declares, --trust-base: not sent, and the run does not pass', async () => {
    const dir = initRepo();
    write(dir, 'requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'requirements.txt', '--extra-index-url https://pypi.corp.example/simple\nflask\ncorp-planted\n');
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('corp-planted');
    expect(localEntries(result).map((entry) => entry.name)).toEqual(['corp-planted']);
    expect(result.exitCode).toBe(2);
    expect(result.trustBase?.proposals).toContain('python index changed in this pull request (requirements.txt)');
  });

  test('L11 control: an ordinary PyPI name is still looked up and a 404 is still a critical', async () => {
    const dir = initRepo();
    write(dir, 'requirements.txt', 'depguard-planted-absent\n');
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).toEqual(['depguard-planted-absent']);
    expect(localEntries(result)).toEqual([]);
    expect(result.findings).toEqual([
      expect.objectContaining({ packageName: 'depguard-planted-absent', ruleId: 'unknown-package', severity: 'critical' }),
    ]);
  });
});

// Round 2: a name withheld only because of head-side data must not let a
// pull request turn an online check into a note. On --base/--trust-base it
// is local-name-unconfirmed, a could-not-run "onlineUnchecked": "note"
// cannot downgrade. A name trusted data confirms keeps local-name.
describe('a head-only local claim cannot downgrade an online check', () => {
  const NOTE = JSON.stringify({ onlineUnchecked: 'note' });

  function expectHardStop(result: Awaited<ReturnType<typeof ScanFn>>, name: string): void {
    expect(sentNames()).not.toContain(name);
    expect(result.exitCode).toBe(2);
    expect(result.run.couldNotRun?.code).toBe('online-local-name-unconfirmed');
    expect(result.run.couldNotRun?.message).toContain(name);
    expect(result.run.couldNotRun?.message).toContain('"onlineUnchecked": "note" does not cover this');
    expect(localEntries(result).some((entry) => entry.name === name && entry.reason === 'local-name-unconfirmed')).toBe(true);
  }

  test('R1 npm: a package.json the head adds under the name of a dependency it adds', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: {} }));
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'evil-dep': '^1.0.0' } }));
    write(dir, 'tools/evil-dep/package.json', JSON.stringify({ name: 'evil-dep', version: '1.0.0' }));
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-dep');
  });

  test('R2 Python: a pyproject.toml the head adds under the name of a requirement it adds', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'requirements.txt', 'flask\nevil-py\n');
    write(dir, 'tools/x/pyproject.toml', '[project]\nname = "evil-py"\n');
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('R3 Python: a uv path source the head adds that this side cannot confirm', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(
      dir,
      'pyproject.toml',
      ['[project]', 'name = "app"', 'dependencies = ["evil-py"]', '[tool.uv.sources]', 'evil-py = { path = "../elsewhere" }', ''].join('\n')
    );
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('R4 Python: a head mapping onto an index no file declares', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(
      dir,
      'pyproject.toml',
      ['[project]', 'name = "app"', 'dependencies = ["evil-py"]', '[tool.uv.sources]', 'evil-py = { index = "corp" }', ''].join('\n')
    );
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('R5 Python: an index only the head declares', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'requirements.txt', '--extra-index-url https://pypi.corp.example/simple\nflask\nevil-py\n');
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('R6 Python: a lockfile name recorded from an index no trusted declaration covers', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(
      dir,
      'uv.lock',
      ['version = 1', '[[package]]', 'name = "evil-py"', 'version = "1.0"', 'source = { registry = "https://pypi.corp.example/simple" }', ''].join('\n')
    );
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('C1 control: a Python project the base already defines is withheld, and "note" downgrades it', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'libs/corp-lib/pyproject.toml', '[project]\nname = "corp-lib"\n');
    write(dir, 'services/api/requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'services/api/requirements.txt', 'flask\ncorp-lib==1.0\n');
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('corp-lib');
    expect(localEntries(result).map((entry) => [entry.name, entry.reason])).toEqual([['corp-lib', 'local-name']]);
    expect(result.run.couldNotRun ?? null).toBeNull();
    expect(result.exitCode).toBe(0);
  });

  test('C2 control: the same, without "note", is the ordinary downgradable online-names-unchecked', async () => {
    const dir = initRepo();
    write(dir, 'libs/corp-lib/pyproject.toml', '[project]\nname = "corp-lib"\n');
    write(dir, 'services/api/requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'services/api/requirements.txt', 'flask\ncorp-lib==1.0\n');
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(result.exitCode).toBe(2);
    expect(result.run.couldNotRun?.code).toBe('online-names-unchecked');
  });

  test('C3 control: a uv.lock directory entry that governs the pyproject, stays inside the repository and is on the base keeps local-name', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    const lock = ['version = 1', '[[package]]', 'name = "corp-tool"', 'version = "1.0"', 'source = { directory = "tools/corp-tool" }', ''].join('\n');
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    write(dir, 'uv.lock', lock);
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'pyproject.toml', '[project]\nname = "app"\ndependencies = ["corp-tool"]\n');
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('corp-tool');
    expect(localEntries(result).map((entry) => [entry.name, entry.reason])).toEqual([['corp-tool', 'local-name']]);
    expect(result.exitCode).toBe(0);
  });

  test('C4 an npm sibling linked by a lockfile in ANOTHER directory confirms nothing: exit 2 under "note"', async () => {
    // Was a control asserting local-name. The link is per directory
    // (checks/candidates.ts isWorkspaceLocal): the root lockfile links the
    // sibling, tools/script installs through its own lockfile.
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    const root = JSON.stringify({ name: 'corp-root', private: true, workspaces: ['packages/*'] });
    const lock = JSON.stringify({
      name: 'corp-root',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'corp-root', workspaces: ['packages/*'] },
        'packages/billing': { name: SIBLING, version: '1.0.0' },
        [`node_modules/${SIBLING}`]: { resolved: 'packages/billing', link: true },
      },
    });
    const tool = (deps: Record<string, string>): string =>
      JSON.stringify({ name: 'corp-tool', version: '1.0.0', dependencies: deps });
    const toolLock = JSON.stringify({
      name: 'corp-tool',
      lockfileVersion: 3,
      requires: true,
      packages: { '': { name: 'corp-tool', version: '1.0.0' } },
    });
    write(dir, 'package.json', root);
    write(dir, 'package-lock.json', lock);
    write(dir, 'packages/billing/package.json', JSON.stringify({ name: SIBLING, version: '1.0.0' }));
    write(dir, 'tools/script/package.json', tool({}));
    write(dir, 'tools/script/package-lock.json', toolLock);
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'tools/script/package.json', tool({ [SIBLING]: '^1.0.0' }));
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expectHardStop(result, SIBLING);
    expect(localEntries(result).find((entry) => entry.step === 'registered-squat')?.reason).toBe('local-name-unconfirmed');
  });
});

// Round 3: trust-boundary holes found in review.
describe('round 3: what may confirm a local name, and what is read to withhold one', () => {
  const NOTE = JSON.stringify({ onlineUnchecked: 'note' });
  const FRESH = new Date(Date.now() - 2 * 86400000).toISOString();
  const OLD = new Date(Date.now() - 900 * 86400000).toISOString();

  function expectHardStop(result: Awaited<ReturnType<typeof ScanFn>>, name: string): void {
    expect(sentNames()).not.toContain(name);
    expect(result.exitCode).toBe(2);
    expect(result.run.couldNotRun?.code).toBe('online-local-name-unconfirmed');
    expect(localEntries(result).some((entry) => entry.name === name && entry.reason === 'local-name-unconfirmed')).toBe(true);
  }

  test('F1 a head-added uv.lock in another directory, pointing outside the repository, does not confirm a requirements line', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'services/api/requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'services/api/requirements.txt', 'flask\nevil-py\n');
    write(dir, 'other/pyproject.toml', '[project]\nname = "other"\n');
    write(
      dir,
      'other/uv.lock',
      ['version = 1', '[[package]]', 'name = "Evil_Py"', 'version = "1.0"', 'source = { directory = "../../../../tmp/nowhere" }', ''].join('\n')
    );
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('F1b a governing uv.lock directory entry only the head adds does not confirm', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'pyproject.toml', '[project]\nname = "app"\ndependencies = ["evil-py"]\n');
    write(
      dir,
      'uv.lock',
      ['version = 1', '[[package]]', 'name = "evil-py"', 'version = "1.0"', 'source = { directory = "tools/evil" }', ''].join('\n')
    );
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-py');
  });

  test('F1 control: without the uv.lock the 404 is a critical, exit 1', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'services/api/requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'services/api/requirements.txt', 'flask\nevil-py\n');
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(result.exitCode).toBe(1);
    expect(result.findings).toEqual([
      expect.objectContaining({ packageName: 'evil-py', ruleId: 'unknown-package', severity: 'critical' }),
    ]);
  });

  function npmBase(dir: string): void {
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'package.json', JSON.stringify({ name: 'corp-root', private: true, workspaces: ['packages/*'] }));
    write(dir, 'packages/real/package.json', JSON.stringify({ name: 'corp-real', version: '1.0.0' }));
    write(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: 'corp-root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-root', workspaces: ['packages/*'] },
          'packages/real': { name: 'corp-real', version: '1.0.0' },
          'node_modules/corp-real': { resolved: 'packages/real', link: true },
        },
      })
    );
    write(dir, 'tools/script/package.json', JSON.stringify({ name: 'corp-tool', version: '1.0.0', dependencies: {} }));
    write(
      dir,
      'tools/script/package-lock.json',
      JSON.stringify({ name: 'corp-tool', lockfileVersion: 3, requires: true, packages: { '': { name: 'corp-tool', version: '1.0.0' } } })
    );
  }

  function npmHeadDep(dir: string): void {
    write(dir, 'tools/script/package.json', JSON.stringify({ name: 'corp-tool', version: '1.0.0', dependencies: { dayjs: '9.9.9' } }));
    write(
      dir,
      'tools/script/package-lock.json',
      JSON.stringify({
        name: 'corp-tool',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-tool', version: '1.0.0', dependencies: { dayjs: '9.9.9' } },
          'node_modules/dayjs': {
            version: '9.9.9',
            resolved: 'https://registry.npmjs.org/dayjs/-/dayjs-9.9.9.tgz',
            integrity: 'sha512-AAAA',
          },
        },
      })
    );
  }

  function dayjsRegistry(): void {
    fetchPackumentMock.mockImplementation(async (name: string) =>
      name === 'dayjs'
        ? ({
            createdAt: OLD,
            latestVersion: '9.9.9',
            latestPublishedAt: FRESH,
            deprecated: false,
            unpublished: false,
            securityHolder: false,
            versionTimes: { '1.0.0': OLD, '9.9.9': FRESH },
          } as never)
        : null
    );
    fetchWeeklyDownloadsMock.mockResolvedValue({ counts: new Map([['dayjs', 9000000]]), noRecord: new Set() });
  }

  test('F2 a head-forged workspace link in another directory does not downgrade publish-age', async () => {
    dayjsRegistry();
    const dir = initRepo();
    npmBase(dir);
    commit(dir, 'base');
    tag(dir, 'base');
    npmHeadDep(dir);
    write(dir, 'packages/dj/package.json', JSON.stringify({ name: 'dayjs', version: '1.0.0' }));
    write(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: 'corp-root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-root', workspaces: ['packages/*'] },
          'packages/dj': { name: 'dayjs', version: '1.0.0' },
          'node_modules/dayjs': { resolved: 'packages/dj', link: true },
          'packages/real': { name: 'corp-real', version: '1.0.0' },
          'node_modules/corp-real': { resolved: 'packages/real', link: true },
        },
      })
    );
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expectHardStop(result, 'dayjs');
    expect(localEntries(result).filter((entry) => entry.name === 'dayjs').map((entry) => entry.reason)).not.toContain('local-name');
  });

  test('F2 control: with no local claim, publish-age looks dayjs up and flags the fresh version', async () => {
    dayjsRegistry();
    const dir = initRepo();
    npmBase(dir);
    write(dir, '.dep-guard.json', JSON.stringify({ onlineUnchecked: 'note', minAgeDays: 7 }));
    commit(dir, 'base');
    tag(dir, 'base');
    npmHeadDep(dir);
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).toContain('dayjs');
    expect(localEntries(result)).toEqual([]);
  });

  test('S1 --staged with --trust-base: a project HEAD defines but the trust base does not confirms nothing', async () => {
    // HEAD is not trusted on a --staged run: only the trust base is. A
    // Python name, because PyPI existence is the step whose confirmation
    // reads the reference side.
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'requirements.txt', 'flask\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'tools/x/pyproject.toml', '[project]\nname = "evil-py"\n');
    commit(dir, 'head defines it');
    write(dir, 'requirements.txt', 'flask\nevil-py\n');
    execFileSync('git', ['add', '-A'], { cwd: dir });

    const result = await scan({
      repoRoot: dir,
      mode: { kind: 'staged' },
      trustBase: 'base',
      corpusDir: FIXTURE_CORPUS,
      online: true,
    });

    expectHardStop(result, 'evil-py');
  });

  test('A1 a scan of one workspace package does not send a sibling defined outside the scan prefix', async () => {
    const dir = initRepo();
    npmWorkspace(dir, { [SIBLING]: '^1.0.0' });
    commit(dir);

    const result = await scan({
      repoRoot: path.join(dir, 'packages/app'),
      mode: { kind: 'audit' },
      corpusDir: FIXTURE_CORPUS,
      online: true,
    });

    expect(sentNames()).not.toContain(SIBLING);
    expect(localEntries(result).map((entry) => entry.name)).toContain(SIBLING);
  });

  test('A2 names defined under vendor/ and build/ (directories the scan skips) are not sent', async () => {
    const dir = initRepo();
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'corp-buildtool': '^1.0.0' } }));
    write(dir, 'vendor/corp-buildtool/package.json', JSON.stringify({ name: 'corp-buildtool', version: '1.0.0' }));
    write(dir, 'pyproject.toml', '[project]\nname = "svc"\ndependencies = ["corp-pylib"]\n');
    write(dir, 'build/corp-pylib/pyproject.toml', '[project]\nname = "corp-pylib"\n');
    commit(dir);

    const result = await audit(dir);

    expect(sentNames()).not.toContain('corp-buildtool');
    expect(sentNames()).not.toContain('corp-pylib');
    expect(localEntries(result).map((entry) => entry.name).sort()).toEqual(
      expect.arrayContaining(['corp-buildtool', 'corp-pylib'])
    );
  });

  test('A3 a name only the tracked listing defines never confirms: exit 2 under "note"', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: {} }));
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'evil-dep': '^1.0.0' } }));
    write(dir, 'vendor/evil-dep/package.json', JSON.stringify({ name: 'evil-dep', version: '1.0.0' }));
    commit(dir, 'head');

    expectHardStop(await pullRequest(dir), 'evil-dep');
  });

  // N1: a registry-resolved lock entry is never itself evidence that its
  // name is local. publish-age confirms only a link the trusted reference
  // side already has in the same lockfile directory.
  function n1Head(dir: string, extraPackages: Record<string, unknown> = {}): void {
    write(dir, 'packages/dj/package.json', JSON.stringify({ name: 'dayjs', version: '1.0.0' }));
    write(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: 'corp-root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-root', workspaces: ['packages/*'], dependencies: { chalk: '^5.0.0' } },
          'packages/dj': { name: 'dayjs', version: '1.0.0' },
          'node_modules/dayjs': { resolved: 'packages/dj', link: true },
          'node_modules/chalk': {
            version: '5.0.0',
            resolved: 'https://registry.npmjs.org/chalk/-/chalk-5.0.0.tgz',
            integrity: 'sha512-BBBB',
          },
          'node_modules/chalk/node_modules/dayjs': {
            version: '9.9.9',
            resolved: 'https://registry.npmjs.org/dayjs/-/dayjs-9.9.9.tgz',
            integrity: 'sha512-AAAA',
          },
          ...extraPackages,
        },
      })
    );
  }

  function n1Base(dir: string): void {
    write(dir, '.dep-guard.json', JSON.stringify({ onlineUnchecked: 'note', minAgeDays: 7 }));
    write(
      dir,
      'package.json',
      JSON.stringify({ name: 'corp-root', private: true, workspaces: ['packages/*'], dependencies: { chalk: '^5.0.0' } })
    );
  }

  function publishAgeReasons(result: Awaited<ReturnType<typeof ScanFn>>): string[] {
    return localEntries(result)
      .filter((entry) => entry.name === 'dayjs' && entry.step === 'publish-age')
      .map((entry) => entry.reason);
  }

  test('N1 a head-forged link beside a registry-resolved nested entry does not confirm publish-age (base has no lockfile)', async () => {
    dayjsRegistry();
    const dir = initRepo();
    n1Base(dir);
    commit(dir, 'base');
    tag(dir, 'base');
    n1Head(dir);
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('dayjs');
    expect(publishAgeReasons(result)).toEqual(['local-name-unconfirmed']);
    expect(result.exitCode).toBe(2);
    expect(result.run.couldNotRun?.code).toBe('online-local-name-unconfirmed');
  });

  test('N1b the same when the base already has the lockfile without that link', async () => {
    dayjsRegistry();
    const dir = initRepo();
    n1Base(dir);
    write(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: 'corp-root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-root', workspaces: ['packages/*'], dependencies: { chalk: '^5.0.0' } },
          'node_modules/chalk': {
            version: '5.0.0',
            resolved: 'https://registry.npmjs.org/chalk/-/chalk-5.0.0.tgz',
            integrity: 'sha512-BBBB',
          },
        },
      })
    );
    commit(dir, 'base');
    tag(dir, 'base');
    n1Head(dir);
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('dayjs');
    expect(publishAgeReasons(result)).toEqual(['local-name-unconfirmed']);
    expect(result.exitCode).toBe(2);
  });

  test('N1 control: a link the trusted base already has in that directory keeps publish-age local-name', async () => {
    dayjsRegistry();
    const dir = initRepo();
    n1Base(dir);
    write(dir, 'packages/dj/package.json', JSON.stringify({ name: 'dayjs', version: '1.0.0' }));
    write(
      dir,
      'package-lock.json',
      JSON.stringify({
        name: 'corp-root',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'corp-root', workspaces: ['packages/*'] },
          'packages/dj': { name: 'dayjs', version: '1.0.0' },
          'node_modules/dayjs': { resolved: 'packages/dj', link: true },
        },
      })
    );
    commit(dir, 'base');
    tag(dir, 'base');
    n1Head(dir);
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('dayjs');
    expect(publishAgeReasons(result)).toEqual(['local-name']);
  });

  test('L1 the could-not-run message does not claim only the change defines a name the base already has', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: {} }));
    write(dir, 'test/fixtures/left-pad/package.json', JSON.stringify({ name: 'left-pad', version: '0.0.0' }));
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }));
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expectHardStop(result, 'left-pad');
    const message = result.run.couldNotRun?.message ?? '';
    expect(message).not.toContain('only this change');
    expect(message).toContain('nothing the run trusts confirms');
    expect(message).toContain('rename');
    expect(message).toContain('node_modules');
  });
});
