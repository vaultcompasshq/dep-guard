// How every git process dep-guard starts is run.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
export const GIT_PINS: readonly string[] = ['-c', 'core.useReplaceRefs=false', '-c', 'core.commitGraph=false'];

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

export function failureText(err: unknown): string {
  const stderr = typeof err === 'object' && err !== null ? (err as { stderr?: unknown }).stderr : undefined;
  if (typeof stderr === 'string' && stderr.trim() !== '') {
    return stderr.trim();
  }
  return err instanceof Error ? err.message : String(err);
}

// git is always started with an argument array, never through a shell.
export async function runGit(cwd: string, args: readonly string[]): Promise<GitRun> {
  try {
    const { stdout } = await execFileAsync('git', [...GIT_PINS, ...args], {
      cwd,
      env: gitEnv(),
      encoding: 'utf8',
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return { ok: false, status: typeof code === 'number' ? code : null, failure: failureText(err) };
  }
}
