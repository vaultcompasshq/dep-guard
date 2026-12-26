import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { jest } from '@jest/globals';
import { confirmWorkspaceLocalNames } from '../src/git-source.js';
import { scan } from '../src/scan.js';
import type { Diagnostic } from '../src/types.js';

// Each test scans a real git repository.
jest.setTimeout(60_000);

// The note a specifier that matches several lockfile entries raises (issue
// 141): one per package per report, and none for a dependency line both sides
// read from the same things.
//
// Where a case lists `findings`, fingerprints and exit code included, they were
// recorded from the code before that change, when each side raised a note of
// its own. The change is to a diagnostic only, so they must never move with it.
// A case without them is about the note and checks nothing else.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_CORPUS = path.join(__dirname, '..', 'fixtures', 'corpus');
const execFileAsync = promisify(execFile);

type Tree = Record<string, string>;
type Packages = Record<string, Record<string, unknown>>;

let tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

async function scanTrees(before: Tree | null, after: Tree): Promise<{ findings: string[]; exit: number; notes: string[] }> {
  const repo = await mkdtemp(path.join(tmpdir(), 'dep-guard-ambiguity-'));
  tempDirs.push(repo);
  const git = async (...args: string[]): Promise<void> => {
    await execFileAsync('git', args, { cwd: repo, encoding: 'utf8' });
  };
  const put = async (tree: Tree): Promise<void> => {
    for (const [relPath, content] of Object.entries(tree)) {
      const full = path.join(repo, relPath);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
  };
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'dep guard test');
  await git('config', 'commit.gpgsign', 'false');
  if (before !== null) {
    await put(before);
    await git('add', '-A', '-f');
    await git('commit', '-q', '-m', 'base');
    await git('tag', 'base');
  }
  await put(after);
  await git('add', '-A', '-f');
  await git('commit', '-q', '--allow-empty', '-m', 'head');
  const result = await scan({
    repoRoot: repo,
    mode: before === null ? { kind: 'audit' } : { kind: 'base', ref: 'base' },
    corpusDir: FIXTURE_CORPUS,
  });
  return {
    findings: result.findings.map((finding) =>
      [
        finding.severity,
        finding.ruleId,
        finding.packageName,
        String(finding.details?.signal ?? '-'),
        finding.manifestPath,
        finding.fingerprint,
      ].join(' ')
    ),
    exit: result.exitCode,
    notes: result.run.diagnostics
      .filter((diagnostic) => diagnostic.code === 'delta-ambiguous-lock-entry')
      .map((diagnostic) => diagnostic.message),
  };
}

function pkg(dependencies: Record<string, string>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ name: 'app', version: '1.0.0', ...extra, dependencies }, null, 2);
}

function npmLock(packages: Packages, dependencies: Record<string, string>): string {
  return JSON.stringify(
    {
      name: 'app',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: { '': { name: 'app', version: '1.0.0', dependencies }, ...packages },
    },
    null,
    2
  );
}

function entry(name: string, version: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version,
    resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
    integrity: `sha512-${name}${version}`,
    ...extra,
  };
}

const TOP = 'node_modules/ms';
const NESTED = 'node_modules/debug/node_modules/ms';
const PAD_OLD = { 'node_modules/left-pad': entry('left-pad', '1.2.0') };
const PAD_NEW = { 'node_modules/left-pad': entry('left-pad', '1.3.0') };

function npmTree(ms: Packages, options: { spec?: string; pad?: 'old' | 'new' } = {}): Tree {
  const pad = options.pad ?? 'old';
  const dependencies = { 'left-pad': pad === 'old' ? '1.2.0' : '1.3.0', ms: options.spec ?? '^2.0.0' };
  return {
    'package.json': pkg(dependencies),
    'package-lock.json': npmLock({ ...(pad === 'old' ? PAD_OLD : PAD_NEW), ...ms }, dependencies),
  };
}

const NPM_TWO: Packages = { [TOP]: entry('ms', '2.1.2'), [NESTED]: entry('ms', '2.1.3') };

interface PnpmOptions {
  spec?: string;
  // The version the project itself is recorded as using.
  uses?: string;
  pad?: string;
}

