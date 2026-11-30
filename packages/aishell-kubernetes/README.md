# @huaweidevtools/aishell-dsh-kubernetes

Kubernetes as a target kind and a transport: a cluster a person configures with a kubeconfig, and a port-forward inside an upstream stream.

## What it registers

One connector, into `ctx.connectors`. It registers no tools of its own: the
model reaches it through `targets_run` and `targets_connect`, so nothing in the
tool surface is shaped by which systems are installed.

## The operations

`list_pods`, `get`, `logs`, `apply`, `delete` — all on the target. An open channel offers `exec`.

## What it does not do

- Read the credential store. The framework hands it the credential its edge is
  authenticated with, and it never goes looking for another.
- Register tools, or know about another connector.
- Dial anything a transport gave it.

- Declare a `probe`: a kubeconfig is tested by connecting, which is what an operation does.

## Details

- It is a **target kind** (`kind: 'kubernetes'`): a person configures a cluster with a kubeconfig, and it answers the operations above.
- It is also a **transport**: `connect` opens a port-forward to `ref`'s pod, inside `upstream` when it was given one. That is what makes a private cluster work — its API server sits where AI Shell cannot dial, so `serviceRoute` reaches it through a bastion first and the port-forward runs inside that stream.
- **A cluster can end a route, never sit in its middle**: a port-forward has no "and then where", so it has no `next` (`§2.4`).
- `serviceAddress` reads `cluster.server` from the kubeconfig, so the address a `serviceRoute` aims at exists in exactly one place.
