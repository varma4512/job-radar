# Step to add to the scheduled Claude job scan once the repo exists

Replace <OWNER> with the GitHub username. Claude adds this as the new first
source in the scan's "Where to search" list.

---

R. JOB-RADAR (do this before step 0). Run in the shell:
`git clone --depth 1 https://github.com/<OWNER>/job-radar /tmp/job-radar`
(GitHub is reachable from the scan's workspace; job boards are not). Read
`/tmp/job-radar/out/new.json` and `/tmp/job-radar/out/health.json`.
- If `generatedAt` is more than 12 hours old, note "job-radar stale" in the
  Scan log and continue with the other sources.
- For each job in `jobs` (already filtered by title, location and stack, best
  first): skip it if Shortlist already has the same company + role or link;
  otherwise open its `url`, apply the Filter and Priority rules below, and add
  it to Shortlist with source "job-radar (<source>)". `where: remote-unclear`
  means the board said only "Remote": read the post for country limits.
- For each job in `out/closed.json` that matches a Shortlist row whose Status
  is still "Saved", set that row's Next action to "Closed on board <date>"
  (do not change Status).
- In the Scan log, list any source in health.json with `ok: false`.
Companies that job-radar covers do not need a WebFetch check in step 0; mark
their column F "covered by job-radar".
