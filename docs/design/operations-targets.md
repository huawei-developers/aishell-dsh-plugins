# Operations targets — architecture

What this framework is, what it is not, and why each part is the way it is.

This document describes a design, not an implementation. A different
implementation that satisfies the same contracts is the same design.

---

## 1. The problem

An agent working inside AI Shell has to operate systems the person beside it can
operate: cloud accounts, Kubernetes clusters, databases that answer only from
inside a network. Three facts shape everything below.

**Everything is behind something.** A production database has no public address.
A cloud account answers only to a signed request. The route in is configuration
on the target, so the agent works through one rather than carrying one: what it
holds is a name, and the credential that opens each hop stays where the route
points.

**The systems do not converge.** A Huawei Cloud account is reached with an AK/SK
pair and a signature private to Huawei. A cluster is reached with a kubeconfig
and the Kubernetes API. A database is reached over TCP and speaks a protocol of
its own. No standard covers all of them, and inventing one would cost more than
each encapsulation.

**One person operates several at once.** Two Huawei Cloud accounts, ten
clusters, a private cloud. The agent must be able to name which one a call is
for; none of them is "the current one".

So the design problem is: **let an agent operate any number of external systems
it cannot reach directly, without the framework knowing what those systems are.**

---

## 2. The model

**This system answers two questions, and nothing else: what exists, and how to
reach it.** Every type in the contract belongs to one of them, and the trouble
begins when one is answered by the other.

```
what exists                        how to reach it
─────────────                      ───────────────
target    an account or cluster    routes    ordered lists of hops: one to
resource  something inside it                the target's own service, one to
                                             the resources inside it
```

### 2.1 What exists

| Thing | What it is | Whose |
|---|---|---|
| **target** | One configured system — an account or a cluster: `hw-prod`, `k8s-staging-cn`. | the person |
| **resource** | One thing that exists inside a target — `rds-prod`, the pod `mysql-0`, the host `bastion-1`. | the target's own system |
| **connector** | The code that knows one *kind* of target, or one protocol. A plugin. | a package |
| **operation** | One action a target offers — `list_rds`, `terraform_apply`. | the connector |

**A target is a system somebody has configured a way into.** It is an account's
API or a cluster's API server. What makes it a target is not what it is, but that
a credential for it is filed here and a connector serves its kind — which is why
it can reach many resources without being told about each one in advance.

**The same thing can be both a target and a resource, and nothing has to allow
it.** A cloud account's API lists the clusters the account owns, so the cluster
`cce-1` is a *resource* of `hw-prod`: the enumeration found it and the roster
holds it. Reaching the pods **inside** `cce-1` needs a kubeconfig — a different
credential against a different API — and a person who files one has configured
`cce-1` as a *target* of its kind `kubernetes`. Both are true at once, because the
two words answer different questions: *resource* is relative to the target that
contains it, and *target* says a credential was filed to reach it directly.
Terraform does the same thing with two providers over one object, and `aws eks`
sits beside `kubectl` for the same reason.

**The two are told apart by what they offer, not by their names.** `hw-prod`
answers `list_ecs`; `cce-1` answers `list_pods`. A model reading `targets_list`
sees both and knows which one to call, without the names having to differ.

**A resource is the thing, not the way to it.** `rds-prod` is a database somebody
bought. That it is reached through a bastion today and directly tomorrow does not
make it two things.

**A bastion is a resource.** It has an address, a name, and a credential of its
own; a person may reach it like any other host. What makes it special is only
that it appears in a route — it is a resource used to get to another resource,
which is a fact about the route, not about the bastion.

### 2.2 How to reach it

**A target has two faces, and each may need its own way in.** Its *service* is what
`run` talks to — the cloud API, the cluster's API server. Its *resources* are what
`openChannel` reaches — a database, a pod. A route is an ordered list of hops to
pass through, possibly empty, and there is one per face:

```
serviceRoute   how to reach the target's own service        [] or [bastion-1]
route          how to reach the resources inside it          [] or [bastion-1]
```

The distinction is not decorative. A cloud account's API is on the public
internet while the database behind it is not, so `run` dials the API directly and
`openChannel` goes through a bastion — one target, one route non-empty. A private
cluster is the opposite case made visible: its API server is reachable only from
inside the VPC, so **the cluster's own operations need the bastion too**, and its
`serviceRoute` is what says so.

```
hw-prod   serviceRoute []             route [bastion-1]     ← API public, RDS private
k8s-dr    serviceRoute [bastion-1]    route []              ← API private, pods via API
k8s-prod  serviceRoute []             route []              ← both reachable
```

**They are alternatives, not a stack.** `openChannel` on a cluster reads its
`serviceRoute` (to reach the API) and then port-forwards from inside it, so the
cluster's `route` stays empty. A cloud account's `serviceRoute` is empty and
`route` carries the bastion to its database. A target needing both would have
resources reachable by neither its service nor this host, and no connector here
can carry that (§6.3.1).

A hop names one resource, in the target that holds it:

```
[bastion-1]       go through bastion-1
[bastion-1, j-2]  go through bastion-1, then through j-2
```

A route is a list of *resources*, not of hosts or addresses, because each hop
needs its own credential and each credential is filed under a resource (§5.1). A
hop is therefore the same `ResourceRef` a caller already knows how to name, plus
which target holds it.

**A route is configuration, and it belongs to the target it was written on.** Each
is read once when a channel or an operation opens, and does not change while that
one lives.

Two hosts that reach the same network differently get two targets. A route is one
target's answer to "how do I get inside it", written when the person configured
that target — not a per-call choice, and not something the model supplies.

**Reaching the service comes before reaching a resource inside it.** A private
cluster's pod is reached as *bastion → API server → port-forward*, and that order
is the only one that works — the API is what performs the port-forward.

### 2.3 The two questions are answered by different tools

| Tool | Reads what exists | Uses a route |
|---|---|---|
| `targets_list` | ✓ lists the catalog | — |
| `targets_run` | ✓ names a target and an operation | **`serviceRoute`**, when it is not empty |
| `targets_connect` | ✓ names a resource | **`route`**; a cluster also walks `serviceRoute` first |
| `targets_exec` | — | ✓ runs on it |
| `targets_close` | — | ✓ tears it down |
| `targets_route` | — | **writes one** |

**`targets_run` and `targets_exec` differ in `runsOn`, not in whether they need a
stream.** `list_rds` signs an HTTPS request; `sql` speaks MySQL. Both are bytes
over a socket, and the only question is *which socket* — so an operation on the
target itself is a `run`, and one on an open channel is an `exec` (§7). A
**public** API needs no route, which is why most `run` calls walk nothing; a
private one needs the same hops any other need would.

### 2.4 Where an address comes from

**A hop is an edge, not a machine.** It has two ends, and each answers a different
question: **which host do I enter** (its address, its credential), and **where do
I tell that host to carry the bytes** (the next hop's resource, or the resource
being reached).

```
this host  ══enter══>  bastion-1  ══enter══>  j-2  ══>  rds-prod
           edge 0               edge 1         last edge
```

**Every edge names what it enters (`ref`). Only an edge with a hop behind it names
where to send the bytes (`next`).**

```
hop edge      ref = bastion-1   next = rds-prod    the hop forwards to rds-prod
hop edge      ref = j-2         next = rds-prod    the hop forwards to rds-prod
no-hop edge   ref = rds-prod    next = absent      nothing forwards; the stream
                                                   *is* rds-prod's own socket
no-hop edge   ref = mysql-0     next = absent      a port-forward to mysql-0's port
```

**The hop edges of a route are the last-hop ones too**: the final hop forwards to
the resource being opened (or, in a `serviceRoute`, to the target's own service),
so it has a `next` like any other. What has none is the single edge of a **route of
zero**, where the resource is not forwarded to but opened.

**This is not a convenience — it is what the transports actually do.**
`ssh2`'s `forwardOut(host, port)` takes a destination; `net.connect(host, port)`
does not; `portForward(namespace, pod, ports, …)` takes a pod and a port and has
no argument for "and then where". A signature that made `next` mandatory would
force the last two to invent a meaning for it, and they would each invent a
different one — which is exactly the bug this distinction removes (§9.6).

So the destination is a `ResourceRef` and never a bare address — a pod's
destination is a pod and a port, and only the transport that opens that edge knows
how to read it.

Two sources for the address the *enter* end dials, decided by the resource's kind:

| Resource | Its address comes from | Because |
|---|---|---|
| `rds-prod`, `bastion-prod` in a cloud account | **the enumeration that found it** — `list_rds` and `list_ecs` report the private and public address | the cloud knows both, and they do not change while the instance exists |
| the pod `mysql-0` | **nowhere** | a port-forward reaches it by name through the cluster API; there is no address to dial, only a port |

**A bastion's address is enumerated too, and that matters for a bastion an agent
deployed.** `terraform_apply` creates an ECS; `list_ecs` reports it with both
addresses; the roster holds it like any other resource. Nothing about it is typed
by a person.

**What a person decides is not an address — it is that this resource is a way
in.** Putting `bastion-prod` in `hw-prod`'s route is that decision, and it is the
only step that is a judgement rather than a fact (§9.3). The same ECS outside a
route is a machine; inside one it is a bastion.

**An ECS carries no `protocol` when it is enumerated**, because the account's
system knows it is a machine and not what speaks on it — SSH, RDP, or nothing.
The protocol is supplied on the *hop* when the resource is made one, and that is
also the decision that it is a way in. `RouteHop.protocol` is that field, and it
is absent for a hop whose resource's roster entry already says (a bastion an
enumeration labelled `ssh`).

**A cloud reports two addresses for one instance, and a route uses different ones
at different points.** The first hop is dialled from outside, so it wants the
public address; every hop after it is dialled from inside a network that already
knows the private one. So a hop may carry its own `endpoint`, and it overrides
whatever the roster cached:

```ts
hop 0   { target: 'hw-prod', resource: { kind: 'ecs', id: 'bastion-1',
                                          endpoint: { host: '34.x.x.x', port: 22 } } }
         // entered from here, so: public
hop 1   { target: 'hw-prod', resource: { kind: 'ecs', id: 'j-2',
                                          endpoint: { host: '10.0.2.9', port: 22 } } }
         // entered from bastion-1, which is inside the VPC, so: private
```

**So `endpoint` is a property of a *route hop*, not of a resource.** It sits on
`ResourceRef`, which is what a caller hands to `connect`, and again on `RouteHop`
so the person writing the route says which of the two addresses this edge uses.
A `ResourceRecord` may cache the one an enumeration learned, but the cache is a
default the hop overrides, not the fact: a pod's address changes and nothing
durable may depend on it.

That is why a resource can be connected today through a bastion and tomorrow
directly with no change to the roster: the roster says what exists, and the route
says how — and only the route ever carried an address.

`Endpoint`'s `host` is optional because a resource reached by name has a port and
no address. Its definition is in §6.3 with the rest of the reachability types.

---

## 3. One call, end to end

The design is easier to read as one worked example than as a list of contracts.

**The person has configured `hw-prod`** with an AK/SK pair and `k8s-prod` with a
kubeconfig. Neither knows about its resources yet — that is normal.

**The model looks at the catalog.**

```
aishell__targets_list()
→ [ { label: 'hw-prod',  kind: 'huaweicloud', served: true, writable: false,
      credential: 'verified', ops: [list_rds, list_ecs, …, terraform_apply],
      resources: [], protocols: ['mysql', 'redis'],
      serviceRoute: [],
      route: [ { resource: { kind: 'ecs', id: 'bastion-1',
                              endpoint: { host: '34.x.x.x', port: 22 } },
                 protocol: 'ssh' } ] },
    { label: 'k8s-prod', kind: 'kubernetes', served: true, writable: false,
      credential: 'verified', ops: [list_pods, get, logs, apply],
      resources: [], protocols: ['mysql', 'redis'],
      serviceRoute: [], route: [] } ]
```

`resources` is empty because nothing has been reached through either target yet.
`ops` is the catalog, so the model knows `hw-prod` answers `list_rds`.
`serviceRoute` is empty on both: `hw-prod`'s API is public, and `k8s-prod` sits
inside the network AI Shell is on. Its being present at all is what lets a
private cluster be configured later without any new concept (§2.2).

**The model asks what exists.**

```
aishell__targets_run('hw-prod', 'list_rds', { region: 'cn-north-4' })
→ [ { kind: 'rds', id: 'rds-prod', protocol: 'mysql',
      endpoint: { host: '10.0.3.7', port: 3306 } } ]
```

The answer is in `ResourceRef`'s shape, so the model has what a reference needs.
The protocol is there because the connector's system said so — a model reading
`3306` and guessing MySQL would be right most of the time and silently wrong on
the database somebody moved to `13306`.

`list_rds` walked `hw-prod`'s **`serviceRoute`**, which is empty, so the connector
signed an HTTPS request and sent it from this host. It did **not** walk `route`: the
bastion is how the database is reached, and reaching the account's API through it
would be a hop that buys nothing (§2.2).

**The model connects.**

```
aishell__targets_connect('hw-prod', { kind: 'rds', id: 'rds-prod' })
→ ok: false, code 'NO_CREDENTIAL'
  message: `rds-prod` needs a password. Ask the person to add one from that
           resource's settings, then retry.
```

The target's AK/SK is not the database's password. One reaches the account; the
other was set when the database was bought, and the cloud never gives it back.

`rds-prod` reached the roster one call earlier: `list_rds` returned it, and step 4
of `run` filed it (§6.4). That is why `connect` could name it at all — an entry
the roster does not hold answers `UNKNOWN_RESOURCE` (§8), so enumeration is the
step that makes connecting possible.

**The person fills it.** The configuration page shows `rds-prod  mysql  — no
password`, and `Update` opens the form the protocol connector declared.

**The model retries.**

```
aishell__targets_connect('hw-prod', { kind: 'rds', id: 'rds-prod' })
→ { handle: 'h-1', ops: [query, tables], protocols: [] }
```

Under it: the framework read `rds-prod`'s roster entry — `mysql`,
`10.0.3.7:3306` — then walked `hw-prod`'s route. It had one hop, `bastion-1`,
because AI Shell sits outside the VPC. That edge entered the bastion at
`34.x.x.x:22` and told it to carry the bytes to `10.0.3.7:3306` — an SSH
`direct-tcpip` channel — and the resource's own password then opened a MySQL
handshake on the stream that came back.

The AK/SK took no part in the channel. It signs the HTTPS request in the step
before, and a signed request cannot carry a TCP connection (§2.2).

`handle` here and everywhere a tool answers is an **id**. The `Handle` object,
which holds the channel and the connector's operations, stays in the framework
(§6.2); a caller that had it could reach the stream.

**The model works.**

```
aishell__targets_exec('h-1', 'sql', { sql: 'select count(*) from orders' })
→ [ { count: 18422 } ]

aishell__targets_close('h-1')
→ { closed: true, stopped: [] }
```

Nothing handed the caller a socket, an address, or a password.

**And if the work is long:**

```
aishell__targets_run('hw-prod', 'terraform_apply', { … })
→ { kind: 'background', jobId: 'aishell-target-9f2c…' }
```

The model collects it with the host's own `job_output`; the Session panel shows
it in the host's own Background jobs section. Neither is this framework's UI, and
neither needed to be.

---

## 4. Authority

Three rules decide every authority question here, and each fixes the subject of
a permission to **the thing being changed** rather than to the tool that
changed it.

**1. A permission is held over an act, not over a caller.** Nothing in this
framework carries "this agent may do X". A decision is asked of a named pair and
answers about that pair alone: operating one account says nothing about
operating another, and nothing about anything that is not an operation on an
account.

**2. Authority over a system and authority over the tool are different
subjects, and neither implies the other.** Reaching a cloud resource or a
Kubernetes cluster is a decision about a real, often irreversible system.
Registering an environment, storing a credential and writing a route are
decisions about AI Shell itself: they touch no cloud object, and undoing them
costs nothing outside this tool. One permission cannot answer both — a
conversation allowed to change one account is not thereby licensed to reshape
the registry, and a conversation allowed to reshape the registry gains no reach
into any account.

**3. Where authority is absent, the answer is a refusal — never a self-granted
question.** An authority question that a restricted party can raise and then
answer for itself is not a check. So the subject decides the form:

| The act changes | Decided by | A refusal |
|---|---|---|
| a cloud resource, a cluster | the pair `(session, target)` | `READ_ONLY`, naming the surface the person uses |
| AI Shell — its registry, its stored credentials, where it sends bytes | the person, once per call | the change does not happen |

**`writable` answers the first row and nothing else.** It governs the operations
that reach a real system; it governs none of the acts on the second row.

| Act | What it changes | What decides it |
|---|---|---|
| `targets_run`, `targets_exec` — a write | a cloud resource, a cluster | `writable(session, target)` |
| `targets_connect`, and every read | nothing | nothing |
| `targets_add`, `targets_remove` | AI Shell's registry and stored credentials | the person, once per call |
| `targets_route` | where AI Shell sends bytes | the person, once per call |

**Applying `writable` to the second row would be asking a target's permission
about the registry** — which is why the two rows are decided separately rather
than by one check with a wider subject.

Authority is scoped to **(session, target)**, and a session's answer is derived
from three values rather than stored as one:

```
writable(session, target) =
    revoked(session, target) ? false
  : posture || granted(session, target)
```

- **posture** is what AI Shell declares: `read_only` by default,
  `read_write` for an AI Shell that operates only sandboxes. It is configuration
  (`startupPosture` on this plugin), version-controlled with the profile, and it
  is a *starting point* — never a ceiling and never a floor a session cannot move.
- **granted** is what a session added on top of a read-only posture.
- **revoked** is what it took away from a read-write one.

The two exception sets are kept apart rather than as one "mode" per pair, and
that is the whole point: an AI Shell that starts read-write and a person who
pinches one production target back to read-only needs "all writable except
this one" — one set per session cannot say that, because its complement is
"nothing writable", which is a different posture.

**Every pair starts at the posture, and nothing asks about it when a target is
created.** The person adding one is thinking "connect my account", not "what may
this be allowed to do"; a question at that moment would be answered by guessing.
The switch that matters is on the Session panel's row.

**Setting a target to the posture's own value removes the exception**, so the
sets hold only what differs from the default. A session that grants a target and
then revokes it is back where it started, with nothing left to keep in step.

- Two sessions may disagree about one target, and both are right.
- One session may treat `xx-dev` as writable and `xx-pro` as read-only.
- Changing one pair leaves every other pair alone.

**The maps live in memory.** A restart returns every pair to the posture, which
is the safe direction to fail. A disposed session's entries go with it.

**Opening a handle grants no authority.** Authority is decided per operation:

```
t0   connect(target: k8s-prod, resource: pod/api)   → handle h-1, ops [query, exec]
t1   the person sets this session × k8s-prod to read-only
t2   exec(h-1, "query")   allowed   — the operation changes nothing
t3   exec(h-1, "exec")    refused   — and this session may not
t4   the person sets it back to read-write
t5   exec(h-1, "exec")    allowed   — the same handle, no reconnection
```

Three consequences, all deliberate:

- A read-only session can still open a handle. Investigating is what read-only is
  for.
- Operations are a property of the resource. A pod offers `exec` whether or not
  this session may run it.
- A permission change does not close handles. The handle is a road already built;
  the permission is a decision about driving on it.

### 4.1 A refused write has no dialog

The person is the only party that can widen a pair, and the widening happens
where they can see the result: the environment panel's switch, which names the
target and the direction before it writes. **Nothing the model does can widen a
pair.**

A model told only "read-only" would retry, so `READ_ONLY` names the surface:

```
`hw-prod` is read-only in this session, so `delete_ecs` did not run. Ask the
person to allow writing to it from AI Shell's environment panel — the
conversation's switch, or the target's row — then call again.
```

That refusal is the whole mechanism. A card the model could raise would hand the
conversation a way to grant itself the authority it asked for, and the answer
"allow this one write" would be indistinguishable from "allow every write until
somebody notices".

### 4.2 Configuration is confirmed, not gated

Adding a target, removing one and writing a route change AI Shell. They are
decided by the person, once per call, through the host's own question surface:
the card states the change and what goes with it, and the answer authorises that
one call.

- **Every call asks**, including the second of two calls that do the same thing.
  There is no "allow for this session", because the point of the answer is that a
  person read the particular change.
- **The answer grants nothing.** It authorises the call; it does not touch
  `granted` or `revoked`, and the next operation still reads the pair.
- **The card carries the consequence, not a verb.** Removing a target names the
  resource credentials that go with it. Writing a route names the hops and every
  address a hop overrides — a hop's `endpoint` decides where a stored credential
  is sent on the next connect, and a card that hid it would describe a different
  change than the one being approved.
- **An invalid change is refused before the card.** Checks run first, so a person
  is never asked to approve something that is about to be rejected.
- **No surface means no change.** A headless AI Shell refuses and names the
  person's configuration page, which is a surface the person reaches even when
  the model cannot.
- **A delegated agent cannot ask.** A card belongs to a conversation somebody is
  watching; a child agent reports the change it needs and the parent asks.

---

## 5. Credentials

### 5.1 Two scopes, because they are two facts

| | A target's credential | A resource's credential |
|---|---|---|
| What it opens | the account or cluster | one database, one host |
| Who set it | the person, here | whoever created the resource, elsewhere |
| Example | AK/SK, a kubeconfig | an RDS password, an instance key |
| Read back from the cloud? | no need — it was typed here | **never** — the cloud does not return it |

A target reaches many resources and those resources do not share a credential.
So a resource credential is filed under its own key:

```
target/<label>                        the account's access credential
resource/<target>/<id>                one resource's own credential
resource/<target>/<namespace>/<id>    the same, when the id needs a scope (§6.4)
```

The store's keys are flat strings and it cannot be enumerated, so the scope is
spelled into the key and the two never collide. The framework computes the key
from a `CredentialScope`; a caller composing a string is where keys start to
drift.

**The namespace segment is present exactly when the record carries one**, so a
kind without a scope keeps the shorter key. A credential written for `prod/mysql-0`
is never found by a lookup for `mysql-0` and vice versa — which is what makes the
two pods separable at all.

### 5.2 One shape, four states

**A credential is a flat record of fields.** Which fields authenticate is decided
by `describe`, not by a discriminator stored alongside it. A kubeconfig user
section carries a token, a client certificate, or an exec provider, and the
standard client resolves them in a fixed order; there is no field recording
"which method was chosen".

The rule that makes this safe is not "never derive" — it is **"derive in one
place"**. `describe` is that place.

A target's credential has one of four states, derived on every read:

```ts
type CredentialState =
  | 'absent'      // none stored; a call fails with NO_CREDENTIAL
  | 'unverified'  // stored, and nothing conclusive is known
  | 'verified'    // stored, and the last probe reached the system
  | 'rejected'    // stored, and the last probe was refused by it
```

**`absent` and `rejected` are not merged.** The first needs a credential that was
never supplied; the second needs a different one. A person told "no credential"
for a target they just typed a key into would look for the wrong problem.

