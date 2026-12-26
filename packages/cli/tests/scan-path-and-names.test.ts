import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Where a pull-request run reads from when the path it is given is a link or
// a submodule, what happens to names that are not UTF-8, and what a shallow
// clone changes. All through the built command line.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..', '..');
const CORPUS = path.join(ROOT, 'packages', 'core', 'fixtures', 'corpus');
const CLI = path.join(ROOT, 'packages', 'cli', 'dist', 'cli.js');
const TIMEOUT = 480_000;
const OUT = ['--format', 'json', '--corpus-dir', CORPUS];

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

function git(cwd: string, args: string[], input?: string | Buffer): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe', input }).toString().trim();
}

const temps: string[] = [];
function tmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dep-guard-path-names-'));
  temps.push(dir);
  return dir;
}

function writeAt(dir: string, relPath: string, body: string): void {
  const file = path.join(dir, relPath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
}

function commitAll(dir: string, message: string): string {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function initRepo(files: Record<string, string>): { dir: string; base: string } {
  const dir = tmpDir();
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'dep guard test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  for (const [name, body] of Object.entries(files)) {
    writeAt(dir, name, body);
  }
  const base = commitAll(dir, 'base');
  git(dir, ['checkout', '-q', '-b', 'feature']);
  return { dir, base };
}

const CLEAN = JSON.stringify({ name: 'app', version: '1.0.0' });
// A dependency at "*" is a medium finding, which blocks.
const RISKY = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { lodash: '*' } });

const trusted = (base: string): string[] => ['--base', base, '--trust-base', base, ...OUT];

function expectStopped(result: RunResult, says: string): void {
  expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
  expect(result.stderr).toContain(says);
  expect(result.stderr).toContain('Nothing was checked.');
}

beforeAll(() => {
  execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'), ['-b', 'packages/core', 'packages/cli'], { cwd: ROOT });
}, TIMEOUT);

