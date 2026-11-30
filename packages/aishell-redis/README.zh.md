---
description: "Redis 协议连接器"
kind: "package-reference"
---

# @huaweidevtools/aishell-dsh-redis

[English](README.md) | 中文

## 概述

Redis 的协议连接器。它自己从不拨号，也不认识路由：transport 交给它一条已经通到服务端的 `Duplex`，它在这条流上说 Redis。它声明 `protocol: 'redis'` 且没有 `kind`，所以 roster 里写了 `protocol: 'redis'` 的资源能找到它。

## 提供什么

| 操作 | 只读？ | 返回什么 |
|---|---|---|
| `command` | 逐次判定 | 一条 Redis 命令。列表型回复上限 1000 条，超出时带 `truncated` 标记。 |
| `scan` | 是 | 匹配某个模式的键，走到 1000 条上限为止。 |

`command` 的 `readOnly` 是 `false`，因为这个操作承载的是调用方自己的文本；`isReadOnlyCall` 再逐次按一份**实测过的**白名单收窄。这份白名单是「运行中的服务端宣布为 `readonly` 的命令」——不是「看起来像读的命令」。`EXPIRE` 看起来像查询，其实是写；`TOUCH` 看起来像写，其实是读。

**编号数据库是一条命令，不是凭据字段。** `SELECT n` 移动连接所在的库，和其他命令一样由 `command` 承载。凭据只存密码：若把库号写进凭据，一份密码就会被拆成与实例库数同样多的凭据。`SELECT` 按同一份白名单算作写（实测服务端没有为它声明 `readonly` 标志），因为它改变了会话状态。

## 为什么流必须由外面交进来

服务端在一个会话进不去的网络里。`ioredis` 提供了一个在别人打开的流上说话的接缝——`options.Connector`，一个 `connect()` 返回所用流的类——本包就是那个类。要让它工作，必须关掉库里两个默认值：`noDelay` 与 `keepAlive` 会调用 `net.Socket` 的方法，而转发来的 duplex 没有这些方法。

## 已知限制

一条已经发给服务端的命令，如果服务端随后不可达，只能靠它的超时（`commandTimeout`，两分钟）失败。库在断连时会清空排队中的命令，但不清已在途的；而 socket 之上没有任何东西能区分「通道已死」和「回得慢」。

## 挂载

```yaml
- id: aishell-redis
  name: '@huaweidevtools/aishell-dsh-redis'
```

同时挂载 `@huaweidevtools/aishell-dsh-connectors`：那个包是它注册进去的框架。