**`unverified` is not "the credential is bad".** Nothing was decided: no probe
ran, the connector cannot probe, or the last probe came back `unknown`.

### 5.3 What a probe found

```ts
type ProbeResult =
  | { outcome: 'verified'; checkedAt: number }
  | { outcome: 'rejected'; reason: string; checkedAt: number }
  | { outcome: 'unknown';  reason: string; checkedAt: number }
```

**The third answer is the one a boolean loses.** "The system refused it" and
"nothing came back" are different facts: the first says replace the credential,
the second says wait. Folded into `reachable: false`, a network fault sends
somebody to a console to replace a key that was never the problem.

`unknown` claims nothing about *why*. A network that is down, a 500, a TLS
failure, a probe the caller was not allowed to make — each is `unknown`, and each
leaves the credential itself untested.

The map to `CredentialState` is the identity: `verified` → `verified`,
`rejected` → `rejected`, `unknown` → `unverified`.

`probe` is **optional** on a connector. One with no cheap way to test a
credential omits it, and its targets report `unverified` with no probe on record
— which is different from "we asked and got no answer".

### 5.4 Read on every operation

A handle keeps a target's name, not a credential. Each operation re-reads the
credential from the store. That is what makes authority take effect immediately:
a credential borrowed at connect time would let an operation run under a
permission the person has since revoked.

The cost is one store read per operation. The store is synchronous per call with
no cache, so the cost is visible rather than hidden.

**This rule covers `run` and `connect`, and it also reaches `exec` — a deliberate
choice with a stated cost.** A channel's socket was authenticated when it opened,
so a MySQL session does not need the password again for each statement; reading it
anyway buys nothing on that socket. What the read buys is uniformity: **one rule
for every operation**, and a credential that a person deletes or replaces cannot
be bypassed by an already-open channel. The price is that deleting a resource's
credential refuses `exec` on a channel that would still have worked.

**The one exception is `ConnectorChannel.credential`**, and it is the
alternative this document previously rejected — adopted after the reasoning
below was measured against real connectors.

A channel declares whether its operations read the credential at all: `'none'`
for a session on an authenticated socket (a MySQL session, a Redis connection),
`'read'` for a connector that signs each request (a Kubernetes `exec` that opens
a new WebSocket per call). The framework reads it once, when the channel is
created, and `exec` then knows whether to read the store and whether a missing
credential is a refusal.

**Why the earlier argument lost.** The rule "read on every operation" was
justified by uniformity, on the premise that no live session needed to outlive
its credential. Two facts defeat it:

- **The credential is not on the socket.** A MySQL session authenticated during
  the handshake; re-reading a password for each statement proves nothing about a
  socket that is already open, so the read bought a uniform code path and no
  security.
- **It refused work that was already authenticated.** Deleting a resource's
  credential refused `exec` on a channel that would still have worked, and a
  person who rotated a password mid-session lost the session they were
  investigating in.

The cost the earlier text named — "a second behaviour every connector has to get
right" — is one field on a value a connector already returns, and a connector
that omits it does not compile. That is cheaper than a rule that fails a live
session. **The uniformity claim was right; the accuracy it traded away was worth
more.**

What the rule still guarantees: **a credential a person deletes or replaces
takes effect on the next operation that reads it**, which is every operation of
a `'read'` channel. For a `'none'` channel the socket is the authority, and the
framework closes it on the lifetime rules §16.1 states.

**Renewal happens under a per-target lock, and the read is inside it.**

```ts
refresh?(auth: Auth): Promise<Auth | undefined>
```

The connector decides whether anything is needed — the framework never asks "is
it expired", because expiry is a property of the credential and the credential's
shape belongs to the connector. A long-lived key answers `undefined` at once; a
token whose time has run out fetches and returns the new one.

The lock covers store-read, refresh and store-write together. A version that
locked only the renew-and-write would still hand the second caller the credential
the first had already replaced: it read before the lock, renews a value that is
gone, and the provider rotates out the token the first caller now needs. Measured
with two concurrent callers and a connector that renews only a stale credential:

```
refreshCount: 1     both callers end up with the same live token
```

The lock is per target, not per session — the credential is one record — and it
is not held across the operation itself, so a slow `terraform apply` does not
block another session's read.

**The lock is a promise chain per label, kept in a map the framework releases with
its fiber.** Each waiter appends to the chain for its target and awaits everything
before it; the entry is dropped when the chain drains, so the map does not grow
with every target ever seen. A general-purpose mutex library would do the same
thing with a dependency, and the chain is five lines — the part that matters is
that the map is cleaned up, which a library would not do for a label this
framework chose.

A failed renewal releases the chain like any other: the next waiter must still be
able to try, or one connector error would deadlock every later operation on that
target.

### 5.5 A refusal is a type

An operation that finds the credential refused throws `ToolRefusal` with code
`CREDENTIAL_REJECTED` (§8.2). The framework records `credential: 'rejected'` and
announces it before the tool result reaches the model.

**Every other throw leaves the state alone.** A timeout, a 5xx, a missing
permission — each is a failure, and none says anything about whether the
credential is good. Recording `rejected` for those sends a person to replace a
key that works.

That classification is a type, not a heuristic over messages: the host keeps
`{ name, code }` on a tool failure only for a `HarnessError`, so the error type is
what carries "why" across the boundary at all.

---

## 6. Reachability

### 6.1 Two roles

Reaching a resource that has no public address takes two separate steps, and each
is a different question:

1. **Getting bytes to it.** A bastion forwarding a TCP port; a Kubernetes
   port-forward; an SSH `direct-tcpip` channel. The answer is always "a stream
   appears at the far end", never "here is the server's address".
2. **Speaking to it.** A MySQL handshake over that stream, a Redis `PING`, a
   PostgreSQL startup. This depends on what is listening, which is nothing the
   transport knew.

A connector declares which it does by what it implements:

| Role | Implements | Reads `stream` | Example |
|---|---|---|---|
| **transport** | `connect(auth, ref, next?, upstream?)` | as `upstream` | `aishell-dsh-direct`, `aishell-dsh-ssh`, `aishell-dsh-kubernetes` |
| **protocol** | `connectStream(auth, stream, ref)` | yes | `aishell-dsh-mysql`, `aishell-dsh-redis` |
| **both** | both | it may | a kind that reaches the host *and* speaks to it |

**A transport is one operation: open a stream, given an optional destination.**
The forwarding kind has the destination — SOCKS5's `CONNECT` (RFC 1928), HTTP
`CONNECT` (RFC 9110 §9.3.6), SSH's `direct-tcpip` (RFC 4254 §7.2) — and chaining
them is standard too: the stream one hop produces is the input the next hop opens
inside. `ssh2` calls this "connection hopping" and implements it as
`conn2.connect({ sock: streamFromConn1 })`; the Kubernetes client's
`portForward(namespace, pod, ports, output, err, input)` takes the same three
pieces from the other side.

**The opening kind has none**, and it is why `next` is optional: `net.connect`
dials a socket and hands it back; `portForward` opens a stream to a pod's port.
Neither has an "and then where". Both are still transports — they produce the
stream a route or a protocol needs — they just never forward (§2.4).

**So `upstream` is what makes a chain possible**, and a transport that cannot
accept one caps every route at a single hop. `aishell-dsh-direct` dials from this
host and refuses an upstream (§6.1.1); `aishell-dsh-ssh` and
`aishell-dsh-kubernetes` open inside one.

```ts
interface RunContext {
  readonly session: string
  readonly workingDirectory?: string   // absolute, from the host's service
  readonly job?: JobWriter             // background operations only
  readonly signal?: AbortSignal        // background operations only
}
```

**`context` is what a call needs from its surroundings, and it is a parameter
because it changes per call.** Three values: the session, the session's
directory, and the job's writer and abort signal.

`workingDirectory` is there because an operation's argument may be a **relative
path** — `terraform_apply`'s `dir`. Node would anchor it at `process.cwd()`, the
directory the host was launched from, which has nothing to do with the session a
person is working in; every filesystem tool in the host anchors at the session,
so a relative path here must mean the same thing. The framework resolves it,
because only the framework holds the agent `workingDirectory.ensure(agent)`
takes. **A connector never resolves a path itself** — it receives an absolute one,
or receives none and refuses rather than guessing.

`signal` is the job's abort. A background operation's `cancel` hook cannot await
anything (the registry calls it from a control path that cannot wait), so the
hook's only route to the work is aborting this signal, which the work watches.
Without it a cancelled `terraform apply` would keep building a network nobody is
waiting for.

**A target's own operations use the same idea, with `run`'s fourth argument.**
When a target's `serviceRoute` is not empty, the framework walks it and hands the
last stream to the connector's `run`:

```ts
run?(auth: Auth, op: string, args: unknown, context: RunContext, upstream?: Duplex): Promise<unknown> | BackgroundHooks
```

`aishell-dsh-kubernetes` uses it as the API server's socket: `list_pods` speaks
HTTPS on it, and `apply` does too. `aishell-dsh-huaweicloud` never receives one,
because no cloud account's API is behind a bastion in any AI Shell worth
configuring — and if somebody wrote such a `serviceRoute`, the connector would
have to ignore it, which is why the framework refuses to walk one for a connector
that cannot take it (§8, `run` step 2).

**Both halves of that were measured, not assumed.** `ssh2` accepts a stream as
`connect({ sock })` — its README documents the pattern under "Connection
hopping" — and `forwardOut()` hands back a channel; a MySQL client given that
channel as its `stream` completed a handshake over it, which is the whole claim
of a protocol connector in one line. The Kubernetes client's `portForward` takes
`input`/`output` writables and a `Readable`, the same three pieces from the
server's side of the same idea.

**Neither role learns about the other.** The Kubernetes connector opens a
port-forward and returns the stream; it never calls the MySQL connector and does
not know MySQL exists. The MySQL connector is handed a `Duplex` and never learns
which transport produced it. `connectors` is the only thing that names both, and
it names them by `protocol` — a transport declares the protocol it can carry, and
a protocol connector declares the one it speaks (`Connector.protocol`, §9).

**`kind` is not part of that lookup, and it is not what a hop is matched on
either.** `kind` means one thing in this design: the type of target a person
configures (`huaweicloud`, `kubernetes`). What a transport is chosen by is the
*role* it implements — `connect` — and what a protocol connector is chosen by is
the protocol name. A resource's own `kind` (`rds`, `ecs`, `pod`) is a different
word list again, and the only place it appears in a lookup is as a last resort
(§8, step 4).

**The two are given different credentials.** Each hop's transport gets the
credential of the resource it is entering — the bastion's key, the cluster's
kubeconfig, or the target's credential when the resource has none of its own. The
protocol gets the credential of the resource being spoken to. A channel remembers
**which record** it was opened with — the resource's or the target's — and every
`exec` on it re-reads **that same record** rather than picking one afresh. So the
identity of the record is fixed at open; its value is read again each time it is
needed (§5.4), which is what lets a renewed token reach the channel's next
operation.

**A protocol connector declares `enrollment`, `parse` and `describe`, and no
`probe`.** It has no connectivity of its own — whether the far side answers
depends on the transport. It also declares no `targetOps` and no `connect`, and is
never chosen as a target's `kind`; it is registered so `ResourceRef.protocol` can
find it.

### 6.1.1 `aishell-dsh-direct` — the fallback transport

**A resource in a network AI Shell can already reach still needs a
transport, and when nothing else serves its hop this is it.** Its whole job is
one thing: dial an address and hand back the stream.

```ts
const direct: Connector<{}> = {
  protocol: 'tcp',                          // the protocol a raw socket speaks
  label: { en: 'Direct connection' },
  enrollment: [{ method: 'none' }],         // no credential of its own
  parse: value => ({ ok: true, auth: {} }),
  describe: () => ({ method: 'none', label: { en: 'Network position' }, identity: { id: 'direct' } }),
  // A route of zero reaches here: no hop, so nothing to forward to.
  async connect(_auth, ref, _next, upstream) {
    const endpoint = ref.endpoint
    if (endpoint === undefined || endpoint.host === undefined) {
      throw new ToolRefusal('NO_ENDPOINT', `nothing to dial for ${ref.id}`)
    }
    // A hop that carries a stream forward needs a transport that can open
    // inside one; this connector only ever dials from here.
    if (upstream !== undefined) {
      throw new ToolRefusal('NO_ENDPOINT', 'this hop needs a transport that accepts an upstream, not a direct dial')
    }
    const stream = await dial(endpoint.host, endpoint.port).catch(error => {
      // A refused or timed-out dial is the one thing this design can tell the
      // caller to fix: the address is right, the network path is not.
      throw new ToolRefusal('NO_TRANSPORT', `cannot reach ${endpoint.host}:${endpoint.port} from here: ${error.message}`)
    })
    return { ops: [], stream, run: () => Promise.reject(…), close: () => { stream.destroy() } }
  },
}
```

**Why it is a connector rather than something the framework does itself.** The
rule everywhere else in this design is that a connector owns what a connection is
and the framework owns when it closes (§6.2). A framework that dialled on its own
would be the one exception, and the exception would have to handle TLS, IPv6,
timeouts, and every other choice a transport makes — inside the code that is
supposed to know nothing about any system.

**It declares `{ method: 'none' }` as its only enrollment because reaching an
address is not a credential.** The address is on the hop (`ResourceRef.endpoint`, §2.4); what lets
you use it is being on the network, which no connector can verify and no store
can hold.

**It is what the framework falls back to, and only that.** §8 step 4 resolves an
edge's transport by looking for the connector that serves the kind of the target
holding the hop, then for one whose `protocol` matches the hop's protocol and that
offers `connect`; `direct` is chosen when neither exists. That is the case for a plain database in
a cloud account, whose target's kind has no transport connector — and it is also
the case for an SSH hop whose own connector is not installed, which is why
`direct` refuses an upstream rather than pretending to be one: a route that
wanted SSH and got a raw socket has been wired wrongly, and `NO_ENDPOINT` says so
at the hop instead of failing at the far end.

**That refusal is the design, not an omission.** A `direct` asked to continue a
stream has been chosen for a hop that something else should have served, and
saying so is better than silently doing something else.

**A cloud connector's `targetOps` do not use it, and that is a fact about cloud
connectors rather than about `targetOps`.** They sign an HTTPS request to a
public endpoint and never receive an `upstream`, because no cloud account's API
is behind a bastion. A cluster's `targetOps` are the other case: its API server
may be private, and `run` walks `serviceRoute` before calling it (§6.1).

### 6.2 A channel is a capability object

`connect` does not return a stream, an address, or anything else the framework
could look into. It returns an object that holds the channel it opened and can
speak on it:

```ts
interface ConnectorChannel<Auth> {
  readonly ops: readonly OpSpec[]
  readonly stream?: Duplex
  run(auth: Auth, op: string, args: unknown, job?: JobWriter): Promise<unknown>
  close(): Promise<void>
}
```

This is the shape the host itself uses for a resource a caller must not inspect:
an `AgentHandle` carries the agent and its own `dispose()`, and the provider
reaches the teardown internally. The same division applies — the framework owns
*when* a channel closes, the connector owns *what closing it means*. That is what
lets a Kubernetes connector close the WebSocket underneath a port-forward, and an
SSH connector close one forwarded channel without tearing down the connection it
shares with others.

**The framework reads exactly one member of it, and reads it once.** `stream` is
taken when the channel is created and handed to the next hop of a route or to the
protocol connector (`connectStream`, §6.1) — never stored on a handle, never
returned by a tool, never reachable from anything a caller receives. Everything
else about the object stays closed to the framework, which is the point of the
`AgentHandle` comparison: what is exposed is what the framework must do, and
nothing more.

**That is also why `stream` is optional.** A Kubernetes `exec` session, a
`bash`-like foreground tool, a channel whose connector has nothing to hand on —
they return a channel with operations and no stream, and a route cannot pass
through them. A transport that has operations of its own *and* a stream (a
cluster that both port-forwards and lists pods) declares both.

**The framework opens an edge and the framework closes it.** A connector's
`close()` releases *that channel* and nothing else: it never closes an `upstream`
it was handed, because it did not open it. So every channel `connect` returns is
kept by the framework in the order it was opened, and released in **reverse**
when whatever opened it settles — the open completed, the open failed halfway, an
operation finished, the handle expired, or the session was disposed.

**Reverse order is not a convention, it is the only order that works.** The
stream of edge *n* is the transport the edge *n+1* is running inside; closing *n*
first would tear the socket out from under a channel still live on top of it. And
where a connector pools — §6.2's SSH connection shared between several forwarded
channels — closing out of order would take down a connection something else is
still using.

**This one rule is what makes four separate situations well-defined**, and each
was previously silent:

| Situation | What the rule produces |
|---|---|
| a route that fails halfway | the edges already opened are closed in reverse, then the error propagates |
| `run` walking a `serviceRoute` | those channels are closed when the operation settles, success or failure |
| a connector handed an `upstream` | the framework closes it; the connector's `close()` closes only what it opened |
| a handle closing | every channel that handle's open acquired goes with it, in reverse |

**The framework keeps that stack itself, beside its map of live handles**, and it
does not reach a caller. §6.2's rule about what a handle exposes is unchanged: the
channels opened on the way to a resource are the framework's own bookkeeping, not
something `exec` can reach.

### 6.3 A reference names a resource; a route says how to reach it

```ts
interface ResourceRef {
  readonly kind: string        // 'rds' | 'ecs' | 'pod' | 'host'
  /** The name its own system uses — the same value `ResourceRecord` stores as
   *  `id`, and the same value an enumeration returns. One word for one value:
   *  a reference and a record name the same thing. */
  readonly id: string
  /**
   * The scope the name lives in, when the name alone is not unique.
   *
   * **A pod name is unique inside one namespace and nowhere else**, so
   * `mysql-0` in `prod` and `mysql-0` in `default` are two resources with one
   * name (§6.4). Kubernetes models that field itself; nothing here invents it.
   *
   * Absent for every resource whose name is unique in its target — a database, a
   * host — because a scope they do not have would be a second way to say the
   * same thing.
   */
  readonly namespace?: string
  /**
   * Where the edge that enters this resource dials, and where it sends the
   * bytes.
   *
   * Present for a resource whose address the caller knows and the transport
   * does not: a bastion's public host, a cloud database's private address.
   * A pod reached through a port-forward carries a `port` and no `host` —
   * the cluster API resolves the name, and there is no address in the picture.
   *
   * It is on the *reference*, not on the roster, because it belongs to a route
   * hop (§2.4). The same database is dialled at one address from one route and
   * reached by name from another.
   */
  readonly endpoint?: Endpoint
}

/** Where an edge sends its bytes. `host` is absent when the resource's own
 *  system resolves the name (§2.4). */
interface Endpoint {
  readonly host?: string
  readonly port: number
}
```

**The reference is what the caller names; the roster is what the target knows
about it — and both call the resource by the same word.** `ResourceRef.id` and
`ResourceRecord.id` hold one value, so an enumeration's output goes into a
reference without a rename, and a roster lookup needs no mapping between two
spellings. Earlier drafts used `name` on one side and `id` on the other, which
made the same string appear under two words and let an implementation treat them
as two facts.

`openChannel` takes a `ResourceRef`, reads that resource's roster entry for its
`protocol`, and — when the caller did not supply one — for its cached endpoint:

```
openChannel('hw-prod', { kind: 'rds', id: 'rds-prod' })
  → roster entry:  { kind: 'rds', id: 'rds-prod', protocol: 'mysql',
                     endpoint: { host: '10.0.3.7', port: 3306 } }
  → the route (§6.3.1) is walked, or is empty
  → the last edge carries the bytes to that endpoint; protocol 'mysql' wraps
    the stream
```

**`protocol` is never an argument.** A model passing `protocol: 'mysql'` would be
repeating something it read from the same roster a moment earlier, and the day it
repeated it wrong the call would fail at the far end with a protocol error rather
than at home with "that resource is not whatever you said it was". A resource has
one protocol; the roster says which.

**A resource the roster does not have cannot be connected**, and that is what
makes every other step well-defined. A resource enters the roster by being
enumerated (§6.4) or by being added by a person (§12.2).

### 6.3.1 A route is a list of edges

```ts
openChannel(target: string, resource: ResourceRef): Promise<Connection>
```

A route is read from the target's configuration — an ordered list of hops,
possibly empty — and it is not a parameter the model supplies, nor a parameter of
`openChannel`. Two hosts that reach the same network differently are two targets,
each with its own route (§2.2).

**`serviceRoute` enters the target's network; `route` moves inside it.** For a
private cluster the chain is *bastion → API server*, and then the cluster's own
connector port-forwards from there — one hop, and the port-forward is the edge
with no hop (§2.4). For a cloud account it is the reverse: the API is public, so
`serviceRoute` is empty and `route` is what a database needs.

**At most one of the two is non-empty, and `setRoute` refuses the alternative.**
They are answers to two different questions — where is the service, where are the
resources — and a target that needed both would be saying its resources are behind
something other than its service, which no connector in this design can carry
(`service-route`, §9.3). Refusing it when it is written beats concatenating two
chains whose seam nothing defines.

**Each hop gets its own credential, filed under the resource it enters.** A hop may
belong to another target (`RouteHop.target`, §9.2), which is how one bastion
serves several accounts: the machine was deployed inside one of them, and the
others reach it by naming that one.

So the framework walks the list, opening one stream at a time. **Each edge is
opened by the transport that serves the target holding that hop; the framework
only carries the stream from one to the next.**

```
serviceRoute  hw-prod / ecs/bastion-1   ssh, upstream = undefined
                                        enter 34.x.x.x:22, send bytes to the
                                        API server at 10.0.1.5:6443
                                        → returns a stream
route         (empty — this cluster needs none; pods come through the API)
last edge     (no hop)                  the kubernetes connector, upstream =
                                        serviceRoute's last stream
                                        → opens a port-forward to mysql-0:3306
                                          inside it, returns that stream
then                                    the mysql connector, connectStream(...)
                                        on the port-forward's stream
                                        → returns { query, tables }
```

```
route         hw-prod / ecs/bastion-1   ssh, upstream = undefined
                                        enter 34.x.x.x:22, send bytes to j-2 at
                                        10.0.2.9:22, returns a stream
route         hw-shared / ecs/j-2       ssh, upstream = hop 0's stream
                                        opens SSH inside that stream, sends bytes
                                        to rds-prod at 10.0.3.7:3306, returns another
last edge     (no hop)                  protocol "mysql", upstream = j-2's stream
                                        → speaks MySQL on it
```

**The last hop forwards to the resource being opened, and that renders a route of
zero as one edge with no `next`.** Nothing in the route dials, so the resource's
own roster entry supplies the protocol and the endpoint, and a transport is
resolved for the resource itself (§8, step 4) — and that edge opens the resource
rather than forwarding into it (§2.4).

