import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from '@jest/globals';

import { parseNameList } from '../lib/top-list.mjs';
import { main } from '../refresh-top-list.mjs';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const NOW = new Date('2026-12-23T12:00:00.000Z');
const OLD = '2017-03-04T05:06:07.089Z';
const YOUNG = '2026-09-01T00:00:00.000Z';
const WINDOW = { start: '2026-12-16', end: '2026-12-22' };

// Every package the fake registry knows. Anything else is a 404.
const PACKAGES = {
  popular: { downloads: 9_000_000, created: OLD },
  nominee: { downloads: 20_000, created: OLD },
  '@scope/nominee': { downloads: 30_000, created: OLD },
  newcomer: { downloads: 8_000_000, created: YOUNG },
  quiet: { downloads: 9_999, created: OLD },
  unwalked: { downloads: 70_000, created: OLD },
  // Old and used, but the downloads API answers 503 when asked about it.
  real: { downloads: 50_000, created: OLD, downloadsStatus: 503 },
  lodash: { downloads: 8_000_000, created: OLD },
  // Not "lodahs": that spelling is on the alias list, which refuses it.
  lodsah: { downloads: 40_000, created: OLD },
};

function fakeFetch() {
  const calls = [];
  const answer = (body, status = 200) => ({
    ok: status === 200,
    status,
    statusText: '',
    headers: { get: () => null },
    json: async () => body,
  });
  const impl = async (url) => {
    calls.push(url);
    const last = url.slice(url.lastIndexOf('/') + 1);
    if (url.startsWith('https://downloads.test/') && last.includes(',')) {
      return answer(Object.fromEntries(last.split(',').map((name) => [name, PACKAGES[name] ?? null])));
    }
    const name = decodeURIComponent(last);
    const known = PACKAGES[name];
    if (known === undefined) {
      return answer({ error: 'not found' }, 404);
    }
    if (url.startsWith('https://downloads.test/')) {
      if (known.downloadsStatus !== undefined) {
        return answer({ error: 'unavailable' }, known.downloadsStatus);
      }
      return answer({ downloads: known.downloads, ...WINDOW, package: name });
    }
    return answer({
      _id: name,
      name,
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': {} },
      time: { created: known.created, '1.0.0': known.created },
    });
  };
  impl.calls = calls;
  return impl;
}

// `listed` is the list as it stands before the run, when there is one.
function setup({ nominations, candidates = ['popular'], cache, listed } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dep-guard-nominations-'));
  const work = path.join(dir, 'work');
  mkdirSync(work);
  writeFileSync(path.join(work, 'names.txt'), 'popular\nnominee\n@scope/nominee\nnewcomer\nquiet\nreal\nlodash\nlodsah\n');
  if (cache !== undefined) {
    writeFileSync(path.join(work, 'downloads-cache.json'), JSON.stringify({ counts: cache }));
  }
  writeFileSync(path.join(dir, 'candidates.txt'), `${candidates.join('\n')}\n`);
  writeFileSync(path.join(dir, 'nominations.txt'), nominations);
  if (listed !== undefined) {
    writeFileSync(path.join(dir, 'out.txt'), `# the list before this run\n${listed.join('\n')}\n`);
  }
  const args = [
    '--candidates-file', path.join(dir, 'candidates.txt'),
    '--nominations-file', path.join(dir, 'nominations.txt'),
    '--out', path.join(dir, 'out.txt'),
    '--work-dir', work,
    '--registry', 'https://registry.test',
    '--downloads-api', 'https://downloads.test',
    '--delay', '0',
    '--attempts', '1',
  ];
  return { dir, out: path.join(dir, 'out.txt'), args };
}

async function run(args) {
  const fetchImpl = fakeFetch();
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    now: () => NOW,
    fetchImpl,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr, calls: fetchImpl.calls };
}

const NOMINATIONS =
  'quiet run 1\nnominee run 1\nnewcomer run 2\n@scope/nominee run 2\nunwalked run 3\nghost run 3\n';
const ACCEPTABLE = 'nominee run 1\n@scope/nominee run 2\n';

// Every file under the test directory with its bytes, so "wrote nothing"
// covers the list, the cache (which carries a timestamp) and anything new.
function snapshot(dir) {
  return readdirSync(dir, { recursive: true })
    .sort()
    .filter((entry) => statSync(path.join(dir, entry)).isFile())
    .map((entry) => [entry, readFileSync(path.join(dir, entry), 'utf8')]);
}

