---
worker: doer
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: nightly
      cron: 0 3 * * *
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "@hourly"
---
Nightly sweep.
