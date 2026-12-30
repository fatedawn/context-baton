# context-baton

Pass a short, verified task summary to the next coding session. Runs locally with Node.js 20+ and no runtime dependencies.

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.8.0-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)

[简体中文](./README.md) · [Setup](./SETUP.md) · [Release history](./CHANGELOG.md) · [Security](./SECURITY.md)

## Start here

Download the [latest ZIP](https://github.com/fatedawn/context-baton/releases/latest), extract it and run the following commands from its root. The demo uses synthetic data.

```sh
node bin/context-baton.mjs demo
node bin/context-baton.mjs snapshot . --json
```

## Choose the smallest integration

| Host | What works |
|---|---|
| Orca | Configure the [watcher and host hooks](./SETUP.md) for rollover. Watch defaults to a dry run. Orca manages worker cleanup. |
| T3 Code | v1.7.1 reads nested CLI and MCP snapshots. Missing usage blocks automatic rollover. The adapter cannot send messages or reset threads. |
| Codex / Claude Code | Optional SessionStart hook loads verified state. Installing the CLI alone does not enable it. |
| Deva / DeepSeek Harness | Use a one-shot snapshot and a reviewed summary. No built-in automatic switch. |

See [host examples](./SETUP.md#host-integration). Skip the watcher and dashboards for manual handoffs. Never close a source session until the recipient is verified.

## Optional commands

```sh
context-baton watch --status status.json --once --json
context-baton history --table
context-baton resources --json
context-baton bench
```

The last command models a 60-turn workload. It cannot predict your bill or measure your actual token savings. [Orca demo (18s)](https://github.com/fatedawn/context-baton/blob/v1.5.0/docs/context-baton-v131-real.gif) · [Discuss on LINUX DO](https://linux.do) · [MIT](./LICENSE)
