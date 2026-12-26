// How every git process dep-guard starts is run.
import { isUtf8 } from 'node:buffer';
import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DepGuardError } from './types.js';

const execFileAsync = promisify(execFile);

// Node's default execFile buffer is 1 MB. A real pnpm-lock.yaml and a
// full file listing both exceed that routinely, and an overrun kills the
// child, so the cap is raised well past any plausible lockfile. Hitting it
// still surfaces as a git error rather than as silently truncated content.
export const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

// Configuration set on the command line of every git call. The command line
// outranks every file and variable git reads configuration from. A replace
// ref stands in for another object, and a commit-graph file holds parents of
// its own; neither is recorded by a commit.
//
// safe.bareRepository=explicit: git takes a directory holding HEAD, objects
// and refs for a repository, and those can be committed files. With this it
// uses one only when GIT_DIR names it. Git reads the setting from 2.38;
// refuseCommittedRepository below covers older versions.
export const GIT_PINS: readonly string[] = [
  '-c',
  'core.useReplaceRefs=false',
  '-c',
  'core.commitGraph=false',
  '-c',
  'safe.bareRepository=explicit',
];

// GIT_NO_REPLACE_OBJECTS: a refs/replace ref makes git hand back a different
// object whenever the replaced one is read, for every command, without the
// ref ever appearing in what is read. dep-guard reads the objects the refs
// name, never a replacement. Replace refs are not fetched by a default
// clone, so this matters for a local repository. GIT_PINS says the same
// where repository configuration turns replace refs back on.
//
// GIT_GRAFT_FILE names a path that cannot exist (/dev/null is not a
// directory), which git reads as no grafts, so a commit's parents are the
// ones it records.
export function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/dep-guard-no-grafts' };
}

// `status` is git's exit code, or null when git did not run or was killed.
export type GitRun = { ok: true; stdout: string } | { ok: false; status: number | null; failure: string };

function stderrOf(err: unknown): string {
  const stderr = typeof err === 'object' && err !== null ? (err as { stderr?: unknown }).stderr : undefined;
  return typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
}