describe('--check-nominations', () => {
  it('reports what it would accept and refuse, and writes nothing', async () => {
    const { dir, args } = setup({ nominations: NOMINATIONS });
    const shipped = () => readdirSync(DATA_DIR).map((file) => [file, readFileSync(path.join(DATA_DIR, file), 'utf8')]);
    const tree = () => readdirSync(dir, { recursive: true }).sort();
    const shippedBefore = shipped();
    const treeBefore = tree();

    const { code, stdout } = await run(['--check-nominations', ...args]);

    expect(stdout.split('\n').map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
      '# Nominations',
      '# --verify',
      'accepted @scope/nominee',
      'accepted nominee',
      'accepted unwalked',
      'refused "ghost"',
      'refused "newcomer"',
      'refused "quiet"',
      'note there',
      '',
    ]);
    expect(code).toBe(1);
    expect(tree()).toEqual(treeBefore);
    // Compared without printing: a diff of the shipped list is unreadable.
    expect(JSON.stringify(shipped()) === JSON.stringify(shippedBefore)).toBe(true);
  });

  it('gives the same bytes on a second run, and exits 0 when nothing is refused', async () => {
    const { args } = setup({ nominations: 'nominee run 1\n@scope/nominee run 2\n' });
    const first = await run(['--check-nominations', ...args]);
    const second = await run(['--check-nominations', ...args]);
    expect(first.code).toBe(0);
    expect(second.stdout).toBe(first.stdout);
  });

  it('tells the reviewer which listed names an accepted one resembles, and refuses none for it', async () => {
    const { args } = setup({
      nominations: 'lodsah run 4\nnominee run 1\npopular run 5\n',
      listed: ['popular', 'lodash'],
    });
    const { code, stdout } = await run(['--check-nominations', ...args]);
    expect(code).toBe(0);
    expect(stdout.split('\n').filter((line) => line.startsWith('note '))).toEqual([
      'note lodsah resembles 1 name on the list: lodash',
      'note nominee resembles no other name on the list',
      'note popular is already on the list',
      'note popular resembles no other name on the list',
    ]);
    expect(stdout).toContain('\naccepted lodsah downloads=40000 ');
  });

  it.each(['--candidates', '--verify'])('does not combine with %s, which writes', async (flag) => {
    const { args } = setup({ nominations: '' });
    const { code, stderr, calls } = await run(['--check-nominations', flag, ...args]);
    expect(code).toBe(1);
    expect(stderr).toMatch(/cannot be combined/);
    expect(calls).toEqual([]);
  });
});

