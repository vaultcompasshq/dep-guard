// Names the repository defines itself are never put on the wire to a public
// registry.
//
// The exemptions the name checks already have decide whether a name is
// EXEMPT, and they stay as strict as they were: an npm workspace sibling is
// exempt only when a read npm lockfile confirms the link (git-source.ts,
// confirmWorkspaceLocalNames), and a Python name only when a confirmed
// [tool.uv.sources] path or workspace source excludes it, or an index
// declaration the run trusts (the trust base's, on a pull request) skips
// it. A manifest can claim a dependency is local to dodge the
// unknown-package and squat checks, so a claim alone exempts nothing.
//
// Whether a name may be SENT is a different question, and the answer for a
// name the repository itself defines is no, whatever the exemptions said:
// a private monorepo's internal package names are confidential, and every
// online step's request names the package to npmjs.org or pypi.org. So a
// name this module recognises as local is withheld from every online step
// and reported unchecked online with the reason `local-name`
// (online/unchecked.ts). It is never treated as checked: a pull-request run
// does not pass it (exit 2 unless "onlineUnchecked": "note"), the offline
// findings about it stay exactly as the offline checks made them, and a
// diagnostic names it on every run.
//
// What counts as defined locally, read from the judged side only:
//
// - npm: the "name" of any package.json the run read, workspace member or
//   not. A workspace sibling with no lockfile is the case that leaked; a
//   package.json outside every workspace names a package of the repository
//   just as much.
// - Python: the project name of any pyproject.toml the run read; any name a
//   [tool.uv.sources] path, editable or workspace source names, confirmed
//   or not (a confirmed one never reaches the online step); the name of any
//   Python lockfile entry installed from a local directory or file; any name
//   mapped onto a named index that is not PyPI or that no file declares;
//   any name the judged side's own index declarations would skip (on a
//   --trust-base run only the trust base's declarations exempt, so a head
//   declaration withholds without exempting); and a lockfile name recorded
//   from an index other than PyPI that no trusted declaration covers.
//
// A public package that happens to share a local name (a fixture
// package.json named after a real package, a vendored wheel) is withheld
// too. That costs an online answer for that name; sending it would cost a
// private name whenever the guess was wrong, and no file in the repository
// says which of the two a name is.

import type { PypiCandidate } from '../checks/candidates.js';
import type { CheckContext } from '../checks/types.js';
import type { ParsedManifest } from '../manifest.js';
import { isPypiOrigin } from '../python-index.js';
import { judgedPythonControls, PythonIndexRule } from '../python-sources.js';
import type { Diagnostic } from '../types.js';
import type { OnlineStep, UncheckedSink } from './unchecked.js';

export const ONLINE_LOCAL_NAME_NOT_SENT = 'online-local-name-not-sent';

interface LocalNames {
  // npm name -> the package.json that defines it (the first, by path).
  npm: Map<string, string>;
  // normalised Python name -> why it is local.
  pypi: Map<string, string>;
  // The judged side's own index rule, or null with no Python manifest.
  judgedIndex: PythonIndexRule | null;
}

const cache = new WeakMap<readonly ParsedManifest[], LocalNames>();
const EMPTY: readonly ParsedManifest[] = [];

function lower(text: string): string {
  return text.toLowerCase();
}

function remember(map: Map<string, string>, name: string, why: string): void {
  if (!map.has(name)) {
    map.set(name, why);
  }
}