export function failureText(err: unknown): string {
  const stderr = stderrOf(err).trim();
  if (stderr !== '') {
    return stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

function exists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

// A .git that ends git's search: a file (a linked worktree, a submodule) or a
// directory with a HEAD. A .git cannot be committed.
function hasGitEntry(dir: string): boolean {
  const entry = path.join(dir, '.git');
  try {
    return statSync(entry).isFile() || exists(path.join(entry, 'HEAD'));
  } catch {
    return false;
  }
}

function committedRepository(at: string): DepGuardError {
  let shown = at;
  try {
    shown = path.relative(realpathSync.native(process.cwd()), at).split(path.sep).join('/') || '.';
  } catch {
    // The full path still names it.
  }
  return new DepGuardError(
    `"${shown}" holds HEAD with refs or commondir, so git can read it as a repository ` +
      'of its own. Such files can be part of the change being judged, so it is not used. Remove them, or run from ' +
      'the root of the checkout. Nothing was checked.',
    'git-error'
  );
}

/**
 * Refuses a directory git would take for a repository because of FILES IN IT.
 *
 * Git looks for a .git in each directory on the way up, and then asks whether
 * the directory is itself a repository: a HEAD, and an objects and a refs
 * beside it or in the directory a "commondir" file names. Unlike a .git, all
 * of those can be committed, with a config next to them. This asks before git
 * runs, whatever the git version.
 *
 * GIT_DIR names a repository outright and git then does not search, so an
 * environment that carries it is left alone.
 */
function refuseCommittedRepository(dir: string): void {
  if (process.env.GIT_DIR) {
    return;
  }
  let at: string;
  try {
    at = realpathSync.native(dir);
  } catch {
    return; // git fails on such a directory by itself.
  }
  for (; ; at = path.dirname(at)) {
    if (hasGitEntry(at)) {
      return;
    }
    const has = (name: string): boolean => exists(path.join(at, name));
    // Wider than git's own test on purpose: objects is not asked for, because
    // the environment can name another place for it, as GIT_COMMON_DIR does
    // for refs. A dangling link counts as an entry.
    if (has('HEAD') && (has('refs') || has('commondir') || process.env.GIT_COMMON_DIR)) {
      throw committedRepository(at);
    }
    if (path.dirname(at) === at) {
      return;
    }
  }
}

// A failed call as a GitRun, except git's own refusal of such a directory:
// that is never "not a repository", which a full scan is allowed to be. The
// setting's name is in the message whatever the language.
function failedRun(cwd: string, err: unknown): Extract<GitRun, { ok: false }> {
  // stderr only: the error's own message repeats the command line, pins and all.
  if (stderrOf(err).includes('safe.bareRepository')) {
    throw committedRepository(cwd);
  }
  const { code, status } = err as { code?: unknown; status?: unknown };
  return { ok: false, status: typeof code === 'number' ? code : typeof status === 'number' ? status : null, failure: failureText(err) };
}

/** runGit for the CLI's init, which is synchronous. */
export function runGitSync(cwd: string, args: readonly string[]): GitRun {
  refuseCommittedRepository(cwd);
  try {
    const stdout = execFileSync('git', [...GIT_PINS, ...args], {
      cwd,
      env: gitEnv(),
      encoding: 'utf8',
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch (err) {
    return failedRun(cwd, err);
  }
}

// git is always started with an argument array, never through a shell.
export async function runGit(cwd: string, args: readonly string[]): Promise<GitRun> {
  const run = await runGitBytes(cwd, args);
  return run.ok ? { ok: true, stdout: run.stdout.toString('utf8') } : run;
}

async function runGitBytes(
  cwd: string,
  args: readonly string[]
): Promise<{ ok: true; stdout: Buffer } | Extract<GitRun, { ok: false }>> {
  refuseCommittedRepository(cwd);
  try {
    const { stdout } = await execFileAsync('git', [...GIT_PINS, ...args], {
      cwd,
      env: gitEnv(),
      encoding: 'buffer',
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch (err) {
    return failedRun(cwd, err);
  }
}

/**
 * One file name as text. Bytes that are not valid UTF-8 all decode to one
 * replacement character, so two names could become one and a file could not be
 * found by its name: such a name throws, whatever kind of file has it. `dir`
 * is where it was read from, for the message.
 */
export function decodeName(raw: Buffer, dir = ''): string {
  if (isUtf8(raw)) {
    return raw.toString('utf8');
  }
  // latin1 keeps one character for each byte.
  const shown = `${dir === '' ? '' : `${dir}/`}${raw.toString('latin1')}`.replace(
    /[^\x20-\x5b\x5d-\x7e]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`
  );
  throw new DepGuardError(
    `"${shown}" is a file name that is not valid UTF-8, so dep-guard cannot tell it from another name. ` +
      'Rename the file. Nothing was checked.',
    'git-error'
  );
}

/**
 * runGit for a -z listing of file names, checked as bytes before anything is
 * decoded. `shape` says what an entry is: the name alone ('names'), or fields
 * and a TAB before it ('fields', as ls-tree and ls-files -s print). It is
 * given and not guessed, because a name can hold a TAB.
 */
export async function runGitListing(cwd: string, args: readonly string[], shape: 'names' | 'fields'): Promise<GitRun> {
  const run = await runGitBytes(cwd, args);
  if (!run.ok) {
    return run;
  }
  if (!isUtf8(run.stdout)) {
    for (let from = 0; from < run.stdout.length; ) {
      const nul = run.stdout.indexOf(0, from);
      const entry = run.stdout.subarray(from, nul === -1 ? run.stdout.length : nul);
      decodeName(shape === 'fields' ? entry.subarray(entry.indexOf(0x09) + 1) : entry);
      from += entry.length + 1;
    }
  }
  return { ok: true, stdout: run.stdout.toString('utf8') };
}