// `ms` maps a version to its integrity, in file order.
function pnpmTree(ms: Array<[string, string]>, options: PnpmOptions = {}): Tree {
  const spec = options.spec ?? '^2.0.0';
  const pad = options.pad ?? '1.2.0';
  return {
    'package.json': pkg({ 'left-pad': pad, ms: spec }),
    'pnpm-lock.yaml': [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      left-pad:',
      `        specifier: ${pad}`,
      `        version: ${pad}`,
      '      ms:',
      `        specifier: '${spec}'`,
      `        version: ${options.uses ?? '2.1.3'}`,
      'packages:',
      `  left-pad@${pad}:`,
      `    resolution: {integrity: sha512-pad${pad}}`,
      ...ms.flatMap(([version, integrity]) => [`  ms@${version}:`, `    resolution: {integrity: ${integrity}}`]),
      '',
    ].join('\n'),
  };
}

const PNPM_TWO: Array<[string, string]> = [
  ['2.1.2', 'sha512-ms212'],
  ['2.1.3', 'sha512-ms213'],
];

function pnpm5Tree(uses: string): Tree {
  return {
    'package.json': pkg({ ms: '^2.0.0' }),
    'pnpm-lock.yaml': [
      'lockfileVersion: 5.4',
      'specifiers:',
      '  ms: ^2.0.0',
      'dependencies:',
      `  ms: ${uses}`,
      'packages:',
      ...PNPM_TWO.flatMap(([version, integrity]) => [
        `  /ms/${version}:`,
        `    resolution: {integrity: ${integrity}}`,
        '    dev: false',
      ]),
      '',
    ].join('\n'),
  };
}

const YARN_LOCK = [
  '# yarn lockfile v1',
  '',
  'ms@^2.0.0:',
  '  version "2.1.3"',
  '',
  'ms@2.1.2:',
  '  version "2.1.2"',
  '',
].join('\n');

const BOTH_NPM =
  'ms: specifier "^2.0.0" matches 2 of 2 before entries and 2 of 2 after entries in package-lock.json; ' +
  'using version 2.1.3 before and 2.1.3 after';
const BOTH_PNPM = BOTH_NPM.replace('package-lock.json', 'pnpm-lock.yaml');

const MS_HASH_CHANGED =
  'critical lockfile-tamper ms integrity-changed package.json 724f87e84e9bbea220eb5c8752141b3d35136c4ae8eabd9f485bea155078da87';
// The fixture corpus does not hold "ms", and the entry sits at a new path.
const MS_UNKNOWN_IN_LOCKFILE =
  'high unknown-package ms - package-lock.json fc06c037d45f8b99d621d60a34f2f5dbbd2b261b95231e9c7497e06ece4023bd';

// Kept beside the other one-note-per-thing rule: a lockfile's unconfirmed link
// entries share one note, which names the first ten.
describe('the note for link entries no package confirms', () => {
  function linkNote(count: number): string {
    const links = Array.from({ length: count }, (_, index) => ({ name: `link-${index + 10}` }));
    const diagnostics: Diagnostic[] = [];
    confirmWorkspaceLocalNames(
      [
        {
          format: 'npm',
          path: 'package-lock.json',
          entries: new Map(),
          diagnostics: [],
          workspaceLocalNames: new Set(links.map((link) => link.name)),
          // Not in name order, which is the order the note lists them in.
          workspaceLinks: [...links].reverse(),
        },
      ],
      ['package-lock.json'],
      [{ path: 'package.json', deps: [], pnpmOnlyBuilt: [] }],
      diagnostics
    );
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(['workspace-link-unconfirmed']);
    return diagnostics[0].message;
  }

  const listed = Array.from({ length: 10 }, (_, index) => `"link-${index + 10}" (the entry records no linked path)`).join(', ');

  test('ten are all named, in the text it always had', () => {
    expect(linkNote(10)).toBe(
      `package-lock.json: records "link": true for ${listed}, so those names are not treated as a workspace package: a ` +
        'registry dependency or registry lock entry of that name is name-checked like any other'
    );
  });

  test('past ten the rest are counted', () => {
    expect(linkNote(13)).toContain(`for ${listed} and 3 more, so those names are`);
  });

  test('a name the note only counts is name-checked like the ones it lists', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `link-${index + 10}`);
    const { findings } = await scanTrees(
      { 'package.json': pkg({}), 'package-lock.json': npmLock({}, {}) },
      {
        'package.json': pkg(Object.fromEntries(names.map((name) => [name, '^1.0.0']))),
        'package-lock.json': npmLock(
          Object.fromEntries(names.map((name) => [`node_modules/${name}`, { resolved: `packages/${name}`, link: true }])),
          Object.fromEntries(names.map((name) => [name, '^1.0.0']))
        ),
      }
    );
    const checked = findings.map((finding) => finding.split(' ')).filter(([, rule]) => rule === 'unknown-package');
    expect(checked.map(([, , name]) => name).sort()).toEqual(names);
  });
});