**The destination of the last hop is the target's own service when
`serviceRoute` is non-empty**, and the resource otherwise. That is the one place
this design tells a transport "enter this host and take me to *its API*", and it
is what a private cluster needs: the API server's address is in the kubeconfig
the cluster's own credential already holds, so nothing is stored twice (§9.2).

**One edge is `(auth, ref, next?, upstream?) → stream`, and that is the whole
contract** (§6.1). `ref` is the resource being entered — its credential and the
address to dial it at; `next` is where the bytes go, absent when nothing forwards.
Nothing else about a transport is specified, because nothing else is needed:
whatever it does internally — SSH's `direct-tcpip`, a Kubernetes port-forward, a
plain dial — it starts from `upstream` when given one and from this host when not.

```ts
connect?(auth: Auth, ref: ResourceRef, next?: ResourceRef, upstream?: Duplex): Promise<ConnectorChannel<Auth>>
connectFor?: readonly string[]
```

**`connectFor` is what keeps a target's kind from becoming a claim about
topology.** Without it, the lookup by the holder's kind would hand a cloud
connector every hop inside the account — the SSH edge to a machine, the MySQL
edge to a database — and fail on all of them, because signing a request cannot
open a socket.

**The kinds a connector declares are global, and each name says whose it is.** A
resource kind is unique across every connector — the rule Terraform and Kubernetes
both follow, where a type carries its provider or group — so a hop resolves by the
resource's own name and never consults which target listed it. A cloud files the
pods inside its clusters as `huaweicloud-cce-pod`; a Kubernetes target files its
own as `pod`. Neither name can be produced by two connectors, which is what makes
the lookup a name match rather than a search through context.

**A `connect` that cannot reach its destination throws `ToolRefusal`, not a bare
`Error`**, so the failure carries `NO_TRANSPORT` and a remedy (§8.2). A
`ECONNREFUSED` left alone tells a model what the operating system said and not what
this design can do about it.

**`next` is absent on a route of zero, and that is a fact about the transports,
not a hole in the contract.** A hop edge forwards — `ref` is the machine it opens
into, `next` is what it tells that machine to reach. An edge with no hop needs no
forwarding: `direct` opens a socket to `ref`'s own address, and a Kubernetes
`connect` opens a port-forward to `ref`'s own pod and port (§2.4, §9.6). Passing a
`next` to either would have been a destination they have no use for.

**`next` is a `ResourceRef` and not an `Endpoint` because a destination is not
always an address.** An SSH hop forwards to `next.endpoint.host:next.endpoint.port`
and refuses without one. For a hop that needs a name instead — a Kubernetes
cluster used as a relay in another target's route, which the port-forward protocol
cannot do anyway (§9.6) — `next.id` is there and `next.endpoint.host` is not.
Handing a transport an `Endpoint` would have discarded the name, and handing it a
bare `{host, port}` would have thrown away a route's ability to say "this pod, on
this port".

**A `serviceRoute`'s last hop resolves `next` through the framework, not through
the transport.** `next` is `{ kind: <target.kind>, name: <target.label> }` with
no `endpoint`, and the framework fills it in before calling `connect`: it asks the
*entered target's* connector — through `describe`'s sibling, `serviceAddress`
(§9) — where that service listens. So `aishell-dsh-ssh` never has to know what a
Kubernetes API server is: it receives `{ host: '10.0.1.5', port: 6443 }` like any
other destination.

```ts
/** Where this target's own service listens. Absent on a connector whose service
 *  is at a fixed public endpoint it dials itself, or that has no service. */
serviceAddress?(auth: Auth): Promise<Endpoint>
```

Only a connector that declares `serviceAddress` can be the end of a
`serviceRoute`, and `setRoute` checks that when the route is written
(`service-route`, §9.3). A cloud connector omits it — its API is a public URL it
signs against, not a dialled socket — which is exactly why a `serviceRoute` on a
cloud account is refused.

**A `serviceAddress` that cannot answer throws `ToolRefusal('NO_ENDPOINT')`, not a
bare error.** It runs before any edge is opened (§8, `run` step 3), so there is no
live pipe to unwind — and what it names is precisely what the code says: the
service exists and AI Shell has no address for it. A kubeconfig whose
`cluster.server` is missing or unparsable is that case, and so is an exec
credential plugin that has not produced its kubeconfig yet. The refusal's message
points at the target's credential, because the address only ever comes from there
(§6.3.1).

**It is `NO_ENDPOINT` and not `NO_TRANSPORT`** because the two answer different
questions: `NO_TRANSPORT` says no installed connector can open this edge, which is
false here — the edge would be openable if the address were known. Folding them
together would send a model to check installed connectors for a target whose
credential is simply incomplete.

**The framework reads `channel.stream` exactly once, and only to pass it down.**
That is the one place the outside of a capability object (which §6.2 otherwise
keeps closed) is looked at, and it is why the field exists.

**A route of zero needs a transport resolved for the resource itself**, because
nothing in the route opens an edge into it: the connector serving the kind of the
target that holds it must offer `connect`, or `direct` dials its endpoint from
this host (§8, step 4).

**A route that fails is recorded whole.** `connect.changed` on a failed open
carries the hop that failed, because "could not reach `rds-prod`" and "could not
reach the bastion" are different problems with different people to ask.

### 6.4 A model cannot invent a name, so the target enumerates

The tools are fixed, and none lists resources — one whose arguments change by
kind would cost more than it saves. (`targets_route` writes a route, §9.4; it
lists nothing.) So enumeration is an operation:

```
hw-prod  → targets_run('hw-prod', 'list_rds', { region })
         → [{ kind: 'rds', id: 'rds-prod', protocol: 'mysql',
              endpoint: { host: '10.0.3.7', port: 3306 } }]
```

**Whether an operation is a listing is not a flag the framework understands.** A
connector declares operations and each decides what it returns; the model reads
the catalog, calls one, and gets entries whose `kind` and `id` it can put into a
`ResourceRef`.

**An operation that returns resources returns `ResourceRecord` entries**, and the
framework files them into the target's roster as they come back (§8, step 4 of
`run`). That is where the protocol and the endpoint come from — the same call
that told the model a name told the framework how to reach it, and neither has to
be repeated later.

**Filing is a merge, not a replace, and it merges on `(kind, namespace, id)`.** An
entry arriving with the same three wins every field it carries and **keeps a field
it omits**: an enumeration reports the address (and, from some services, the
protocol), while a route files the protocol a person gave a hop. Neither writer has
the other's fields, so a replace would let each erase the other's work — an
enumeration afterwards drops the protocol a route filed, and the credential form it
makes reachable closes.

**`namespace` is in the key because a pod name alone is not unique.** `mysql-0` in
`prod` and `mysql-0` in `default` are two different pods, and a key of `(kind, id)`
would let the second listing overwrite the first. Every other kind leaves the
field absent, so their keys are unchanged.

**The same triple is the credential's key** (`resource/<target>/<namespace>/<id>`,
§5.1): two pods that a roster cannot tell apart cannot have separate passwords
either.

**A route hop files its protocol the same way**, and it is the only other writer
(§9.3, `setRoute`). An ECS is enumerated with no protocol (§2.4) and gets one when
somebody names it as a way in — which is also when its credential form becomes
reachable, because the form finds its fields by that protocol (§12.2). Two
writers, one merge rule, and neither can erase the other's protocol or address.

---

## 7. Operations

```ts
interface OpSpec {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
  readonly isReadOnlyCall?: (args: unknown) => boolean
  readonly args: JsonSchemaNode
  readonly output: JsonSchemaNode
  readonly runsOn: 'target' | 'channel'
  readonly background?: boolean
  readonly concurrent?: boolean
  readonly render?: (args: unknown, value: JsonValue) => ContentBlock[]
  readonly presentationMeta?: (args: unknown, value: JsonValue) => JsonValue
}
```

**`readOnly` belongs to the declaration, not the call.** A model passing
`(handle, op, args)` never says whether it is doing something that changes state;
the connector said so when it listed the operation, and the gate reads that. A
connector cannot be tricked into a write by a model asserting its operation is
safe.

**`isReadOnlyCall` is for the one operation a boolean cannot describe.** A
generic signed request has no single answer: `GET /v1/servers` reads and
`DELETE /v1/servers/x` does not. Such an operation declares `readOnly: false`
— it *can* write — and answers per call through this member, which the gate
consults with the call's arguments before it asks `writable`.

It is **asked of the connector, never checked by the framework**, which is the
same standing §17.1 gives `readOnly` itself: the connector stays the only
authority on what it speaks. It must be pure and synchronous, reading `args` and
nothing else — a call that probed the network to earn its own permission would
be a gate with a hole. A throw, a non-boolean, or the member's absence counts as
a write, so the gate's default is never "allow".

**It is not model-visible.** The `ops` catalogue a model reads is byte-identical
whether or not it exists, because the serialization in §9.2 drops functions; the
decision stays the framework's. This mirrors the host's own
`isConcurrencySafe(args)`, which is likewise never sent to the model.

**`runsOn` and `background` are orthogonal.** One says *where*, the other says
*when the answer arrives*.

**`concurrent` is not implied by `readOnly`.** A read that walks a cursor, holds a
transaction open, or uses one connection is stateful even though it changes
nothing, and two of them interleaved on one stream corrupt each other. Measured:

```
same handle, query+query   may run in parallel   (concurrent: true)
same handle, exec+exec     must serialise        (concurrent: false)
same handle, scan+scan     must serialise        (readOnly, but stateful)
diff handle, exec+exec     may run in parallel   (different streams)
unknown operation          must serialise        (fail closed)
```

**What "must serialise" means is the host's scheduling, not a lock this framework
takes.** The host runs a batch of tool calls as parallel pools separated by
exclusive barriers (`runGroup` in `dsh-tools`): a call whose classifier answers
anything but `true` runs alone, after the pool before it drains. So the serial
case above is the host running one `targets_exec` at a time **within one batch**.

**That is narrower than a lock, and the difference matters.** Two sessions are
two batches; the host does not know about either. A handle shared across
sessions — impossible, since a handle belongs to the session that opened it — and
two sessions on one target, which is ordinary, would both run at once. Two
`concurrent: false` operations on **different** handles are therefore genuinely
parallel, and that is correct: they share no stream.

**The one place a lock is needed is the credential**, and §5.4 has it, because
that resource is shared across sessions by design.

### 7.1 Schemas are the host's enforced subset

`OpSpec.args` and `output` are `JsonSchemaNode` — the host's type, not
`Record<string, unknown>`. The host validates every tool's arguments and every
tool's output against `assertSupportedJsonSchema`, which **rejects** what it does
not enforce. Measured:

```
pattern   REJECTED   minimum  REJECTED   format   REJECTED   minItems   REJECTED
```

What survives is the structural core: `type`, `oneOf`, `properties`, `required`,
`additionalProperties`, `items`, `enum`, `const`, and the annotations. A connector
bounds `log_lines` with `{ type: 'integer', enum: [50, 100, 500] }`.

**Note the two schema dialects.** `defineTool`'s `output.schema` takes the
author-facing DSL, where requiredness is `required: true` on the property;
`assertSupportedJsonSchema` takes the raw form, where it is `required: [...]` on
the object. A connector writing one in the other's spelling throws at
registration.

### 7.2 The two vocabularies are not interchangeable

| Schema | For | Vocabulary |
|---|---|---|
| `Enrollment.form.schema` | the credential form a person fills | schemastery, serialized with `toJSON()` |
| `OpSpec.args`, `OpSpec.output` | the operation a model calls | **`JsonSchemaNode`, the host's subset** |

Credential forms are schemastery because that is what the settings surface reads:
`SettingsSchemaService.rehydrate` rebuilds a node from `toJSON()`. Operation
schemas are JSON Schema because that is what reaches the model: the host's
`ToolSchema.parameters` *is* a JSON Schema object, sent unchanged as the
provider's `input_schema`. A translation layer would be a place a constraint is
dropped without anybody noticing.

### 7.3 What crosses the boundary is a value

A connector's `run` and `Channel.run` return a value of the operation's `output`
schema. `ToolDefinition.execute` has exactly that contract — "return only its
canonical lossless-JSON value" — and the host validates it and then renders it
through `output.render(args, value)`.

`render` is optional. Its absence has a defined meaning: the JSON of the value,
correct for every operation and enough for most. An operation worth reading well —
a pod list, a plan diff, a log — supplies one, and that is the only place
presentation knowledge lives.

**The service answers the canonical value too.** `runTarget` and `runOnChannel`
return `unknown` — the value — not `ToolResult`, which is the host's type, produced
by the host. A caller that wanted a rendered result would have to re-parse the
model's content to get the data back.

### 7.4 Large results are the host's problem, and it already solves it

A statement against a large table can produce a result far larger than a context
window. **This framework does not implement truncation, paging, or a token
budget** — the host does, in `dsh-spill-policy`, for every tool in the process.

```
config:
  - name: '@deepseek-ai/dsh-spill-local'
  - name: '@deepseek-ai/dsh-spill-policy'
    config: { maxInlineTokens: 12500 }
```

Mounting that policy replaces an oversized text/image result with a retained
head and tail plus a path to the complete result:

```
<retained head/tail preview>

(Omitted N bytes. Full formatted result stored at: /…/session-…/…-targets_exec.txt.
 Use read with offset/limit, or grep this path to search within it.)
```

**A connector writes a normal value and does nothing about size.** It does not
truncate, does not count tokens, and does not know the budget — the policy runs
after the tool result is built, sees every tool alike, and a connector that
truncated first would be competing with it. The one thing a connector must not do
is *stream* its result: the policy works on a settled value, so an operation whose
answer is genuinely unbounded belongs in `background: true` (§10), where the host's
job ring has its own retention.

**AI Shell without the policy has no cap**, and that is a configuration
choice rather than a gap in this design: the same absence affects `bash`, `read`
and every other tool in the process.

---

## 8. The gate

One authority decision, one connection step, and two runners.

**The session is not a parameter of any of them.** It is the context the call runs
in (§9.3). A threaded parameter would be a gate with a hole: any layer that forgot
to pass it would read a different session and permit a call the real one refuses,
and the failure would be invisible — the call succeeds, on the wrong authority.

```
authorize(offered, session, target, op):
  1. op is one of `offered`                     else  UNKNOWN_OPERATION
  2. op.readOnly, or writable(session, target)  else  READ_ONLY
```

**`readOnly` answers exactly one question: does this operation leave every
managed system as it found it.** A cloud object, a Kubernetes object, a row in a
database — anything whose state another party can observe. Where the operation
puts its own working files is not part of the question: `terraform_plan` writes
`.terraform/` and the plan output on this machine, and changes no resource, so
it is a read.

The line matters in both directions. A read runs in a read-only session, because
investigating is what a read-only session is for — and a plan the model ran
before asking anybody for write access is how a person decides whether to grant
it. A change needs the grant, because a destroyed resource usually does not come
back.

| Tool | `offered` | Because |
|---|---|---|
| `run` | the target kind's `targetOps` | the target performs it directly |
| `exec` | the **handle's** `ops` | the channel performs it, and a protocol-wrapped channel offers the protocol's list |

A version that looked the operation up by target would answer the `exec` case
wrongly for every protocol-wrapped channel: `sql` is offered by the channel and
nothing else, so a target-keyed lookup would always say "unknown operation".

**`targets_route` does not reach this gate**, and that is the same line drawn
again: a route changes no resource, so `writable` — a permission over operating
a managed system — has nothing to say about it. It is confirmed by the person
instead (§4.2), which is a different mechanism with a different subject.

```
openChannel(target, resource):
  1. the target exists                            else  UNKNOWN_TARGET
  2. the roster holds the resource                 else  UNKNOWN_RESOURCE
  3. every hop's resource is in its target's roster  else  UNKNOWN_RESOURCE
  4. every edge resolves to a transport            else  NO_TRANSPORT
  5. the credential of every hop is stored, and of the resource itself
     when it authenticates                          else  NO_CREDENTIAL
  6. the roster's protocol, when set:
       a connector serves it                       else  NO_PROTOCOL
  7. walk the routes, one stream per edge:
       its `serviceRoute` when the target has one, then its `route`;
       a target with neither opens the resource directly
  8. record connect.changed
```

**Step 7 walks `serviceRoute` first, then `route`, and stops at whichever the
target has.** They are alternatives, not a stack (§2.2): a target's resources are
reachable either through this host and `route`, or through its service and
`serviceRoute` — never through both. So exactly one of them is non-empty, and the
edge that follows carries the result to the resource.

**The last edge opens the resource, it does not forward into it.** A route of zero
has one edge with no `next`; a route with hops ends with the hops' destination
being the resource. Either way the outcome is a stream to what was asked for
(§2.4).

**Step 3 checks each hop against the roster of the target the hop names** — the
hop's own `target`, or the opening target when it names none. That is what lets a
route through one account's bastion serve another account: the bastion is in
`hw-shared`'s roster, so a hop naming `hw-shared` is checked there.

**Step 4 asks which connector opens this edge, in this order:**

```
1. a connector that named this resource's kind in `connectFor`, wherever the
   hop is written                       (a cloud account → `huaweicloud-cce` and `huaweicloud-cce-pod`)
2. the connector serving the kind of the target that holds the hop, when it
   declared no `connectFor` at all       (kubernetes → a port-forward on `pod`)
3. a connector whose `protocol` is the hop's protocol, when it offers connect
                                           (ssh → aishell-dsh-ssh)
4. aishell-dsh-direct, when the hop's resource has a host to dial
```

**`connectFor` is what stops the holder's kind from becoming a claim about
topology.** Without it, a lookup by that kind would hand a cloud connector every
hop inside the account — the SSH edge to a machine, the MySQL edge to a database
— and fail on all of them, because signing a request cannot open a socket.

**A declared kind is global, and its name says whose it is.** A resource kind is
unique across every connector, which is what lets a hop resolve without asking
which target listed it: the cloud files the pods inside its clusters as
`huaweicloud-cce-pod`, a Kubernetes target files its own as `pod`, and each name
means one thing wherever it appears. This is the rule Terraform and Kubernetes
both follow — a type carries its group rather than borrowing a meaning from
context.

**`when it offers connect` is on the protocol clause too, and it is not redundant.**
`aishell-dsh-mysql` declares `protocol: 'mysql'` and implements only
`connectStream`; a clause that matched on the protocol alone would hand it an edge
to open, and it would fail in a way that looks like a broken route rather than a
wrong lookup. The field says what the connector speaks; `connect` says whether it
can carry an edge. Both are required, and they answer different questions.

**The declaring clause is what makes a pod reachable, and the protocol clause is
what makes an ECS usable as a hop.** A pod has no address and no transport of its
own; the cluster that holds it does, so the connector serving `kubernetes` opens
the port-forward. An ECS is enumerated with no protocol and its kind (`ecs`) is
claimed by no connector, so the person writing the route names what speaks on it
(`RouteHop.protocol: 'ssh'`) and the lookup finds `aishell-dsh-ssh` by that name.
None of the clauses is about the *target being connected to* — the lookup runs
per hop against the target that holds *that hop*.

**A cluster reached by its own declaration ends the route there, and cannot be a hop in
the middle of one.** Its `connect` opens a port-forward to `ref`'s pod and port,
and a port-forward has nowhere to forward on — so it has no `next` and cannot
carry a stream to a further resource (§2.4, §9.6). A route that listed a cluster
middle would be asking for a hop the Kubernetes API cannot perform.

**Every clause is a fall-through, never a refusal — and that is the whole reason
they are ordered this way.** An AK/SK pair signs HTTPS requests; it cannot open a
TCP connection, so a cloud connector that opens its clusters is still not the
answer for the bastion in the same account's route, and the lookup keeps walking.
A design that answered `NO_TRANSPORT` at the first miss would refuse every cloud
target before the bastion in its route was ever considered.

**The third clause is what makes a direct database work.** A cloud connector is
never a transport (§9.6), so a route of zero to a database in a cloud account has
no connector serving its kind with `connect` and no protocol to look up; `direct`
dials the endpoint its enumeration cached, from this host (§6.1.1).

**Steps 1–6 are checks; step 7 is the only step that acquires anything.** A
`openChannel` that validated the protocol *after* opening the pipe could fail with
a live pipe on its hands, and then somebody has to decide who closes it. Arranging
it this way means that state never arises — and every edge step 7 *does* open is
released by §6.2's rule if a later edge fails, so a failed open leaves nothing
behind either.

**`openChannel` does not consult `writable`.** A handle is a road already built,
and a read-only session uses one to investigate. What the handle may *do* is
decided by `authorize`.

```
run(target, op, args):
  in call context: session
  1. authorize(connectorOf(target.kind).targetOps, session, target, op)
     // a target always has a kind: only a connector with one can be configured
  2. if the kind requires a credential, read it    else  NO_CREDENTIAL
  3. target.serviceRoute empty ?
       no  → the connector must declare `serviceAddress`       else  NO_TRANSPORT
             and its `run` must take an `upstream`             else  NO_TRANSPORT
             resolve the last hop's `next` from `serviceAddress(auth)`:
               it answers            → walk it, hand the last stream to `run`
               it cannot             → NO_ENDPOINT (no pipe was opened yet)
       yes → call `run` with no upstream
  4. op.background ? start a job (§10) : run inline
  5. an operation that returned resources: file them into the target's roster (§6.4)
  6. close the channels step 3 opened, in reverse (§6.2)
  7. record op.finished — ran, or failed with the operation's own error

exec(handle, op, args):
  in call context: session
  1. a live handle has that id                     else  HANDLE_NOT_FOUND
     and it belongs to this session                else  HANDLE_FOREIGN
  2. authorize(handle.ops, session, handle.target, op)
  3. read the channel's credential again           else  NO_CREDENTIAL
       handle.credential when set — the resource's; the target's otherwise
  4. op.background ? start a job (§10) : run inline
  5. record op.finished — ran, or failed with the operation's own error
```

**Step 3 is what a private cluster depends on.** `run` is an operation on the
target's own service, and that service may live where only a bastion can reach it
(§2.2). Walking `serviceRoute` before the call is the same machinery `openChannel`
uses, with the last stream going to `run`'s `upstream` argument instead of to a
protocol connector. The destination that stream is aimed at comes from
`serviceAddress(auth)` — the connector's own answer, read from the credential it
was given — because the framework cannot know where a cluster's API server is and
must not learn it from a second stored copy (§6.3.1).

**Step 3's refusal is for the connector that cannot take a stream.** A
`serviceRoute` written on a target whose connector declares `run` without the
`upstream` parameter is a configuration the connector cannot honour, and
`NO_TRANSPORT` says so at the call rather than letting the connector silently dial
a private address it cannot reach. `setRoute` refuses the same combination when it
is written (§9.3, `service-route`), so this arm is a guard rather than the usual
way a person finds out.

**An empty `serviceRoute` skips step 3 entirely**, which is why `list_rds` on a
cloud account still signs a request from this host and walks nothing.