describe('--verify with nominations', () => {
  it('lists every nomination and exits 0 when all of them passed the walk, the floor and the age', async () => {
    const { args, out } = setup({ nominations: ACCEPTABLE });
    expect((await run(['--verify', ...args])).code).toBe(0);
    const { header, names } = parseNameList(readFileSync(out, 'utf8'));
    expect(names).toEqual(['popular', '@scope/nominee', 'nominee']);
    const text = header.join('\n');
    expect(text).toContain('accepted nominee downloads=20000 week=2026-12-16..2026-12-22 created=2017-03-04');
    expect(text).toContain('accepted @scope/nominee downloads=30000');
    expect(text).not.toContain('refused "');
  });

  it('writes the same bytes twice for the same answers', async () => {
    const { args, out } = setup({ nominations: ACCEPTABLE });
    await run(['--verify', ...args]);
    const first = readFileSync(out, 'utf8');
    await run(['--verify', ...args]);
    expect(readFileSync(out, 'utf8')).toBe(first);
  });

  it('exits 1 and writes nothing when the downloads request for a nomination fails', async () => {
    const { args, dir } = setup({
      nominations: 'real run 6\n',
      candidates: ['popular', 'real'],
      cache: { real: 50_000, popular: 9_000_000 },
      listed: ['popular'],
    });
    const before = snapshot(dir);
    const { code, stderr } = await run(['--verify', ...args]);
    expect(code).toBe(1);
    expect(snapshot(dir)).toEqual(before);
    expect(stderr).toContain('nothing was written');
    expect(stderr).toContain('refused "real" because the downloads request failed (status 503); run="run 6"');
  });

  it('exits 1 and writes nothing when a nominated name is too young, though another source names it', async () => {
    const { args, dir, out } = setup({
      nominations: `newcomer run 2\n${ACCEPTABLE}`,
      candidates: ['popular', 'newcomer'],
    });
    const before = snapshot(dir);
    const { code, stderr, calls } = await run(['--verify', ...args]);
    expect(code).toBe(1);
    expect(snapshot(dir)).toEqual(before);
    expect(readdirSync(dir)).not.toContain(path.basename(out));
    expect(stderr).toContain('1 nomination was refused');
    expect(stderr).toContain(
      'refused "newcomer" because first published 2026-09-01T00:00:00.000Z, not over 366 days ago; run="run 2"'
    );
    // It stopped before measuring anything for the list.
    expect(calls.filter((url) => url.includes('popular'))).toEqual([]);
  });

  it('names every refused nomination with its reason, the unwalked one too', async () => {
    const { args, dir } = setup({ nominations: NOMINATIONS });
    const before = snapshot(dir);
    const { code, stderr } = await run(['--verify', ...args]);
    expect(code).toBe(1);
    expect(snapshot(dir)).toEqual(before);
    const summary = stderr.slice(stderr.indexOf('refresh-top-list: nothing was written'));
    expect(summary).toContain('4 nominations were refused');
    expect(summary).toContain('refused "ghost" because the downloads request failed (status 404)');
    expect(summary).toContain('refused "newcomer" because first published');
    expect(summary).toContain('refused "quiet" because 9999 downloads in the week, under the floor of 10000');
    expect(summary).toContain('refused "unwalked" because the registry walk never saw it');
    expect(summary).not.toContain('accepted');
  });

  it('sends the refusal line through the stream it was handed, as a real run prints it', async () => {
    const { args } = setup({ nominations: 'newcomer run 2\n' });
    const { stderr } = await run(['--verify', ...args]);
    expect(stderr).toContain(
      '  nomination refused "newcomer" because first published 2026-09-01T00:00:00.000Z, not over 366 days ago; run="run 2"\n'
    );
  });

  it('gathers no candidates either when the run would do both and a nomination is refused', async () => {
    const { args, dir } = setup({ nominations: 'newcomer run 2\n' });
    const before = snapshot(dir);
    const { code, calls } = await run(args);
    expect(code).toBe(1);
    expect(snapshot(dir)).toEqual(before);
    expect(calls).toEqual([
      'https://downloads.test/downloads/point/last-week/newcomer',
      'https://registry.test/newcomer',
    ]);
  });

  it('tells the reviewer which listed names an accepted one resembles, and still lists it', async () => {
    const { args, out } = setup({
      nominations: 'lodsah run 4\nnominee run 1\npopular run 5\n',
      candidates: ['popular', 'lodash'],
      listed: ['popular', 'lodash'],
    });
    const { code, stderr } = await run(['--verify', ...args]);
    expect(code).toBe(0);
    expect(stderr).toContain('  note lodsah resembles 1 name on the list: lodash\n');
    expect(stderr).toContain('  note nominee resembles no other name on the list\n');
    expect(stderr).toContain('  note popular is already on the list\n');
    expect(parseNameList(readFileSync(out, 'utf8')).names).toEqual(['popular', 'lodash', 'lodsah', 'nominee']);
  });

  it('does not take a nominated name\'s figure from the cache', async () => {
    // Not for its rank: position decides which names the one-keystroke rule
    // protects. The cache would put nominee first.
    const cached = setup({ nominations: 'nominee run 1\n', cache: { nominee: 99_000_000 } });
    expect((await run(['--verify', ...cached.args])).code).toBe(0);
    expect(parseNameList(readFileSync(cached.out, 'utf8')).names).toEqual(['popular', 'nominee']);

    // And not to pass the floor.
    const under = setup({ nominations: 'quiet run 1\n', cache: { quiet: 5_000_000 } });
    const before = snapshot(under.dir);
    const { code, stderr } = await run(['--verify', ...under.args]);
    expect(code).toBe(1);
    expect(stderr).toContain('refused "quiet" because 9999 downloads in the week');
    expect(snapshot(under.dir)).toEqual(before);
  });

  it('does not let --floor lower the bar for a nomination', async () => {
    const { args, dir } = setup({ nominations: 'quiet run 1\n' });
    const before = snapshot(dir);
    const { code, stderr } = await run(['--verify', '--floor', '5', ...args]);
    expect(code).toBe(1);
    expect(stderr).toContain('refused "quiet" because 9999 downloads in the week, under the floor of 10000');
    expect(snapshot(dir)).toEqual(before);
  });

  it('stops before any request when the nomination file cannot be read', async () => {
    const { args, dir, out } = setup({ nominations: 'nominee run 1\nnominee run 2\n' });
    const fetchImpl = fakeFetch();
    const deps = { now: () => NOW, fetchImpl, stdout: () => {}, stderr: () => {} };
    await expect(main(['--verify', ...args], deps)).rejects.toThrow(/nominated twice/);
    const missing = ['--verify', ...args, '--nominations-file', path.join(dir, 'missing.txt')];
    await expect(main(missing, deps)).rejects.toThrow(/ENOENT/);
    expect(fetchImpl.calls).toEqual([]);
    expect(readdirSync(dir)).not.toContain(path.basename(out));
  });
});
