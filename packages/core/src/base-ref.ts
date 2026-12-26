/**
 * One rule for naming the base, used by --trust-base and --base alike.
 *
 * A run is given a NAME (origin/main) and has to judge against a COMMIT. git's
 * own lookup tries the git directory, tags, branches, remote branches and
 * shortened commit ids in turn, so what a name means there depends on which
 * other refs exist. This file accepts a closed list of names, each of which
 * can mean one thing only, and refuses the rest with exit 2.
 *
 * Each flag is resolved once, before anything else is read. After that only
 * the commit id reaches git; the name is kept for messages, reports, JSON and
 * SARIF.
 */

import { runGit } from './git-env.js';
import { DepGuardError, type Diagnostic } from './types.js';

/** A commit id with the name the run was given for it. */
export interface NamedCommit {
  /** The name the run was given, for messages and reports. */
  name: string;
  /** The full commit id. The only one of the two that reaches git. */
  commit: string;
}

/** The base of one run, resolved once. */
export interface ResolvedBase extends NamedCommit {
  /** The tree of that commit. */
  tree: string;
  /** The commit id HEAD was at when the base was resolved. */
  head: string;
  /** Set when the base is HEAD itself, or another commit with HEAD's tree. */
  sameAsHead: 'commit' | 'tree' | null;
}

/** Which flag a name came from; only the wording and the HEAD rule differ. */
type BaseFlag = '--trust-base' | '--base';

const ERROR_CODE: Readonly<Record<BaseFlag, string>> = {
  '--trust-base': 'trust-base-unresolvable',
  '--base': 'git-error',
};

/** The diagnostic of a run whose --base, given alone, is HEAD or has its tree. */
export const BASE_SAME_AS_HEAD = 'base-same-as-head';

/** A full object id, SHA-1 or SHA-256. */
const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** What may follow the name: parent steps and a peel to a commit, in any number. */
const ACCEPTED_SUFFIX = /^(?:~\d*|\^\d*|\^\{commit\})*$/;

// No advice here may suggest a character the Action's inputs refuse: they take
// letters, digits, ".", "_", "/" and "-".
const PASS_A_FULL_NAME = 'Pass the full ref name (for example refs/remotes/origin/main) or the full commit id.';