**Step 6 closes what step 3 opened, and it runs on the way out too.** `run` is one
operation, not a handle: nothing is kept alive for the next call, so a
`serviceRoute`'s channels live exactly as long as the call that walked them. The
close is in reverse (§6.2), and a failed step 4 still reaches it — a
`terraform_apply` that threw must not leave an SSH connection open behind it. A
background operation is the one case where the work outlives the call, so its
channels are held by the job and released when the job settles (§10).

**`actor` is read when `op.finished` is written, from
`ctx.get('oidc')?.identity()?.subject`.** Both the service and the login are
optional (§15), so the read is a chain of `?.` and an absent one produces no
`actor` rather than a failure. Reading it at the record rather than carrying it
from the start of the call is what §9.5 asks for: the record should say whose
name was attached when the work ended.

**The record is written on the way out, including the way out that throws.**
Without that, `result: 'failed'` (§11.1) would have no producer at all: every
failing operation would leave no record, and the failures are exactly the ones
somebody asks about later. So the record is written in a `finally`, with `failed`
and the error's message when `run` or the operation threw.

**A refusal that happens before the operation starts does not reach it,
deliberately.** A handle that is not this session's, an operation this session may
not run, a target with no credential, a `serviceRoute` whose connector cannot take
a stream — none of those are the operation failing. They are refused before it
starts, and the refusal is what `op.finished`'s `refused` arm is for; §8.1 says
which of them are recorded and which are not.

**A missing credential is a refusal at the point of use, not a state that blocks
creation.** A target with no credential is a perfectly good target: listed,
editable, carrying its operations. What it cannot do is run anything.

**A credential is read only when the enrollment asks for one.** A connector whose
only enrollment is `{ method: 'none' }` says the system is reached by network
position alone, and that connector has nothing to read and nothing to miss.
`aishell-dsh-direct` is that case; so is any target kind whose system accepts
unauthenticated requests.

### 8.1 Refusals name who can fix it

Every refusal is fixed by the person, and a model told only "read-only" would
retry. Each carries two things, and they answer different readers:

| `code` | `message` |
|---|---|
| `READ_ONLY` | ``k8s-prod` is read-only in this session, so `exec` did not run. Ask the person to allow writing to it from AI Shell's environment panel — the conversation's switch, or the target's row — then call again.`` |
| `NO_CREDENTIAL` | ``hw-prod` has no credential. Call `aishell__target_credential` so the person can add one, then retry.`` |
| `NO_CREDENTIAL` (a resource) | ``hw-prod` reaches `rds-prod` but has no password for it. Call `aishell__resource_credential` for `rds-prod` so the person can add one, then retry.`` |
| `NO_CREDENTIAL` (a hop) | ``hw-prod` cannot enter `bastion-1`: no SSH key is stored for it. Call `aishell__resource_credential` for `bastion-1` so the person can add one, then retry.`` |
| `CREDENTIAL_REJECTED` | ``hw-prod`'s credential was rejected. Ask the person to replace it from the target's settings.`` |
| `FORBIDDEN` | ``Huawei Cloud answered 403, so the request was not allowed: … Check the account's IAM policies, the project the request is scoped to, and — for an object store — the domain form of the URL.`` |
| `CONNECTOR_NOT_INSTALLED` | ``ali-stg` uses the `aliyun` connector, which is not installed. Ask the person to install it.`` |
| `UNKNOWN_TARGET` | ``There is no target named `hw-prod`. List them with `targets_list` — it may have been removed.`` |
| `LABEL_TAKEN` | ``Another target already uses `hw-prod`. Pick a different name, or edit that one instead of creating a second.`` |
| `UNKNOWN_RESOURCE` | ``hw-prod` does not know `rds-prod`. List what it can reach first — `list_rds` — or ask the person to add it.`` |
| `UNKNOWN_OPERATION` | ``hw-prod` does not offer `rotate_key`. Its operations are on the target's row in `targets_list`.`` |
| `HANDLE_NOT_FOUND` | ``h-1` is not a live handle. It may have been closed — handles end after 15 minutes idle — or its session ended. Open another with `targets_connect`.`` |
| `NO_ENDPOINT` | ``hw-prod` reaches `rds-prod` but has no address to dial. List it again — `list_rds` — so its address is learned.`` |
| `NO_ENDPOINT` (no `upstream` support) | ``this hop needs a transport that can open inside a stream, and `direct` can only dial from here. Install the connector for its protocol — `ssh` for a host.`` |
| `NO_ENDPOINT` (no service address) | ``k8s-dr`'s kubeconfig does not say where its API server is, so its `serviceRoute` has nowhere to point. Ask the person to check that credential.`` |
| `NO_TRANSPORT` | ``hw-prod` cannot reach `10.0.3.7:3306` from here, and it has no route. If that resource sits in a private network, give the target one with `targets_route`.`` |
| `NO_TRANSPORT` (a hop) | ``bastion-1` cannot be entered: no installed connector opens a connection to it, and it has no address to dial. Check that hop in the target's route.`` |
| `NO_PROTOCOL` | ``k8s-prod` reaches `mysql-0`, whose roster entry says `mysql`, but the `mysql` connector is not installed. Ask the person to install it.`` |
| `PROTOCOL_MISMATCH` | ``bastion-1` did not answer as an SSH server. The route says `ssh` for this hop; if this machine speaks something else, correct that hop's protocol.`` |
| `ROUTE_RESOURCE` | ``hw-prod` has no `bastion-9` in its roster. Run `list_ecs` first so the enumeration files it, then set the route again.`` |
| `ROUTE_PROTOCOL` | ``bastion-1` has no protocol anywhere: neither on the hop nor in its roster entry. Say what speaks on it — `ssh` for a host — when you write the route.`` |
| `ROUTE_PROTOCOL` (before the route) | ``ecs-d4aa` has no protocol yet, so nothing says what its credential would authenticate. Write it into a route — `targets_route`, with `protocol: 'ssh'` for a host — and the hop files it, then ask again.`` |
| `NO_ENROLLMENT` (a credential-free protocol) | ``tcp` is reached without a credential, so there is nothing to collect for `bastion-1`.`` |
| `ROUTE_HOP` | ``the route names `hw-stg`, which is not a target you can use. Check the label.`` |
| `ROUTE_CYCLE` | ``the route comes back to `hw-prod`, the target it was written for. A way in has to lead somewhere else.`` |
| `SERVICE_ROUTE` | ``hw-prod` cannot have a service route: its connector's `run` dials the API itself, and it declares no service address. Ask the person whether this target's API is really private.`` |
| `HANDLE_FOREIGN` | ``h-1` belongs to another conversation. Open your own with `targets_connect`.`` |

**A refusal is recorded when it is a fact about the target or the operation, and
not when it is a fact about the caller's request.** `READ_ONLY`,
`NO_CREDENTIAL` and `CREDENTIAL_REJECTED` are recorded — somebody will ask why
that data was never pulled. `HANDLE_FOREIGN`, `HANDLE_NOT_FOUND` and
`UNKNOWN_OPERATION` are not: they say the caller named something that is not
there, and a trail full of those is noise about one bug rather than facts about a
system.

`UNKNOWN_TARGET` and `UNKNOWN_RESOURCE` sit between the two, and are recorded
only when the subject exists — a target the person removed a second ago is worth
a line; a string the model invented is not distinguishable from a typo, and
recording it would let a confused caller write arbitrary rows into the trail.

**The message is for the model; the code is for code.** The model reads the
sentence and learns the next step from it — not from the system prompt, because a
rule written into a prompt goes stale when a tool or a state is renamed, while a
message produced by the refusal is correct by construction. A retry policy, a
test, or a UI reads the code and never parses the sentence.

### 8.2 Codes are a closed set

```
UNKNOWN_TARGET · LABEL_TAKEN · UNKNOWN_RESOURCE · CONNECTOR_NOT_INSTALLED
NO_TRANSPORT · NO_PROTOCOL
NO_CREDENTIAL · CREDENTIAL_REJECTED · FORBIDDEN · NO_ENDPOINT · PROTOCOL_MISMATCH
READ_ONLY · UNKNOWN_OPERATION
HANDLE_FOREIGN · HANDLE_NOT_FOUND
ROUTE_HOP · ROUTE_RESOURCE · ROUTE_PROTOCOL · ROUTE_CYCLE · SERVICE_ROUTE
```

**A refusal is a `HarnessError` subclass, because the host routes on `code`.**
Measured against the host's own pipeline:

```
HarnessError subclass → { isError: true, error: { message, info: { name, code } } }
plain Error           → { isError: true, error: { message } }        ← no code
```

`dsh-tools`' `errorInfo` keeps `{ name, code }` only for an `instanceof
HarnessError`. An `Error` reaches the model as text alone, and a caller wanting to
branch on *why* has to parse the sentence — the one thing the host forbids.

```ts
class ToolRefusal extends HarnessError {
  constructor(code: ToolRefusalCode, message: string) { super(message, code) }
}
```

**One type, one code space.** A connector throwing its own class would be a second
thing to catch: the framework would need both arms everywhere it handles a
refusal.

**`PROTOCOL_MISMATCH` is the one code a transport decides, and it exists because
three failures look alike on the wire.** A hop whose route says `ssh` but whose
machine answers RDP produces a handshake that never completes — and so does a
firewall that drops the packet, and so does a wrong key. The three remedies are
different: fix the route's protocol, fix the network, replace the key.
`NO_TRANSPORT` covers the second; `CREDENTIAL_REJECTED` the third; this one the
first. A transport that can tell a protocol error from a network error (SSH's
`Protocol` negotiation failing, a banner that is not the expected one) throws it;
one that cannot must keep `NO_TRANSPORT`, because a guess would send the person to
the wrong place.

**The five route codes are the service's, spelled the same way.** `setRoute` and
`targets_route` answer through `OperationFailure` (§9.2) whose names are
lower-case-hyphen; the tool surface re-spells them upper-case-underscore so the
model sees one naming convention, not two. They carry no remedy beyond what the
code says — `ROUTE_RESOURCE` means the hop was named before the enumeration that
would have filed it, and the message says to run that enumeration first.

**Leaving them out was the hole this closes.** `targets_route` was documented to
answer `route-resource` and `route-protocol` (§9.4.1) while the closed set
declared neither, so the tool would have had to either refuse with a code outside
the set or discard the one fact the model needed. A `route` call that hangs on a
missing conversion is the same failure the route itself was meant to repair.

**Two handle codes, and the split is between "not yours" and "not live".**

```
HANDLE_FOREIGN      the id belongs to another session
HANDLE_NOT_FOUND    this session has no live handle with that id
```

`HANDLE_NOT_FOUND` covers every way a handle stops being live — its TTL, a
`targets_close`, its session being disposed, its target removed, its connector
unmounted — and a id that never existed. **Those are one code on purpose, the
way the host gives one `session/not-found` for "the named Session does not
exist", produced by every layer that resolves one.** The model does the same
thing in every one of those cases: open another handle. A second code would make
it distinguish states that call for no different action.

`HANDLE_FOREIGN` stays separate because the action *is* different: a handle that
belongs to another conversation is not something this caller may reopen, and
telling it "it may have been closed" would send it to retry a call that will
never succeed.

**The message carries the one thing the code cannot.** `aishell-e2b` settled on
that shape for the same situation — `no such sandbox. It may have expired. Call
aishell__sandbox_list …` — one code, a sentence with the likely cause, and the
next step. A handle's message says it may have been closed, names the idle
window, and says to connect again.

**A transport's network failure is a refusal, not a bare error.** A `dial` that is
refused, refuses the connection or times out throws `ToolRefusal('NO_TRANSPORT')`,
with a message that names the address it could not reach and the remedy — a route
when the target has none, or the failing hop when it has one. Left as a plain
`Error`, the model receives `connect ECONNREFUSED 10.0.3.7:3306` and nothing that
says a route is what is missing; §8.2's argument about codes applies to exactly
this case, and a model that cannot read "configure a route" out of a refusal
cannot repair an AI Shell it just found broken.

**This does not extend to `probe`.** §5.3 keeps a probe's network failure as
`unknown`, because `unknown` is a statement about the credential and a route is a
statement about the network — folding the first into the second would send
somebody to replace a key that works.

**The set is closed**, because a code is a contract with whatever reads it. A code
invented at a call site is a second vocabulary for the same refusals, and the day
somebody renames one, the readers matching the old name silently stop matching.

---

## 9. The connector contract

A provider implements this and nothing else. It is imported as a **type only**,
so a provider has no runtime dependency on `connectors`.

```ts
interface Connector<Auth = unknown> {
  /**
   * The kind of target this connector serves, when it can be one.
   *
   * Absent for a connector that is not a target type: a pure transport
   * (`aishell-dsh-ssh`), the fallback transport (`aishell-dsh-direct`), and
   * every protocol connector (`aishell-dsh-mysql`). A person configures a
   * target only from a connector that has one, which is what
   * `ConnectorSummary.roles` reports.
   */
  readonly kind?: string
  /**
   * The protocol this connector carries or speaks, when it does either.
   *
   * **One field, two uses, because it is one question**: what does this thing
   * say on the wire? `aishell-dsh-mysql` says `mysql` and implements
   * `connectStream`; `aishell-dsh-ssh` says `ssh` and implements `connect`.
   * Which of the two a caller wants is decided by what it is looking for — a
   * protocol connector is asked for when a stream must be wrapped, a transport
   * when an edge must be opened (§8, step 4) — and never by a second field.
   *
   * It is not a convention over `kind` because `kind` has a different meaning
   * already: the type of target a person configures (§6.1).
   */
  readonly protocol?: string
  readonly label: LocalizedText
  readonly enrollment: readonly Enrollment[]

  parse(value: unknown, via: Enrollment['method']): ParseResult<Auth>
  describe(auth: Auth): AuthDescription
  probe?(auth: Auth): Promise<ProbeResult>
  refresh?(auth: Auth): Promise<Auth | undefined>
  /**
   * Where this target's own service listens — the destination a `serviceRoute`'s
   * last hop needs (§6.3.1, §8 run step 3).
   *
   * Present only on a connector whose service is reached at an address that
   * depends on the credential: a Kubernetes API server, whose address the
   * kubeconfig holds. Absent on a connector whose service is a fixed public
   * endpoint it signs against — a cloud API is never dialled — and that absence
   * is what makes a `serviceRoute` on such a target refusable when it is written.
   */
  serviceAddress?(auth: Auth): Promise<Endpoint>

  readonly targetOps?: readonly OpSpec[]
  /**
   * An operation on the target's own service.
   *
   * `upstream` is present when `serviceRoute` is not empty (§6.1, §8 step 3): it
   * is the stream that reaches the service, and the connector speaks its protocol
   * over it. Absent means dial the service yourself — the ordinary case, and the
   * only case a cloud connector ever sees.
   *
   * **A connector that receives an `upstream` must not dial the service's own
   * address.** That address is what the stream already leads to.
   */
  run?(auth: Auth, op: string, args: unknown, context: RunContext, upstream?: Duplex): Promise<unknown> | BackgroundHooks
  /**
   * Reach a resource, from this host or from inside the previous hop's stream.
   *
   * `ref` is what this edge enters; `next` is where the bytes go — the resource
   * behind this hop, whether that is the next hop or the one being reached
   * (§6.3.1). **`next` is absent when this edge has no hop behind it**, which is
   * the route-of-zero case: open a channel to `ref` itself and forward nothing.
   * `upstream` absent means dial from here; present means open a channel inside
   * it. A transport that cannot accept an upstream stream caps every route to one
   * hop.
   */
  connect?(auth: Auth, ref: ResourceRef, next?: ResourceRef, upstream?: Duplex): Promise<ConnectorChannel<Auth>>
  /**
   * The resource kinds `connect` opens, when they are not the kind of the target
   * holding them.
   *
   * A target's kind says how to reach its API, not what listens behind it. The
   * clusters a cloud account owns are reached with a kubeconfig that cloud
   * issues, and the machines in the same account with SSH — so a connector that
   * opens edges for one of those names it.
   *
   * **The name is matched globally.** A resource kind is unique across every
   * connector, so the lookup asks this list and never which target listed the
   * hop. Absent means this connector opens edges for its own kind: a cluster
   * port-forwards to what it lists.
   */
  connectFor?: readonly string[]
  /** Wrap a stream in a protocol. Present on protocol connectors only. */
  connectStream?(auth: Auth, stream: Duplex, ref: ResourceRef): Promise<ConnectorChannel<Auth>>
}
```

**Required:** `label`, `enrollment`, `parse`, `describe`. `kind` is required for a
connector that a person may configure as a target, and absent otherwise.
**Optional, and what each one means by its absence:**

- `kind` absent — this connector is not a target type; nothing offers it in the
  add-target dialog.
- `serviceAddress` absent — this target's service is a fixed public endpoint, so
  it accepts no `serviceRoute`. Present, it must throw `NO_ENDPOINT` rather than a
  bare error when the credential does not carry an address (§6.3.1).
- `probe` absent — this kind cannot be tested out of band.
- `refresh` absent — this credential never needs renewing.
- `targetOps` / `run` absent — the target has no operations of its own.
- `run` without `upstream` — a `serviceRoute` on this target cannot be honoured
  (§8, `run` step 3).
- `connect` absent — this connector opens no edge.
- `connectFor` absent — this connector opens edges only for resources of its own
  kind.
- `connectStream` absent — this connector speaks no protocol.

**`parse` takes the enrollment as a second argument.** The framework supplies it
because it is the only party that knows: it ran that enrollment. A connector
inferring it from the value's shape would answer wrongly the day two enrollments
produce values alike.

**`describe` is the only place that decides which fields authenticate**, and the
only place that composes the list's `identity`. No other method re-derives either.

**A connector must not** read the credential store, register its own tools, know
about another connector, or hand the framework something it could speak through.

### 9.1 Enrollment

```ts
type Enrollment =
  | { method: 'oauth'; issuer: string; clientId: string; scopes: readonly string[]; flow: 'loopback' | 'device' }
  | { method: 'form'; schema: unknown }
  | { method: 'discover'; scan: () => Promise<readonly DiscoveredAuth[]> }
  | { method: 'issued'; issue: (auth: unknown, request: IssueRequest) => Promise<unknown> }
  | { method: 'none' }

/** Which resource a credential is being issued for. */
interface IssueRequest {
  readonly target: string
  readonly resource: ResourceRef
}
```

**`method` and not `kind`.** `kind` means the type of target a person configures
(§9); an enrollment's discriminant is how a value is collected, and spelling it
the same word made two unrelated things share a name. `parse` receives it as
`via`, which is what the parameter was already called.

A connector may declare more than one, and the form offers the choice. A cluster
is configured by importing a kubeconfig already on the machine or by pasting one;
a service accepts a bearer token or basic auth.

**An enrollment is how a value is collected, and it is not stored.** What the
store holds is what `parse` normalized.

**`issued` is a value the system produces, not one a person types.** It exists for
a resource whose credential its own system can mint on request — a CCE cluster's
kubeconfig, answered by the cloud from the account's key pair. So there is no form
and nothing to ask, and the connector is handed the target's own credential plus
the resource the entry names.

**It applies to a resource's credential only.** The issuer is asked *for that
resource*, so a target's own credential — which names no resource — keeps its
form. A connector that declares both is telling the framework which door each
scope uses.

**Both doors end at the same place.** The value is `parse`d with the enrollment's
own `method` as `via`, then filed under the scope; a connector that declares more
than one parses by that discriminant, because an access key pair and a kubeconfig
are checked against the door each came in by. Nothing downstream asks which door
it was.

**`Enrollment.oauth` is declared here and implemented nowhere yet.** The first
connector that needs it implements the flow inside itself; extracting it into a
shared package is a mechanical move to make when a second one needs the same code,
not a prerequisite for either. Nothing in the contract depends on where that
implementation lives, which is why the declaration can be settled before it.

### 9.2 Supporting types

```ts
interface TargetRecord {
  readonly label: string
  readonly kind: string
  readonly description?: string
  /**
   * How to reach this target's own resources, in order. Empty or absent means
   * AI Shell is already inside its network (§2.2).
   *
   * Written through `setRoute`, not through `setTarget`, because a route is
   * checked when it is written and metadata is not (§9.3).
   */
  readonly route?: readonly RouteHop[]
  /**
   * How to reach this target's own service — its API — when that service is not
   * on a network AI Shell can dial (§2.2).
   *
   * Absent or empty for most targets: a cloud account's API is public. Present
   * for a private cluster, whose API server answers only from inside the VPC, so
   * every `run` on it must be opened through the hops here first.
   *
   * **It is a list of hops to a service, not to a resource**, and its last hop's
   * destination is the target itself — resolved from the target's credential, not
   * from the roster (§6.3.1).
   */
  readonly serviceRoute?: readonly RouteHop[]
}

/**
 * One hop of a route: an edge, and what it enters.
 *
 * **`target` is what makes one bastion serve several accounts.** An agent that
 * deploys a bastion through `terraform_apply` creates it inside one account — it
 * is an ECS there, enumerated by `list_ecs`, with its credential filed under
 * that account's roster. Another account reaches the same machine by naming that
 * account in its own route; it does not get a second record of the same host.
 */
interface RouteHop {
  /** The target this hop's resource lives in. Absent means the target the
   *  channel is being opened on — the ordinary case. */
  readonly target?: string
  /** What this edge enters. Its `endpoint` is where to dial, and it overrides
   *  the roster's cached one: the first hop is entered from outside and wants
   *  a public address, the ones after it from inside and want a private one
   *  (§2.4). */
  readonly resource: ResourceRef
  /** What speaks on `resource`, when the roster entry does not say.
   *
   *  A bastion an enumeration reported as an `ecs` has no protocol — the cloud
   *  does not know whether SSH runs on it — so the person writing the route
   *  supplies it, and that is also the decision that this resource is a way in
   *  (§2.4). Absent when the roster entry already carries one. */
  readonly protocol?: string
}

interface ResourceRecord {
  readonly kind: string          // 'rds' | 'ecs' | 'pod' | 'host'
  readonly id: string            // the name its own system uses
  /** The scope that makes `id` unique, when the system has one. Kubernetes
   *  namespaces are the case; §6.4 merges on `(kind, namespace, id)`, so two
   *  pods called `mysql-0` in two namespaces stay two entries. Absent for a
   *  kind whose names are unique in the target. */
  readonly namespace?: string
  /** Absent when nothing declared one: an `ecs` enumeration says what machine
   *  exists and not what speaks on it (§2.4), so a route hop supplies it. */
  readonly protocol?: string
  /** What an enumeration learned about dialling it, when the system reports one
   *  and it does not change. A route hop's `endpoint` overrides it, and a pod's
   *  address is resolved at connect time and is never cached here (§2.4). */
  readonly endpoint?: Endpoint
}

