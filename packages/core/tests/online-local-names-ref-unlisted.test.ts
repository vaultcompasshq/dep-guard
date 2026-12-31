// A trust base whose file listing git cannot give stops the run (exit 2) when
// its setup.cfg and setup.py names are read (git-source.ts,
// listSetupFileNamesAtRef): a failed git call is never "no such file".
//
// A commit the scan could load but this one read could not list does not
// happen by arranging files, so the real function is called with a commit
// that does not exist; everything else in git-source.ts is the real module.
// The registry clients are substituted as in online-local-names.test.ts, so
// nothing here touches the network.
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
const UNLISTABLE = { name: 'base', commit: '0123456789'.repeat(4) };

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

const actualGitSource = await import('../src/git-source.js');
const asked: Array<{ name: string; commit: string }> = [];
jest.unstable_mockModule('../src/git-source.js', () => ({
  ...actualGitSource,
  listSetupFileNamesAtRef: (root: string, at: { name: string; commit: string }, prefix?: string) => {
    asked.push(at);
    return actualGitSource.listSetupFileNamesAtRef(root, UNLISTABLE, prefix);
  },
}));

let scan: typeof ScanFn;

function write(dir: string, rel: string, content: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

beforeEach(async () => {
  asked.length = 0;
  fetchPypiProjectMock.mockReset().mockResolvedValue('absent');
  fetchPackumentMock.mockReset().mockResolvedValue(null);
  fetchWeeklyDownloadsMock.mockReset().mockResolvedValue({ counts: new Map(), noRecord: new Set() });
  process.env.XDG_CACHE_HOME = mkdtempSync(path.join(tmpdir(), 'depguard-ref-unlisted-cache-'));
  ({ scan } = await import('../src/scan.js'));
});

describe('a trust-base ref that cannot be listed', () => {
  test('U1 the reader itself throws, and does not answer with no names', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'depguard-ref-unlisted-'));
    git(dir, 'init', '-q');

    await expect(actualGitSource.listSetupFileNamesAtRef(dir, UNLISTABLE)).rejects.toMatchObject({ code: 'git-error' });
  });

  test('U2 the scan stops with git-error, also under "note"', async () => {
    const name = 'acme-internal-auth';
    const dir = mkdtempSync(path.join(tmpdir(), 'depguard-ref-unlisted-'));
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'test');
    write(dir, '.dep-guard.json', JSON.stringify({ onlineUnchecked: 'note' }));
    // With a listable commit this is P9 in online-local-names.test.ts:
    // local-name, exit 0.
    write(dir, 'libs/acme_auth/setup.cfg', `[metadata]\nname = ${name}\n`);
    write(dir, 'services/api/requirements.txt', 'flask\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'branch', 'base');
    write(dir, 'services/api/requirements.txt', `flask\n${name}==1.0\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'head');

    await expect(
      scan({
        repoRoot: dir,
        mode: { kind: 'base', ref: 'base' },
        trustBase: 'base',
        corpusDir: FIXTURE_CORPUS,
        online: true,
      })
    ).rejects.toMatchObject({ code: 'git-error' });

    // The scan asked for the resolved trust base; the stand-in failed it.
    expect(asked).toMatchObject([{ name: 'base', commit: git(dir, 'rev-parse', 'refs/heads/base') }]);
    expect(fetchPypiProjectMock).not.toHaveBeenCalled();
  });
});
