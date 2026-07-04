# LESSONS.md

A growing knowledge base for this project: the concepts I've understood (in my
own words, earned by hitting the problem), and how real production systems solve
the same thing. `PROGRESS.md` tracks *status*; this file is the *keeper*.

Each lesson is tagged with the milestone that taught it.

---

## Concepts learned

### L1 — Local-first inverts the write path `[M1]`
The network is not *in* the write. A write commits to the client's own database
**first** and is reconciled with the server **later, in the background**. The
user-facing write succeeds even with the server offline. "Sync" is a separate,
after-the-fact process, not part of saving.

### L2 — The `pending` flag is client-only `[M1]`
`pending` vs `confirmed` is a fact about a *relationship*: "have I told the server
yet?" Only a client can be unsure of that. The server is never "pending" — it's
the thing everyone else is pending *on*. This is why the client and server tables
legitimately have different columns: the client carries sync bookkeeping the
authoritative server has no use for.

### L3 — Client-minted ids do two jobs at once `[M1]`
A client-generated id (UUID) is one decision with two payoffs:
1. **Offline writes** — no round-trip to the server to obtain an id.
2. **Idempotency key** — the stable id lets the server recognize a *replayed*
   write and dedupe it. No separate dedup mechanism needed.

### L4 — A push must be idempotent (retries are guaranteed) `[M1]`
Networks *will* drop acks: the server commits, the client never learns it, so the
client correctly retries. A naive `INSERT` on a duplicate primary key throws →
500 → the client never confirms → the row is wedged on `pending` **forever** (a
"poison pill"). Fix: make a duplicate id a *success*, not an error
(`INSERT OR IGNORE` / `ON CONFLICT(id) DO NOTHING`). **Correct-looking code that
isn't safe to run twice is broken.**

> Limitation to revisit: this idempotency only dedupes *creates* (PK collision).
> When writes become *edits* (M3), "already exists → ignore" is not enough — I'll
> need to decide which *version* wins.

### L5 — A cursor makes sync resumable and incremental `[M2]`
Instead of re-downloading the world, a client carries **one number** (its cursor)
meaning "I've seen everything up through here," sends it as `since`, and gets back
only `version > since`. The cursor must be **persisted durably on the client**
(each process run starts cold) and read from local storage — never passed as an
argument.

### L6 — Apply-on-pull is confirmed + idempotent `[M2]`
Rows arriving from the server are straight from the source of truth, so they're
`confirmed` on the receiver (never `pending`). And a delta can be re-delivered (a
retried pull), so applying it must be safe to repeat — the M1 idempotency lesson,
now on the *read* path (`INSERT OR IGNORE`).

### L7 — A cursor is only as correct as the ordering under it `[M2]`
`SELECT MAX(version)+1` per transaction is **not** a safe monotonic sequence under
concurrent writers: two writers read the same max → duplicate versions; writers
commit out of order → a lower version becomes visible *after* a client has passed
it. An exclusive `> since` cursor then drops that row **permanently and silently**
(no error, no warning). Proved it by inserting a second `version=1` row after a
client had advanced to cursor 1 — invisible forever. The delta-sync model requires
the version sequence to be **unique, gap-free, and handed out in commit order**.
A single-process server hides this by accidentally serializing writes; a real one
won't.

### L8 — Edits need an upsert on every hop `[M3]`
`INSERT OR IGNORE` dedupes *creates* only. An edit to an id that already exists
must **upsert** (`ON CONFLICT(id) DO UPDATE`) — on the server push *and* on the
client apply. Miss either and the edit is silently dropped while still looking
successful. Corollary: **never advance a cursor past a change you didn't actually
apply** — a no-op apply plus an advancing cursor loses data forever.

### L9 — LWW's "last" is a lie you choose `[M3]`
"Last write wins" never means "last actually edited." It means either
last-to-*arrive* (network timing) or max-*timestamp* (clock skew) — both arbitrary.
Timestamps just move the arbitrariness from the network onto unsynchronized
physical clocks (not timezones — epoch ms is UTC; clocks drift and even run
backwards). LWW trades data loss for simplicity. If loss is unacceptable you need
conflict *detection* (version vectors) + a *merge* policy (CRDT or human), or a
server-assigned total order.

### L10 — Edits without upsert: append events, don't mutate `[M4]`
Supporting edits does **not** force upsert/LWW back — that only happens if you
model an edit as *mutating the row in place* (→ straight back to M3: a shared cell,
lost updates, clock skew). The append-only alternative: an edit is a **new appended
record** referencing the original, and the current value is **derived by folding
the log** ("latest edit for X wins"). Sync stays plain `INSERT OR IGNORE` and
conflict-free; the "which edit wins" decision moves from **write-time** (annihilate
the loser) to **read-time** (fold with *full information* — LWW / keep-both /
merge), and **nothing is ever destroyed**. This is **event sourcing** — how Git
(commits append-only, "current" derived), CRDTs (an op-log you fold), and
collaborative editors work.

The architectural fork (relevant to the work project):