interface TargetSummary extends TargetRecord {
  /** This session's authority over the target (§4). */
  readonly writable: boolean
  /**
   * Whether a mounted connector serves `kind`.
   *
   * `false` makes every other runtime field stale by construction: nothing can
   * probe a kind no connector serves, and nothing can run an operation it does
   * not declare. The page tells "cannot connect" from "connector not installed"
   * on this field, and those have different fixes.
   */
  readonly served: boolean
  readonly credential: CredentialState
  /** Present when the state is `verified`, `rejected`, or `unverified` with a
   * probe on record — absent when no probe has ever run. §5.3. */
  readonly probe?: ProbeResult
  /** Resources this target has reached or been asked to reach. §6.3. */
  readonly resources: readonly ResourceRecord[]
  /** The resources to pass through to reach anything inside it, in order. §2.2.
   * Carried on the identity because a caller has to know whether a channel will
   * need a bastion before it opens one — and in its full form, because a hop
   * may belong to another target and carries its own protocol and endpoint. */
  readonly route: readonly RouteHop[]
  /** How to reach this target's own service. Empty means this host can dial it.
   * Carried because it changes what `run` does, not only what `openChannel`
   * does (§2.2). */
  readonly serviceRoute: readonly RouteHop[]
  /**
   * Protocol kinds an installed connector could wrap a channel with.
   *
   * Names, not operations: `mysql` here means "a connector speaks it", not
   * "this port speaks it". Empty when a channel could not exist at all.
   */
  readonly protocols: readonly string[]
  /**
   * The whole catalog for this kind — not the subset this session may run.
   *
   * Authority is the gate's answer (§8), and a filtered list would make the
   * model believe an operation does not exist. Empty when `served` is false, or
   * when the kind declares no `targetOps`.
   */
  readonly ops: readonly OpSpec[]
}

interface Handle {
  readonly id: HandleId
  readonly target: string
  readonly resource: ResourceRef
  readonly credential?: string    // the resource's record; the target's when absent
  readonly expiresAt: number
  readonly ops: readonly OpSpec[]
  /** The last connector on the chain: the one `exec` runs against, and the one
   *  whose `close()` a handle close calls last. The channels underneath it — a
   *  hop's, or a protocol's on the same stream — are the framework's own, held
   *  in the order they were opened and released in reverse (§6.2, §16.1). */
  readonly channel: ConnectorChannel<unknown>
}

interface Connection {
  readonly handle: Handle
  readonly ops: readonly OpSpec[]
  /** Protocol kinds an installed connector could wrap this channel with. */
  readonly protocols: readonly string[]
}

type CredentialScope =
  | { readonly target: string }
  /** `namespace` in the same place the record has one, for the same reason:
   *  two pods called `mysql-0` are two credentials (§6.4). */
  | { readonly target: string; readonly resource: string; readonly namespace?: string }

type SessionKey = string
type HandleId = string

/** What one connector can serve as. Derived from the methods it implements. */
interface ConnectorSummary {
  /** The package that registered it — the connector's identity, since a pure
   *  transport or protocol connector has no `kind` to be named by. */
  readonly id: string
  /** The target kind it serves, when it can be configured as one. Absent for a
   *  pure transport, a pure protocol connector and the fallback. */
  readonly kind?: string
  readonly protocol?: string
  readonly label: LocalizedText
  readonly enrollment: readonly Enrollment[]
  /**
   * The roles this connector holds, derived rather than declared.
   *
   * `target` — it declares a `kind` and `targetOps`/`run`, so a person may
   * configure one.
   * `transport` — it declares `connect`, so it can open an edge.
   * `protocol` — it declares `connectStream`, so it can speak on a channel.
   *
   * **A connector may hold more than one**, and the pair `target`+`transport` is
   * the ordinary case: a cluster is both a thing to configure and a way to reach
   * a pod. `protocol`-only is the other common shape, and it is why this field
   * exists: the configuration page must not offer "MySQL" in the dialog that
   * adds a target, because a protocol connector has no operations of its own and
   * a target of that kind would never work.
   *
   * Derived from what the connector implements rather than declared beside it,
   * because a connector that declared "protocol" and then implemented `connect`
   * would be two answers to one question.
   */
  readonly roles: readonly ('target' | 'transport' | 'protocol')[]
}

/** One candidate a connector found in the environment, before the person picks it. */
interface DiscoveredAuth {
  /** Shown in the picker, such as a kubeconfig context name. */
  readonly label: string
  /** Handed to `parse` unchanged; the framework does not interpret it. */
  readonly raw: unknown
}

/** The result of validating what an enrollment produced. */
type ParseResult<Auth> =
  | { readonly ok: true; readonly auth: Auth }
  | { readonly ok: false; readonly error: string }

/**
 * How one stored credential authenticates, computed by `describe` and never
 * stored.
 */
interface AuthDescription {
  /** Stable identifier: `ak_sk`, `sts`, `token`, `client-certificate`, … */
  readonly method: string
  /** What a person reads in the list, such as "Access key". */
  readonly label: LocalizedText
  /**
   * The one line the list and the roster show under the name — `AK ****9f2a`.
   *
   * Composed here because only the connector knows which fields identify the
   * credential and which are already secret. **It must never carry a value that
   * would let somebody use the credential**, because it is stored in plaintext
   * in the index (§13).
   */
  readonly identity: CredentialIdentity
}

/**
 * The job a `background: true` operation writes through.
 *
 * The host's `JobHandle`, narrowed to what a connector may do with it. Identity
 * and lifecycle belong to the registry: a connector cannot end the job, cannot
 * read it, and never sees another caller's cursor. It writes, and the model and
 * the Session panel read — different readers, different cursors, one ring.
 */
interface JobWriter {
  append(text: string, options?: { readonly channel?: 'stdout' | 'stderr' | 'log' }): void
  updateProgress(line: string): void
}

/** What one write to the registry produced. */
type OperationOutcome<T> = ConnectionRpcResult<T>

/**
 * The `code` values this service puts on a failure.
 *
 * Stable names rather than a message: the form offers a remedy per code, and
 * matching on `message` would break the day a message is reworded. `message`
 * carries the detail.
 */
type OperationFailure =
  /** No target has that label; it may have been removed in another window. */
  | 'unknown-target'
  /** Another target already has that label. */
  | 'label-taken'
  /** A credential is needed and there is none, or the connector refused the one
   * a route produced. */
  | 'invalid-credential'
  /** An enrollment flow ran and produced no credential: the person cancelled,
   * the provider refused the request, its metadata could not be reached, or
   * the environment could not be read. `message` says which. */
  | 'enrollment-failed'
  /** The store could not be written. */
  | 'write-failed'
  /** A route hop names a target that does not exist. */
  | 'route-hop'
  /** A route hop names a resource that target's roster does not hold. */
  | 'route-resource'
  /** A route hop has no protocol: neither its own nor its roster entry's. */
  | 'route-protocol'
  /** A route passes through the target it was written for. */
  | 'route-cycle'
  /** A `serviceRoute` this target cannot have: its connector declares no
   *  `serviceAddress` or takes no `upstream` in `run`, so the chain cannot be
   *  walked or completed — or the target has a non-empty `route` as well, which
   *  no `connect` can express (§6.3.1). */
  | 'service-route'
```

**`OperationOutcome<T>` is the host's `ConnectionRpcResult<T>`**, so the service,
the RPC handler and the page all spell a result the same way and nothing
translates between them. `OperationFailure` is the closed set of `code` values
this service produces in its `ok: false` arm.

**`CredentialScope`'s resource arm names the resource, not its protocol.** The
protocol is on the roster (§6.3), so the framework reads it from there rather
than trusting a caller to repeat it — the same reason it is not a `connect`
argument. A resource the roster does not hold has no protocol to collect a
credential for, and the call answers `UNKNOWN_RESOURCE`.

**`CredentialState` is derived, never stored.** The store says what it holds; the
last probe says whether that works. A stored enum would need keeping in step with
both, and the stale case — `verified` while the key it names has been revoked —
reads as a working target until a call fails.

**`resources` is in `TargetSummary` and the index**, because the credential store
cannot be enumerated: "which resources does this target have" is unanswerable from
the credentials alone.

**`identity` reaching the model is deliberate.** `AK ****9f2a` is the line the
connector has already ruled safe to show (§5.2), and it travels in the same
message as the label — a model told "there is a credential" but not which one has
to ask a question the list could have answered. What never reaches it is anything
the connector did not put there.

**The account's own name is a second fact, and it comes from a second place.** A
credential may carry it (a kubeconfig names its context, a database user names
itself), or may not: an access key pair names nothing but itself, and the IAM
user behind it is known only by asking IAM. So `describe` composes `id` alone,
and a probe — which already reaches the system to ask whether the credential
works — reports the name its answer carries. **The name rides on the probe's
result rather than in a field of its own**, so the next probe's answer replaces
it whole: a credential that is refused forgets the account it used to name,
without a second fact to keep in step.

**`Handle.ops` is copied onto the handle** so `exec` can authorize without
reaching into the connector's object at call time. This is the one read the
framework already performed to answer `targets_connect`; keeping the answer is not
a second read.

### 9.3 The service

```ts
interface ConnectorsService {
  registerConnector(connector: Connector): () => void
  listConnectors(): ConnectorSummary[]
  listTargets(): TargetSummary[]

  target(label: string): TargetRecord | undefined

  /**
   * **What a write answers with is an echo, not a state.** Every method below
   * whose `ok: true` value is a record — `setTarget`, `setRoute`, `setCredential`
   * — returns what *this call* wrote or observed. None of them promises that the
   * value is still current a moment later: two writers on one fact is ordinary,
   * the writes are last-write-wins, and the event for that fact (`target.changed`,
   * `mode.changed`) is what brings both writers to the same answer (§11.2).
   *
   * **This is why no reader draws a live surface from a reply.** A row that
   * redrew from its own reply would show its write even after another window
   * replaced it, and the two windows would disagree until one was reloaded. A
   * surface redraws from the event, and the event carries no value — it says
   * *something changed*, and the page re-reads `targets_list` (§11.1).
   */

  /**
   * Write a target's record — its label, kind and description.
   *
   * Creates it when the label is new, replaces the record when it is not.
   * Metadata only: the credential travels through `setCredential`, so a caller
   * editing a description cannot erase the authentication by omitting it.
   *
   * **An existing label is replaced, not refused.** Editing a description is a
   * write to a record that already exists, and a caller that could not tell the
   * two apart would have to read first and race every other writer. `create`
   * asks for the other behaviour: with it set, a label another target already
   * holds answers `label-taken` rather than being overwritten, which is what a
   * caller that read the list, found the name free, and is creating onto it as
   * the source of truth wants.
   */
  setTarget(record: TargetRecord, options?: { readonly create?: boolean }): Promise<OperationOutcome<TargetRecord>>

  /**
   * Write the routes a channel or an operation on this target passes through.
   *
   * **Not gated by `writable`**, like every other configuration method here: a
   * route reaches nothing by itself, and what it does decide — where a stored
   * credential is sent — is the person's to approve, per call (§4.2).
   *
   * **Two sessions writing one target's route at once is last-write-wins**, and
   * `target.changed` with `change: 'routed'` is what brings both windows to the
   * same answer (§11.2). The reply echoes what this call wrote; a window redraws
   * from the event, per the rule above.
   *
   * **Checked here rather than at `openChannel`,** because every failure a route
   * can have is decidable from the registry the moment it is written: a hop whose
   * target does not exist, a hop whose resource is not in that target's roster,
   * and a chain of hops that comes back to where it started. Learning any of
   * those at `openChannel` time means a person configured something that cannot
   * work and finds out later, on a call that names no hop.
   *
   * `route-hop`, `route-resource`, `route-protocol`, `route-cycle` and
   * `service-route` say which (§9.2).
   *
   * **The cycle check follows `RouteHop.target`.** A route may name another
   * target's resource — that is how one bastion serves several accounts — so the
   * check walks targets, not resource names, and refuses a chain that reaches the
   * target it started from.
   *
   * **It also refuses a hop with no protocol anywhere.** A hop is usable only
   * when something says what speaks on it: its own `RouteHop.protocol`, or the
   * roster entry's. `list_ecs` deliberately reports no protocol (§9.6), so a
   * person who put an ECS in a route must say `ssh` here; discovering the
   * omission at `openChannel` would be the same late failure this check exists
   * to prevent. It is `route-protocol`.
   *
   * **And it files that protocol onto the roster entry.** This is the one write
   * besides `run` step 4 that touches the roster, and it follows the same rule
   * (§6.4): the call that says how to reach a resource files how to reach it.
   * Without it a hop could never collect its own credential — the resource
   * credential form finds its fields by matching the roster entry's `protocol`
   * against a protocol connector (§12.2), and an ECS has none until this call
   * supplies one. A bastion whose protocol lived only on the hop would be a
   * resource nobody could ever give a key to, and §8 step 5 requires exactly
   * that key before the route can be walked.
   *
   * **Once filed, the two are one value.** `RouteHop.protocol` is the input that
   * fills a gap; after this call the roster carries it, and a later hop that omits
   * the field inherits the roster's answer rather than emptying it. The field
   * therefore stays optional on the hop and never becomes a second, drifting
   * copy — a route re-written without it does not erase what the roster learned.
   *
   * **`serviceRoute` gets the same checks, plus two of its own.** Its hops are
   * checked exactly as `route`'s are; additionally the target's connector must
   * both accept an `upstream` in `run` (§6.1) and declare `serviceAddress`
   * (§9), because those are the two ends of the same stream: one produces the
   * socket to the service, the other consumes it. A cloud connector declares
   * neither, so a `serviceRoute` on a cloud account answers `service-route` — its
   * API is public and tunnelling to it would be a hop that buys nothing (§2.2).
   *
   * **And it refuses a target that has both.** `serviceRoute` and `route` are
   * answers to two questions about one target, and a target that needed a way to
   * its service *and* a way to its resources would be saying its resources sit
   * behind something else again — a chain `connect` cannot express (§6.3.1). The
   * same code, `service-route`, says so.
   */
  setRoute(
    target: string,
    route: readonly RouteHop[],
    serviceRoute?: readonly RouteHop[],
  ): Promise<OperationOutcome<TargetRecord>>

  /**
   * Remove a target, everything filed under it, and every handle pointing at it.
   *
   * **Work in flight finishes first.** Its background jobs are stopped and
   * awaited, and any foreground operation is allowed to settle, before a single
   * credential is deleted. The reason is the one §16.1 gives for unmounting: a
   * channel torn out from under a running operation fails it with an error about
   * the pipe rather than about its work. Deleting the credential first is worse
   * than that — the operation would fail with an authentication error, and the
   * trail would say the credential was bad when the truth is that somebody
   * removed the target.
   *
   * Then its resources' credentials go, one key each, because the store has no
   * prefix delete (§16.3). Every session's `writable` entry for it is dropped.
   */
  removeTarget(label: string): Promise<void>

  setCredential(scope: CredentialScope, via: Enrollment['method'], value: unknown)
    : Promise<OperationOutcome<{ target: TargetRecord; probe?: ProbeResult; resource?: ResourceRecord }>>
  /**
   * Probe one target now, and record the answer for the list to show.
   *
   * `value` is `undefined` when this kind has no `probe` (§5.3): the method ran
   * and there is nothing to test with, which is not a failure. The host draws
   * the same line — `FsService.processPathFromHostPath` returns `undefined` for
   * "this execution world cannot read that host file" rather than throwing.
   *
   * `invalid-credential` is the failure: there is a probe, and no credential
   * for it to test.
   */
  probeTarget(label: string): Promise<OperationOutcome<ProbeResult | undefined>>

  /**
   * Add a roster entry without anything having connected to it.
   *
   * The caller supplies the `kind`, the `id` and the `protocol` — a person who
   * types in a database they already own knows all three, and nothing else can
   * supply them. The `protocol` may be omitted when this resource is only ever
   * reached as a hop that names one, which is the case for an ECS somebody
   * wants to use as a bastion: its own protocol is on the hop (§9.2), because
   * the same machine may speak SSH to one route and nothing at all to another.
   *
   * The `endpoint` is optional: for a kind its transport resolves by name, it is
   * unnecessary, and for one it cannot, the person may not know it either and
   * the first `openChannel` will say so.
   *
   * It never carries an `identity`: that line comes from `describe`, which needs a
   * stored credential, so it appears on the entry when one is written (§13).
   */
  addResource(target: string, resource: ResourceRecord): ResourceRecord
  removeResource(target: string, id: string): Promise<void>

  /**
   * Run one connector's discovery enrollment and report what it found.
   *
   * The outcome, not a bare array: "no candidates here" and "the scan could not
   * run" are different facts, and a bare `[]` renders both as an empty picker —
   * a person whose kubeconfig is unreadable would be told they have none.
   *
   * `enrollment-failed` carries which it was. An empty `ok` list means the scan
   * ran and found nothing, which is a real answer.
   */
  discover(kind: string): Promise<OperationOutcome<readonly DiscoveredAuth[]>>
  authorize(kind: string): Promise<OperationOutcome<{ value: unknown }>>

  /** This session's authority over one target. Reads the session from the call. */
  writable(target: string): boolean

  /**
   * Set it, record it, announce it, and return whether the change was accepted.
   *
   * The rule above applies: the boolean says the write landed, and the pair's
   * new position arrives as `aishell/mode-changed` (§11.2). Two sessions
   * flipping one pair at once is ordinary and last-write-wins — the map holds one
   * value per pair, and the event is what brings both windows to the same answer.
   */
  setWritable(target: string, writable: boolean): boolean
  listWorkingSet(): TargetSummary[]
  selectTarget(target: string): void

  runTarget(target: string, op: string, args: unknown): Promise<unknown>
  openChannel(target: string, resource: ResourceRef): Promise<Connection>
  runOnChannel(handle: string, op: string, args: unknown): Promise<unknown>
  /**
   * Close one channel, and report what it stopped doing so.
   *
   * `closed` is whether it was open; `stopped` names the background jobs the
   * close ended, by `jobId` (§10). A caller that closed a handle a
   * `terraform apply` was running through has cancelled that apply, and a
   * boolean alone would let it believe the work continued.
   *
   * **`closed: false` covers three cases and does not distinguish them**: the id
   * was never live, it has already been closed, or it belongs to another
   * session. A close is idempotent and safe to call blindly, which is why it
   * answers rather than refusing — the one caller that needs the distinction is
   * `exec`, and it has the two codes for it (`HANDLE_NOT_FOUND` and
   * `HANDLE_FOREIGN`, §8.2).
   *
   * **A foreground operation in flight is waited for, not cancelled.** The TTL
   * never takes a handle from a running operation (§16.1), and a close is the
   * same rule from the other side: the close resolves once the operation
   * settles, whether it answered or threw. Only a `background: true` operation
   * is stopped, because it has a cancel path the caller asked for; a foreground
   * call has none, and killing one would fail work somebody is waiting on.
   *
   * **A close releases every channel the handle's open acquired, in reverse**
   * (§6.2): the last connector's, then the protocol's, then each hop's, down to
   * the first. Closing from the bottom up would take a socket out from under a
   * channel still running on top of it.
   */
  closeChannel(handle: string): Promise<{ closed: boolean; stopped: readonly string[] }>
}
```

**Configuration is not session-scoped; execution is.** `setTarget`,
`setCredential`, `removeTarget`, `addResource`, `removeResource`, `probeTarget`,
`discover` and `authorize` act on AI Shell — who may add an account is a
question about the person. Only `writable`, `setWritable`, `listWorkingSet`,
`selectTarget` and the runners read the call's session.

**`setRoute` is on the configuration side of that line, not the execution side.**
A route reaches nothing: the operation that sends bytes through it is authorized
on its own line, every time it runs. Gating the route by `writable` asked a
target's permission about a change to AI Shell, and the case that showed it is
ordinary — a read-only session may connect, so it may need to repair the route
it connects through, and `writable` would have refused exactly that repair.

What a route does decide is where a stored credential travels on the next
connect, which is why the *tool* asks the person before calling this (§4.2). The
service stays a writer: a person making the same change from the configuration
page is not refused by a permission that describes a different act.

**No method takes a session.** It is read from the call's context.

**Live handles are one map, keyed by id, and a closed handle leaves it.** Nothing
is kept after a close: no tombstone, no record of which session had held it. That
is what makes `HANDLE_NOT_FOUND` a single answer (§8.2) — the map cannot tell
"closed a minute ago" from "never minted", and a caller does the same thing
either way.

**The alternative — keeping a marker so the two can be told apart — was
considered and rejected on the host's own precedent.** `AgentHandle` in
`dsh-agent` is explicitly *not* a findable object ("the handle is exposed only to
the consumer owner that created it"), and the host's only error for a named thing
that is gone is one code, `session/not-found`, documented as "produced by every
layer that resolves a SessionId". A second code here would be this framework
inventing a distinction the host does not make.

The map is also what the TTL sweep walks (§16.1), so there is one store of live
handles rather than two that could disagree.

**A disposed session's state is released by the framework, not by a call.** The
host announces `session/disposed`, and `connectors` drops everything that belonged
to it — handles and authority entries. There is no `closeAll`: a method
that closed every handle would either need a session argument and promise the
opposite of what it does, or close conversations still running.

**The release waits for what that session started, and it is §16.1's rule applied
to an event instead of a call.** A session can be disposed while a `targets_run`
is mid-flight in it; closing its handles first would fail that operation with an
error about a pipe. So the handler lets the work settle, then drops the state —
the same sequence a close, a target removal and an unmount follow.

### 9.4 The tools

```
aishell__targets_list()                     every target, with authority, routes and resources
aishell__targets_run(target, op, args)      an operation on the target itself
aishell__targets_connect(target, resource)  open a channel to one resource
aishell__targets_exec(handle, op, args)     an operation on the channel
aishell__targets_close(handle)              close the channel
aishell__targets_route(target, routes)      say how AI Shell reaches the target
aishell__targets_config(target, config)    write the target kind's own settings
aishell__targets_add(target, kind, …)       configure a new target
aishell__targets_remove(target)             remove a target and what is filed under it
aishell__target_probe(target)               test the credential and record the answer
aishell__target_credential(target, …)       collect a target's own credential
aishell__resource_credential(target, resource, …)  collect a resource's credential
```

**The table is fixed.** `targets_add` and `targets_remove`
are here because an agent told to deploy something must be able to register the
account it was deployed into, and to undo it when the work is abandoned; a table
without them leaves that to a surface the agent cannot reach.

**The tools split by what they act on, and the two acts are authorized
differently.**

| Tools | Act on | Authorized by |
|---|---|---|
| `targets_run`, `targets_exec` | a cloud resource, a cluster | `writable`; a write without it is refused (§4.1) |
| `targets_connect`, `targets_list`, `targets_close`, `target_probe` | nothing that changes | nothing |
| `targets_add`, `targets_remove`, `targets_route`, `targets_config` | AI Shell | the person, once per call (§4.2) |
| `target_credential`, `resource_credential` | AI Shell's stored credentials | the form the person fills |

**`writable` governs the first row and no other.** The configuration tools ask
instead, and the answer authorises that one call: it is not a permission, it
does not persist, and it cannot be repeated without asking again. A conversation
granted write access to one account is therefore not licensed to register or
delete another, and does not need to be — registering an account reaches nothing
until a credential exists and the person allows writing to it.

**`targets_config` carries the settings a target kind needs beyond a credential**
— where a deployment's state lives, which namespace a cluster defaults to. The
framework stores that value and reads no key from it; only the connector that
declared the shape knows what is inside, and only the connector validates it. The
model reads it from `targets_list` and never supplies it: a caller that could
restate a state address would be one that could mistype it, and a mistyped
address reads the deployment as empty.

**The credential tools never ask in addition to their form.** A credential is
filed for the environment rather than granted to a conversation (§5.1), and a
form that asked twice would be asking the person to confirm their own answer.

**`target_probe` is the Refresh a person presses** (§16.2 names two moments a
probe runs: once after a write, and on Refresh). Without it a credential that
came back `unknown` while a network was down would stay unknown until somebody
replaced a key that was never the problem.

**An empty answer is a state, not a failure.** `targets_list()` on an AI Shell
with nothing configured returns `[]`, and that means "no target has been
configured" — the model should say so and point at the configuration page, not
retry. There is no error code for it, because nothing went wrong: an AI Shell
that has not been set up is a normal beginning, and the tool that reports it is
the one the model calls first.

Plus two credential tools that follow the host's form protocol:

```
aishell__target_credential(target)                 the account's access credential
aishell__resource_credential(target, resource)     one resource's credential
```

**A credential tool never receives the value.** A tool that returned a credential
would put it in the transcript, so the tool asks for a form to be put on screen,
the person fills it, and the model calls again. That round trip is the protocol.

**The resource arm names a `ResourceRef`, the same shape `targets_connect`
takes.** A bastion's credential is a resource credential (§5.1), and a bastion is
reached by a route rather than by a name the caller knows — so the arm has to be
able to name any resource a connect could, not only one the model typed.

**What it answers is the state, not the secret** — the same fields `targets_list`
puts on the row (§9.2), so the model reads one shape either way:

```ts
// aishell__target_credential(target)
{ credential: CredentialState, probe?: ProbeResult }
// aishell__resource_credential(target, resource)
{ credential: CredentialState, identity?: CredentialIdentity }
```

`submitted` on its own would be useless: the person may have typed something the
connector's `parse` refused, and a model that read "submitted" would retry forever.
`credential: 'rejected'` says what happened, and the model's next move — ask again,
or tell the person — follows from it.

**The resource form answers no probe.** A protocol connector has no connectivity
of its own (§6.1); whether the credential works is decided when a channel opens.

**The form reaches the browser through the settings document, and
`aishell-credentials` already implements it.** A tool runs on the host and a form
is browser code; the fetch channel between them is browser→host only, so the
request rides a volatile settings field the browser subscribes to
(`configForms`). It carries a request token and a session id — **never a
credential and never a verdict**. The person submits, the browser posts to the
credential route, and *that route* verifies and writes the store. So the submit
is what stores the credential, not the tool: a successful submit has already left
a usable credential behind, and the tool's next answer reads the store to say
what state it is in.

**Three rules come with that mechanism, and they are already settled in the code
this design depends on (§15.1):**

| Rule | Why |
|---|---|
| **One request per process.** A second call in the *same* session joins the one already waiting. | Two calls blocked on credentials in one conversation want the same person to fill the same form; a second request that superseded the first would settle it `cancelled` and tell that model the person had refused, which they never did. |
| **A second call in a *different* session is refused, not queued.** | The document holds one request, so writing a second erases the first — the form in that conversation would vanish unanswered. Queueing would not help either: the second caller would wait for a person looking at another conversation. |
| **No timeout.** The request is released by a definite event: the turn is stopped, or the form is answered. | A person fetching a key from a console can legitimately take ten minutes, and there is no honest deadline that is not a guess. |

**The token, not a boolean, is what makes a reopened form reopen.** The browser
compares each request's token to the last one it acted on, so a second failure
while a form is up, or a fresh call after a cancel, shows a new form rather than
being mistaken for the one already closed.

**The tool cannot wait for the person.** A tool call has no way to be paused for
a human, so the pattern is: the refusal names what is missing, the form appears,
and the model calls again — that round trip *is* the protocol, and it is why the
message and the form are worded as a pair.

**That pair is the only reason these two tools exist**, and it is why every
`NO_CREDENTIAL` message names one. A refusal that said "add it from the target's
settings" would hand the model a sentence it cannot act on: the settings page is a
surface the model does not have, so its only move would be to relay the sentence
and wait. Naming the tool turns the same refusal into a call, and the person ends
up filling the same form either way — from the conversation rather than by
navigating to a row. **A message that names a remedy the model cannot invoke is the
refusal-with-no-next-step §8.1 exists to prevent, one layer up.**

**The tool table is fixed.** One that grows with the number of targets changes the
model's request prefix on every configuration change.

`targets_run` and `targets_exec` differ in where the work happens, never in
whether it blocks. Either may answer with `{ kind: 'background', jobId }`.

### 9.4.1 `targets_route`

```
aishell__targets_route(target, { route?, serviceRoute? })
  → TargetRecord