function localNamesOf(ctx: CheckContext): LocalNames {
  const manifests = ctx.judged?.manifests ?? EMPTY;
  const cached = cache.get(manifests);
  if (cached !== undefined) {
    return cached;
  }
  const npm = new Map<string, string>();
  const pypi = new Map<string, string>();
  const sorted = [...manifests].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  // Every named index any judged file declares, by lower-cased name, so a
  // per-name mapping can be resolved across a workspace.
  const namedOrigins = new Map<string, string[]>();
  for (const manifest of sorted) {
    for (const named of manifest.python?.index.named ?? []) {
      const key = lower(named.name);
      namedOrigins.set(key, [...(namedOrigins.get(key) ?? []), named.origin]);
    }
  }
  for (const manifest of sorted) {
    const info = manifest.python;
    if (info === undefined) {
      const name = manifest.name?.trim();
      if (name !== undefined && name.length > 0) {
        remember(npm, name, `the "name" of ${manifest.path}`);
      }
      continue;
    }
    if (info.projectName !== undefined) {
      remember(pypi, info.projectName, `the project name of ${manifest.path}`);
    }
    for (const entry of info.uvSources) {
      const local = entry.sources.find(
        (source) => source.kind === 'path' || source.kind === 'editable' || source.kind === 'workspace'
      );
      if (local !== undefined) {
        remember(pypi, entry.dep, `a [tool.uv.sources] ${local.kind} source in ${manifest.path}`);
      }
    }
    for (const mapping of info.index.perName) {
      const origins = namedOrigins.get(lower(mapping.index)) ?? [];
      if (origins.length === 0 || origins.some((origin) => !isPypiOrigin(origin))) {
        remember(pypi, mapping.dep, `mapped to a package index other than PyPI in ${manifest.path}`);
      }
    }
  }
  for (const lockfile of ctx.judged?.pythonLockfiles ?? []) {
    for (const entry of lockfile.entries) {
      if (entry.source.kind === 'excluded' && (entry.source.cls === 'path' || entry.source.cls === 'editable')) {
        remember(pypi, entry.name, `installed from a local directory or file by ${lockfile.path}`);
      }
    }
  }
  const hasPython = sorted.some((manifest) => manifest.python !== undefined);
  const result: LocalNames = {
    npm,
    pypi,
    judgedIndex: hasPython ? new PythonIndexRule(sorted, judgedPythonControls(sorted)) : null,
  };
  cache.set(manifests, result);
  return result;
}

/** Why an npm name is defined in this repository, or null when it is not. */
export function npmLocalReason(ctx: CheckContext, name: string): string | null {
  return localNamesOf(ctx).npm.get(name) ?? null;
}

/**
 * Why a Python candidate is defined in this repository, or null. Asked only
 * after the trusted index rule declined to skip it.
 */
export function pypiLocalReason(ctx: CheckContext, candidate: PypiCandidate): string | null {
  const local = localNamesOf(ctx);
  const known = local.pypi.get(candidate.name);
  if (known !== undefined) {
    return known;
  }
  if (candidate.recordedOrigin !== null && !isPypiOrigin(candidate.recordedOrigin)) {
    return `recorded from ${candidate.recordedOrigin} by ${candidate.lockfilePath ?? candidate.anchorPath}`;
  }
  const rule = local.judgedIndex;
  if (rule === null) {
    return null;
  }
  const skip =
    candidate.source === 'manifest'
      ? rule.skipFor(candidate.anchorPath, candidate.name)
      : null;
  if (skip !== null) {
    return `${skip.declaredIn} declares the package index ${skip.origin} (${skip.option})`;
  }
  return null;
}

const TARGET: Record<'npm' | 'pypi', string> = { npm: 'the npm registry', pypi: 'PyPI' };

/**
 * Records one withheld name: an unchecked entry with the reason local-name,
 * and one diagnostic naming it (once per name, step and reason).
 */
export function withholdLocalName(
  name: string,
  ecosystem: 'npm' | 'pypi',
  step: OnlineStep,
  why: string,
  diagnostics: Diagnostic[],
  unchecked: UncheckedSink
): void {
  unchecked({ name, ecosystem, step, reason: 'local-name' });
  const message =
    `${step}: "${name}" is defined in this repository (${why}), so it was not sent to ${TARGET[ecosystem]}; ` +
    'it was not checked online';
  if (diagnostics.some((entry) => entry.code === ONLINE_LOCAL_NAME_NOT_SENT && entry.message === message)) {
    return;
  }
  diagnostics.push({ code: ONLINE_LOCAL_NAME_NOT_SENT, message });
}
