import { jest } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as actualFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Names read from a directory on disk that are not valid UTF-8. Not every
// disk can hold one, so the entry is added to what readdir returns.

const CORPUS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'corpus');
const added: { dir: string; name: Buffer; kind: 'file' | 'dir' | 'link' } = { dir: '', name: Buffer.alloc(0), kind: 'file' };
const asked: string[] = [];

jest.unstable_mockModule('node:fs/promises', () => ({
  ...actualFs,
  readdir: async (dir: string, options: { encoding?: string }) => {
    asked.push(path.basename(dir));
    const entries = (await actualFs.readdir(dir, options as { withFileTypes: true })) as unknown[];
    if (path.basename(dir) !== added.dir) {
      return entries;
    }
    const entry = {
      // What a caller that does not ask for bytes is given.
      name: options.encoding === 'buffer' ? added.name : added.name.toString('utf8'),
      isFile: () => added.kind === 'file',
      isDirectory: () => added.kind === 'dir',
      isSymbolicLink: () => added.kind === 'link',
    };
    return [...entries, entry];
  },
}));

const { loadStates } = await import('../src/git-source.js');
const { scan } = await import('../src/scan.js');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'dep-guard-raw-names-'));
  asked.length = 0;
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'r', version: '1.0.0', workspaces: ['packages/*'] }));
  for (const sub of ['packages', 'other', 'node_modules']) {
    mkdirSync(path.join(dir, sub));
  }
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const bytes = (before: string, byte: number): Buffer => Buffer.concat([Buffer.from(before), Buffer.from([byte])]);
const run = () => scan({ repoRoot: dir, mode: { kind: 'audit' }, corpusDir: CORPUS });

test.each(['file', 'dir', 'link'] as const)('the walk refuses one that is a %s, with the bytes escaped', async (kind) => {
  Object.assign(added, { dir: 'other', name: bytes('a', 0xf1), kind });
  await expect(run()).rejects.toMatchObject({ code: 'git-error', message: expect.stringContaining('"other/a\\xf1"') });
});

test('the listing of a workspace directory refuses one', async () => {
  Object.assign(added, { dir: 'packages', name: bytes('a', 0xf1), kind: 'dir' });
  await expect(loadStates(dir, { kind: 'audit' })).rejects.toMatchObject({
    code: 'git-error',
    message: expect.stringContaining('"packages/a\\xf1"'),
  });
});

test('a valid name outside ASCII is read, and a skipped directory is not', async () => {
  Object.assign(added, { dir: 'node_modules', name: bytes('a', 0xf1), kind: 'file' });
  mkdirSync(path.join(dir, 'other', 'odd\u{fffd}'));
  writeFileSync(
    path.join(dir, 'other', 'odd\u{fffd}', 'package.json'),
    JSON.stringify({ name: 'o', version: '1.0.0', dependencies: { lodash: '*' } })
  );
  const result = await run();
  expect(result.findings.map((finding) => finding.manifestPath)).toEqual(['other/odd\u{fffd}/package.json']);
  expect(asked).not.toContain('node_modules');
});