```

**It exists because an agent can build the way in before a person knows one is
needed.** `terraform_apply` creates an ECS, `list_ecs` reports it and files it into
the roster — and then nothing could say "that machine is a way in". The other
tools could reach a resource and could not say how. §2.4 calls that decision the
only judgement in this design, and an agent that just deployed the machine makes
it with better information than anybody guessing at configuration time.

```
agent   targets_connect('hw-prod', { kind: 'rds', id: 'rds-prod' })
        → NO_TRANSPORT: 10.0.3.7:3306 is not reachable from here, and this
          target has no route. If it sits in a private network, give the
          target one.
agent   targets_run('hw-prod', 'terraform_apply', { … a bastion … })
        → { kind: 'background', jobId } — the machine does not exist yet
agent   collect it with the host's job_output until it settles (§10)
agent   targets_run('hw-prod', 'list_ecs')     → bastion-1, now in the roster
agent   targets_route('hw-prod', { route: [ { resource: { kind: 'ecs',
          name: 'bastion-1' }, protocol: 'ssh' } ] })
agent   targets_connect(…)
        → NO_CREDENTIAL (a hop): `bastion-1` has no SSH key
agent   aishell__resource_credential('hw-prod', { kind: 'ecs', id: 'bastion-1' })
        → the person fills the form, the credential route stores it
agent   targets_connect(…)
        → NO_CREDENTIAL (a resource): `rds-prod` has no password
agent   aishell__resource_credential('hw-prod', { kind: 'rds', id: 'rds-prod' })
agent   targets_connect(…)                     → opens
```

**Two of those calls end in a form, and the order is not negotiable** — the route
cannot be walked until the bastion has a key, and the bastion's form cannot be
found until `targets_route` filed its protocol onto the roster entry (§9.3). The
sequence above is what makes a resource behind no configured way in
**repairable by the party that diagnosed it**, which is the whole reason this tool
exists.

**It is not gated by `writable`, and that is deliberate.** A route reaches
nothing by itself: it says where bytes go, and every operation that sends them is
authorized on its own line when it runs. Reading `writable` here asked a target's
permission about a change to AI Shell, and the case that exposed it is ordinary —
a per-read-only session that may connect but may not repair the route it needs to
connect at all.

What a route does decide is where a stored credential travels on the next
connect, and it outlives the conversation that wrote it. So the tool asks the
person, once per call, and the card carries the hops themselves — every resource,
every protocol, and every address a hop overrides. That `endpoint` override is
what selects the address an edge dials, so a card that omitted it would describe
a different change than the one being approved (§4.2).

**The checks run before the card.** `setRoute` refuses a hop the roster does not
hold (`route-resource`), a hop with no protocol anywhere (`route-protocol`), a
chain that comes back to its start (`route-cycle`), and a target asked for both a
route and a service route (`service-route`). The tool calls it with `dryRun`
first, so a person is never asked to approve a change that is about to be
rejected — and the record `dryRun` answers is what the card reads its hops from.

**Two refusals a model will meet, and both say what to do:** `route-resource`
means the hop was named before the enumeration that would have filed it, so the
fix is to run the enumeration first; `route-protocol` means nobody says what
speaks on the hop, so the fix is to supply it on the hop.

### 9.5 `aishell-dsh-oidc`

**Owns:** OIDC discovery, the authorization-code flow with PKCE, the loopback
redirect, device grant, ID token validation, logout.

**Must not:** hold a cloud credential, decide any permission, or be required by
anything.

```ts
interface OidcService {
  identity(): Identity | undefined
  login(): Promise<Identity>
  logout(): Promise<void>
  authorize(target: OAuthTarget): Promise<unknown>
}

interface Identity {
  readonly subject: string
  readonly email?: string
  readonly groups: readonly string[]
  readonly expiresAt: number
}
```

**This is the identity of the person using AI Shell, and it has nothing to do
with any target.** Reaching `hw-prod` is the target's credential — an AK/SK pair
or a kubeconfig — and it works the same whether anybody has signed in or not.
AI Shell without this plugin loses no target, no operation and no channel; it
loses only the `actor` on an audit record.

**It is not built yet, and that is the current state rather than a gap in this
design.** Every AI Shell therefore writes anonymous audit records (§15.1). The
contract below is what the plugin will implement; nothing the framework does today
depends on it, which is why it can arrive later without a change anywhere else.

That separation is why this package is a leaf the connector framework depends on
rather than the other way round. A connector that wants OAuth for its own
`enrollment` uses `authorize`, not this service's login, and it works in an
AI Shell where nobody has signed in.

**The identity is used for exactly two things**: the `actor` on an audit record,
and — if an AI Shell wants it — which targets a person can see. It never grants
a cloud permission.

**Until `aishell-dsh-oidc` exists, every record is anonymous, and that is a
state rather than a defect.** `identity()` is absent, the chained read answers
`undefined`, and no fabricated name is invented to fill the gap. §9.5 keeps that
plugin optional precisely so an AI Shell can run without a login; what it gives
up is attribution, and the trail says so by leaving the field out.

**The `actor` is read when the record is written, not captured when the work
started.** A background operation settles minutes after it began, and the person
may have signed out in between; `identity()` answers `undefined` then, and the
record goes out with no `actor`. That is the honest answer — a fabricated
attribution is worse than an honest gap — and it is the only answer that does not
require the framework to decide whether signing out should erase who asked for
the work.

`authorize` takes the same fields `Enrollment.oauth` declares, because it *is*
that declaration carried out. It resolves to the credential the connector's
`parse` then validates; the flow has no opinion about what the provider returns.

### 9.6 Two providers, as illustrations

Not specifications — the shapes two real connectors took, because the rest of
this document names their operations and would otherwise leave them undefined.

**`aishell-dsh-huaweicloud`** — a target kind, and a transport only for what the
cloud itself issues a way into:

**An AK/SK pair signs HTTPS requests; it cannot open a TCP connection.** So the
machines and databases inside the account are reached by a *route* through a
bastion, and this connector declares no transport for them. What it can open is
the cluster the account owns, because the cloud trades the key pair for that
cluster's kubeconfig — so it declares `connect` with `connectFor`, naming `huaweicloud-cce`
and `huaweicloud-cce-pod`. A Kubernetes target's pods stay `pod`, so the two never claim the
same name.

**Its `run` takes no `upstream`, and that is a claim about the connector, not a
limitation of the framework.** The account's API is a public endpoint, so there is
no `serviceRoute` to walk and no stream to hand over; `setRoute` refuses one on
this target (`service-route`, §9.3). A cloud whose API is *not* public would be a
different connector taking the parameter, and nothing else in the design would
change.

| Operation | `runsOn` | `readOnly` | Returns |
|---|---|---|---|
| `list_rds` | target | yes | `ResourceRecord[]`, `protocol: 'mysql'` |
| `list_ecs` | target | yes | `ResourceRecord[]` with **no** `protocol` — an ECS is a machine, and the account's API does not know what speaks on it (§2.4) |
| `list_zones` | target | yes | prices and availability for a region |
| `terraform_plan` | target | **yes** | `background: true`; the plan text. A plan changes no resource; it writes its working directory here |
| `terraform_import` | target | **yes** | `background: true`; the import log. Adoption writes the state — the record of what exists — and changes no resource |
| `terraform_apply` | target | no | `background: true`; `{ kind: 'background', jobId }` |

**The three terraform operations split on the one question `readOnly` answers**
(§8): does the operation leave every managed system as it found it. `plan`
computes what an apply would do, `import` records a resource that already
exists, and neither creates, modifies or destroys anything — so both run in a
read-only session, and that is what lets a model show a person a plan before
asking for the write access that would apply it. `apply` is the only one that
changes a resource.

**`terraform_import` requires the resource block to exist in the configuration
first.** Terraform refuses an address the configuration does not declare, and
the refusal reaches the model carrying that instruction — so the sequence is:
write the `.tf`, import the existing resource, then plan. An address terraform
already manages is refused for the opposite reason, which is the answer that
keeps a second call from adopting a second copy.

`region` is a parameter of each operation, never a field of the credential: an
account is account-wide, and a region is where one request goes.

**`list_rds` reads the protocol from the instance's own `datastore.type`**, not
from its port. The cloud API carries that field — `MySQL`, `PostgreSQL`,
`SQLServer` — so the answer is a fact the account holds, not an inference from
`3306`. This is the distinction §6.4 draws: a model reading a port number would be
right most of the time and silently wrong the day somebody moved a database to
`13306`, and a connector that guessed the same way would put that guess where the
roster stores facts.

**One account configured as two targets stores its credential twice.** That
follows from §2.2 rather than contradicting it — two targets are two ways in, and
a way in has no credential entry it shares with another. The cost shows up at
rotation: both copies must be replaced, and replacing one leaves operations
through the other failing with `CREDENTIAL_REJECTED`. The refusal names the
target, so the second is findable; it is not silent. Where credentials rotate often, one target
and a route is better than two targets that each hold a copy.

**The two listings differ in exactly one field, and the difference is the point.**
`list_rds` knows it listed a database, so it says `mysql`; `list_ecs` knows it
listed a machine, and says nothing. A database is connected directly; a machine
becomes a hop only after a person says it is one, and supplies the protocol on the
hop (§2.4, §9.2). A connector that guessed `ssh` for every ECS would be right most
of the time and would silently wire a Windows box into an SSH route.

**`aishell-dsh-kubernetes`** — a target kind that is also a transport:

| Operation | `runsOn` | `readOnly` |
|---|---|---|
| `list_pods` | target | yes |
| `get` | target | yes |
| `logs` | target | yes |
| `apply` | target | no |
| `delete` | target | no |
| `exec` | channel | no |

**It is a transport because it can open a stream to a pod.** `connect(auth, ref,
next, upstream?)` opens a port-forward to **`ref`**'s pod name on `ref.endpoint.port`
— `next` is absent, because a port-forward has no "and then where" — and returns a
`ConnectorChannel` whose `stream` is the duplex and whose `ops` are the container's
own (`exec`).

**That shape makes a cluster a transport, but not a relay.** An SSH hop carries
bytes onward to a destination named in `next`; a port-forward cannot, because the
Kubernetes API has no argument for "and then where". So a cluster can only **end**
a route, never sit in the middle of one. Reaching something *through* a pod would
need a forwarding process inside it, and that is `exec` on the channel — an
operation, not an edge (§6.1). A design that listed a cluster in another target's
route would be claiming a hop the protocol cannot perform.

**It is also the connector that a private cluster's `serviceRoute` ends at, and
that is the whole reason `run` takes an `upstream`.** A cluster whose API server
is reachable only from inside the VPC is configured with
`serviceRoute: [bastion-1]`; the framework walks that hop, and the last stream —
a socket that already reaches `10.0.1.5:6443` — becomes `run`'s `upstream`. Every
target operation speaks its HTTPS over that stream instead of dialling the
kubeconfig's `server` from this host. The kubeconfig still *says* what the server
is, because TLS needs the name for SNI and certificate verification; it is no
longer the address anything dials.

**`serviceAddress` is how the last hop learns where to point.** This connector
answers it by parsing the kubeconfig it was handed — host and port straight from
`cluster.server` — so the address exists in exactly one place: the credential. The
framework reads nothing from the kubeconfig itself and stores nothing (§9).

**A cluster behind a bastion was measured, not assumed.** Both of the client
library's seams take an already-open stream, and neither requires reaching into
the package's internals:

- **REST** — the generated client calls `fetch(url, { agent })`, and the
  kubeconfig sets its own agent while authenticating. A `promiseMiddleware` runs
  *after* that, so it can replace the agent with one whose `createConnection()`
  returns a socket obtained from `upstream`.
- **port-forward and exec** — `PortForward(config, disconnectOnErr, handler)` and
  `Exec(config, wsInterface)` both accept a handler that is structurally
  `{ connect(path, textHandler, binaryHandler) }`. A plain object of that shape
  is enough; it opens the WebSocket over a socket from `upstream`.

Measured against `@kubernetes/client-node` with a TLS server standing behind a
TCP forwarder that the client never dialled directly: `listNamespacedPod`
returned the pod, `portForward` delivered its payload, and `exec` delivered the
container's `root`. So `k8s` needs no special case in the route machinery — it is
a target kind *and* a transport, and both roles reach through an `upstream`.

**The two K8s subresources are different things that both return a stream, and
only one of them is a hop.** `portForward` carries bytes to a *port*; whatever
speaks on the far side is the protocol connector's business. `exec` runs a
*process* and returns its pipes; there is no protocol on the far side, so `exec`
is an operation of this connector, offered on the channel and never part of a
route.

`list_pods` is how a model learns pod names before it connects.

**A protocol connector** such as `aishell-dsh-mysql` declares only
`connectStream`, `enrollment`, `parse` and `describe`. It never appears as a
target's `kind`, and it never appears in a route — it is the last step, what
speaks on the stream a route delivered.

---

## 10. Long-running operations

An operation declared `background: true` does not answer with its result. It
answers with a job, and the result arrives through the host's job registry — the
same one the host's `bash`, `terminal_send` and `workflow` tools use.

```
targets_run(target, op, args)   for background: true
  → { kind: 'background', jobId }
```

**The framework starts the job; the connector only writes to it.**

```
1. authorize(…)
2. read the credential
3. walk `serviceRoute`, if not empty, and keep its channels (§8, run step 3)
4. jobs.start({
     kind: 'aishell-target',
     label: `${target} ${op}`,
     owner: session,
     toolCall: { callId, rootCallId },
     run(job) { → connector.run(auth, op, args, job, upstream) → { cancel, done } },
   })
5. return { kind: 'background', jobId }
6. when done settles: close step 3's channels in reverse (§6.2), then record
   op.finished
```

**The channels a background operation's `serviceRoute` opened outlive the call, so
the job holds them.** They cannot be closed when `targets_run` returns — the work
has not started yet — and they cannot be closed when it is collected either,
because `job_output` may be called many times. They are released once, when the
job settles, in the same reverse order a foreground call uses.

**`op.finished` moves to settlement.** For a foreground operation the two are the
same instant; here they are minutes apart, and a trail recording `ran` when the
call returned would say an `apply` succeeded before terraform had read its plan.

**The session is captured when the job starts, not read when it settles.** The
settlement callback runs on the registry's stack, so the call context is not there
to read.

**The connector does not own the job's lifetime.** `jobs.start` returns its own
hooks; the registry decides when to call `cancel`. A connector reaching for
`ctx.jobs` itself would get the owner fencing, retention and completion notices
wrong in its own way.

**What a connector writes is text.** `JobOutcome.result` is a string, so a
background operation's eventual output does not pass through `OpSpec.output`
validation. That schema describes the *tool's* canonical value — the envelope.

**A job this framework starts is collected by the host's own tools, measured:**

```
targets_run  → { kind: 'background', jobId: 'aishell-target-…' }
job_output   → "planning...\n[status: running, 1/3]"
after settle → "apply complete\ndone\n[status: completed, exit code: 0]"
```

`job_output` resolves an id through the registry and enforces the owner fence by
session id; it has no list of which tool started the job. The alternative — a
framework-private registry — would duplicate retention, fencing and notices, and
need a display surface of its own.

**`jobs` is required, not optional.** Every other host service here has a degraded
mode worth having; a job registry does not.

**`JobKindMap` is extended by declaration merging:**

```ts
declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap { 'aishell-target': 'aishell-target' }
}
```

One kind for every background operation. The kind names the *producer*, and every
background operation here is produced the same way. A connector cannot add its
own: it never calls `jobs.start`, and a kind per connector would make the job list
a second catalog of connectors.

**The Session panel draws these with no UI work from this framework.**
`dsh-client-ui-jobs` renders every job the session can see. The label carries the
operation's identity — `${target} ${op}` — because it is the only thing the row
shows.

---

## 11. Recording and announcing

The audit trail is a **record**: it answers "what happened" a week later, and it is
written whether or not anybody is watching.

An **event** answers a different question: "something just happened, who cares
right now". The Session panel redrawing, a notification being sent — each needs to
know at the moment, and each is free to ignore it.

| | The trail | An event |
|---|---|---|
| Dropped when nobody listens? | **no** — a file append | **yes** — that is the point |
| Available if the audit plugin is not mounted? | **no** | **yes** |
| Shape | the fixed `AuditEvent` contract | whatever announcer and listeners agree on |

**The trail is not built from the events.** Cordis delivers an event only to the
listeners present when it fires; with `aishell-dsh-audit` unmounted there is none,
and a trail that silently does not exist is worse than one honestly absent.

```ts
const audit = ctx.get('audit')          // optional (§15)
audit?.record({ action: 'op.finished', subject: target, outcome: 'denied', actor,
                detail: { session, op, readOnly: false, result: 'refused', reason } })
