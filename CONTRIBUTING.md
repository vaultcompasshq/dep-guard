# Contributing to dep-guard

## Public repository hygiene

This repo is **public**. Never commit names, paths, or context from other
Vault & Compass products, private monorepos, or internal portfolio work.

**Do not put in committed files** (including tests, fixtures, docs, and
comments):

- Other product or venture names, or internal-only names for this one
- Absolute paths like `/Users/<name>/Projects/<other-app>/...`
- Session handoffs, planning notes, or other working-session artefacts
- Em dashes or en dashes. Prose and commit messages here are plain ASCII;
  write "note -- like this" with two hyphens instead.

**Use instead:** generic placeholders (`example-app`, `my-service`,
`acme-corp`) and describe the pattern, not the source.

Working notes stay in gitignored paths: `TODO.local.md`, `.local/`, and
anything else already listed in `.gitignore`. If a note needs a new local
home, add the pattern to `.gitignore` before writing the file, not after.

`scripts/check-public-hygiene.mjs` runs as part of `pnpm lint` and enforces
the token, path, and dash rules above automatically. Before opening a PR,
also read your own diff once for anything the guard cannot see (below).

### Adding a blocklist entry without writing the plaintext

The guard's blocklist stores SHA-256 hashes of lowercased tokens, never the
plaintext, so a name can be blocked without the repository ever containing
it. To add one:

```
node -e "const c=require('crypto');const t=process.argv[1];console.log(c.createHash('sha256').update(t.toLowerCase()).digest('hex'))" '<token>'
```

Paste the resulting hash into `BANNED_HASHES` in
`scripts/check-public-hygiene.mjs`, on its own line, alongside a comment
saying only that it is a hash and why -- never the token that produced it,
not even in the commit message.

### What the guard cannot check

Two things stay a human's job:

- **Whether prose reads as written by a person.** The guard checks
  characters and hashes, not voice. Read what you are about to commit.
- **Whether the repository narrates future product plans.** README,
  ARCHITECTURE, and code comments describe what dep-guard does today, not
  what it might become. Roadmap and planning material belongs in the
  gitignored local files above, not in tracked docs.

## Branches and merging

`main` is protected and requires a pull request; there is no direct push.
Work on a feature branch, open a PR, and let CI and review gate the merge.

## Local gates (the merge bar)

Run these before every commit, and all of them before opening a PR:

```
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

`pnpm lint` runs the public-repo hygiene guard above; it fails on the first
blocked token, internal path, or non-ASCII dash it finds, naming the file
and line. It also runs `scripts/check-doc-citations.mjs`, which fails when a
doc that cites code by symbol (docs/pull-request-mode.md) cites a line
number instead. It does not check that a cited symbol exists.

## Nominating a name for the popularity list

`scripts/data/top-packages.txt` exempts every name in it from resemblance
findings, for good. Nothing is added to it by hand. When one of our own
recorded runs reports an established package as a near-miss of another, the
name can be nominated:

1. Add a line to `scripts/data/popularity-nominations.txt`: the npm name, a
   space, then the recorded run that reported it. Only a run on a repository
   this project picked can nominate a name. A request from a package's
   author, or from anybody on their behalf, cannot.
2. Run `node scripts/refresh-top-list.mjs --check-nominations` (after
   `pnpm build`). It prints one line per nomination, writes nothing, and
   exits 1 if any is refused.
3. Put that output in the pull request.

A nomination grants nothing. The name is accepted only if all of these hold:

- npm's downloads API reports at least 10,000 downloads in its last full
  week. `--floor` cannot lower this for a nomination.
- It has been on npm for over 366 days, counted in UTC from both the
  registry's creation date and its oldest version that can still be
  installed. An age of exactly 366 days is refused.
- It is not on the alias list, was not unpublished, and is not a name npm
  holds for security reasons.

A missing figure or date, a date in the future, a failed request, a redirect
or an answer about another name refuses the nomination and says why. When the
list itself is rebuilt with `--verify`, an accepted name also has to be in
the registry walk, and the same lines are written into the list's header. A
refused name is then left off the list even if another source proposes it, so
read the refusals: a request that failed is a reason to run it again.

A nomination comes as its own pull request, apart from the rebuilt list.

### Reviewing a nomination

Check that the run is one we recorded and that the finding was wrong. Then
ask npm the same two questions, with a scoped name written as `@scope%2Fname`:

```
https://api.npmjs.org/downloads/point/last-week/<name>
https://registry.npmjs.org/<name>
```

The first gives the figure and the week it covers. The second gives
`time.created` and the date of each version. Then read the package itself:
who publishes it, what its repository is, and which popular name it is close
to.

That last step matters because the checks are a bar, not a proof. They do not
stop:

- a squat that has been up for over a year with bought downloads, or with
  real ones from people who mistyped the name
- an established package that somebody else takes over later. A listed name
  is never reported as a resemblance again, even then
- a young package that the ranking or the search sweep proposes. The age
  check applies to nominations only

## Findings log

[FINDINGS.md](./FINDINGS.md) is a durable, append-by-PR record of what
dep-guard actually did when run against real dependency changes, including
runs that caught nothing. Open a PR to append a row after you run it
against real code, your own or someone else's.