interface Case {
  name: string;
  before: Tree | null;
  after: Tree;
  findings?: string[];
  exit?: 0 | 1;
  notes: string[];
}

// Two projects over one lockfile, with `extra` entries beside the candidates.
function workspaceTree(extra: Packages = {}): Tree {
  return {
    'package.json': pkg({ ms: '^2.0.0' }, { workspaces: ['packages/*'] }),
    'packages/a/package.json': pkg({ ms: '^2.0.0' }, { name: 'a' }),
    'packages/ms/package.json': pkg({}, { name: 'ms' }),
    'package-lock.json': npmLock({ ...NPM_TWO, ...extra }, { ms: '^2.0.0' }),
  };
}

const HOST: Packages = { 'node_modules/host': entry('host', '1.0.0') };

const linkedTo =(resolved: string): Packages => ({ 'packages/a/node_modules/ms': { resolved, link: true } });

function pnpmProjects(a: string, b: string): Tree {
  const importer = (dir: string, version: string): string[] => [
    `  ${dir}:`,
    '    dependencies:',
    '      ms:',
    "        specifier: '^2.0.0'",
    `        version: ${version}`,
  ];
  const [root] = Object.values(pnpmTree(PNPM_TWO)).slice(1);
  return {
    'package.json': pkg({ 'left-pad': '1.2.0', ms: '^2.0.0' }),
    'packages/a/package.json': pkg({ ms: '^2.0.0' }, { name: 'a' }),
    'packages/b/package.json': pkg({ ms: '^2.0.0' }, { name: 'b' }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': root.replace(
      '\npackages:\n',
      `\n${[...importer('packages/a', a), ...importer('packages/b', b)].join('\n')}\npackages:\n`
    ),
  };
}