ctx.emit('aishell/op-finished', { session, target, handle, op, readOnly: false, result: 'refused', reason })
```

**`?.` is not defensive noise — it is the contract.** The two calls are separate,
and one of them is allowed to have nobody behind it.

### 11.1 The four facts

| Action | Fields |
|---|---|
| `target.changed` | `target`, `kind`, `change`, `actor` — `change` is `added`, `removed` or `routed` |
| `mode.changed` | `session`, `target`, `from`, `to`, `actor` |
| `connect.changed` | `session`, `target`, `resource`, `phase`, `hop?`, `reason?`, `duration?` |
| `op.finished` | `session`, `target`, `handle?`, `op`, `readOnly`, `result`, `reason?`, `actor` |

**One action per kind of fact, with the direction in a field.** Adding a state is
a field value, not a new action name — otherwise the vocabulary grows every time,
and a reader scanning the trail has to know every name before searching.

**`routed` is that rule applied, not a fifth action.** A route is rewritten far
more often than a target is added or removed, and it changes what every operation
on that target can do (§9.3). Without a value for it the two live copies of a
route — the index and whatever each window drew — have no event that reconciles
them, so a window saving a stale copy would silently undo the newer one.

**`routed` carries no route.** The same reason `mode.changed` carries no authority
(§9.3): an event that shipped the new value would be a second writer for one fact,
and a reader replaying an older event would draw a route the index no longer holds.
The event says *something changed*; a window re-reads `targets_list` to learn what.

**An `UNKNOWN_OPERATION` is recorded with the name the caller used.** The trail
says what was asked for, not what existed — the gap between the two is the fact
worth having, and a record with the operation replaced by something valid would
hide it.

**`op.finished` names the operation, not the tool, and `handle` is optional.**
`targets_run` executes an operation too, and a trail recording it under a name
meaning "something happened on a channel" would leave every `targets_run`
unrecorded.

**`result` is separate from `outcome`.** `result` says what the call did — `ran`,
`refused`, `failed`. `outcome` is the audit vocabulary the whole plugin set shares
and says which way authority moved; a refusal sets `denied`.

**`connect.changed` carries a `reason` on close**: `ttl`, `closed`,
`session-disposed`, `target-removed`, `connector-unmounted`. Without it a trail
cannot tell an investigation that ended from one that was cut short. On a failed
open it carries `hop` — the `kind/name` of the edge that failed — so the trail
names the host rather than only the resource that was wanted (§6.3.1).

**`op.finished` carries `reason: 'channel-closed'`** for a job a close stopped —
different from `killed`, which is a person stopping work they changed their mind
about.

**The credential's contents never appear.** A trail carrying the material would be
the leak it exists to prevent.

### 11.2 The events

| Event | Payload |
|---|---|
| `aishell/target-changed` | `target`, `kind`, `change: 'added' \| 'removed' \| 'routed'` |
| `aishell/mode-changed` | `session`, `target`, `from`, `to` |
| `aishell/handle-changed` | `session`, `target`, `resource`, `phase`, `reason?`, `expiresAt?` |
| `aishell/op-finished` | `session`, `target`, `handle?`, `op`, `readOnly`, `result`, `reason?` |

Same four facts, same field names, spelled in the host's convention. Declared
through the host's event merge:

```ts
declare module '@deepseek-ai/cordis' {
  interface Events {
    'aishell/target-changed'(patch: { target: string; kind: string; change: 'added' | 'removed' | 'routed' }): void
    'aishell/mode-changed'(patch: { session: SessionKey; target: string; from: boolean; to: boolean }): void
    'aishell/handle-changed'(patch: {
      session: SessionKey; target: string; resource: ResourceRef
      phase: 'opened' | 'closed'; reason?: string; expiresAt?: number
    }): void
    'aishell/op-finished'(patch: {
      session: SessionKey; target: string; handle?: HandleId; op: string
      readOnly: boolean; result: 'ran' | 'refused' | 'failed'; reason?: string
    }): void
  }
}
```

The merge is the whole interface between the two halves; a listener repeats this
block rather than importing the framework.

**Cordis is the bus.** A second bus inside one process would duplicate dispatch,
typed payloads and per-agent scoping, and add a dispatcher with no new capability.

**What is not available is a bus between processes.** The host forwards a fixed
list of its own events to the browser and accepts exactly one such source. So the
browser needs its own path.

**Every event is a fact about a current state, not an instruction to apply once.**
`handle-changed` with `opened` says a handle is open now, not "+1". A subscriber
that missed three and then re-reads the snapshot converges, because the snapshot
and the events describe the same truth and the later wins.

---

## 12. Surfaces

Two, and they answer two different questions.

| Surface | Lists | Because |
|---|---|---|
| the configuration page | **every** configured target | it manages the registry |
| the Session panel | **every configured target**, with this session's authority on each row | it answers "what may this conversation change, and what is it doing" |

**The configuration page can add an environment; it still cannot set a
credential.** The two are different questions, and the earlier text conflated
them. A credential form renders inside a conversation's composer, and `main` is
`scope: 'root'` with none — but **creating a record is a write to the registry**,
which `target/set` accepts without a session. So the page's header carries an add
button beside refresh, opening a form of three fields.

**Those three fields are `TargetRecord`'s identifying ones** — name, connector,
description — and they are exactly `targets_add`'s parameters, so a person and a
model adding the same environment fill in the same three facts. A route needs a
target to hop through and a credential needs the environment to exist first, so
both are later steps and not fields here.

**The connector picker offers only kinds holding the `target` role.** The Host
derives `roles` from the methods a connector implements (§9.2), and offering a
`protocol`-only connector (mysql, ssh, tcp) would create a row that reads
`served: false` forever — from a pick the person made in good faith and could not
diagnose. Testing `kind !== undefined` agrees on today's connectors and stops
agreeing the first time a connector declares fields for another combination, which
is why the wire type now carries `roles`.

**A taken name is refused, not overwritten.** The form sends `create: true`, so
the Host answers `LABEL_TAKEN`; replacing the record would delete the routes and
the credential filed under that label without a word. The form shows the refusal
against its own field.

**A person editing their own registry is the authority itself.** A root-scoped
page acts for the person who owns the registry, which is why this write needs no
session and raises no dialog — the dialog exists for a change an *agent* asked
for (§4.2), and a person pressing a button in their own settings is not that.

**The page is a settings page, not a card grid.** It lists peers, not metrics, so
it follows the shape the shell's own settings rows establish: one reading column, a
stack of full-width rows separated by a single hairline, each row a name line and a
supporting line. Four bordered cards give the eye four edges to resolve before it
reaches four names.

**A connector is shown by the name it gives itself, not by its package id.** Every
connector declares a `LocalizedText` (`{ en: 'Huawei Cloud', zh: '华为云' }`) so a
surface can say what the person installed rather than `huaweicloud#2`, which is the
package identifier — the thing that matters when two connectors of one kind are
installed, and therefore a footnote rather than the heading. The choice of
language is not the page's to make: `ctx.locale.resolveText` walks the active
fallback chain, so a zh reader sees 华为云 and a locale with no `zh` falls back to
`en`, the same rule the plugin market applies to index names.

**A root-scope slot cannot be injected into.** `GlobalStandardProps` is empty and
the locale seat carries `t` but no language id, so a `main` entry receives neither
an `inject` face nor a way to reach `ctx.locale`. The page is therefore registered
through a component factory that closes over `resolveText`; the closure is built
once per registration and disposed with it, so nothing becomes module-global. That
resolver reads the live snapshot on every call, and `slots.installLocale` re-renders
on `locale/change`, so a language switch reaches the connector names without any
subscription of this package's own.

**The connectors list is a two-line grid.** One line per connector made every row a
different length — `Huawei Cloud kind huaweicloud` against `tcp protocol tcp` — so
the eye had nothing to run down. A name over its facts gives every entry the same
height, and `auto-fill` at `15rem` fits two columns in the page's 44rem reading
column: the most a person compares without moving their head. Measured: five
connectors, three rows, every entry 36.2px.

**A root-scoped page still has a dictionary.** `main` receives no Session binding
(§12), which is not the same as having no copy: the page registers its own locale
namespace and the slot declares it, exactly as the panel does. The sidebar's own
entry label is built from `t` too — `ui-sidebar` re-syncs its rows on
`locale/change`, so a label that came from a dictionary follows the person's
choice without re-registering.

**The page insets its own top.** `main` panels sit under the shell's title strip,
and `AppFrame` publishes `--dsh-frame-top-clearance` for it. A page that starts at
`0` puts its heading underneath the traffic lights on macOS — measured on the
first version.

**A page must not name a token that is not in the stylesheet.** The first version
drew its card border with `--dsw-alias-border-neutral`, which appears in neither
`design-platform.css` nor `base.css`; a `var()` that resolves to nothing draws no
border, so the card outline was silently absent. Every name the page uses is one
the shipped stylesheet defines.

**Only the panel carries a switch, and it is one per row.** Each row's switch
shows and sets that session's state for that target, because the fact is a fact
about the pair (§9.3). It calls `setWritable` through `writable/set`, and the row
redraws from what the gate reports rather than from the reply (§12.2's last
paragraph).

**There is no conversation-wide switch, and the earlier text named one that no
longer exists.** This section used to say the switch lived on a conversation chip
in the composer, which set **every target this session knows** through
`permission-route.ts`. That chip was removed with the old account surface, and no
other surface ever called its route — so for a while the panel drew a permission
and nothing in the product could change it: `setWritable`, the endpoint and the
client call all existed, and every caller was missing.

The per-row switch closes that gap, and it is also the shape the gate actually
has: authority is per `(session, target)`, so a row that sets one pair states
exactly what the gate enforces, where a single conversation switch had to resolve
a per-target fact into one mode and could claim more than the gate would honour.
`permission-route.ts` is consequently unreferenced and stays only as dead code
pending removal — it must not be wired up beside the row, because two writers for
one fact is the state §12.2 forbids.

**A read-write switch reads as a caution, not as a refusal.** Read-only is the
posture's own default (§4), so it is drawn in the safe tone; read-write is the
state that lets an agent change a running system, so it is drawn in the caution
tone. The direction matters: colouring "allowed" green would have made the
read-only switch look like the permissive one.

**Only widening asks first.** A press that takes a target from read-only to
read-write raises a `RiskConfirmation` — the product's own acknowledgement
dialog, the same primitive the sandbox's "Full access" gate uses — and the write
happens only once the box is ticked and the person confirms. The reverse press
writes immediately.

The asymmetry is the point. Read-only is enforced by the framework, so leaving it
is the moment a mistake stops being recoverable: a destroyed resource usually does
not come back, and everything created bills until it is torn down. The reverse
direction gives up access, so a dialog there would have no consequence to describe
— and would train people to dismiss the one that matters. Every surface in §12
follows it.

**The dialog is the browser's, not `userQuestions`.** That service renders in a
conversation's Agent, and a press on the panel has no Agent — a browser request
carries a session and nothing else (§12.1). So the gate is a client primitive
rendered by the panel, which is also why it can appear over the row the person
just pressed.

**An answer given anywhere closes the gate everywhere.** Several tabs of one
profile share the authority map, and `mode-changed` reaches every one of them on
the mux (§12.1). So a tab holding this dialog withdraws it when that target's
authority changes — whoever changed it: another tab, the agent, a tool.

Without that withdrawal the card keeps asking "switch to read-write?" about a
target that already is. `setWritable` is idempotent, so no value is corrupted —
the defect is a screen contradicting the gate, and a confirmation that writes a
value already true. This is the property the old per-chip confirmation was
written to hold: one value, one gate.

**The snapshot decides, not the event.** A gate is a question about a fact, and
it is valid only while the target is still there and still read-only — so the
panel re-checks it against every `list` it reads, not against the events it hears.
An event-only check missed two cases: a target removed from the registry, where
the card named something no longer in the list, and truth that changed by a route
no frame announced. The match is on the **target, not the session** — two tabs are
two conversations, so a session comparison would never withdraw the other tab's
card.

**A reload does not restore the gate.** The credential form is replayed after a
reload because a tool call is blocked on its answer: the card vanishing would hang
that call forever. A permission confirmation has no caller — it changes nothing
until the person confirms, so a reload leaves no state to recover. Re-raising a
modal the person has already dismissed by refreshing would make a decision for
them, and it would collide with the withdrawal rule above: a gate restored from
storage could name a target that was removed in the meantime.

**Two tabs may both be asked, and that is not a conflict.** Both cards pose the
same question about the same target; whichever is confirmed first changes the
authority, and the other closes on the snapshot. There is no second writer and no
ordering to resolve, because the only writer is the one route.

**Every word on this surface is in a dictionary.** The panel registers its copy
under its own locale namespace and the slot declaration names that namespace, so
the framework injects the bound translator — and a key typo is a compile error
rather than a blank capsule. `zh` is the key-set source of truth with `en`
mirroring it, the same layout the brand and llm packages use.

**A target's label, kind and credential identity are data, not copy.** A label is
what the person typed; a kind is the connector's own identifier and is drawn in
the mono face as one. Translating either would invent a name for something the
person already named, and a second spelling of `huaweicloud` is a thing to keep
in step forever.

**The row redraws from the write it made.** §12.2 says a surface draws what the
gate does, and `mode-changed` is how *other* tabs learn about a write they did not
make — so the panel re-reads its snapshot as soon as its own write answers, and
does not make the redraw depend on that frame arriving. Measured: a change that
had landed was invisible on screen until a manual reload, which is what a frame
discarded on a session-id mismatch looks like.

**The panel lists every configured target, and the model sees the same list.**
`targets_list` returns each target with this session's `writable` on its row, so
the panel and the model read one set of facts. What a row's switch changes is what
the model is *allowed to do*: flipping it calls `setWritable`, and the model reads
that. Listing a target is not itself a permission.

**The data says everything about a row; what a surface draws is the surface's
decision.** The panel draws what its 28px line holds. A service sending only those
fields would make tomorrow's surface join a second call, and the join is where the
two would disagree.

### 12.1 Browser channels

A browser cannot reach a Cordis service. Two channels exist and are chosen by
shape: **a fetch route** for request and response, and **a streaming fetch route**
for events.

**Requests and responses go over one fetch route**, registered with
`ctx.connection.fetch.register({ path, methods: ['POST'], requestBody: 'buffered', fetch })`
and called with the browser's own `fetch`. The envelope is
`{ ok: true, value }` or `{ ok: false, error: { code, message } }`.

**Why not the host's RPC channel.** Measured against dsh 0.2.2-rc.5: the
browser's `connection` handle carries `interactions`, `openWebSocket`,
`isLoopback` and `generation` — **and no `rpc`**. The typert path needs a
manifest on both faces whose generator cannot run in this repository (the
protocol package must be a workspace member; here it is a published dependency),
and a hand-written manifest then needs `zod` inside the browser bundle, because
the shell's module table carries only `react` and its own loader. A fetch route
needs none of that, and it is the mechanism this repository already ships:
`aishell-credentials` registers its credential routes the same way.

```
POST /api/aishell/connectors    { endpoint, payload }

endpoint              payload                              → value (on ok: true)
'list'                { session? }                         → { targets, connectors }
'busy'                { session? }                         → readonly string[]
'target/set'          { record, create? }                  → TargetRecord
'route/set'           { session, target, route, serviceRoute? } → TargetRecord
'target/remove'       { session, label }                   → null
'config/set'          { target, config }                   → TargetRecord
'credential/set'      { scope, via, value }                → { target, probe?, resource? }
'credential/ask'      { session, scope }                   → { collecting: boolean }
'probe'               { session, label }                   → ProbeResult | undefined
'resource/add'        { target, record }                   → ResourceRecord
'resource/remove'     { session, target, id, namespace?, kind? } → null
'discover'            { kind }                             → readonly DiscoveredAuth[]
'authorize'           { session, kind }                    → { value }
'writable'            { session, target }                  → boolean
'writable/set'        { session, target, writable }        → boolean
'handle/close'        { session, handle }                  → { closed, stopped }
```

**`session` is optional exactly where the call has nothing to authorize.** `list`
and `busy` draw the registry and a transient occupancy set; with no conversation
their rows carry `writable: false`, which is the registry's answer rather than
anyone's authority. `target/set` and `credential/set` are likewise unscoped: a
person editing their own registry acts as itself, and a credential's key names a
target rather than a conversation (§8.1). Every other endpoint names a session,
and the host checks that the session exists before acting for it.

**`busy` is a poll, not a subscription.** A `text/event-stream` holds a connection
from the browser's per-origin pool for as long as it lives, and a page with more
than one stream drains that pool. Which rows are busy is transient information —
worth a small request every couple of seconds, not worth a permanent connection.
The push stream over the host's multiplexed WebSocket carries the transitions;
this endpoint is how a panel that opened late recovers the state.

**The column is the success value, and only the success value.** A refusal is the
envelope's `ok: false` arm with its code. Writing failure into this table would
repeat it for every row and let one endpoint disagree with the rest about what a
refusal looks like.

**The handler dispatches on `endpoint` and always returns the envelope; it never
throws.** The host converts an uncaught throw into an `internal` failure, losing
the code the form matches on.

**Each endpoint's payload is the service method's arguments.** `resource/add`
carries `{ target, record }` — the target it is filed under and a record with a
`kind`, an `id`, a `protocol`, and an endpoint when the person knows one —
because that is what `addResource` takes. A payload that reshaped it would be a
second signature to keep in step.

**`resource/remove` names the key, not just the name.** §6.4's key is
`(kind, namespace, id)`, so a payload may carry `namespace` and `kind`; an id
alone matches the first entry and the framework removes exactly that one, never a
set. A removal of something the roster does not hold is `UNKNOWN_RESOURCE` rather
than a silent success — the store files onto an existing target and drops the
rest, so a method that answered the record it was handed would claim a write that
never happened.

**Every endpoint whose answer depends on a session names one; the configuration
ones name none where the fact is about AI Shell as a whole** — `route/set` is the exception
that proves the rule: it is configuration, but `setRoute` reads `writable` (§9.3),
so its answer does depend on the session and it names one.

**A named session is refused, not trusted.** The check is the host's own: live
via `ctx.sessions.get`, or persisted via `ctx.sessionQuery.readSession`. Live
alone is not enough — the shipped `SessionStore` holds only what this process has
opened, so a restored conversation would be refused during the window in which
the page is drawing its panel. A page may not act on a session that does not
exist: `writable` would read `false` for it, which looks like a working refusal
rather than a broken request.

**A denied write cannot ask the person from here.** Only the tool surfaces raise
the confirmation card; every endpoint below refuses. A page that could raise the
dialog and answer it would be granting itself authority. The configuration
endpoints are not an exception: they change no authority at all, and the page is
the person's own surface.

**Streams ride the host's own carrier, not a route of their own.** A
`text/event-stream` route holds one of the browser's **six connections per
origin** for as long as it is open, and it is single-subscriber. Measured: two
tabs, each with this stream plus the credential form's own, reached the limit,
and every later request — including the submit route a person needs in order to
answer — queued forever. Closing one tab made it work, which is the signature of
a full pool rather than of slow work.

So a stream is a **Remote stream** on `/api/remote.mux`: the host already carries
every event it has on one WebSocket per tab, multiplexed by channel, and a
package joins it by registering an endpoint with `ctx.typert`
(`typertGateway.claimsEndpoint` accepts any endpoint a package registers).
Measured end to end: a third-party stream endpoint, called by the browser over
the mux, delivered frames with **zero new HTTP connections**. One connection per
tab, shared with every other package, and no ceiling on how many tabs are open.

**A dropped carrier ends a logical stream for good, so the browser reopens it.**
Measured in the shipped gateway: `open()` is the only generator behind a generated
stream method and it has no supervisor — only the *physical* mux reconnects. A
socket loss therefore completes the `for await` and nothing pulls again. That left
the panel wrong rather than empty: `busy` is kept from the stream alone, so a row
whose `busy:false` frame never arrived showed "Operating" forever.

The reopen backs off (400ms doubling to 8s) and resets when an attempt delivered a
frame, so a host that is restarting is back quickly and one that is gone is not
polled every frame. **A reopen announces a gap**: the surfaces clear what only the
stream can restore and re-read their snapshot, which is the same recovery a cold
subscriber takes.

**A stream is lossy, and a late subscriber recovers by reading a state.** This is
the rule that makes the carrier safe, and it binds every stream here:

- The busy stream carries *transitions* only. A panel that opens late, or
  reconnects, reads its snapshot with `list` and then resumes listening — the
  recovery step is the one a cold subscriber takes anyway, and the snapshot and
  the events describe the same truth.
- The credential form stream carries *a question that is still open*, which is a
  state the host holds across a page reload. It has no route to read, so it does
  what §12.1 requires by replaying its live requests to each new subscriber.

**Nothing here returns a handle's channel.** No endpoint accepts or returns a
stream, so the rule of §6.2 holds across the browser boundary too.

#### The credential form stream

A connector asks for fields through the `aishell/credential-request` waterfall;
this is how the question reaches the browser, and how a person who clicked
"Update credential" is shown the form again.

| Frame | Meaning |
|---|---|
| `request` | `id`, `sessionId`, `title`, `schema` — a question nobody has answered yet |
| `settled` | `id`, `sessionId`, `outcome` — answered in *some* tab, so every tab withdraws what it drew |

**The schema crosses; the value never does.** The fields are a declaration, so
they are public by construction. The answer travels back on the submit route,
which exists for that one question.

**A request is replayed to every new subscriber, and a repeat open re-sends it.**
A request is a state — the host holds it until someone answers — so a tab that
subscribes after it was published must still learn about it. Without the replay,
a person who reloaded the page saw the form vanish while the host went on waiting
for an answer that could now only arrive from a card no page had drawn; measured,
every later click on "Update credential" was silent.

**A repeat open re-sends the request frame rather than a focus command.** Focusing
is a verb that only works on a card already in the document, so a bare "focus it"
frame cannot serve a tab that never received the request. The request frame can:
a tab that has the card brings it forward with the typed value intact, one that
never drew it opens it, and one showing a different conversation ignores it. One
frame, three states, each handled idempotently by the surface.

**Bringing a card forward is visible even when nothing moved.** A card already
scrolled into view and already focused makes both `scrollIntoView({ block:
'nearest' })` and `focus()` no-ops, so a second click would change nothing on
screen and read as broken. The card is therefore marked for one animation sweep —
a size-and-colour ring in `box-shadow`, so it survives a viewer who cannot tell
the accent from the card behind it, and it is dropped entirely under
`prefers-reduced-motion`, where the scroll and the focused field are the feedback.
The mark is an attribute removed and re-set across a frame, not a class, so a
second click while the first ring is still running restarts it instead of being
coalesced into silence.

### 12.2 What the person sees

The configuration page lists every target with a second line saying what is known
about its credential. **Five facts, five sentences, five remedies:**

| Row fact | Second line | What the person does |
|---|---|---|
| no credential | `No credential yet` | `⋯` → Update credential |
| stored, never probed | `Credential saved · not checked` | press Refresh |
| stored, no probe to run | `Credential saved · not checkable` | nothing; this connector has no probe |
| stored, probe could not conclude | `⚠ Credential unverified · checked 3 min ago` | wait, or press Refresh |
| stored, probe accepted it | the connector's identity — `AK ****9f2a`, or the account name a probe learned | nothing |
| stored, probe refused it | `⚠ Credential rejected · checked 3 min ago` | `⋯` → Update credential |
| connector not installed | `⚠ Connector not installed` | install it, or remove the target |

**"Not checked" and "unverified" are different rows.** The first has no probe
result at all; the second has one whose outcome is `unknown`. A person decides
whether to wait or replace based on that difference.

**"Not checkable" is the third row, and it is not a defect.** A connector that
declares no `probe` (§5.3) — the Kubernetes connector is one, because a kubeconfig
is only tested by connecting — will never move off `unverified`. Without this row
the page offers "press Refresh" forever and a person reads that as a broken
button. The row says what is true: this credential is checked when something
connects, and not before.

