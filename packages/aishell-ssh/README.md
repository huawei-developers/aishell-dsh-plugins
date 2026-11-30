# @huaweidevtools/aishell-dsh-ssh

An SSH hop: enter a host and carry the bytes onward.

## What it registers

One connector, into `ctx.connectors`. It registers no tools of its own: the
model reaches it through `targets_run` and `targets_connect`, so nothing in the
tool surface is shaped by which systems are installed.

## The operations

None. A hop carries bytes; it offers no operations of its own, and says so rather than pretending to.

## What it does not do

- Read the credential store. The framework hands it the credential its edge is
  authenticated with, and it never goes looking for another.
- Register tools, or know about another connector.
- Dial anything a transport gave it.

- Declare a `kind`: it is not a target type, and nothing offers it in the add-target dialog.

## Details

- It declares `protocol: 'ssh'` and no `kind`: nobody configures an "SSH target", and a hop finds it by that protocol name.
- `connect(auth, ref, next, upstream?)` opens an SSH connection — from this host when `upstream` is absent, inside it when present — and asks the far side to forward to `next`. `ssh2` takes an existing socket as `connect({ sock })`, which is the whole mechanism: a hop opens its connection onto whatever stream it was handed, and the library neither knows nor cares where the socket came from.
- The credential is per hop, because each hop enters a different machine — the bastion's key, the jump host's. This connector never sees more than the one it was handed and never reads the store.
