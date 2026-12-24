import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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

function setup({ nominations, candidates = ['popular'], cache } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dep-guard-nominations-'));
  const work = path.join(dir, 'work');
  mkdirSync(work);
  writeFileSync(path.join(work, 'names.txt'), 'popular\nnominee\n@scope/nominee\nnewcomer\nquiet\n');
  if (cache !== undefined) {
    writeFileSync(path.join(work, 'downloads-cache.json'), JSON.stringify({ counts: cache }));
  }
  writeFileSync(path.join(dir, 'candidates.txt'), `${candidates.join('\n')}\n`);
  writeFileSync(path.join(dir, 'nominations.txt'), nominations);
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

  it.each(['--candidates', '--verify'])('does not combine with %s, which writes', async (flag) => {
    const { args } = setup({ nominations: '' });
    const { code, stderr, calls } = await run(['--check-nominations', flag, ...args]);
    expect(code).toBe(1);
    expect(stderr).toMatch(/cannot be combined/);
    expect(calls).toEqual([]);
  });
});

describe('--verify with nominations', () => {
  it('lists only a nomination that passed the walk, the floor and the age', async () => {
    const { args, out } = setup({ nominations: NOMINATIONS });
    expect((await run(['--verify', ...args])).code).toBe(0);
    const { header, names } = parseNameList(readFileSync(out, 'utf8'));
    expect(names).toEqual(['popular', '@scope/nominee', 'nominee']);
    const text = header.join('\n');
    expect(text).toContain('accepted nominee downloads=20000 week=2026-12-16..2026-12-22 created=2017-03-04');
    expect(text).toContain('refused "newcomer" because first published');
    expect(text).toContain('refused "unwalked" because the registry walk never saw it');
  });

  it('writes the same bytes twice for the same answers', async () => {
    const { args, out } = setup({ nominations: NOMINATIONS });
    await run(['--verify', ...args]);
    const first = readFileSync(out, 'utf8');
    await run(['--verify', ...args]);
    expect(readFileSync(out, 'utf8')).toBe(first);
  });

  it('holds a refused nomination off the list even when another source names it', async () => {
    const { args, out } = setup({ nominations: 'newcomer run 2\n', candidates: ['popular', 'newcomer'] });
    await run(['--verify', ...args]);
    expect(parseNameList(readFileSync(out, 'utf8')).names).toEqual(['popular']);
  });

  it('does not take a nominated name\'s figure from the cache', async () => {
    // Not to pass the floor, and not for its rank either: position decides
    // which names the one-keystroke rule protects.
    const { args, out } = setup({
      nominations: 'quiet run 1\nnominee run 1\n',
      cache: { quiet: 5_000_000, nominee: 99_000_000 },
    });
    await run(['--verify', ...args]);
    expect(parseNameList(readFileSync(out, 'utf8')).names).toEqual(['popular', 'nominee']);
  });

  it('does not let --floor lower the bar for a nomination', async () => {
    const { args, out } = setup({ nominations: 'quiet run 1\n' });
    await run(['--verify', '--floor', '5', ...args]);
    expect(parseNameList(readFileSync(out, 'utf8')).names).toEqual(['popular']);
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
