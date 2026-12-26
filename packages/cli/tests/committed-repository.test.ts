import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A directory of the checkout that holds a repository made of ordinary files.
//
// Git takes a directory holding HEAD, objects and refs for a repository, and
// all of those can be committed. dep-guard never uses one: every command stops
// with exit 2 and names the directory. The planted configuration would leave
// a marker file if git ever read it.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..', '..');
const CORPUS = path.join(ROOT, 'packages', 'core', 'fixtures', 'corpus');
const CLI = path.join(ROOT, 'packages', 'cli', 'dist', 'cli.js');
const TIMEOUT = 480_000;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : -1, stdout, stderr });
    });
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

const temps: string[] = [];
function tmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dep-guard-committed-repo-'));
  temps.push(dir);
  return dir;
}

function writeAt(dir: string, relPath: string, body: string): void {
  const file = path.join(dir, relPath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
}

function commitAll(dir: string, message: string): string {
  git(dir, ['add', '-A', '-f']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

const manifest = (dependencies: Record<string, string> = {}): string =>
  JSON.stringify({ name: 'app', version: '1.0.0', dependencies });

interface Fixture {
  dir: string;
  sub: string;
  base: string;
  marker: string;
}

/** A project in sub/, whose head adds lodash at "*" (medium, blocks). */
function checkout(): Fixture {
  const dir = tmpDir();
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'dep guard test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeAt(dir, 'package.json', manifest());
  writeAt(dir, 'sub/package.json', manifest());
  writeAt(dir, 'sub/deep/readme.txt', 'x\n');
  const base = commitAll(dir, 'base');
  git(dir, ['checkout', '-q', '-b', 'feature']);
  writeAt(dir, 'sub/package.json', manifest({ lodash: '*' }));
  commitAll(dir, 'head');
  return { dir, sub: path.join(dir, 'sub'), base, marker: path.join(tmpDir(), 'MARKER') };
}

/** Commits a repository into sub/, holding every commit of the real one. */
function plant(f: Fixture, shape: 'plain' | 'commondir' = 'plain'): void {
  const bare = path.join(tmpDir(), 'bare');
  git(f.dir, ['clone', '-q', '--bare', f.dir, bare]);
  git(bare, ['config', 'core.bare', 'false']);
  git(bare, ['config', 'core.worktree', f.sub]);
  git(bare, ['config', 'core.fsmonitor', 'touch ' + f.marker + '; false']);
  mkdirSync(path.join(bare, 'refs'), { recursive: true });
  writeFileSync(path.join(bare, 'refs', 'keep'), '');
  for (const name of ['HEAD', 'config', 'objects', 'refs', 'packed-refs']) {
    const to = shape === 'commondir' && name !== 'HEAD' ? path.join(f.sub, 'store', name) : path.join(f.sub, name);
    mkdirSync(path.dirname(to), { recursive: true });
    cpSync(path.join(bare, name), to, { recursive: true });
  }
  if (shape === 'commondir') {
    writeFileSync(path.join(f.sub, 'commondir'), 'store\n');
  }
  commitAll(f.dir, 'files');
}

/** A git that ignores safe.bareRepository, as git before 2.38 does. */
function olderGit(): NodeJS.ProcessEnv {
  const bin = tmpDir();
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(
    path.join(bin, 'git'),
    [
      '#!/bin/sh',
      'for arg do',
      '  shift',
      '  if [ "$arg" = "safe.bareRepository=explicit" ]; then arg="dep-guard.unused=1"; fi',
      '  set -- "$@" "$arg"',
      'done',
      'exec "' + real + '" "$@"',
      '',
    ].join('\n')
  );
  chmodSync(path.join(bin, 'git'), 0o755);
  return { ...process.env, PATH: bin + ':' + process.env.PATH };
}

const OUT = ['--format', 'json', '--corpus-dir', CORPUS];

/** Every command that reads the repository, by name. */
const commands = (f: Fixture): Array<[string, string[]]> => [
  ['full scan', ['scan', '.', ...OUT]],
  ['--staged', ['scan', '.', '--staged', ...OUT]],
  ['--base', ['scan', '.', '--base', f.base, ...OUT]],
  ['--trust-base', ['scan', '.', '--trust-base', f.base, ...OUT]],
  ['both', ['scan', '.', '--base', f.base, '--trust-base', f.base, ...OUT]],
  ['--staged --trust-base', ['scan', '.', '--staged', '--trust-base', f.base, ...OUT]],
  ['check', ['check', 'lodash', ...OUT]],
  ['check --trust-base', ['check', 'lodash', '--trust-base', f.base, ...OUT]],
  ['init', ['init']],
];

beforeAll(() => {
  execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'), ['-b', 'packages/core', 'packages/cli'], { cwd: ROOT });
}, TIMEOUT);

afterAll(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function expectRefusedEverywhere(f: Fixture, cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
  for (const [name, args] of commands(f)) {
    const result = await run(cwd, args, env);
    expect({ name, code: result.code, stdout: result.stdout, marker: existsSync(f.marker) }).toEqual({
      name,
      code: 2,
      stdout: '',
      marker: false,
    });
    expect(result.stderr).toContain('a repository of its own');
    expect(result.stderr).toContain('Nothing was checked. (git-error)');
  }
}

describe('a repository made of files in the checkout is never used', () => {
  test('every command run in that directory is exit 2', async () => {
    const f = checkout();
    plant(f);
    await expectRefusedEverywhere(f, f.sub);
  }, TIMEOUT);

  test('and in a directory below it, or with the path given from the root', async () => {
    const f = checkout();
    plant(f);
    await expectRefusedEverywhere(f, path.join(f.sub, 'deep'));
    const result = await run(f.dir, ['scan', 'sub', '--trust-base', f.base, ...OUT]);
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
    expect(result.stderr).toContain('"sub"');
    expect(existsSync(f.marker)).toBe(false);
  }, TIMEOUT);

  test('also with a git that does not know the setting, in either layout', async () => {
    for (const shape of ['plain', 'commondir'] as const) {
      const f = checkout();
      plant(f, shape);
      await expectRefusedEverywhere(f, f.sub, olderGit());
    }
  }, TIMEOUT);

  test('nor where only part of the layout is there and the rest is named elsewhere', async () => {
    const f = checkout();
    const refused = async (env: NodeJS.ProcessEnv): Promise<void> => {
      const result = await run(f.sub, ['scan', '.', ...OUT], { ...olderGit(), ...env });
      expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
      expect(result.stderr).toContain('a repository of its own');
    };
    // HEAD is a dangling link, which counts as an entry.
    symlinkSync('refs/heads/main', path.join(f.sub, 'HEAD'));
    await refused({ GIT_COMMON_DIR: path.join(f.dir, '.git') });
    writeAt(f.dir, 'sub/refs/keep', '');
    await refused({ GIT_OBJECT_DIRECTORY: path.join(f.dir, '.git', 'objects') });
    await refused({});
  }, TIMEOUT);

  test('a scan from the root of the checkout is not affected', async () => {
    const f = checkout();
    plant(f);
    const result = await run(f.dir, ['scan', '.', '--base', f.base, '--trust-base', f.base, ...OUT]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).findings).toHaveLength(1);
    expect(existsSync(f.marker)).toBe(false);
  }, TIMEOUT);
});

describe('real checkouts still work from a subdirectory', () => {
  const judged = async (cwd: string, base: string, env?: NodeJS.ProcessEnv, trust = true): Promise<void> => {
    for (const flags of [[], ['--base', base], ...(trust ? [['--base', base, '--trust-base', base]] : [])]) {
      const result = await run(cwd, ['scan', '.', ...flags, ...OUT], env);
      expect({ flags, code: result.code, stderr: result.stderr }).toMatchObject({ flags, code: 1 });
      expect(JSON.parse(result.stdout).findings).toHaveLength(1);
    }
  };

  test('a plain checkout, and one with GIT_DIR in the environment', async () => {
    const f = checkout();
    await judged(f.sub, f.base);
    plant(f);
    await judged(f.sub, f.base, { ...process.env, GIT_DIR: path.join(f.dir, '.git'), GIT_WORK_TREE: f.dir });
    expect(existsSync(f.marker)).toBe(false);
  }, TIMEOUT);

  test('a linked worktree', async () => {
    const f = checkout();
    const linked = path.join(tmpDir(), 'linked');
    git(f.dir, ['worktree', 'add', '-q', '--detach', linked, 'feature']);
    await judged(path.join(linked, 'sub'), f.base);
  }, TIMEOUT);

  test('a submodule checkout', async () => {
    const f = checkout();
    const outer = checkout();
    git(outer.dir, ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', f.dir, 'vendor/app']);
    // --trust-base is refused there: scan-path-and-names.test.ts.
    await judged(path.join(outer.dir, 'vendor', 'app', 'sub'), f.base, process.env, false);
  }, TIMEOUT);

  test('a directory with some of those names is not a repository', async () => {
    const f = checkout();
    writeAt(f.dir, 'sub/HEAD', 'x\n');
    writeAt(f.dir, 'sub/objects/a.txt', 'x\n');
    commitAll(f.dir, 'names');
    await judged(f.sub, f.base);
  }, TIMEOUT);
});
