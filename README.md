# job-radar

A small Node.js fetcher that runs on GitHub Actions every 3 hours, reads the
**live** public job feeds of ~60 companies plus 5 remote job boards **once**,
then filters them separately for each person in `profiles/` (Bhavin and
Kirtan), and writes only the **new** jobs to `out/<id>/new.json`. The
scheduled Claude job scan then reads those files and does the judging (fit,
priority, tracker, email) for each person.

Why: the Claude scan reads pages through WebFetch, which on 8 Dec 2026 served
copies up to 11 weeks old, cut long feeds at 100k characters, and could not
open Remotive, RemoteOK, Wellfound or Himalayas at all. GitHub's servers have
normal internet access, so the same feeds load fresh and complete, for free.

## What it reads

- ATS feeds (documented public APIs, no login): Greenhouse, Lever, Ashby,
  Workable, Recruitee, SmartRecruiters, Keka. List in `companies.json`.
- Remote boards: Remotive, RemoteOK, We Work Remotely (RSS), Himalayas.

## What it writes (committed back to the repo every run)

One folder per profile id (`bhavin`, `kirtan`):

| File | Contents |
|---|---|
| `out/<id>/new.json` | Jobs first seen in this run, best first (score, where, stack, years, short snippet) |
| `out/<id>/matching.json` | Every job that matches right now |
| `out/<id>/closed.json` | Jobs no longer on a board that still loads (likely closed) |
| `out/<id>/health.json` | Per source: ok/error, total jobs, matched; `warning` when a board loads but has 0 jobs (wrong slug?) |
| `out/<id>/summary.md` | Readable table of the new jobs and failing or empty sources |
| `state/<id>/seen.json` | That person's memory of jobs already reported |

Bhavin's files are also still written to the old `out/*.json` paths
(`legacyOutput` in his profile) until every reader uses `out/bhavin/`.

`where` is one of `remote-india`, `ahmedabad`, `remote-global`,
`remote-unclear` or `india-office` (relocation).

## Set up (about 5 minutes)

1. Create a new GitHub repository named `job-radar`. Public is simplest: the
   scheduled Claude scan can then read it without a token, and it holds only
   public job postings and a company list (no resume, no personal data).
2. Upload these files, keeping the folders (`.github/workflows/radar.yml`,
   `test/`).
3. In the repo: Settings → Actions → General → Workflow permissions →
   "Read and write permissions" → Save.
4. Actions tab → job-radar → "Run workflow" once. The first run is a baseline:
   every currently matching job is listed as new once.
5. Tell Claude the repo URL, so the scheduled scan reads `out/new.json`
   first (see `CLAUDE_SCAN_STEP.md`).

Local test: `npm test` (offline, uses fixtures). Try one company live:
`node radar.mjs --dry-run --only deel`, or one person: `--profile kirtan`.

## Editing

- Add a company: one line in `companies.json` with `ats` and `slug` (the last
  part of its job board URL, e.g. `jobs.lever.co/plivo` → `lever` / `plivo`).
- Tune filters in `profiles/<id>.json` (title words, locations, stack words,
  `years`). Bhavin uses `years.floor` (drop roles asking fewer years);
  Kirtan uses `years.experienceSince` + `toleranceYears` (roles must fit his
  experience, 6 months either way).
- Add a person: copy a profile to `profiles/<newid>.json` and change `id`.
  Their first run is a baseline (every match listed as new once).
- Schedule: `.github/workflows/radar.yml` (every 3 hours at :13 IST, starting 01:13).

GitHub pauses scheduled workflows in a repo with no activity for 60 days; the
commits this workflow makes keep it active, but check the Actions tab if
`out/` stops updating.

Keka endpoint logic follows career-ops (MIT, github.com/santifer/career-ops).