**"Unverified" never says "rejected".** `unknown` covers a network that is down, a
500, a TLS failure. Recording any as `rejected` sends somebody to a console to
replace a key that works.

**A target's `Resources` menu lists what it has reached**, with `+ Add` for a
resource known before anything has tried it. The two writes stay the two facts
they are: the roster says which resources exist, and the credential store says
what opens them.

**The two dialogs read `ConnectorSummary.roles` (§9.2), and that is what keeps
them apart.** "Add target" offers only connectors whose roles include `target`;
a `protocol`-only connector such as `aishell-dsh-mysql` is never offered there,
because a target of that kind would have no operations and no `connect`. The
resource credential form finds its fields by matching the resource's `protocol`
against the connectors whose roles include `protocol`, so a MySQL resource gets a
username-and-password form and a Redis resource a password-only one. It matches on
`protocol`, not on the resource's `kind`, because `rds` and `pod` both speak MySQL
and the form is the protocol's.

**The row renders from the event, not from the reply.** `writable/set` answers
whether the change was accepted; the row's state changes when `mode-changed`
arrives. Two writers for one fact is how the row shows a mode the gate is not
enforcing.

---

## 13. Storage

```
targets/index               JSON: [{ label, kind, description, identity?,
                                     route: [{ target?, resource, protocol? }],
                                     serviceRoute: [{ target?, resource, protocol? }],
                                     resources: [{ kind, id, namespace?, protocol?,
                                                   endpoint? }] }]
target/<label>              JSON, base64, in the credential store    — optional
resource/<target>/<id>      JSON, base64, in the credential store    — optional
resource/<target>/<ns>/<id> the same, when the resource carries a namespace
```

**The credential lives in `aishell-dsh-credentials-store`.** That package is
already in this repository and does what §5 assumes:

```ts
interface CredentialsStore {
  get(account: string): string | undefined
  set(account: string, value: string): void
  delete(account: string): void
  has(account: string): boolean
}
```

Synchronous per call with no cache, and it falls back from the OS keyring to a
fingerprint-encrypted file. A second backend here would be a second answer to
"where do secrets live", and the weaker of the two would be the one somebody used.

**The index is a plain file beside the credentials, under `$DSH_HOME`.** It is the
framework's own, written atomically — the whole array replaced per write — because
it is one small record read on every list.

**The index is the only place resources can be listed**, and that is why it
carries them: the credential store cannot be enumerated.

**`setCredential` writes two things, in this order: the credential, then its
identity.** After the store write succeeds, the framework calls
`describe(auth).identity` and puts that value on the index entry. A failure
between the two leaves a stored credential with an old identity — visible, and
repaired by the next write — rather than an index claiming an identity for a
credential that was never stored.

**`identity` is the one place plaintext touches a credential, and a connector
governs it.** `describe(auth).identity` is what the connector has decided is safe
to show — `AK ****9f2a`, not the key. So the index holds an identifier, and the
contract is that no member of it carries a value that would let somebody use the
credential.

**An unreadable index is an empty one, and a corrupt entry does not take the
others with it.** A truncated write or a hand edit is how it goes wrong. A reader
that threw would leave the plugin unable to list anything; a reader that dropped
the whole array on one bad entry would lose targets a person can see in the file.
So the parse is tolerant, and an entry that is not a record is skipped and logged.

This is the only store here that degrades rather than failing loudly. The
credential store must not — a missing credential is a fact, not a corruption —
and a job registry must not. The index is different because it is a cache of what
a person configured, and an empty list is a state the UI already draws.

**There is no write ordering to get wrong, because no write spans both records.**
`setTarget` and `setRoute` write the index; `setCredential` writes the credential.
A failure in either leaves the other as it was. Removal is credential first, then
index: a failure between them leaves a target with no credential — visible and
repairable — rather than a credential nothing points at.

**Routes live in the index, not in a file of their own.** They are what a person
configured, they are read on every `run` and `openChannel`, and they are small —
so a second file would be a second thing to keep in step for no gain. `endpoint`
is cached there too, because a hop's default address has to survive a restart;
the hop's own `endpoint` still wins (§2.4).

---

## 14. Extension

Two ways, and neither changes the framework.

### 14.1 A new kind of system

Implement `Connector`, declare `inject = ['connectors']`, call `registerConnector`
on mount. Nothing in `connectors` changes, because none of it names a kind.

**The checklist:**

1. Required members, plus whichever optional ones the system needs.
2. `enrollment` lists every enrollment the system actually supports, not the
   easiest one.
3. `parse` switches on `via` and normalizes to plain fields; `describe` is the one
   place deciding which authenticate and composing the identity.
4. Every operation states `readOnly` truthfully, and `concurrent` honestly.
5. Operation schemas stay inside the host's enforced subset, in the author-facing
   DSL.
6. `targetOps` is declared per kind, never from a stored account.
7. `connect` returns a capability object, never a stream or an address.
8. A connector that reaches a resource is a **transport**; one that speaks to it
   is a **protocol**. One needing both implements both.
9. **If the connector's service may be private, it declares `serviceAddress` and
   `run` takes an `upstream`.** A cloud API is public and neither is needed; a
   cluster's API may not be, and `serviceRoute` resolves its last destination from
   the one and hands its last stream to the other (§6.1, §9). A connector with
   both a public and a private installation declares both.
10. An operation that runs long declares `background: true`, and its `output`
    schema describes the envelope.
11. The credential is stored as content, and handed to an operation **only for
    its length**. Never as a path, because an agent that runs `bash` can read a
    path — and note the second half of that rule, which a temporary file would
    get wrong: **a file the operation reads is a file the agent reads too**, at
    the same absolute path, for the same lifetime. terraform here takes its
    environment from `spawn(env)`, which is the same exposure by a different
    route (`/proc/<self>/environ` under the same uid). The honest rule is
    narrower than the one this item used to state: **the credential is never
    written where anything but the connector can read it**, and a subprocess
    boundary is a scoping measure, not a security one. An AI Shell that needs
    the stronger property must isolate the agent's shell from the connector's
    process; this framework cannot enforce that.
12. Nothing describing a *request* — a region, a project, a namespace — goes in a
    credential. Those are operation arguments.

### 14.2 A new way to obtain a credential

Add a member to `Enrollment`, implement it once in `connectors`. This is the only
change that touches the contract, and it touches it in one place.

---

## 15. Host requirements

```ts
export const inject = ['tools', 'connection', 'jobs']
```

| Service | For | Required? |
|---|---|---|
| `tools` | the tools listed in §9.4 | **yes** |
| `sessions` | `session/disposed`, and the store a named session is checked against | **no** — read through `ctx.get`; a host without it takes a name as given |
| `connection` | the RPC channel and the event stream | **yes** |
| `jobs` | `background` operations | **yes** — an AI Shell without a registry cannot host one, and failing at load beats failing at the first `terraform apply` |
| `audit` | the trail | **no** — `ctx.get('audit')` answers `undefined` |
| `systemPrompt` | a section naming the tools to the model | **no** — deferred behind `ctx.inject(['systemPrompt'], …)` |
| `userQuestions` | the card a configuration change raises (§4.2) | **no** — `ctx.get('userQuestions')`; absent, the change is refused |
| `agents` | the fallback that names a tool call's Agent | **no** — `ctx.get('agents').currentInitiator()` |

**`userQuestions` and `agents` are read through `ctx.get`, not injected**, and
that is the `audit` rule rather than the `systemPrompt` one: both are consulted
during a call and neither contributes something that must be withdrawn.

**The configuration card needs an Agent, and a tool call already has one.**
`exec.agent` is the Agent serving the conversation, and the card renders in that
conversation, so the tool hands it to `ctx.userQuestions.ask` directly. `agents`
is not needed for the card at all: it supplies `currentInitiator()`, the
fallback for naming the *session* when a dispatcher dropped `exec.agent` — the
host gives those two ways to name a caller, and a tool call's Agent is the one a
gate cannot do without. Measured: a real `targets_list` arrived with `exec.agent`
undefined and the initiator answered instead.

**A required service missing fails the plugin at load**, which is the place to
learn it. An optional one is read through `ctx.get(…)` and the call site handles
the gap.

**`systemPrompt` is the exception to that `ctx.get(…)` rule, and
`aishell-brand` shows why.** A passive read is fine for a value consulted during a
call — `ctx.get('audit')` — but a prompt section is a *contribution*: it must be
withdrawn when the service goes away, and re-added when a later mount brings it
back. `ctx.inject([...], scope => …)` gives exactly that lifetime, for the reason
`packages/aishell-brand/src/prompt.ts` records: the sections are an enhancement,
and an AI Shell without a system prompt should lose them rather than fail to
mount.

**Two details from that same file apply here and are easy to get wrong.** A
section's `text` is interpolated by default, and a `{{` that is not a known
variable makes assembly throw **inside the agent step, where nothing catches it**
— so prose that carries no variables sets `interpolate: false`. And a section's
`order` is resolved through `getSectionOrder(name)` rather than spelled as a
number, because the slots belong to the framework.

### 15.1 Dependencies inside this repository

```
aishell-dsh-oidc   aishell-dsh-connectors          ← both optional, both unbuilt
                          ▲   ▲   ▲        type-only imports
                     huaweicloud  k8s  aliyun
```

**The AWS-style OAuth packages are not in this repository yet, and nothing here
depends on them being there.** `aishell-dsh-oidc` is drawn above as a shape, not
as a package: it owns OIDC discovery, PKCE, the device grant and ID token
validation (§9.5), it is optional, and every part of this design works without it
— the only thing lost is the `actor` on an audit record.

**So AI Shell has exactly one identity today, and it is unnamed.** The
`actor` field is read from `ctx.get('oidc')?.identity()?.subject` (§11.1), and
until that service exists the read answers `undefined`. **An audit trail written
now therefore records every action as anonymous** — which is honest and is what
`undefined` already means (§11.1: "a fabricated attribution is worse than an
honest gap"), but it is worth stating plainly rather than leaving a reader to
discover it from a trail with no names in it.

**When the login arrives, nothing in the contract changes.** `Identity` already
has the shape the trail needs — `subject`, `email`, `groups` (§9.5) — and the
`actor` read is a chained `?.` that starts answering instead of stopping. A
connector that wanted to offer OAuth would declare an `Enrollment.oauth`, and a
single-connector implementation of it can live in that connector until a second
one needs it; extracting it into a shared package is a later, mechanical move.

**`aishell-dsh-credentials` is a dependency of this design, not a sibling.** It
already ships the credential-form mechanism this framework needs — the volatile
settings field the browser subscribes to, the request token, and the
one-request-per-process rules §9.4 states. Reimplementing it here would be a
second answer to "how does a person type a secret without it entering the
transcript", and the two would disagree the first time one of them changed.

**Providers import types, not code.** `import type { Connector }` disappears at
compile time.

**Registration runs the other way.** A provider reaches `ctx.connectors` at
runtime through the Cordis service merge; `connectors` never resolves a package
name.

**No provider imports another provider.** The one thing that would create such an
edge — a cloud-neutral terraform package — is deliberately not built.

---

## 16. Lifetimes

### 16.1 A handle

| Moment | What happens |
|---|---|
| created | `openChannel` returns; no probe, no refresh |
| used | every `exec` re-reads the credential; the TTL is extended |
| running | **the TTL does not expire while an operation is in flight** |
| job running | a background operation's handle stays open until its job settles |
| idle | closed by its TTL, **15 minutes** after the last operation finished |
| session disposed | `session/disposed` lets in-flight work settle, then closes every handle it opened |
| target removed | its jobs are stopped and awaited and in-flight operations settle, then every handle pointing at it is closed |
| connector unmounted | its jobs are stopped and awaited, then every handle that connector spoke for is closed — by **kind** for a target type, by **protocol** for a protocol connector, since a handle's protocol is the roster entry's |

**The disposer a connector's registration returns is awaited**, because the
registration is a Cordis effect and a `void`-ed promise is invisible to the
framework: a reload would race the next generation of the same connector against
handles the previous one still holds. It also covers protocol-only connectors,
which hold the sockets their handles sit on and which an early `kind === undefined`
return skipped entirely.

**Every teardown waits for work in flight, and that is one rule rather than four
decisions.** A handle can end five ways — its TTL, `targets_close`,
`session/disposed`, its target being removed, its connector unmounting — and each
of them tears down something an operation may be running on. Tearing a channel out
from under a running operation fails that operation **with an error about the pipe
rather than about its work**, and writes a failure into the trail that nobody
caused.

**The rule states it once so the five cannot drift apart.** No teardown path — a
call, an event, or a timer — begins closing channels while an operation is still
running on them. What differs between the paths is only **which** work must
settle: a close waits for the operations on that handle, a target removal waits
for every operation on that target, and a session disposal waits for everything
that session started. The wait is the same wait.

**A deadline is deliberately absent, for the reason §9.3 gives about
`closeChannel`.** The parties on the other side are a person and a network; a
number would be a guess, and cutting a `terraform apply` off at thirty seconds is
worse than making a teardown wait. The wait ends on a definite event — the
operation settles, or the connector's `cancel` returns — never on a clock.

**A job whose connector is gone cannot be restarted**, and there is nothing to
restart it with: the code that spoke to the system is what unmounted. The trail
records `op.finished` with `failed` and the reason, and the person sees the work
did not complete. That is the honest outcome — a job resumed by a later mount
would be resumed by a different build of the connector than the one that started
it.

**Fifteen minutes**, not five: a person investigating reads, thinks, and reads
again, and a handle that dies mid-thought makes them start over.

**An operation in flight holds the handle open regardless of the TTL.** A
`terraform apply` of a real network takes tens of minutes, and a TTL measured from
the last *completed* operation would kill the tunnel underneath one still running.
The idle clock starts when an operation settles.

**A handle is not one socket, and `Handle.channel` is not a count of them.**
`channel` is the last connector on the chain — the one whose `ops` `exec` offers —
and the channels underneath it are the framework's own, kept in the order they
were opened (§6.2). A handle through a bastion holds the SSH channel, the
port-forward, and the protocol's session; one with a hop chain holds one per hop.
So the cost is a small multiple of the handle count, and the TTL still reclaims it
whole — closing the stack in reverse, all the way down.

**One sweep, not one timer per handle.** The framework keeps each handle's idle
deadline as a timestamp and runs a single interval that closes every handle whose
deadline has passed. A timer per handle would be one live object per connection
for a number that is usually zero, and a handle created and closed in a loop
would leak a timer every time something went wrong in cleanup.

The interval is short relative to the TTL — a sweep every minute against a
fifteen-minute deadline — because the cost of a sweep is reading a map, and the
only thing a longer interval buys is handles that outlive their deadline by that
much longer.

**Concurrent handles are not capped.** What bounds the count is the TTL. A cap is
worth adding only if a real AI Shell is observed exhausting something, and then
the number comes from that observation.

### 16.2 A credential

| Moment | What happens |
|---|---|
| the target is created | nothing; `credential` is `absent`, no probe runs |
| written | `parse` validates, then `probe`; `verified` or `rejected` |
| probe answers `rejected` | kept, state `rejected` — the system refused it |
| probe answers `unknown` | kept, state `unverified` — nothing was decided |
| the connector has no `probe` | `unverified`, with no probe on record |
| an operation runs | read inside the per-target lock, refreshed if the connector says so |
| an operation finds none | `NO_CREDENTIAL`, before anything reaches the system |
| an operation reports refusal | state becomes `rejected`, announced before the result |
| probe re-runs | on Refresh, and once after a write — not on a timer |
| a store write fails | nothing changed: the previous credential stays, the answer is `write-failed`, and the row shows what it showed before |
| removed | credential file first, then the index entry |

### 16.3 A target

| Moment | What happens |
|---|---|
| added | the index entry is written. **No credential involved** |
| edited | `description` may change; **`label` may not** |
| removed | **its jobs are stopped and awaited and in-flight operations settle**, then its resources' credentials, one key each, then its own credential, then the index entry, then its handles; every session's `writable` entry is dropped |

**Stopping the work comes before deleting anything, and it is the same rule
unmount uses.** §16.1 says a connector's jobs are stopped and awaited before its
handles close, because tearing a channel out from under a running operation writes
a failure into the trail that nobody caused. A target removal would otherwise be
that failure twice over: the operation is still running, and the credential it
re-reads on its next step (§5.4) is gone. It would end with an authentication
error, and a person reading the trail afterwards would conclude the credential was
wrong rather than that they had removed the target.

**Removing a target deletes every resource credential under it, one at a time.**
The store has `delete(account)` and no prefix operation (§9.2), so there is no
way to say "everything under `resource/hw-prod/`" — the framework walks the
index's `resources` list and deletes each key by name. The list is accurate
because every enumeration files into it (§6.4), which is what makes this
possible at all.

**Skipping that step would be unrecoverable.** The credential store cannot be
enumerated, so a key whose target has been removed is a key nothing can ever find
again: it stays in the keyring until somebody deletes it by hand, and nobody
knows it is there. The order is resources first, then the target's own record —
each delete makes the index slightly more wrong than the state it describes, and
the index is the last thing removed, so a failure part-way leaves names still
pointing at what is left.

### 16.4 A background operation

| Moment | What happens |
|---|---|
| the call returns | the job is registered and running |
| running | the connector appends; model and panel read with separate cursors |
| the session is disposed | the registry cancels and awaits it |
| the person stops it | `job_kill` reaches the registry; the connector's `cancel` runs |
| it settles | `op.finished` recorded; the model is notified |
| the process restarts | the job is gone — process state, like a handle |

### 16.5 A session's authority

Memory only. A restored conversation starts at the AIShell instance's `startupPosture`
and holds no grants of its own: persisting them would restore write access a
person granted in a conversation that has ended, and there is no surface that
reviews them.

---

## 17. What this design does not solve

- **Network isolation.** The framework does not stop an agent reaching the
  internet. Its guarantee is narrower: the agent has no credential, so it cannot
  authenticate to the systems these targets describe.
- **A compromised connector.** A connector runs in the host process and can reach
  the store if written to. The defence is review, not a runtime boundary.
- **A cloud whose API a person has not configured.** A target needs a credential;
  without one the operations fail with the cloud's own message.
- **A resource kind that two connectors could claim.** A connector may declare
  the resource kinds it opens (`connectFor`), and a declared kind is global: the
  cloud files the pods inside its clusters as `huaweicloud-cce-pod`, so a Kubernetes target's
  `pod` and the cloud's `huaweicloud-cce-pod` are two names rather than one name in two
  contexts. What remains unsettled is one resource enumerated by two targets: the
  roster files it under whichever target listed it last, and a hop names the
  holder explicitly to read the other.

### 17.1 Where the design is not standard

- **The tool surface.** This framework's own protocol between the model and the
  connectors — including `targets_route`, which states AI Shell's topology in
  a vocabulary nothing else uses. No external standard covers it.
- **`readOnly` on an operation.** A declaration by the connector. The framework
  trusts and records it; it does not verify it.
- **The permission model.** `(session, target)`, with an AIShell posture as the
  default and per-target grants and revocations on top (§4), is this design's
  answer. Nothing in the industry names authority this way: sandbox policy is per
  process, cloud STS is per credential, and neither expresses "this conversation,
  this account".
- **Two acts, two authorization schemes.** The industry's permission models are
  per process (a sandbox), per credential (cloud STS), or per call (an approval
  prompt). None of them separates "operate this system" from "configure the tool
  that operates it", and that separation is what lets a read-only conversation
  run an investigation while a person still decides what the tool points at
  (§4.1, §4.2).
- **Splitting a target's reachability into `serviceRoute` and `route`.** The
  industry convention is one hop notion (`ProxyJump` for SSH, a tunnel per
  endpoint for `kubectl`). Two lists here exist because a target has two faces
  that can sit on different networks, and naming both beats a rule that infers
  which one a person meant.
- **Handing `run` a stream.** `kubectl --server` and a local port-forward are the
  standard way to reach a private API server; `upstream` in `run` is that pattern
  moved into the connector, and no protocol standard defines it.

---

## 18. Open questions

1. **Group-based target visibility.** The identity carries groups. Whether a
   target may declare "only this group may see me" is not decided.
2. **Audit retention.** Where the trail goes and how long it is kept belongs to
   `aishell-dsh-audit`.
3. **Local terraform state.** Settled: both are offered, and the choice is the
   person's. The state's address is one URI — a path or `file://` for a file on
   this machine, `obs://bucket/key?region=…` for a shared store — and the
   difference is visible in the deployment's configuration rather than in a
   behaviour nobody wrote down. A local state is enough when every operation on
   the deployment comes from one machine; a second machine reads it as empty and
   re-creates everything, which is the cost of not using the store.

   **A refresh corrects a state that has drifted.** Both `plan` and `apply` read
   the system before deciding, so a state left behind by a moved deployment is
   corrected rather than trusted — measured: a copy that named a resource its
   system no longer had read as "no changes" after the refresh. Changing where
   the state lives is still confirmed by the person, because the first plan
   against a new empty location proposes creating everything.
4. **A credential the agent cannot read at all.** §14.1 item 11 states the
   exposure honestly: an env var and a temporary file are both reachable by a
   shell the same uid runs. Whether AI Shell should isolate the connector's
   process from the agent's shell is a configuration question this framework cannot
   answer alone.

---

## 19. Protocol inventory

| Where | Protocol | Standard |
|---|---|---|
| Model → operation arguments | JSON Schema (host's enforced subset) | JSON Schema |
| Person → OIDC provider | OAuth 2.0 authorization code + PKCE | RFC 6749, RFC 7636 |
| Native app redirect | loopback redirect | RFC 8252 §7.3 |
| Provider metadata | OIDC discovery | RFC 8414 |
| No-browser login | device authorization grant | RFC 8628 |
| ID token | JWT, validated against JWKS | OpenID Connect Core §3.1.3.7 |
| Token renewal | refresh token grant | RFC 6749 §6 |
| Logout | RP-initiated logout | OpenID Connect RP-Initiated Logout 1.0 |
| SSH tunnel, if used | SSH connection protocol | RFC 4254 §7 |
| SOCKS proxy, if used | SOCKS5 | RFC 1928 |
| Kubernetes port-forward / exec | Kubernetes API subresources | Kubernetes API reference |
| Long operation → model | host job registry (`ctx.jobs`) | host-internal |
| Model → person, one question | host question surface (`ctx.userQuestions`) | host-internal |
| Browser ↔ host, request/response | fetch route (one path, POST envelope) | host-internal |
| Browser ↔ host, event push | Remote stream over the host's multiplexed WebSocket | host-internal (`/api/remote.mux`) |
| Cloud API requests | vendor request signing | **vendor-private** |
| AK/SK entry | none | **no standard; declared by the connector** |
| kubeconfig | none | **kubectl convention, not a standard** |
| Credential form schema | schemastery, serialized | **host-internal** |
| Terraform state | backend configuration | terraform convention |

The rows marked as having no standard — or a vendor-private or host-internal one
— are why providers exist as separate packages.