afterAll(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('the path of a --trust-base run', () => {
  test('is refused when a part of it is a symlink in the repository', async () => {
    const { dir, base } = initRepo({ 'app/in/package.json': CLEAN, 'sample/in/package.json': CLEAN });
    git(dir, ['mv', 'app', 'moved']);
    writeAt(dir, 'moved/in/package.json', RISKY);
    symlinkSync('sample', path.join(dir, 'app'));
    commitAll(dir, 'link');
    for (const target of ['app', 'app/in']) {
      expectStopped(await run(dir, ['scan', target, ...trusted(base)]), 'app is a symlink');
      expectStopped(await run(dir, ['scan', target, '--trust-base', base, ...OUT]), 'app is a symlink');
      expectStopped(await run(dir, ['scan', target, '--staged', '--trust-base', base, ...OUT]), 'app is a symlink');
    }
    // The same place, entered the way a shell enters it.
    const inside = path.join(dir, 'app');
    expectStopped(await run(inside, ['scan', '.', ...trusted(base)], { ...process.env, PWD: inside }), 'app is a symlink');
    expectStopped(
      await run(inside, ['check', 'lodash', '--trust-base', base, ...OUT], { ...process.env, PWD: inside }),
      'app is a symlink'
    );
    // Without a trust base the tree is taken as it is.
    expect((await run(dir, ['scan', 'app', '--base', base, ...OUT])).code).toBe(0);
  }, TIMEOUT);

  test('is checked on every route to it', async () => {
    const { dir, base } = initRepo({ 'app/package.json': CLEAN, 'sample/in/package.json': CLEAN });
    git(dir, ['mv', 'app', 'moved']);
    writeAt(dir, 'moved/package.json', RISKY);
    symlinkSync('sample/in', path.join(dir, 'app'));
    commitAll(dir, 'link');
    // A path above a working directory that was entered through the link.
    const inside = path.join(dir, 'app');
    const env = { ...process.env, PWD: inside };
    expectStopped(await run(inside, ['scan', '..', ...trusted(base)], env), 'app is a symlink');
    // A symlink outside the repository that leads to the one inside it: by an
    // absolute target, by a relative one, and through a second link.
    const outside = tmpDir();
    symlinkSync(inside, path.join(outside, 'one'));
    symlinkSync(path.relative(realpathSync(outside), path.join(realpathSync(dir), 'app')), path.join(outside, 'two'));
    symlinkSync('two', path.join(outside, 'three'));
    for (const name of ['one', 'two', 'three']) {
      expectStopped(await run(dir, ['scan', path.join(outside, name), ...trusted(base)]), 'app is a symlink');
    }
    // A working directory with no PWD, or another one, is taken as it is.
    for (const PWD of [undefined, outside]) {
      const plain = await run(path.join(dir, 'moved'), ['scan', '.', ...trusted(base)], { ...process.env, PWD });
      expect({ PWD, code: plain.code }).toEqual({ PWD, code: 1 });
    }
  }, TIMEOUT);

  test('may lead to the repository through a symlink outside it', async () => {
    const { dir, base } = initRepo({ 'app/package.json': CLEAN });
    writeAt(dir, 'app/package.json', RISKY);
    commitAll(dir, 'head');
    const link = path.join(tmpDir(), 'link');
    symlinkSync(dir, link);
    for (const target of [link, path.join(link, 'app')]) {
      const result = await run(link, ['scan', target, ...trusted(base)], { ...process.env, PWD: link });
      expect({ target, code: result.code }).toEqual({ target, code: 1 });
    }
  }, TIMEOUT);

  test('is refused in a submodule', async () => {
    const other = initRepo({ 'package.json': CLEAN });
    writeAt(other.dir, 'readme.txt', 'x\n');
    commitAll(other.dir, 'more');
    const { dir } = initRepo({ 'app/package.json': CLEAN });
    git(dir, ['mv', 'app', 'moved']);
    git(dir, ['submodule', '--quiet', 'add', other.dir, 'app']);
    commitAll(dir, 'submodule');
    const says = 'is a submodule checkout';
    expectStopped(await run(dir, ['scan', 'app', ...trusted(other.base)]), says);
    const inside = path.join(dir, 'app');
    expectStopped(await run(inside, ['check', 'lodash', '--trust-base', other.base, ...OUT]), says);
    expect((await run(inside, ['scan', '.', '--base', other.base, ...OUT])).code).toBe(0);
  }, TIMEOUT);
});

describe('names that are not valid UTF-8', () => {
  /** Stages raw names, given with octal escapes, without a file on disk. */
  const stage = (dir: string, entries: Array<[Buffer, string]>): void => {
    for (const [name, body] of entries) {
      const id = git(dir, ['hash-object', '-w', '--stdin'], body);
      git(dir, ['update-index', '-z', '--index-info'], Buffer.concat([Buffer.from('100644 ' + id + '\t'), name, Buffer.from('\0')]));
    }
  };
  const raw = (before: string, byte: number, after: string): Buffer =>
    Buffer.concat([Buffer.from(before), Buffer.from([byte]), Buffer.from(after)]);

  test('two manifests that would read as one name are exit 2, in every mode', async () => {
    const { dir, base } = initRepo({ 'package.json': CLEAN });
    stage(dir, [[raw('a', 0xf1, '/package.json'), RISKY], [raw('a', 0xf2, '/package.json'), CLEAN]]);
    const says = '"a\\xf1/package.json"';
    expectStopped(await run(dir, ['scan', '.', '--staged', ...OUT]), says);
    git(dir, ['commit', '-q', '-m', 'names']);
    expectStopped(await run(dir, ['scan', '.', ...OUT]), says);
    expectStopped(await run(dir, ['scan', '.', '--base', base, ...OUT]), says);
    expectStopped(await run(dir, ['scan', '.', ...trusted(base)]), says);
    // On the base side as well.
    const named = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['rm', '-q', '-r', '--cached', '.']);
    writeAt(dir, 'package.json', CLEAN);
    writeAt(dir, 'more.txt', 'x\n');
    commitAll(dir, 'names gone');
    expectStopped(await run(dir, ['scan', '.', ...trusted(named)]), says);
  }, TIMEOUT);

  test('a name of a file dep-guard never reads changes nothing', async () => {
    const { dir, base } = initRepo({ 'package.json': CLEAN });
    stage(dir, [[raw('logo', 0xf1, '.png'), 'x'], [raw('logo', 0xf2, '.png'), 'y']]);
    expect((await run(dir, ['scan', '.', '--staged', ...OUT])).code).toBe(0);
    git(dir, ['commit', '-q', '-m', 'names']);
    expect((await run(dir, ['scan', '.', ...trusted(base)])).code).toBe(0);
  }, TIMEOUT);
});

describe('a shallow clone', () => {
  test('gives the same answer for a base it has, and exit 2 for one it does not', async () => {
    const { dir, base } = initRepo({ 'package.json': CLEAN });
    writeAt(dir, 'package.json', RISKY);
    commitAll(dir, 'one');
    writeAt(dir, 'readme.txt', 'x\n');
    commitAll(dir, 'two');
    const clone = path.join(tmpDir(), 'clone');
    git(dir, ['clone', '-q', '--depth', '1', '-b', 'feature', 'file://' + dir, clone]);
    for (const flags of [['--base', base], ['--trust-base', base], ['--base', 'HEAD~1'], ['--trust-base', 'HEAD~2']]) {
      const result = await run(clone, ['scan', '.', ...flags, ...OUT]);
      expectStopped(result, 'does not resolve to a commit');
      expect(result.stderr).toContain('fetch-depth: 0');
    }
    // The base is compared tip against tip, so its history is not needed.
    git(clone, ['fetch', '-q', '--depth', '1', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    for (const cwd of [clone, dir]) {
      const result = await run(cwd, ['scan', '.', ...trusted(base)]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).findings).toHaveLength(1);
    }
  }, TIMEOUT);
});
