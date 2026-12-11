---
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: 0 3 * * *
  - provider: schedule
    event: cron_fired
    schedule:
      cron: 0 4 * * *
---
Run when triggered.