const CASES: Case[] = [
  {
    name: 'npm: the same ambiguity on both sides, an unrelated package changed',
    before: npmTree(NPM_TWO),
    after: npmTree(NPM_TWO, { pad: 'new' }),
    findings: [],
    exit: 0,
    notes: [],
  },
  {
    name: 'npm: three candidates, all unchanged',
    before: npmTree({ ...NPM_TWO, 'node_modules/send/node_modules/ms': entry('ms', '2.1.1') }),
    after: npmTree({ ...NPM_TWO, 'node_modules/send/node_modules/ms': entry('ms', '2.1.1') }, { pad: 'new' }),
    findings: [],
    exit: 0,
    notes: [],
  },
  {
    name: 'npm: a candidate added, so only the after side is ambiguous',
    before: npmTree({ [TOP]: entry('ms', '2.1.2') }),
    after: npmTree(NPM_TWO),
    findings: [MS_UNKNOWN_IN_LOCKFILE],
    exit: 1,
    notes: ['ms: specifier "^2.0.0" matches 2 of 2 after entries in package-lock.json; using version 2.1.3'],
  },
  {
    name: 'npm: a candidate removed, so only the before side is ambiguous',
    before: npmTree(NPM_TWO),
    after: npmTree({ [TOP]: entry('ms', '2.1.2') }),
    notes: ['ms: specifier "^2.0.0" matches 2 of 2 before entries in package-lock.json; using version 2.1.3'],
  },
  {
    name: 'npm: a third candidate added, the same one used',
    before: npmTree(NPM_TWO),
    after: npmTree({ 'node_modules/send/node_modules/ms': entry('ms', '2.1.1'), ...NPM_TWO }),
    findings: [MS_UNKNOWN_IN_LOCKFILE],
    exit: 1,
    notes: [BOTH_NPM.replace('2 of 2 after', '3 of 3 after')],
  },
  {
    name: 'npm: the note names the version used on each side',
    before: npmTree(NPM_TWO),
    after: npmTree({ [TOP]: entry('ms', '2.1.2'), [NESTED]: entry('ms', '2.1.4') }),
    notes: [BOTH_NPM.replace('2.1.3 after', '2.1.4 after')],
  },
  {
    name: 'npm: the chosen entry keeps its version and gets another hash',
    before: npmTree(NPM_TWO),
    after: npmTree({ ...NPM_TWO, [NESTED]: entry('ms', '2.1.3', { integrity: 'sha512-other' }) }),
    findings: [MS_HASH_CHANGED],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: a candidate that was not chosen keeps its version and gets another hash',
    before: npmTree(NPM_TWO),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { integrity: 'sha512-other' }) }),
    findings: [MS_HASH_CHANGED],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: a candidate that was not chosen keeps its version and resolves from another host',
    before: npmTree(NPM_TWO),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { resolved: 'https://other.example.test/ms-2.1.2.tgz' }) }),
    findings: [
      'critical lockfile-tamper ms host-changed:https://other.example.test package.json ' +
        '9915f37c42abffb277ffe8c979adc9f2766acf35ffbe11cc65093c7403f32fe1',
    ],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: a candidate that was not chosen gains the install-script flag',
    before: npmTree(NPM_TWO),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { hasInstallScript: true }) }),
    findings: [
      'high install-script ms flag-acquired package.json 7508bc65fbbfade0e65c86433f4f6d41a61fdfa29e87f4b4a9da2f80fdf84d88',
    ],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: a candidate with a "scripts" key on one side',
    before: npmTree(NPM_TWO),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { scripts: { postinstall: 'x' } }) }),
    findings: [
      'critical lockfile-tamper ms lockfile-scripts-key:node_modules/ms:33c10a52272b package-lock.json ' +
        '73733bb0d0aadc0e958f38ea939e03956573ef091a729c79a09d6edb7dc6b8d7',
    ],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: a candidate whose install-script flag is not a boolean on one side',
    before: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { hasInstallScript: true }) }),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { hasInstallScript: 'true' }) }),
    findings: [
      'critical lockfile-tamper ms lockfile-install-flag-shape:node_modules/ms:18d10c7d2b4b package-lock.json ' +
        '06ad45cca3ee759b24bcd1469c5d1c4fb0da2f7e3f56e78267555cd2ac12cbb9',
    ],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: a candidate whose unread location differs between the sides',
    before: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { _resolved: 'x' }) }),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { _resolved: 'y' }) }),
    findings: [
      'critical lockfile-tamper ms lockfile-location-shape:node_modules/ms:7ef8df87b55e package-lock.json ' +
        'c64a51bc28a26906330f422f8b26d119a3972221c4ee284ceb53b715b1508173',
    ],
    exit: 1,
    notes: [BOTH_NPM],
  },
  {
    name: "npm: the note is kept when a candidate's own alias dependencies differ between the sides",
    before: npmTree(NPM_TWO),
    after: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { dependencies: { q: 'npm:other@1' } }) }),
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: the note is kept when the aliases asked for under the name differ between the sides',
    before: npmTree({ ...NPM_TWO, ...HOST }),
    after: npmTree({ ...NPM_TWO, 'node_modules/host': { ...HOST['node_modules/host'], dependencies: { ms: 'npm:other@1' } } }),
    notes: [BOTH_NPM],
  },
  {
    name: "npm: the note is kept when a candidate's install-script flag differs between the sides",
    before: npmTree({ ...NPM_TWO, [TOP]: entry('ms', '2.1.2', { hasInstallScript: true }) }),
    after: npmTree(NPM_TWO),
    notes: [BOTH_NPM],
  },
  {
    name: "npm: the note is kept when the candidates' paths differ between the sides",
    before: npmTree(NPM_TWO),
    after: npmTree({ [NESTED]: entry('ms', '2.1.2'), [TOP]: entry('ms', '2.1.3') }),
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: the note is kept when only the after side has a link entry of the name',
    before: workspaceTree(),
    after: workspaceTree(linkedTo('packages/ms')),
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: the note is kept when only the before side has a link entry of the name',
    before: workspaceTree(linkedTo('packages/ms')),
    after: workspaceTree(),
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: the note is kept when only the after side has a link entry no package confirms',
    before: workspaceTree(),
    after: workspaceTree(linkedTo('vendor/x')),
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: the note is kept when the target of a link entry differs between the sides',
    before: workspaceTree(linkedTo('packages/ms')),
    after: workspaceTree(linkedTo('vendor/x')),
    notes: [BOTH_NPM],
  },
  {
    name: 'npm: the same link entry on both sides raises nothing',
    before: workspaceTree(linkedTo('packages/ms')),
    after: workspaceTree(linkedTo('packages/ms')),
    findings: [],
    exit: 0,
    notes: [],
  },
  {
    name: 'npm: the specifier changed over the same candidates',
    before: npmTree(NPM_TWO),
    after: npmTree(NPM_TWO, { spec: '^2.1.0' }),
    notes: [
      'ms: specifier "^2.0.0" matches 2 of 2 before entries in package-lock.json; using version 2.1.3; ' +
        'specifier "^2.1.0" matches 2 of 2 after entries in package-lock.json; using version 2.1.3',
    ],
  },
  {
    name: 'npm: a full scan, with no side to compare',
    before: null,
    after: npmTree(NPM_TWO),
    findings: ['high unknown-package ms - package.json adf5adf3488e8bfa8bd403379ab45fddd91a65d9152b78c05b0b323357f74e3b'],
    exit: 1,
    notes: ['ms: specifier "^2.0.0" matches 2 of 2 after entries in package-lock.json; using version 2.1.3'],
  },
  {
    name: 'pnpm: the measured case, two real versions and an unrelated package changed',
    before: pnpmTree(PNPM_TWO),
    after: pnpmTree(PNPM_TWO, { pad: '1.3.0' }),
    findings: [],
    exit: 0,
    notes: [],
  },
  {
    name: 'pnpm: the measured case with the ambiguous package itself bumped, one note for both sides',
    before: pnpmTree(PNPM_TWO),
    after: pnpmTree([PNPM_TWO[0], ['2.1.4', 'sha512-ms214']], { pad: '1.3.0', uses: '2.1.4' }),
    notes: [BOTH_PNPM.replace('2.1.3 after', '2.1.4 after')],
  },
  {
    name: 'pnpm: a candidate that was not chosen keeps its version and gets another hash',
    before: pnpmTree(PNPM_TWO),
    after: pnpmTree([['2.1.2', 'sha512-other'], PNPM_TWO[1]]),
    findings: [MS_HASH_CHANGED],
    exit: 1,
    notes: [BOTH_PNPM],
  },
  {
    name: 'pnpm: the note is kept when the order of the candidates differs and each side picks its own',
    before: pnpmTree(PNPM_TWO),
    after: pnpmTree([PNPM_TWO[1], PNPM_TWO[0]]),
    notes: [BOTH_PNPM.replace('2.1.3 after', '2.1.2 after')],
  },
  {
    name: "pnpm: the note is kept when the project's recorded version differs between the sides",
    before: pnpmTree(PNPM_TWO, { uses: '2.1.2' }),
    after: pnpmTree(PNPM_TWO, { uses: '2.1.3' }),
    notes: [BOTH_PNPM],
  },
  {
    name: 'pnpm: the note is kept when the records of two projects differ between the sides',
    before: pnpmProjects('2.1.2', '2.1.3'),
    after: pnpmProjects('2.1.3', '2.1.2'),
    notes: [BOTH_PNPM],
  },
  {
    name: 'pnpm: two projects, each with the same record on both sides',
    before: pnpmProjects('2.1.2', '2.1.3'),
    after: pnpmProjects('2.1.2', '2.1.3'),
    findings: [],
    exit: 0,
    notes: [],
  },
  {
    name: 'pnpm: the note is kept when a recorded version is neither text nor a number',
    before: pnpmTree(PNPM_TWO, { uses: '[2.1.3]' }),
    after: pnpmTree(PNPM_TWO, { uses: '[2.1.3]' }),
    notes: [BOTH_PNPM],
  },
  {
    name: 'pnpm 5.4, the dependencies at the top level: nothing changed',
    before: pnpm5Tree('2.1.3'),
    after: pnpm5Tree('2.1.3'),
    findings: [],
    exit: 0,
    notes: [],
  },
  {
    name: "pnpm 5.4, the dependencies at the top level: the note is kept when the project's recorded version differs",
    before: pnpm5Tree('2.1.2'),
    after: pnpm5Tree('2.1.3'),
    notes: [BOTH_PNPM],
  },
  {
    name: 'yarn: the lockfile is not read, so nothing is selected',
    before: { 'package.json': pkg({ ms: '^2.0.0', 'left-pad': '1.2.0' }), 'yarn.lock': YARN_LOCK },
    after: { 'package.json': pkg({ ms: '^2.0.0', 'left-pad': '1.3.0' }), 'yarn.lock': YARN_LOCK },
    findings: [],
    exit: 0,
    notes: [],
  },
];

