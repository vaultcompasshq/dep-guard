import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// One rule for naming the base, for --base and --trust-base alike.
//
// Every row drives the built command line and says which COMMIT the run
// used, not only how it exited. The fixture is one line of history and one
// side commit:
//
//   main (also refs/remotes/origin/main) -- first -- head (feature)
//     \-- side
//
// - Under --trust-base the commit shows in run.failOn: each commit's config
//   sets a different level, and side's is "none".
// - Under --base it shows in the findings: first adds lodash at "*" (medium,
//   blocks) and head adds react at "*" to devDependencies (low, does not).
//
// "other" is the commit a planted ref points at: side under --trust-base,
// first under --base. Judged from it the same change passes, which the
// control rows show.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..', '..');
const CORPUS = path.join(ROOT, 'packages', 'core', 'fixtures', 'corpus');
const CLI = path.join(ROOT, 'packages', 'cli', 'dist', 'cli.js');
const TIMEOUT = 480_000;

type Flag = '--base' | '--trust-base';
type Commit = 'main' | 'first' | 'head' | 'side';
const FLAGS: Flag[] = ['--base', '--trust-base'];

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { cwd: options.cwd, env: options.env ?? process.env, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
        resolve({ code, stdout, stderr });
      }
    );
  });
}

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', input }).trim();
}

function writeAt(dir: string, relPath: string, body: string): void {
  // Not path.join: a path may hold a segment such as "main:.".
  const file = dir + '/' + relPath;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
}

function commitAll(dir: string, message: string): string {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

const pkg = (extra: Record<string, unknown> = {}): string => JSON.stringify({ name: 'root', version: '1.0.0', ...extra });
const config = (failOn: string): string => JSON.stringify({ failOn });

interface Fixture {
  dir: string;
  main: string;
  side: string;
  first: string;
  head: string;
  other: string;
}

const temps: string[] = [];
let template: Fixture;

function tmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dep-guard-base-name-'));
  temps.push(dir);
  return dir;
}

function initRepo(format = 'sha1'): string {
  const dir = tmpDir();
  git(dir, ['init', '-q', '-b', 'main', '--object-format=' + format]);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'dep guard test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['remote', 'add', 'origin', dir]);
  return dir;
}

function buildFixture(format?: string): Fixture {
  const dir = initRepo(format);
  writeAt(dir, 'package.json', pkg());
  writeAt(dir, '.dep-guard.json', config('low'));
  const main = commitAll(dir, 'base');
  git(dir, ['update-ref', 'refs/remotes/origin/main', main]);
  git(dir, ['checkout', '-q', '-b', 'side']);
  writeAt(dir, '.dep-guard.json', config('none'));
  const side = commitAll(dir, 'side');
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['checkout', '-q', '-b', 'feature']);
  git(dir, ['branch', '-q', '-D', 'side']);
  writeAt(dir, 'package.json', pkg({ dependencies: { lodash: '*' } }));
  writeAt(dir, '.dep-guard.json', config('high'));
  const first = commitAll(dir, 'first');
  writeAt(dir, 'package.json', pkg({ dependencies: { lodash: '*' }, devDependencies: { react: '*' } }));
  writeAt(dir, '.dep-guard.json', config('medium'));
  const head = commitAll(dir, 'head');
  return { dir, main, side, first, head, other: side };
}

beforeAll(() => {
  execFileSync(path.join(ROOT, 'node_modules', '.bin', 'tsc'), ['-b', 'packages/core', 'packages/cli'], { cwd: ROOT });
  template = buildFixture();
}, TIMEOUT);

