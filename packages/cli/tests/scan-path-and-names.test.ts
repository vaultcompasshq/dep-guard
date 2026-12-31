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

  test('may be a clone or a linked worktree kept inside a checkout', async () => {
    const { dir, base } = initRepo({ 'package.json': CLEAN });
    writeAt(dir, 'package.json', RISKY);
    commitAll(dir, 'head');
    const { dir: outer } = initRepo({ 'package.json': CLEAN });
    git(outer, ['clone', '-q', '-b', 'feature', dir, 'nested']);
    git(dir, ['worktree', 'add', '-q', '--detach', path.join(dir, 'trees', 'modules'), 'feature']);
    for (const place of [path.join(outer, 'nested'), path.join(dir, 'trees', 'modules')]) {
      const result = await run(place, ['scan', '.', ...trusted(base)]);
      expect({ place, code: result.code }).toEqual({ place, code: 1 });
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
    // A query git cannot answer is a refusal, not "no".
    const bin = tmpDir();
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(
      path.join(bin, 'git'),
      '#!/bin/sh\ncase "$*" in *superproject*) echo "fatal: made to fail" >&2; exit 128 ;; esac\nexec "' + real + '" "$@"\n',
      { mode: 0o755 }
    );
    const broken = { ...process.env, PATH: bin + ':' + process.env.PATH };
    const failed = await run(other.dir, ['scan', '.', '--trust-base', other.base, ...OUT], broken);
    expect({ code: failed.code, stdout: failed.stdout }).toEqual({ code: 2, stdout: '' });
    expect(failed.stderr).toContain('made to fail');
    // Also when the outer index no longer lists it.
    git(dir, ['rm', '-q', '--cached', 'app']);
    expect(git(inside, ['rev-parse', '--show-superproject-working-tree'])).toBe('');
    expectStopped(await run(dir, ['scan', 'app', ...trusted(other.base)]), says);
  }, TIMEOUT);
});

describe('names that are not valid UTF-8', () => {
  /** Stages raw names, of any mode, without a file on disk. */
  const stage = (dir: string, entries: Array<[Buffer, string, string?]>): void => {
    for (const [name, body, mode = '100644'] of entries) {
      const id = mode === '160000' ? git(dir, ['rev-parse', 'HEAD']) : git(dir, ['hash-object', '-w', '--stdin'], body);
      const entry = Buffer.concat([Buffer.from(mode + ' ' + id + '\t'), name, Buffer.from('\0')]);
      git(dir, ['update-index', '-z', '--index-info'], entry);
    }
  };
  const raw = (before: string, byte: number, after = ''): Buffer =>
    Buffer.concat([Buffer.from(before), Buffer.from([byte]), Buffer.from(after)]);

  const cases: Array<[string, Array<[Buffer, string, string?]>, string]> = [
    ['two manifests that decode to one name', [[raw('a', 0xf1, '/package.json'), RISKY], [raw('a', 0xf2, '/package.json'), CLEAN]], '"a\\xf1/package.json"'],
    ['a name with no known extension', [[raw('reqs', 0xf1, '.list'), 'lodash\n']], '"reqs\\xf1.list"'],
    ['a symlink', [[raw('link', 0xf1), 'package.json', '120000']], '"link\\xf1"'],
    ['a submodule entry', [[raw('mod', 0xf1), '', '160000']], '"mod\\xf1"'],
    ['a name with a TAB after the bytes', [[raw('x', 0xf1, '\tpackage.json'), CLEAN]], '"x\\xf1\\x09package.json"'],
    ['two names of one directory that decode alike', [[raw('img/l', 0xf1, '.png'), 'x'], [raw('img/l', 0xf2, '.png'), 'y']], '"img/l\\xf1.png"'],
    ['a directory', [[raw('d', 0xff, '/deep/readme'), 'x']], '"d\\xff/deep/readme"'],
  ];
  test.each(cases)('%s: exit 2 in every mode, with the bytes escaped', async (_title, entries, says) => {
    const { dir, base } = initRepo({ 'package.json': CLEAN });
    stage(dir, entries);
    expectStopped(await run(dir, ['scan', '.', '--staged', ...OUT]), says);
    git(dir, ['commit', '-q', '-m', 'names']);
    for (const flags of [[], ['--base', base], ['--trust-base', base]]) {
      expectStopped(await run(dir, ['scan', '.', ...flags, ...OUT]), says);
    }
    // On the base side only.
    const named = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['read-tree', base]);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'names gone']);
    writeAt(dir, 'more.txt', 'x\n');
    commitAll(dir, 'more');
    expectStopped(await run(dir, ['scan', '.', ...trusted(named)]), says);
  }, TIMEOUT);

  test('valid names outside ASCII are read, a real replacement character included', async () => {
    const { dir, base } = initRepo({ 'package.json': CLEAN });
    writeAt(dir, 'caf\u{e9}/package.json', RISKY);
    writeAt(dir, 'odd\u{fffd}/package.json', RISKY);
    writeAt(dir, '\u{65e5}\u{672c}.png', 'x');
    git(dir, ['add', '-A']);
    const found = async (flags: string[]): Promise<void> => {
      const result = await run(dir, ['scan', '.', ...flags, ...OUT]);
      expect({ flags, code: result.code }).toEqual({ flags, code: 1 });
      expect(JSON.parse(result.stdout).findings).toHaveLength(2);
    };
    await found(['--staged']);
    git(dir, ['commit', '-q', '-m', 'names']);
    await found([]);
    await found(['--base', base, '--trust-base', base]);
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