/** The name as a message shows it: on one line, whatever is in it. */
function shown(ref: string): string {
  return ref.replace(/\p{Cc}/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function refuse(flag: BaseFlag, ref: string, why: string): DepGuardError {
  const role = flag === '--trust-base' ? 'the trust base' : 'the base';
  return new DepGuardError(`refusing "${shown(ref)}" as ${role}: ${why} Nothing was checked.`, ERROR_CODE[flag]);
}

function cannot(flag: BaseFlag, ref: string, why: string): DepGuardError {
  const what =
    flag === '--trust-base' ? 'cannot read control inputs from trust base' : 'cannot compare against base ref';
  return new DepGuardError(`${what} "${shown(ref)}": ${why} Nothing was checked.`, ERROR_CODE[flag]);
}

/** The first line of what git said, so a refusal stays on one line. */
function reason(failure: string): string {
  return failure.split('\n', 1)[0].slice(0, 500);
}

/** What a rev resolves to, or null when it does not resolve here. */
async function resolve(root: string, rev: string, kind: 'commit' | 'tree'): Promise<string | null> {
  const run = await runGit(root, ['rev-parse', '--verify', '--quiet', `${rev}^{${kind}}`]);
  const id = run.ok ? run.stdout.trim() : '';
  return id === '' ? null : id;
}

interface ListedRef {
  refName: string;
  oid: string;
  /** The ref this one points at, or empty when it is not a symbolic ref. */
  symref: string;
}

type Fail = (why: string) => DepGuardError;

/**
 * Those of the full ref names in `wanted` that exist, spelled exactly so.
 *
 * From the listing, never by looking a name up. Throws when git cannot list,
 * which is not the same as no such ref.
 */
async function listRefs(root: string, wanted: readonly string[], fail: Fail): Promise<ListedRef[]> {
  const run = await runGit(root, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)', ...wanted]);
  if (!run.ok) {
    throw fail(`git could not list the refs of this repository (${reason(run.failure)}).`);
  }
  const found: ListedRef[] = [];
  for (const line of run.stdout.split('\n')) {
    const [oid, refName, symref = ''] = line.split(' ');
    // A pattern also matches refs below it (refs/heads/a matches refs/heads/a/b).
    if (oid && refName && wanted.includes(refName)) {
      found.push({ refName, oid, symref });
    }
  }
  return found;
}

/**
 * What one ref points at by its full name, or null when there is no such ref.
 * Not from the listing: on a disk that ignores case, HEAD can name its branch
 * in another case than the listing shows. A call that fails throws.
 */
async function readRef(root: string, refName: string, fail: Fail): Promise<string | null> {
  const run = await runGit(root, ['show-ref', '--verify', '--hash', refName]);
  if (run.ok) {
    return run.stdout.trim();
  }
  // Only with --quiet does git answer "no such ref" with an exit code of its own.
  const again = await runGit(root, ['show-ref', '--verify', '--quiet', refName]);
  if (!again.ok && again.status === 1) {
    return null;
  }
  throw fail(`git could not read ${refName} (${reason(run.failure)}).`);
}

/**
 * The commit HEAD is at, or null before the first commit. Not a plain lookup
 * of "HEAD": before the first commit that falls through to a tag of that
 * name. A git call that fails throws and is never "no commit".
 */
async function readHead(root: string, fail: Fail): Promise<string | null> {
  const branch = await runGit(root, ['symbolic-ref', '-q', 'HEAD']);
  let commit: string | null;
  if (branch.ok) {
    const object = await readRef(root, branch.stdout.trim(), fail);
    if (object === null) {
      return null;
    }
    commit = await resolve(root, object, 'commit');
  } else if (branch.status === 1) {
    // Exit 1 is git's answer for "HEAD is detached"; anything else is a failure.
    commit = await resolve(root, 'HEAD', 'commit');
  } else {
    throw fail(`git could not read HEAD (${reason(branch.failure)}).`);
  }
  if (commit === null) {
    throw fail('git could not read the commit HEAD is at.');
  }
  return commit;
}

/**
 * HEAD for a run that names no base (a staged scan), resolved once, or null
 * before the first commit.
 */
export async function resolveHead(root: string): Promise<NamedCommit | null> {
  const commit = await readHead(root, (why) => new DepGuardError(`${why} Nothing was checked.`, 'git-error'));
  return commit === null ? null : { name: 'HEAD', commit };
}

/** The commit HEAD is at, for a run that needs one beside its base. */
async function headForBase(root: string, flag: BaseFlag, ref: string): Promise<string> {
  const head = await readHead(root, (why) => cannot(flag, ref, why));
  if (head === null) {
    // Without a head commit the base cannot be compared with it, so this is
    // could-not-run, never a quiet downgrade to trusting the head.
    throw cannot(
      flag,
      ref,
      'this repository has no commit at HEAD, and the run needs both a base commit and a head commit.'
    );
  }
  return head;
}

/** `refs/remotes/<remote>/HEAD` as a plain ref is a branch somebody named HEAD. */
function refusePlainRemoteHead(flag: BaseFlag, ref: string, found: ListedRef): void {
  if (/^refs\/remotes\/.+\/HEAD$/.test(found.refName) && found.symref === '') {
    throw refuse(
      flag,
      ref,
      `${found.refName} is not a symbolic ref, so it is a branch named HEAD and not the default branch. ` +
        PASS_A_FULL_NAME
    );
  }
}

/**
 * The object the name part stands for, or null when there is no such thing.
 * What is accepted is listed here; everything else is refused.
 */
async function objectNamed(
  root: string,
  flag: BaseFlag,
  ref: string,
  name: string,
  head: string
): Promise<string | null> {
  if (name === 'HEAD') {
    return head;
  }

  if (FULL_OBJECT_ID.test(name)) {
    // The other length is not an id here, and git would look it up as a name.
    if (name.length !== head.length) {
      throw refuse(
        flag,
        ref,
        `it has ${name.length} digits, and commit ids in this repository have ${head.length}. ${PASS_A_FULL_NAME}`
      );
    }
    return name.toLowerCase();
  }

  const fail: Fail = (why) => cannot(flag, ref, why);
  if (name.startsWith('refs/')) {
    const [exact] = await listRefs(root, [name], fail);
    if (exact === undefined) {
      return null;
    }
    refusePlainRemoteHead(flag, ref, exact);
    return exact.oid;
  }

  // Before any ref is listed: a branch may carry any of these names, and must
  // not be what they mean.
  if (name === '@') {
    throw refuse(flag, ref, `to name the commit that is checked out, pass HEAD. ${PASS_A_FULL_NAME}`);
  }
  if (/^[A-Z_]*_HEAD$/.test(name) || /^(?:heads|tags|remotes)\//.test(name)) {
    throw refuse(flag, ref, `git looks for that name in more than one place. ${PASS_A_FULL_NAME}`);
  }
  const remoteList = await runGit(root, ['remote']);
  if (!remoteList.ok) {
    throw fail(`git could not list the remotes of this repository (${reason(remoteList.failure)}).`);
  }
  // "origin" counts as a remote also where none is configured.
  const remotes = [...new Set(['origin', ...remoteList.stdout.split('\n').filter((remote) => remote.length > 0)])];
  if (remotes.includes(name)) {
    throw refuse(flag, ref, `it is the name of a remote, not of a branch. ${PASS_A_FULL_NAME}`);
  }

  const found = await listRefs(root, [`refs/heads/${name}`, `refs/remotes/${name}`, `refs/tags/${name}`], fail);
  if (found.length > 1) {
    throw refuse(
      flag,
      ref,
      `the name is ambiguous in this repository. It matches ${found.length} refs ` +
        `(${found.map((match) => match.refName).join(', ')}), and git picks between them by namespace order, ` +
        `not by which one is the base branch. ${PASS_A_FULL_NAME}`
    );
  }
  const [only] = found;
  if (only === undefined) {
    const [remoteBranch] = await listRefs(root, remotes.map((remote) => `refs/remotes/${remote}/${name}`), fail);
    if (remoteBranch !== undefined) {
      throw cannot(
        flag,
        ref,
        `no branch here has that name, and a remote branch does. If that is the one you mean, pass ${remoteBranch.refName}.`
      );
    }
    return null;
  }
  const notFetched =
    `In CI, fetch the base branch (actions/checkout with fetch-depth: 0). If that is the one you mean, pass ${only.refName}.`;
  if (only.refName.startsWith('refs/tags/')) {
    throw refuse(
      flag,
      ref,
      `the only match is the tag ${only.refName}, and a tag can stand in for a branch that was not fetched. ${notFetched}`
    );
  }
  if (only.refName.startsWith('refs/heads/') && remotes.some((remote) => name.startsWith(`${remote}/`))) {
    throw refuse(
      flag,
      ref,
      `it is written like a remote branch, and the only match is the local branch ${only.refName}. ${notFetched}`
    );
  }
  refusePlainRemoteHead(flag, ref, only);
  return only.oid;
}

/** The spellings refused before git is asked anything, then name and suffix. */
function splitName(flag: BaseFlag, ref: string): { name: string; suffix: string } {
  if (ref.startsWith('-')) {
    throw refuse(
      flag,
      ref,
      `it starts with a dash, so git would read it as an option rather than a revision. ${PASS_A_FULL_NAME}`
    );
  }
  if (ref.includes(':')) {
    throw refuse(
      flag,
      ref,
      `a revision with a colon names a path or a commit-message search, not a base commit. ${PASS_A_FULL_NAME}`
    );
  }
  const cut = ref.search(/[\^~]/);
  const name = cut === -1 ? ref : ref.slice(0, cut);
  const suffix = cut === -1 ? '' : ref.slice(cut);
  if (name === '' || /[\s\p{Cc}\\]|\.\.|@\{/u.test(ref) || !ACCEPTED_SUFFIX.test(suffix)) {
    throw refuse(
      flag,
      ref,
      'it is not a branch, a full ref name or a full commit id, with at most parent steps after it. ' +
        PASS_A_FULL_NAME
    );
  }
  return { name, suffix };
}

async function resolveCommit(
  root: string,
  flag: BaseFlag,
  ref: string,
  knownHead?: string
): Promise<NamedCommit & { head: string }> {
  const { name, suffix } = splitName(flag, ref);
  const head = knownHead ?? (await headForBase(root, flag, ref));
  const object = await objectNamed(root, flag, ref, name, head);
  // The suffix goes on the object id, never on the name.
  const commit = object === null ? null : await resolve(root, `${object}${suffix}`, 'commit');
  if (commit === null) {
    throw cannot(
      flag,
      ref,
      'it does not resolve to a commit in this repository. In CI, fetch the base branch (actions/checkout with ' +
        'fetch-depth: 0) before running the gate. A shortened commit id is not accepted: pass the full one.'
    );
  }
  return { name: ref, commit, head };
}

async function resolveBase(root: string, flag: BaseFlag, ref: string, knownHead?: string): Promise<ResolvedBase> {
  const named = await resolveCommit(root, flag, ref, knownHead);
  // By commit id on both sides: the names are not looked up again.
  const tree = await resolve(root, named.commit, 'tree');
  const headTree = await resolve(root, named.head, 'tree');
  if (tree === null || headTree === null) {
    throw cannot(flag, ref, 'git could not read the tree of the base commit or of HEAD.');
  }
  return {
    ...named,
    tree,
    sameAsHead: named.commit === named.head ? 'commit' : tree === headTree ? 'tree' : null,
  };
}

/**
 * Refuse a trust base that is the commit being judged, or that carries its
 * tree.
 *
 * Such a commit puts every control input back in the tree under judgment
 * while the run still reports pull-request mode as on. A workflow passing
 * `${{ github.sha }}` gets exactly this: on a pull_request event with the
 * default checkout that is the merge commit, which is HEAD.
 *
 * Trees as well as commits, because two commits can carry one tree: what
 * GitHub publishes as refs/pull/N/merge has the head branch's tree whenever
 * the base has not moved since the fork. Merging the base into the branch
 * changes the head's tree, so a pull request that does that is judged
 * normally.
 *
 * A branch with no commits ahead of its base resolves to the same commit and
 * is refused too. It has nothing in it for the gate to judge either way.
 */
function refuseTrustBaseAtHead(base: ResolvedBase): void {
  if (base.sameAsHead === 'commit') {
    throw new DepGuardError(
      `refusing "${shown(base.name)}" as the trust base: it resolves to ${base.head}, the same commit as ` +
        'HEAD, so every control input would come from the tree being judged and ' +
        'pull-request mode would be off while still reporting as on. Pass the base branch ' +
        '(for example refs/remotes/origin/main), not the head commit: on a pull_request event ' +
        'github.sha is the merge commit, which is HEAD. Nothing was checked.',
      'trust-base-is-head'
    );
  }
  if (base.sameAsHead === 'tree') {
    throw new DepGuardError(
      `refusing "${shown(base.name)}" as the trust base: it is a different commit from HEAD but carries ` +
        `an identical tree (${base.tree}), so every control input would come from the tree ` +
        'being judged and there would be nothing for pull-request mode to compare. This is ' +
        "what a pull request's head commit looks like against its merge commit when the base " +
        'has not moved since the fork, because the merge then carries the head tree, and what ' +
        'the base branch looks like against a pull request with no net change. Pass the base ' +
        'branch (for example refs/remotes/origin/main), not the head or merge commit. Nothing was checked.',
      'trust-base-same-tree'
    );
  }
}

/**
 * Refuse a --base that is HEAD or has HEAD's tree on a run that also names a
 * trust base (issue #64): the comparison would be empty, and every
 * comparison-based signal would go quiet with nothing saying why.
 *
 * Not called without --trust-base. Comparing the dirty working tree with a
 * bare `--base HEAD` is a legitimate local operation, and is noted instead
 * (baseSameAsHeadNote).
 */
function refuseBaseAtHead(base: ResolvedBase): void {
  if (base.sameAsHead === 'commit') {
    throw new DepGuardError(
      `refusing "--base ${shown(base.name)}" together with --trust-base: it resolves to ${base.head}, the ` +
        'same commit as HEAD, so the comparison base is the tree being judged and every ' +
        'dependency would read as unchanged. Pass the branch this change is actually based ' +
        'on. Nothing was checked.',
      'base-is-head'
    );
  }
  if (base.sameAsHead === 'tree') {
    throw new DepGuardError(
      `refusing "--base ${shown(base.name)}" together with --trust-base: it is a different commit from ` +
        `HEAD but carries an identical tree (${base.tree}), so the comparison base is the tree ` +
        'being judged and every dependency would read as unchanged. Pass the branch this ' +
        'change is actually based on. Nothing was checked.',
      'base-same-tree'
    );
  }
}

/** The trust base, resolved once, and refused when it is HEAD or has HEAD's tree. */
export async function resolveTrustBase(root: string, ref: string): Promise<ResolvedBase> {
  const base = await resolveBase(root, '--trust-base', ref);
  refuseTrustBaseAtHead(base);
  return base;
}

/**
 * Both flags of one run, each resolved once and against one HEAD. An absent
 * flag is undefined; an empty string is a name, and is refused.
 *
 * With --trust-base the --base follows the same HEAD rule. One name given to
 * both flags is one lookup, so the two can never be two commits.
 */
export async function resolveRunBases(
  root: string,
  names: { base?: string; trustBase?: string }
): Promise<{ base?: ResolvedBase; trustBase?: ResolvedBase }> {
  const trustBase = names.trustBase === undefined ? undefined : await resolveTrustBase(root, names.trustBase);
  if (names.base === undefined) {
    return { trustBase };
  }
  if (trustBase === undefined) {
    return { base: await resolveBase(root, '--base', names.base) };
  }
  if (names.base === names.trustBase) {
    return { base: trustBase, trustBase };
  }
  const base = await resolveBase(root, '--base', names.base, trustBase.head);
  refuseBaseAtHead(base);
  return { base, trustBase };
}

/**
 * What a run says when --base alone is HEAD or has HEAD's tree, or null.
 * Allowed, because a working tree with nothing committed is judged that way,
 * but never silent.
 */
export function baseSameAsHeadNote(base: ResolvedBase): Diagnostic | null {
  if (base.sameAsHead === null) {
    return null;
  }
  return {
    code: BASE_SAME_AS_HEAD,
    message:
      base.sameAsHead === 'commit'
        ? `--base "${shown(base.name)}" is the same commit as HEAD, so only uncommitted changes are compared`
        : `--base "${shown(base.name)}" is another commit with the same tree as HEAD, so only uncommitted changes are compared`,
  };
}

/**
 * A name turned into a commit id by the same rule, for the readers that take
 * one ref on its own. One already resolved is not looked up again.
 */
export async function namedCommit(root: string, ref: string | NamedCommit): Promise<NamedCommit> {
  if (typeof ref !== 'string') {
    return ref;
  }
  const { name, commit } = await resolveCommit(root, '--base', ref);
  return { name, commit };
}