afterAll(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function make(flag: Flag): Fixture {
  const dir = tmpDir();
  cpSync(template.dir, dir, { recursive: true });
  return { ...template, dir, other: flag === '--base' ? template.first : template.side };
}

/** One run of the built command line with the name under test. */
function judge(dir: string, flag: Flag, name: string, env?: NodeJS.ProcessEnv): Promise<RunResult> {
  return run(['scan', dir, flag, name, '--format', 'json', '--corpus-dir', CORPUS], { env });
}

/** Which commit the run used, or the raw evidence when it is none of them. */
function commitUsed(flag: Flag, result: RunResult): string {
  if (result.stdout === '') {
    return 'no result, exit ' + result.code + ': ' + result.stderr;
  }
  const out = JSON.parse(result.stdout);
  if (flag === '--trust-base') {
    const byLevel: Record<string, Commit> = { low: 'main', high: 'first', medium: 'head', none: 'side' };
    return byLevel[out.run.failOn] ?? out.run.failOn;
  }
  const names = [...new Set(out.findings.map((finding: { packageName: string }) => finding.packageName))].sort().join();
  const byFindings: Record<string, Commit> = { 'lodash,react': 'main', react: 'first', '': 'head' };
  return byFindings[names] ?? names;
}

/** Asserts the commit used, and that the output still shows the name given. */
function expectUsed(flag: Flag, name: string, result: RunResult, commit: Commit): void {
  expect({ name, used: commitUsed(flag, result) }).toEqual({ name, used: commit });
  if (flag === '--trust-base') {
    expect(JSON.parse(result.stdout).trustBase.ref).toBe(name);
  }
}

const NAMES_THE_FIX = /[Pp]ass (the full|refs\/)/;

function expectRefused(flag: Flag, result: RunResult, says?: string): void {
  expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
  expect(result.stderr).toContain('Nothing was checked.');
  expect(result.stderr).toContain(flag === '--base' ? '(git-error)' : '(trust-base-unresolvable)');
  expect(result.stderr.trim().split('\n')).toHaveLength(1);
  // The Action's inputs take letters, digits, ".", "_", "/" and "-", so no
  // advice may use another character. The name itself is shown in quotes.
  expect(result.stderr.replace(/"[^"]*"/g, '')).not.toMatch(/[~^@]/);
  if (says !== undefined) {
    expect(result.stderr).toContain(says);
  }
}

/** A git earlier on PATH that logs each call, then runs the body. */
function wrapGit(dir: string, body: string): { env: NodeJS.ProcessEnv; calls: () => string[] } {
  const bin = tmpDir();
  const log = path.join(bin, 'log.txt');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const script = [
    '#!/bin/sh',
    'REAL="' + real + '"',
    'REPO="' + dir + '"',
    'MARK="' + bin + '/mark"',
    'printf \'%s\\n\' "$*" >>"' + log + '"',
    body,
    '',
  ].join('\n');
  writeFileSync(path.join(bin, 'git'), script, 'utf8');
  chmodSync(path.join(bin, 'git'), 0o755);
  return {
    env: { ...process.env, PATH: bin + ':' + process.env.PATH },
    calls: () => readFileSync(log, 'utf8').trim().split('\n'),
  };
}

const failing = (command: string): string =>
  'case " $* " in *" ' + command + ' "*) echo "fatal: made to fail" >&2; exit 128 ;; esac\nexec "$REAL" "$@"';

/** Fails the calls whose arguments match the shell pattern, and no other. */
const failingWhen = (pattern: string): string =>
  'case "$*" in ' + pattern + ') echo "fatal: made to fail" >&2; exit 128 ;; esac\nexec "$REAL" "$@"';

/**
 * Fails every listing of a control file, and every later look at a commit. The
 * files are listed at the same time, and .dep-guard.json at `commit`, the first
 * one asked for, fails a second after the others: the message names it all the
 * same, because which listing fails first is not the same on every run.
 */
const failingListings = (commit: string): string =>
  [
    'case "$*" in',
    '  *" ls-tree "*" -- ./"*)',
    '    : >"$MARK"',
    '    case "$*" in *" ' + commit + ' -- ./.dep-guard.json") sleep 1 ;; esac',
    '    echo "fatal: made to fail" >&2; exit 128 ;;',
    '  *"^{commit}") if [ -e "$MARK" ]; then exit 1; fi ;;',
    'esac',
    'exec "$REAL" "$@"',
  ].join('\n');

describe.each(FLAGS)('%s takes one commit from one name', (flag) => {
  const plant = (f: Fixture, ref: string, at = f.other): void => {
    git(f.dir, ['update-ref', ref, at]);
  };
  const row = (title: string, body: () => Promise<void>): void => {
    test(title, body, TIMEOUT);
  };

  row('control: the other commit, given by id, gives the other answer', async () => {
    const f = make(flag);
    const result = await judge(f.dir, flag, f.other);
    expectUsed(flag, f.other, result, flag === '--base' ? 'first' : 'side');
    expect(result.code).toBe(0);
  });

  row('accepts main, origin/main, the full names and a full id', async () => {
    const f = make(flag);
    for (const name of ['main', 'origin/main', 'refs/heads/main', 'refs/remotes/origin/main', f.main, f.main.toUpperCase()]) {
      const result = await judge(f.dir, flag, name);
      expectUsed(flag, name, result, 'main');
      expect(result.code).toBe(1);
    }
  });

  row('applies parent steps to the commit', async () => {
    const f = make(flag);
    for (const name of ['HEAD~2', 'HEAD~1^', 'main~0', f.first + '~1^{commit}']) {
      expectUsed(flag, name, await judge(f.dir, flag, name), 'main');
    }
    expectUsed(flag, 'HEAD~1', await judge(f.dir, flag, 'HEAD~1'), 'first');
    expectRefused(flag, await judge(f.dir, flag, 'main~1'), 'does not resolve to a commit');
  });

  row('refuses origin/main, with or without parent steps, when a tag has the name too', async () => {
    const f = make(flag);
    plant(f, 'refs/tags/origin/main');
    for (const name of ['origin/main', 'origin/main~1', 'origin/main~0']) {
      const result = await judge(f.dir, flag, name);
      expectRefused(flag, result, 'the name is ambiguous');
      expect(result.stderr).toContain('refs/remotes/origin/main, refs/tags/origin/main');
      expect(result.stderr).toMatch(NAMES_THE_FIX);
    }
    const full = 'refs/remotes/origin/main';
    expectUsed(flag, full, await judge(f.dir, flag, full), 'main');
  });

  row('refuses a name only a tag has, and takes the tag by its full name', async () => {
    const f = make(flag);
    git(f.dir, ['branch', '-q', '-D', 'main']);
    plant(f, 'refs/tags/main');
    expectRefused(flag, await judge(f.dir, flag, 'main'), 'pass refs/tags/main');
    git(f.dir, ['tag', '-a', '-m', 'release', 'v1.2.0', f.main]);
    expectRefused(flag, await judge(f.dir, flag, 'v1.2.0'), 'pass refs/tags/v1.2.0');
    const full = 'refs/tags/v1.2.0';
    expectUsed(flag, full, await judge(f.dir, flag, full), 'main');
  });

  row('does not look for a full ref name anywhere else', async () => {
    const f = make(flag);
    plant(f, 'refs/tags/refs/remotes/origin/x');
    expectRefused(flag, await judge(f.dir, flag, 'refs/remotes/origin/x'), 'does not resolve to a commit');
  });

  row('refuses origin/main when a local branch has the name, with and without the remote one', async () => {
    const f = make(flag);
    plant(f, 'refs/heads/origin/main');
    expectRefused(flag, await judge(f.dir, flag, 'origin/main'), 'the name is ambiguous');
    git(f.dir, ['update-ref', '-d', 'refs/remotes/origin/main']);
    expectRefused(flag, await judge(f.dir, flag, 'origin/main'), 'pass refs/heads/origin/main');
    // origin/ is a remote spelling also in a repository with no remote.
    git(f.dir, ['remote', 'remove', 'origin']);
    expectRefused(flag, await judge(f.dir, flag, 'origin/main'), 'pass refs/heads/origin/main');
  });

  row('names the remote branch when only that one was fetched', async () => {
    const f = make(flag);
    git(f.dir, ['branch', '-q', '-D', 'main']);
    expectRefused(flag, await judge(f.dir, flag, 'main'), 'pass refs/remotes/origin/main');
    git(f.dir, ['remote', 'remove', 'origin']);
    plant(f, 'refs/remotes/origin/main', f.main);
    expectRefused(flag, await judge(f.dir, flag, 'main'), 'pass refs/remotes/origin/main');
  });

  row('a ref below the wanted name is not that name', async () => {
    const f = make(flag);
    plant(f, 'refs/heads/topic/inner');
    plant(f, 'refs/remotes/origin/topic/inner');
    for (const name of ['topic', 'refs/heads/topic', 'origin/topic', 'refs/remotes/origin/topic']) {
      expectRefused(flag, await judge(f.dir, flag, name), 'does not resolve to a commit');
    }
  });

  row('refuses reserved names whatever refs carry them', async () => {
    const f = make(flag);
    git(f.dir, ['update-ref', 'ORIG_HEAD', f.other]);
    for (const name of ['remotes/origin/main', 'heads/main', 'tags/x', 'origin', 'FETCH_HEAD', 'ORIG_HEAD']) {
      plant(f, 'refs/heads/' + name);
      const result = await judge(f.dir, flag, name);
      expectRefused(flag, result, 'refusing');
      expect(result.stderr).toMatch(NAMES_THE_FIX);
    }
  });

  row('refuses FETCH_HEAD for a real file, an empty file and a tag', async () => {
    const f = make(flag);
    const file = path.join(f.dir, '.git', 'FETCH_HEAD');
    writeFileSync(file, f.other + "\t\tbranch 'x' of y\n");
    expectRefused(flag, await judge(f.dir, flag, 'FETCH_HEAD'), 'refusing');
    writeFileSync(file, '');
    plant(f, 'refs/tags/FETCH_HEAD');
    expectRefused(flag, await judge(f.dir, flag, 'FETCH_HEAD'), 'refusing');
  });

  row('HEAD is where HEAD points, not a branch or tag of that name', async () => {
    const f = make(flag);
    plant(f, 'refs/heads/HEAD');
    plant(f, 'refs/tags/HEAD');
    expectUsed(flag, 'HEAD~2', await judge(f.dir, flag, 'HEAD~2'), 'main');
    git(f.dir, ['checkout', '-q', '--detach', f.head]);
    expectUsed(flag, 'HEAD~2', await judge(f.dir, flag, 'HEAD~2'), 'main');
  });

  row('HEAD with no commit is refused even when a tag is named HEAD', async () => {
    const f = make(flag);
    plant(f, 'refs/tags/HEAD');
    git(f.dir, ['symbolic-ref', 'HEAD', 'refs/heads/unborn']);
    expectRefused(flag, await judge(f.dir, flag, 'HEAD'), 'no commit at HEAD');
    expectRefused(flag, await judge(f.dir, flag, 'refs/remotes/origin/main'), 'no commit at HEAD');
  });

  row('HEAD is read by its own target, which the ref listing may spell another way', async () => {
    const f = make(flag);
    const target = 'refs/heads/Feature';
    if (existsSync(path.join(f.dir, '.git', target))) {
      // A disk that ignores case: HEAD is valid, and no listing shows it so.
      git(f.dir, ['symbolic-ref', 'HEAD', target]);
    }
    const { env, calls } = wrapGit(f.dir, 'exec "$REAL" "$@"');
    expectUsed(flag, 'HEAD~2', await judge(f.dir, flag, 'HEAD~2', env), 'main');
    expect(calls().filter((call) => /show-ref --verify .*refs\/heads\/feature/i.test(call))).toHaveLength(1);
    expect(calls().filter((call) => /for-each-ref .*feature/i.test(call))).toEqual([]);
  });

  row('takes origin/HEAD only when it is a symbolic ref', async () => {
    const f = make(flag);
    git(f.dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    expectUsed(flag, 'origin/HEAD', await judge(f.dir, flag, 'origin/HEAD'), 'main');
    git(f.dir, ['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
    plant(f, 'refs/remotes/origin/HEAD');
    expectRefused(flag, await judge(f.dir, flag, 'origin/HEAD'), 'is not a symbolic ref');
    expectRefused(flag, await judge(f.dir, flag, 'refs/remotes/origin/HEAD'), 'is not a symbolic ref');
  });

  row('refuses a shortened commit id', async () => {
    const f = make(flag);
    // A commit object written by hand, its message counted up until the id
    // starts with the four digits, which also spell a word.
    const header =
      'tree ' + git(f.dir, ['rev-parse', f.other + '^{tree}']) + '\nparent ' + f.main + '\n' +
      'author t <t@example.invalid> 1700000000 +0000\ncommitter t <t@example.invalid> 1700000000 +0000\n\n';
    let body = '';
    for (let n = 0; ; n += 1) {
      body = header + n + '\n';
      const id = createHash('sha1').update('commit ' + body.length + '\0' + body).digest('hex');
      if (id.startsWith('feed')) {
        break;
      }
    }
    expect(git(f.dir, ['hash-object', '-t', 'commit', '-w', '--stdin'], body)).toMatch(/^feed/);
    expectRefused(flag, await judge(f.dir, flag, 'feed'), 'A shortened commit id is not accepted');
    expectRefused(flag, await judge(f.dir, flag, f.main.slice(0, 12)), 'A shortened commit id is not accepted');
  });

  row('refuses a git describe name, whether or not a tag carries it', async () => {
    const f = make(flag);
    expectRefused(flag, await judge(f.dir, flag, 'v1.0-3-g' + f.main.slice(0, 7)), 'does not resolve to a commit');
    plant(f, 'refs/tags/v1.0-3-g0000000');
    expectRefused(flag, await judge(f.dir, flag, 'v1.0-3-g0000000'), 'the only match is the tag');
  });

  row('refuses an id of the other length in a SHA-1 and in a SHA-256 repository', async () => {
    const f = make(flag);
    const long = 'a'.repeat(64);
    plant(f, 'refs/tags/' + long);
    expectRefused(flag, await judge(f.dir, flag, long), 'has 64 digits');

    const wide = buildFixture('sha256');
    const short = 'a'.repeat(40);
    plant(wide, 'refs/tags/' + short);
    expectRefused(flag, await judge(wide.dir, flag, short), 'has 40 digits');
    expectUsed(flag, wide.main, await judge(wide.dir, flag, wide.main), 'main');
  });

  row('takes a branch named with hex digits', async () => {
    const f = make(flag);
    plant(f, 'refs/heads/2026', f.main);
    expectUsed(flag, '2026', await judge(f.dir, flag, '2026'), 'main');
  });

  row('uses one commit throughout when the refs move during the run', async () => {
    for (const name of ['origin/main', 'refs/remotes/origin/main', 'main']) {
      const f = make(flag);
      // After the first call that carries the name, every ref it could mean
      // points somewhere else.
      const { env, calls } = wrapGit(
        f.dir,
        [
          '"$REAL" "$@"; status=$?',
          'case "$*" in *main*)',
          '  if [ ! -e "$MARK" ]; then',
          '    : >"$MARK"',
          '    for ref in refs/remotes/origin/main refs/heads/main refs/tags/main refs/tags/origin/main; do',
          '      "$REAL" -C "$REPO" update-ref "$ref" ' + f.other,
          '    done',
          '  fi ;;',
          'esac',
          'exit $status',
        ].join('\n')
      );
      expectUsed(flag, name, await judge(f.dir, flag, name, env), 'main');
      const named = calls().filter((call) => call.includes('main'));
      expect(named).toHaveLength(1);
      expect(named[0]).toContain('for-each-ref');
      const reads = calls().filter((call) => / ls-tree /.test(call));
      expect(reads.length).toBeGreaterThan(0);
      for (const call of reads) {
        expect(call).toMatch(new RegExp(f.main + '|' + f.head));
        expect(call).not.toMatch(/HEAD/);
      }
      for (const call of calls()) {
        expect(call).toContain('-c core.useReplaceRefs=false -c core.commitGraph=false -c safe.bareRepository=explicit ');
      }
    }
  });

  row('a git call that fails is exit 2, never a missing ref or an absent file', async () => {
    const f = make(flag);
    for (const command of ['for-each-ref', 'symbolic-ref', 'show-ref', 'remote', 'rev-parse', 'ls-tree', 'cat-file']) {
      const { env } = wrapGit(f.dir, failing(command));
      const result = await judge(f.dir, flag, 'origin/main', env);
      expect({ command, code: result.code, stdout: result.stdout }).toEqual({ command, code: 2, stdout: '' });
      // The reason is the failed call, not "no such ref" and not "no file".
      expect(result.stderr).toMatch(/made to fail|git could not read/);
    }
  });

  row('a control file that cannot be listed is exit 2, also when the commit cannot be looked up again', async () => {
    const f = make(flag);
    const { env, calls } = wrapGit(f.dir, failingListings(f.main));
    const result = await judge(f.dir, flag, 'main', env);
    expect(calls().filter((call) => call.includes(' -- ./')).length).toBeGreaterThan(1);
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
    expect(result.stderr).toContain('git could not read .dep-guard.json at "main"');
  });

  row('a tree that cannot be read is exit 2, not a tree that differs', async () => {
    const f = make(flag);
    for (const id of [f.main, f.head]) {
      const { env } = wrapGit(f.dir, failingWhen('*rev-parse*' + id + '"^{tree}"*'));
      expectRefused(flag, await judge(f.dir, flag, 'main', env), 'git could not read the tree');
    }
  });

  row('a replace ref and a graft change nothing', async () => {
    const f = make(flag);
    git(f.dir, ['config', 'core.useReplaceRefs', 'true']);
    git(f.dir, ['replace', f.main, f.other]);
    writeAt(f.dir, '.git/info/grafts', f.first + ' ' + f.side + '\n');
    expectUsed(flag, 'main', await judge(f.dir, flag, 'main'), 'main');
    expectUsed(flag, 'HEAD~2', await judge(f.dir, flag, 'HEAD~2'), 'main');
  });

  const refuseForms = async (forms: string[]): Promise<void> => {
    const f = make(flag);
    for (const form of forms) {
      const result = await judge(f.dir, flag, form);
      expect({ form, code: result.code, stdout: result.stdout }).toEqual({ form, code: 2, stdout: '' });
      expectRefused(flag, result);
      expect(result.stderr).toMatch(NAMES_THE_FIX);
    }
  };

  row('refuses an empty value, a dash, a colon, a range, white space and a backslash', async () => {
    await refuseForms([
      '', '-Sxyz', 'main:package.json', ':/base', 'main..feature', 'main...feature', 'main x', ' main', 'main\n', 'main\\x',
    ]);
  });

  row('refuses @, an upstream and a reflog position', async () => {
    const f = make(flag);
    expectRefused(flag, await judge(f.dir, flag, '@'), 'pass HEAD');
    await refuseForms(['@', '@~1', '@{u}', 'main@{u}', 'main@{0}', '@{-1}']);
  });

  row('refuses every suffix but parent steps and a peel to a commit', async () => {
    await refuseForms(['main^{tree}', 'main^{}', 'main^{/base}', 'main^@', 'main^!', 'main^-', '~1']);
  });

  row('a file named like a read of the base changes nothing', async () => {
    const f = make(flag);
    const names = ['refs/remotes/origin/main', f.main];
    for (const name of names) {
      for (const file of ['./.dep-guard.json', '.dep-guard.json', 'package.json']) {
        writeAt(f.dir, name + ':' + file, 'x\n');
      }
    }
    commitAll(f.dir, 'files named like reads');
    for (const name of names) {
      expectUsed(flag, name, await judge(f.dir, flag, name), 'main');
    }
  });

  row('files and symlinks at the base are read by object id, also when the batch read fails', async () => {
    const f = make(flag);
    // The base side has a workspace member behind a symlink, so the link text
    // is read too.
    git(f.dir, ['checkout', '-q', 'main']);
    writeAt(f.dir, 'package.json', pkg({ workspaces: ['packages/*'] }));
    writeAt(f.dir, 'real/a/package.json', JSON.stringify({ name: 'a', version: '1.0.0' }));
    mkdirSync(path.join(f.dir, 'packages'));
    symlinkSync('../real/a', path.join(f.dir, 'packages', 'a'));
    commitAll(f.dir, 'a linked member');
    git(f.dir, ['checkout', '-q', '-b', 'topic']);
    writeAt(
      f.dir,
      'package.json',
      pkg({ workspaces: ['packages/*'], dependencies: { lodash: '*' }, devDependencies: { react: '*' } })
    );
    writeAt(f.dir, '.dep-guard.json', config('medium'));
    commitAll(f.dir, 'topic');
    for (const body of ['exec "$REAL" "$@"', failing('--batch')]) {
      const { env, calls } = wrapGit(f.dir, body);
      expectUsed(flag, 'main', await judge(f.dir, flag, 'main', env), 'main');
      expect(calls().filter((call) => call.includes(' cat-file ')).length).toBeGreaterThan(0);
      expect(calls().filter((call) => / show |[0-9a-f]{40}:|HEAD:/.test(call))).toEqual([]);
    }
  });
});

describe('which base may be HEAD', () => {
  /** A commit other than HEAD that holds HEAD's tree. */
  const sameTree = (f: Fixture): string =>
    git(f.dir, ['commit-tree', f.head + '^{tree}', '-p', f.main, '-m', 'same tree']);
  const refused = (result: RunResult, says: string, code: string): void => {
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
    expect(result.stderr).toContain(says);
    expect(result.stderr).toContain('Nothing was checked. (' + code + ')');
  };

  test('--trust-base: refused, by commit and by tree', async () => {
    const f = make('--trust-base');
    for (const name of ['HEAD', 'feature', f.head]) {
      refused(await judge(f.dir, '--trust-base', name), 'the same commit as HEAD', 'trust-base-is-head');
    }
    refused(await judge(f.dir, '--trust-base', sameTree(f)), 'an identical tree', 'trust-base-same-tree');
  }, TIMEOUT);

  test('--base with --trust-base: refused, by commit and by tree', async () => {
    const f = make('--base');
    for (const [name, says, code] of [
      ['HEAD', 'the same commit as HEAD', 'base-is-head'],
      [f.head, 'the same commit as HEAD', 'base-is-head'],
      [sameTree(f), 'an identical tree', 'base-same-tree'],
    ]) {
      const result = await run([
        'scan', f.dir, '--base', name, '--trust-base', 'origin/main', '--format', 'json', '--corpus-dir', CORPUS,
      ]);
      refused(result, says, code);
      expect(result.stderr).toContain('--base ' + name);
    }
  }, TIMEOUT);

  test('--base alone: allowed, said on stderr and in the report', async () => {
    const f = make('--base');
    for (const name of ['HEAD', f.head]) {
      const result = await judge(f.dir, '--base', name);
      expectUsed('--base', name, result, 'head');
      expect(result.code).toBe(0);
      expect(result.stderr).toContain('--base "' + name + '" is the same commit as HEAD');
      const codes = JSON.parse(result.stdout).run.diagnostics.map((entry: { code: string }) => entry.code);
      expect(codes).toContain('base-same-as-head');
    }
    const text = await run(['scan', f.dir, '--base', 'HEAD', '--corpus-dir', CORPUS]);
    expect(text.code).toBe(0);
    expect(text.stderr).toContain('--base "HEAD" is the same commit as HEAD');
    const twin = await judge(f.dir, '--base', sameTree(f));
    expect(twin.code).toBe(0);
    expect(twin.stderr).toContain('the same tree as HEAD');
    expect((await judge(f.dir, '--base', 'HEAD~1')).stderr).not.toContain('as HEAD');
  }, TIMEOUT);
});

describe('the name given stays in every report, and the other readers follow the rule', () => {
  const full = 'refs/remotes/origin/main';

  test('text and SARIF show the name, not the id', async () => {
    const f = make('--trust-base');
    const args = ['scan', f.dir, '--base', full, '--trust-base', full, '--corpus-dir', CORPUS];
    const text = await run(args);
    expect(text.code).toBe(1);
    expect(text.stdout).toContain('Pull-request mode: control inputs from ' + full);
    const sarif = await run([...args, '--format', 'sarif']);
    expect(sarif.stdout).toContain('control inputs read from ' + full);
    for (const output of [text.stdout, text.stderr, sarif.stdout, sarif.stderr]) {
      expect(output).not.toContain(f.main);
    }
  }, TIMEOUT);

  test('one name given to both flags is looked up once', async () => {
    const f = make('--trust-base');
    const { env, calls } = wrapGit(f.dir, 'exec "$REAL" "$@"');
    const both = await run(
      ['scan', f.dir, '--base', full, '--trust-base', full, '--format', 'json', '--corpus-dir', CORPUS],
      { env }
    );
    expect(commitUsed('--base', both)).toBe('main');
    expect(commitUsed('--trust-base', both)).toBe('main');
    expect(calls().filter((call) => call.includes(full))).toHaveLength(1);
  }, TIMEOUT);

  test('check --trust-base follows the same rule', async () => {
    const f = make('--trust-base');
    const check = (name: string): Promise<RunResult> =>
      run(['check', 'lodash', '--trust-base', name, '--format', 'json', '--corpus-dir', CORPUS], { cwd: f.dir });
    expectUsed('--trust-base', full, await check(full), 'main');
    git(f.dir, ['update-ref', 'refs/tags/origin/main', f.side]);
    expectRefused('--trust-base', await check('origin/main'), 'the name is ambiguous');
    expectRefused('--trust-base', await check(''), 'refusing');
    expectUsed('--trust-base', full, await check(full), 'main');
  }, TIMEOUT);

  test('--staged --trust-base follows the same rule', async () => {
    const f = make('--trust-base');
    const staged = (name: string): Promise<RunResult> =>
      run(['scan', f.dir, '--staged', '--trust-base', name, '--format', 'json', '--corpus-dir', CORPUS]);
    git(f.dir, ['update-ref', 'refs/tags/origin/main', f.side]);
    expectRefused('--trust-base', await staged('origin/main'), 'the name is ambiguous');
    expectUsed('--trust-base', full, await staged(full), 'main');
  }, TIMEOUT);
});

describe('runs that name no base', () => {
  const scan = (dir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<RunResult> =>
    run(['scan', dir, ...args, '--format', 'json', '--corpus-dir', CORPUS], { env });

  test('a full scan and a staged scan of a repository', async () => {
    const f = make('--base');
    const audit = await scan(f.dir, []);
    expect(audit.code).toBe(1);
    expect(commitUsed('--base', audit)).toBe('main');
    // Against HEAD, whatever a branch or tag of that name says.
    git(f.dir, ['update-ref', 'refs/tags/HEAD', f.main]);
    git(f.dir, ['update-ref', 'refs/heads/HEAD', f.main]);
    const staged = await scan(f.dir, ['--staged']);
    expect(staged.code).toBe(0);
    expect(commitUsed('--base', staged)).toBe('head');
  }, TIMEOUT);

  test('--staged before the first commit has no earlier side, also when a tag is named HEAD', async () => {
    const f = make('--base');
    git(f.dir, ['symbolic-ref', 'HEAD', 'refs/heads/unborn']);
    for (const tag of [null, f.head]) {
      if (tag !== null) {
        git(f.dir, ['update-ref', 'refs/tags/HEAD', tag]);
      }
      const staged = await scan(f.dir, ['--staged']);
      expect(staged.code).toBe(1);
      expect(commitUsed('--base', staged)).toBe('main');
    }
  }, TIMEOUT);

  test('--staged with a git call that fails is exit 2, not a repository with no commit', async () => {
    const f = make('--base');
    for (const command of ['symbolic-ref', 'show-ref', 'ls-tree', 'cat-file', 'ls-files']) {
      const { env } = wrapGit(f.dir, failing(command));
      const result = await scan(f.dir, ['--staged'], env);
      expect({ command, code: result.code, stdout: result.stdout }).toEqual({ command, code: 2, stdout: '' });
    }
  }, TIMEOUT);

  test('--staged with a control file that cannot be listed is exit 2 and names the first one', async () => {
    const f = make('--base');
    const { env } = wrapGit(f.dir, failingListings(f.head));
    const result = await scan(f.dir, ['--staged'], env);
    expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 2, stdout: '' });
    expect(result.stderr).toContain('git could not read .dep-guard.json at "HEAD"');
  }, TIMEOUT);

  test('a directory that is not a repository: a full scan runs, and every other mode is exit 2', async () => {
    const dir = tmpDir();
    writeAt(dir, 'package.json', pkg({ dependencies: { lodash: '*' } }));
    const audit = await scan(dir, []);
    expect(audit.code).toBe(1);
    expect(JSON.parse(audit.stdout).findings).toHaveLength(1);
    for (const args of [['--staged'], ['--base', 'main'], ['--trust-base', 'main']]) {
      const result = await scan(dir, args);
      expect({ args, code: result.code, stdout: result.stdout }).toEqual({ args, code: 2, stdout: '' });
      expect(result.stderr).toContain('not a git repository');
    }
  }, TIMEOUT);
});