describe('the note for a specifier that matches several lockfile entries', () => {
  test.each(CASES)('$name', async ({ before, after, findings, exit, notes }) => {
    const result = await scanTrees(before, after);
    expect(result.notes).toEqual(notes);
    if (findings !== undefined) {
      expect({ findings: result.findings, exit: result.exit }).toEqual({ findings, exit });
    }
  });

  test('two manifests asking for one package in different words share one note', async () => {
    const tree = (nested: string): Tree => ({
      'package.json': pkg({ ms: '^2.0.0' }, { workspaces: ['packages/*'] }),
      'packages/a/package.json': pkg({ ms: '^2.1.0' }, { name: 'a' }),
      'package-lock.json': npmLock({ [TOP]: entry('ms', '2.1.2'), [NESTED]: entry('ms', nested) }, { ms: '^2.0.0' }),
    });
    const { notes } = await scanTrees(tree('2.1.3'), tree('2.1.4'));
    const said = (spec: string): string =>
      `specifier "${spec}" matches 2 of 2 before entries and 2 of 2 after entries in package-lock.json; ` +
      'using version 2.1.3 before and 2.1.4 after';
    expect(notes).toEqual([`ms: ${said('^2.0.0')}; ${said('^2.1.0')}`]);
  });

  test('one note stays one note, and bounded, however many manifests ask in their own words', async () => {
    const specs = Array.from({ length: 14 }, (_, index) => `^2.1.${index + 10}`);
    const tree = (nested: string): Tree => ({
      'package.json': pkg({}, { workspaces: ['packages/*'] }),
      ...Object.fromEntries(
        specs.map((spec, index) => [`packages/p${index + 10}/package.json`, pkg({ ms: spec }, { name: `p${index + 10}` })])
      ),
      'package-lock.json': npmLock({ [TOP]: entry('ms', '2.1.2'), [NESTED]: entry('ms', nested) }, {}),
    });
    const { notes } = await scanTrees(tree('2.1.3'), tree('2.1.4'));
    expect(notes).toHaveLength(1);
    expect(notes[0].match(/specifier "/g)).toHaveLength(10);
    expect(notes[0]).toMatch(/; and 4 more$/);
  });

  test('the note is kept when the lockfile that covers a manifest differs between the sides', async () => {
    const root = {
      'package.json': pkg({ ms: '^2.0.0' }, { workspaces: ['packages/*'] }),
      'packages/a/package.json': pkg({ ms: '^2.0.0' }, { name: 'a' }),
      'package-lock.json': npmLock(NPM_TWO, { ms: '^2.0.0' }),
    };
    const { notes } = await scanTrees(root, { 'packages/a/package-lock.json': npmLock(NPM_TWO, { ms: '^2.0.0' }) });
    // The root manifest's own line reads the same on both sides and adds none.
    expect(notes).toEqual([
      'ms: specifier "^2.0.0" matches 2 of 2 before entries in package-lock.json; using version 2.1.3; ' +
        'specifier "^2.0.0" matches 2 of 2 after entries in packages/a/package-lock.json; using version 2.1.3',
    ]);
  });
});
