# @huaweidevtools/aishell-dsh-mysql

MySQL as a protocol connector: it wraps a stream a transport produced and offers queries on the channel.

## What it registers

One connector, into `ctx.connectors`. It registers no tools of its own: the
model reaches it through `targets_run` and `targets_connect`, so nothing in the
tool surface is shaped by which systems are installed.

## The operations

`sql` (writable, serialised — a cursor over several calls holds state on one connection) and `tables` (read-only, serialised — its default answer reads the connection's current schema).

**`sql` is declared writable, and that is a statement about what it cannot know.** The statement is the caller's text, and this connector has no way to decide what it does: a `SELECT` may call a stored function that inserts, a `WITH` clause may end in `UPDATE`, and a keyword-based classifier is a guess that fails in the permissive direction. So a read-only session does not run statements against this connector at all, and reads a database only when write access has been granted — the honest trade, where the alternative is inspecting databases by accident.

The result keeps both shapes under one key: `mysql2` answers rows for a statement that selects and an affected-row header for one that changes data, and a caller reads whichever came back.

**The schema is the connection's, chosen by `USE`, not a credential field.** A statement with no `params` goes over the text protocol and one with `params` over the prepared protocol; `USE` is one of the statements the prepared protocol refuses (`ER_UNSUPPORTED_PS`), so the text path is what makes it sendable. `tables` defaults to the connection's current schema and takes `schema` to ask about another without moving off it; a connection in no schema is refused with `NO_ENDPOINT` rather than answered with an empty list, because `= database()` against `NULL` matches nothing and would read as a confident "no tables here". The credential holds the user and the password, because a schema on it would split one password across as many credentials as the server has schemas.

**A read-only session therefore reads whatever schema the server's default puts the connection in**, and cannot move it: `USE` is a statement, and every statement here needs write access for the reason above. Naming `schema` on `tables` is the one read that reaches another schema without a write.

## What it does not do

- Read the credential store. The framework hands it the credential its edge is
  authenticated with, and it never goes looking for another.
- Register tools, or know about another connector.
- Dial anything a transport gave it. It speaks MySQL on a stream another
  connector opened, and nothing in a `mysql://` address is a way in.
- Declare a `kind`, a `connect` or a `serviceAddress`: this is not a target type,
  nothing offers it in the add-target dialog, and it cannot open an edge of its
  own — a route through a bastion is the framework's business (§2.2).
- Declare a `probe`: whether a password works is decided by the handshake when a
  channel opens, which is the only moment the server can answer.

## Details

- Its `connectStream` wraps the stream it is handed in a MySQL session. `mysql2`
  takes that stream as `connection.stream` and completes the handshake over it
  instead of opening a socket of its own, which is what lets a database behind a
  bastion be reached through the channel.
- The handshake runs before the channel is returned, so a wrong port or a host
  that is not MySQL refuses at the hop — where the message can name the
  connection — rather than at the first statement, where it would name SQL.
- `describe` answers the user name as both facts: it is which credential this is
  and who it acts as. The password never appears, not even a fragment — the
  identity is stored in plaintext in the index (§13). The schema is not part of
  it, because it is not part of the credential.
