# @huaweidevtools/aishell-dsh-oidc

Replaces the browser login with the identity provider's own.

## Summary

DSH's default browser authentication is a launch token the process prints once:
whoever holds that URL is the owner, and the process cannot tell two browsers
apart. That is the right answer for a harness one person runs on their own
machine. This plugin answers a different question — **who is this browser**,
according to an OpenID Connect provider — and registers that answer in
`connection.authentication`, the registry DSH admits every request through.

Once a browser signs in, everything follows: the API bridge, the exact fetch
routes, the websocket upgrade and the index page all reach a Peer. Each of them
is admitted on this session rather than on the process launch token.

## Configure

```yaml
- id: aishell-oidc
  name: '@huaweidevtools/aishell-dsh-oidc'
  config:
    issuerUrl: https://login.aishell.openbuildlab.com   # the default
    clientId: aishell-dsh
    scope: openid email profile offline_access
    endSessionOnSignOut: true
    sessionHours: 12
```

| Field | Default | Meaning |
|---|---|---|
| `issuerUrl` | `https://login.aishell.openbuildlab.com` | The issuer's identifier. Every endpoint comes from its discovery document. |
| `clientId` | `aishell-dsh` | The client registered with the issuer. Must match the `client_id` of the row registered there. |
| `scope` | `openid email profile offline_access` | `openid` is added when the configured value omits it. `offline_access` is what makes the bearer token renewable — drop it and `accessToken()` starts answering `undefined` an hour after sign-in. |
| `endSessionOnSignOut` | `true` | Send the browser to the issuer's end-session endpoint on sign-out, when it publishes one. |
| `sessionHours` | `12` | How long one signed-in session lasts. |

Register the client as a **public** client (`native` or equivalent) with this
redirect URI:

```
<scheme>://<host>/aishell/oidc/callback
```

PKCE protects the code, so no client secret is configured or shipped. An issuer
that requires a confidential client has no place here: a secret inside a build
is a secret everybody holds, and this package deliberately does not accept one.

## Surfaces

| Path | What it does |
|---|---|
| `/aishell/oidc/sign-in` | Starts one authorization and sends the browser to the issuer. |
| `/aishell/oidc/callback` | Verifies the ID token, signs a session cookie, returns the browser to the application. |
| `/aishell/oidc/sign-out` | Clears the session here, then optionally at the issuer. |

A page request with no session is redirected from `/` to sign-in, so the first
thing a person sees is the issuer's own login rather than a bare 401. API calls
and upgrades keep the framework's refusal instead: a fetch that followed a
redirect would land on the issuer's HTML, and an upgrade cannot follow one.

### Why none of these is a route

All three paths — and the redirect from `/` — are answered on the
`webserver/request` waterfall, never through `webServer.register`. Connection's
trust fence refuses a request carrying `Sec-Fetch-Site: cross-site` before any
route is matched, and `auth: 'anonymous'` does not exempt a route: the fence is
applied ahead of the policy.

Every one of them lies on the same navigation chain. The issuer redirects the
browser to the callback from its own origin; the callback navigates to the
application; the application sends a session-less page to sign-in. The browser
labels that whole chain cross-site. A callback registered as a route answers
403 on every real sign-in — after the issuer has already spent the
authorization code.

The waterfall runs ahead of dispatch, so a listener that answers there never
reaches the fence. Anything it does not answer itself — `next()` — does reach
it, which is why the callback does not reply with `303 Location: /`: that
redirect would be followed as part of the issuer's navigation and refused.
It answers with a same-origin page that replaces its own location instead.

## The credential the browser holds

A session signed by this plugin — `HttpOnly`, `SameSite=Lax`, `Secure` when
the listener serves TLS, name `aishell-oidc-session`.

`Lax` rather than `Strict`: the cookie is minted on the issuer's redirect, and
the page that response serves immediately navigates to the application. That
navigation started at the issuer's site, so `Strict` withholds the cookie and
the application would be served without a session. `Lax` sends it on top-level
navigations only; cross-site POSTs and subresource requests still never carry
it.

The issuer's ID token is verified once, at the exchange: signature against the
issuer's published keys, then `iss`, `aud`, `exp`/`iat`, and the `nonce` this
plugin sent. It is **not** what the browser keeps. It lives an hour, it is not
revocable by this AI Shell, and re-verifying it on every request would put the
issuer in this server's request path. The session this plugin signs instead
expires on `sessionHours` and a sign-out clears it immediately.

## The bearer token, for the issuer's other services

A person who signs in here is also authorised to the issuer's own resource
servers. `ctx.oidc.accessToken()` answers with that credential:

```ts
const token = await ctx.get('oidc')?.accessToken()
// token.token     → present as `Authorization: Bearer <token.token>`
// token.expiresAt → milliseconds, or absent when the issuer stated none
```

It is stored in the credential store, because it outlives the process, and it
is cleared on sign-out. An expired token is renewed with the refresh token
grant before it is returned.

**Renewal is serialized, and that is not an optimisation.** This issuer rotates
on every refresh and treats a re-presented token as a replay, revoking the whole
authorisation family when it sees one. Two concurrent renewals would not merely
race — the loser's replay would end the session both callers were trying to
keep. Every caller shares one in-flight renewal.

The chain is long-lived but it is not eternal: the refresh token lives 30 days
and is replaced on each use, a refused renewal is reported rather than retried
(the pair is dropped from the store at that point), and the person or an
administrator can revoke it at the issuer at any moment.

## What it does not touch

A target's credential is the target's, a session's authority is the session's,
and an AI Shell mounted without this plugin loses only the actor on an audit
record. The service this package provides answers one question:

```ts
interface OidcService {
  identity(): Identity | undefined
}
```

`Identity` carries the subject, the issuer, the expiry, and whatever profile
claims the issuer asserted — `email`, `name`, `groups`. It is read at
record-writing time, never captured when work started: a background operation
settles minutes after it began, and the person may have signed out in between.
An AI Shell where nobody has signed in answers `undefined`, and the record goes
out with no actor rather than a fabricated one.

## Requirements

`connection`, `connection.authentication` and `webServer`. The registry arrived
in DSH 0.3.0; before it, the verifier was a field private to the connection
service that no plugin could reach, so this package does not load on an older
host rather than pretending to be a login.

## Where the actor comes from

`ctx.oidc.identity()` answers for the last admitted request. The seam is read
while an audit record is written, with no request object in hand, so the last
verified cookie is the only answer available — exact while one person is using
the AI Shell, which is what one AI Shell is.