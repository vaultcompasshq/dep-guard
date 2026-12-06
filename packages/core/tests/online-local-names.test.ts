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

  test('C3 control: a Python name a lockfile entry resolves to a local directory keeps local-name', async () => {
    const dir = initRepo();
    write(dir, '.dep-guard.json', NOTE);
    write(dir, 'pyproject.toml', '[project]\nname = "app"\n');
    commit(dir, 'base');
    tag(dir, 'base');
    write(dir, 'requirements.txt', 'corp-tool\n');
    write(
      dir,
      'uv.lock',
      ['version = 1', '[[package]]', 'name = "corp-tool"', 'version = "1.0"', 'source = { directory = "tools/corp-tool" }', ''].join('\n')
    );
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain('corp-tool');
    expect(localEntries(result).map((entry) => [entry.name, entry.reason])).toEqual([['corp-tool', 'local-name']]);
    expect(result.exitCode).toBe(0);
  });

  test('C4 control: an npm sibling a read lockfile confirms keeps local-name in every step, and "note" downgrades it', async () => {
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
    // A project with its own lockfile, which does not link the sibling, so
    // the name is not exempt there; the root lockfile confirms it local.
    write(dir, 'tools/script/package.json', tool({ [SIBLING]: '^1.0.0' }));
    commit(dir, 'head');

    const result = await pullRequest(dir);

    expect(sentNames()).not.toContain(SIBLING);
    const entries = localEntries(result);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.reason === 'local-name')).toBe(true);
    expect(result.run.couldNotRun?.code).not.toBe('online-local-name-unconfirmed');
  });
});
