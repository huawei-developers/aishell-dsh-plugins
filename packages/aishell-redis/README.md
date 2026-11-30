---
description: "Redis as a protocol connector"
kind: "package-reference"
---

# @huaweidevtools/aishell-dsh-redis

English | [中文](README.zh.md)

## Summary

A protocol connector for Redis. It never dials and never knows a route: a transport hands it a `Duplex` that already reaches the server, and it speaks Redis on it. It declares `protocol: 'redis'` and no `kind`, so a resource whose roster entry names `protocol: 'redis'` finds it.

## What it offers

| Operation | Reads? | What it answers |
|---|---|---|
| `command` | per call | One Redis command. A list reply is capped at 1,000 items with a `truncated` marker. |
| `scan` | yes | Keys matching a pattern, walked to the 1,000-item ceiling. |

`readOnly` on `command` is `false` because the operation carries the caller's own text, and `isReadOnlyCall` narrows each call against a measured allow-list. That allow-list is every command a running server declares `readonly` — not every command that looks like a read. `EXPIRE` looks like a query and is a write; `TOUCH` looks like a write and is a read.

**The numbered database is a command, not a credential field.** `SELECT n` moves the connection, and it is carried by `command` like any other call. The credential stores the password and nothing else: a database index on it would split one password across as many credentials as the instance has databases. `SELECT` counts as a write by the same allow-list (a live server declares no `readonly` flag for it), because it changes the session's state.

## Why the stream has to be handed in

The server lives inside a network the conversation is not in. `ioredis` has one seam for speaking over a stream it did not open — `options.Connector`, a class whose `connect()` returns the stream to use — and this package is that class. Two of the library's defaults must be off for it to work: `noDelay` and `keepAlive` call `net.Socket` methods a forwarded duplex does not have.

## Known limitation

A command already sent to a server that then becomes unreachable can only be failed by its deadline (`commandTimeout`, two minutes). The library flushes what is queued on disconnect but not what is in flight, and nothing above the socket can tell a dead channel from a slow reply.

## Mount it

```yaml
- id: aishell-redis
  name: '@huaweidevtools/aishell-dsh-redis'
```

Mount `@huaweidevtools/aishell-dsh-connectors` alongside it: that package is the framework this one registers into.