---
triggers:
  - provider: github
    event: pull_request_opened
    schedule:
      cron: 0 3 * * *
---
Run when triggered.
