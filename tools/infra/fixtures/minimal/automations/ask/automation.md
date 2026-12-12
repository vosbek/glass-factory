---
displayName: Ask
triggers:
  - provider: chat
    event: command
    filter:
      command: ask
---
Someone asked a question in the room with the `ask` command. Answer it: route it to the worker best placed to help, and reply in the room with the result.