| | mutable rows | event log (append-only) |
|---|---|---|
| sync | upsert + conflict resolution on the wire | plain append, conflict-free |
| reads | trivial (row *is* the state) | fold the log to derive state |
| conflicts | resolved by **losing data** | resolved at read time, **losing nothing** |
| cost | easy to start | more read-side machinery |

"Append-only can't do edits" is false — it represents an edit as *more history*
instead of *overwriting history*. Upsert only returns if you opt out of that.

### L11 — Append-only protects the *set*, not the *order* `[M4]`
Append-only guarantees no event is lost — but says nothing about **order**. Sort
the log by a wall-clock `created_at` and you re-import M3's clock skew: a
slow-clocked device stamps its events in the past, so they sort *earlier* than they
happened. The subtle trap: this is **consistent** (every replica agrees, via a
deterministic sort) but **incorrect** (the agreed order contradicts causality) —
**consistent ≠ correct**, and consistent-but-wrong is the scariest kind of bug. A
server-assigned monotonic `version` *is* skew-free, but it encodes **sync order**,
not **authoring order** (write first, sync later → higher version). To order by
authoring/causal intent without trusting wall clocks: **logical clocks** — Lamport
(causal total order), **Hybrid Logical Clocks** (human-readable *and* causal;
CockroachDB), vector clocks (detect concurrency).

---

## How real systems solve these

### Optimistic mutations + idempotent server (`[M1]` → Replicache)
Replicache is almost exactly this model, formalized:
- Each local change is a **mutation** with a **client-assigned mutation id** that
  increments monotonically per client.
- Mutations are applied **optimistically** to a local store (my `pending` write),
  queued, and sent to the server via a **push** endpoint.
- The server tracks a **`lastMutationID` per client** and ignores anything it has
  already processed. This generalizes my `INSERT OR IGNORE`: because it's a
  per-client counter rather than a PK collision, it makes *any* mutation
  idempotent (updates and deletes too, not just inserts) — and preserves order.

Linear uses the same shape: optimistic writes against a local object graph, each
change carrying a client-generated id, reconciled against an authoritative server.

### Pull / delta sync via a cursor (`[M2]` → Replicache "cookie")
Replicache's **pull** endpoint takes an opaque **cookie** — a cursor representing
"the last state the client has seen." The server returns only the delta since that
cookie, plus a new cookie. That's exactly my `since` → `{ projects, cursor }` loop.

### Safe version ordering — fixing L7 (`[M2]` → space version / watermark)
The hard part real systems actually invest in: making the version sequence
trustworthy under concurrency.
- **Replicache** advances a single **space version** (a per-sync-space counter)
  *atomically inside each mutation's transaction*, and stamps each changed row
  with it. Because the bump is serialized with the write, there are no duplicates
  and no out-of-order-below-the-cursor gaps.
- **Plain `serial`/sequences aren't enough.** A Postgres sequence hands out unique
  numbers, but a txn can grab `5`, another grab `6` and commit first; a reader
  watching "max committed" advances past `5` before it lands → same gap as L7. So
  you also need either a **serialized version authority** or a **safe watermark**:
  only serve versions below the point where no in-flight transaction can still
  commit (track min in-flight xid / snapshot boundaries).
- **Linear** assigns a per-workspace incrementing **sync id** on a transaction log
  in a serialized way; clients track `lastSyncId`. Same principle: one authority,
  total order, no gaps.

### Conflict resolution beyond LWW (`[M3]`)
Ways real systems avoid LWW's silent data loss:
- **Logical clocks** — Lamport timestamps and **Hybrid Logical Clocks (HLC)** order
  events by causality (physical time + a logical counter), so you don't depend on
  synchronized wall clocks. Used by CockroachDB and many local-first stacks.
- **Version vectors / vector clocks** — per-replica counters that let you *detect*
  concurrent edits instead of silently picking one (Dynamo, Riak, git). Then you
  merge or surface the conflict to a human.
- **CRDTs** — data types that merge deterministically and losslessly (LWW-Register
  with an HLC; richer text CRDTs like Yjs/Automerge keep *both* edits).
- **Server-assigned total order** — Replicache/Linear order mutations at the server
  (a single serialization point), so client clocks are irrelevant; the losing
  client learns the outcome on its next pull. Deterministic, though still lossy for
  a true concurrent edit (predictably so).

---

## Reference reading (primary sources)

- **Replicache docs** — the clearest write-up of optimistic mutations, per-client
  mutation ids, and push/pull with a cookie cursor. <https://doc.replicache.dev>
  (see "How Replicache Works" / "Sync Details").
- **Linear sync engine** — Tuomas Artman's talk "Scaling the Linear Sync Engine"
  and the Linear engineering blog. <https://linear.app/blog>
- **"Local-first software" (Ink & Switch, 2019)** — Kleppmann, Wiggins, van
  Hardenberg, McGranaghan. The manifesto framing the whole space.
  <https://www.inkandswitch.com/local-first/>
- **CRDTs** (relevant to M4/append-only and beyond) — Automerge / Yjs, and Martin
  Kleppmann's CRDT talks.

*(Links are pointers to canonical homes, not deep-links — verify against the
current docs.)*
