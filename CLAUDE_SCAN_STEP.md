# job-radar step in the scheduled Claude job scan

The scan's instructions (step R) read, for each person, `out/<id>/new.json`,
`matching.json`, `closed.json` and `health.json`, where `<id>` is `bhavin` or
`kirtan`. If `out/<id>/` does not exist yet (repo not updated), Bhavin falls
back to the old `out/*.json` files and Kirtan's radar step is skipped for that
run. The full rules live in the scheduled task's own instructions.
