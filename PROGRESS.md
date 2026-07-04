# PROGRESS.md

Where I am and what I've learned. Newest milestone at the bottom of "done."
Distilled concepts and real-system references live in `LESSONS.md`.

## Current status

- **All four milestones done.** 🎉 Optional concurrency side-quest bookmarked below.
- **Done:** Milestone 4 — Append-only message log (2026-07-04).
- **Done:** Milestone 3 — Last-write-wins (lost update) (2026-07-04).
- **Done:** Milestone 2 — Pull with a sync cursor (2026-07-04).
- **Done:** Milestone 1 — Optimistic local write (2026-07-03).

## Milestones

- [x] **1. Optimistic local write**
- [x] **2. Pull with a sync cursor**
- [x] **3. Last-write-wins (lost update)**
- [x] **4. Append-only message log**

## Side-quests (bookmarked)

- **Real concurrency + version authority** (after M4). Make the server *actually*
  concurrent — multiple workers on a shared Postgres, or inject a delay between the
  `MAX(version)` read and the insert — to reproduce the L7 gap *for real*, then
  build a proper version authority (serialized space version / safe watermark) and
  prove it closed. Motivation: planning to build a sync engine like this for a work
  project, so production-grade version ordering matters.

---

## Milestone 1 — Optimistic local write ✅ (2026-07-03)

**What I built:** `create-project` writes to `client-<id>.sqlite` instantly with
`state='pending'` and no network call; `push` gathers pending rows, POSTs them to
the server's `/push`, and flips them to `confirmed` only on `res.ok`. The server
stores just `id, name` (source of truth).

**What I learned (the ahas):**

1. **Local-first inverts the write path.** The network isn't *in* the write — the
   write commits to my own DB first and syncs in the background. Proved it by
   creating a project with the server dead.
2. **The `pending` flag is client-only.** It's a fact about "have I told the
   server yet," and only a client can be unsure of that. The server is never
   "pending" — it *is* the thing others pend on. So the client and server tables
   legitimately differ.
3. **Client mints the id — one decision, two jobs.** A client-generated UUID lets
   me write offline (no round-trip to get an id) *and* serves as the idempotency
   key the server uses to recognize a replayed write.
4. **Push must be idempotent.** A lost ack (server commits, client never records
   it) leaves the row `pending`, so the client *correctly* retries — but a plain
   `INSERT` on a duplicate PK throws, 500s, and wedges the row on `pending`
   forever (a "poison pill"). Fixed with `INSERT OR IGNORE` / `ON CONFLICT(id)
   DO NOTHING`: a duplicate id is a *success*, not an error.

**Watch out later:** this idempotency only dedupes *creates* (PK collision).
Once writes become *edits* (milestone 3), "already exists → ignore" won't be
enough — I'll need to reason about which *version* wins.

**How real systems do it:** Replicache = same model formalized — each change is a
**mutation** with a client-assigned id, applied optimistically, and the server
tracks a **`lastMutationID` per client** to ignore replays (generalizes my
`INSERT OR IGNORE` to any mutation type, not just inserts). Linear does optimistic
local writes against a local object graph, client-generated ids, authoritative
server.

---

## Milestone 2 — Pull with a sync cursor ✅ (2026-07-04)

**What I built:** server stamps every project with a server-assigned `version`
(`SELECT MAX(version)+1` at push time). A `/sync` endpoint takes `since`, returns
projects with `version > since` plus a `cursor` (the new high-water mark). The
client's `pull` reads its persisted cursor from a single-row `cursor` table, sends
it as `since`, applies the delta with `INSERT OR IGNORE` as `confirmed`, then
writes the new cursor back. Also adopted a migration runner (`shared/migrate.ts`,
`PRAGMA user_version`) so the schema evolves without `rm`.

**What I learned (the ahas):**

1. **A cursor turns sync into resumable, incremental sync.** Carry one number,
   transfer only the delta. It must live *durably* on the client (each device run
   is a fresh process), and it comes from local storage — never a CLI arg.
2. **Pulled rows are `confirmed`, and apply must be idempotent.** They come from
   the source of truth, so they're never `pending` on the receiver; and a
   re-delivered delta must not crash or dup — same `INSERT OR IGNORE` muscle from
   M1, now on the read path.
3. **A cursor is only as correct as the ordering underneath it.** `MAX(version)+1`
   computed per-transaction is NOT a safe monotonic sequence under concurrency:
   two writers read the same max → duplicate versions; writers commit out of order
   → a lower version appears *after* a client passed it. An exclusive `> since`
   cursor then drops that row **permanently and silently**. Discovered it by
   hand-inserting a second `version=1` row after a client had advanced to cursor 1
   — the row was invisible forever. My single-process server hides this (sync DB
   calls serialize pushes); a real multi-worker server would not.

**Known limitation (documented, not fixed):** the version generator is racy. The
toy is single-process + create-only, so it never manifests, but it's the crux of
what real sync engines invest in. See `LESSONS.md` (L7).

**How real systems do it:** Replicache's pull uses an opaque **cookie** (= my
cursor); the server advances a single **space version** *atomically inside each
mutation's transaction* and stamps rows with it, so ordering is total, unique, and
gap-free. Note even a plain Postgres `serial` doesn't fix this alone (same
out-of-order-commit gap) — you need a serialized version authority and/or a "safe
watermark" below which no in-flight txn can still commit.

---

## Milestone 3 — Last-write-wins (lost update) ✅ (2026-07-04)

**What I built:** an `edit-project` command (local `UPDATE name`, flip row to
`pending`); and the push (server) + apply (client pull) paths both became
**upserts** (`ON CONFLICT(id) DO UPDATE SET name = …`, server bumps `version`) so
edits actually propagate. Then reproduced two devices editing the same project
offline, both syncing, and one rename being silently overwritten.

**What I learned (the ahas):**

1. **Edits force an upsert on *both* hops.** `INSERT OR IGNORE` only dedupes
   *creates*; an edit to an existing id is silently dropped — on the server push
   (server ignores it) AND on the client apply (client ignores it), each still
   looking like success. Had to fix both.
2. **A cursor must track *applied* state.** A pulled the winning edit while the
   apply was still `INSERT OR IGNORE`, dropped it, and advanced its cursor past it
   → permanently diverged (the M2-hole shape, self-inflicted). Recovered by
   resetting the cursor to re-pull.
3. **LWW's "last" = last to *arrive*, not last *edited*.** The server keeps
   whatever push lands last; the winner is decided by network timing, not intent.
   Watched A's own `confirmed` edit get silently overwritten by B on a routine pull.
4. **Timestamps don't save it.** `max(updated_at)` just moves the arbitrariness
   from network timing to **clock skew**: a device with a slow clock loses even
   when it edited more recently; a fast clock wins arguments it shouldn't. Not a
   timezone bug (epoch ms is UTC) — unsynchronized physical clocks, which can even
   run backwards.

**Not fixed (by design):** LWW loses data. Feeling that cost is the whole point,
so M4's append-only escape lands.

**How real systems do it:** don't order by wall clock. Use **logical clocks**
(Lamport / **Hybrid Logical Clocks**) for deterministic, causality-respecting order
without synchronized clocks; **version vectors** to *detect* concurrent edits
instead of silently dropping one; **CRDTs** for lossless deterministic merge; or a
**server-assigned total order** at a single serialization point (Replicache /
Linear) so client clocks don't matter and the losing client is *told* via pull. If
losing edits is unacceptable, LWW is the wrong tool — you need detection + merge.

---

## Milestone 4 — Append-only message log ✅ (2026-07-04)

**What I built:** a `messages` table (client-minted UUID, project_id FK, content,
`created_at` epoch-ms, `state` client-side) and a server-wide **shared version
counter** (`sync_version`, bumped via `UPDATE … RETURNING value`) so projects and
messages draw from one ordered sequence — Option A (one merged log, one cursor).
`send-message`, message push/pull (plain `INSERT OR IGNORE`, no upsert/LWW), and a
`log <project-id>` view ordered by `created_at`. Verified: two devices posting
concurrently → all messages survive on server + both clients with distinct versions.

**What I learned (the ahas):**

1. **Append-only makes conflicts structurally impossible.** Each message is a
   distinct immutable row with its own id — there's no shared cell to fight over, so
   two concurrent sends produce two rows, both kept. No upsert, no LWW, nothing lost.
   Reused push/pull/cursor/idempotent-apply almost verbatim: pick the right data
   *shape* and the hard problem evaporates. See [[L10]] — edits stay append-only by
   modeling them as new events, not mutations.
2. **Append-only protects the *set* of events, not their *order*.** The moment you
   sort the log by a wall-clock `created_at`, you re-import M3's clock skew — a
   device with a slow clock stamps its messages in the past, and they sort earlier
   than they happened.
3. **Consistent ≠ correct.** Both replicas agree on the (wrong) order — deterministic
   sort — so it *looks* fine, but the agreed timeline is a lie about causality. The
   scary bugs are the consistent-but-wrong ones.
4. **I already hold a skew-free order — but it's the wrong one.** The server-assigned
   `version` is monotonic and clock-independent, but it's *sync-order*, not
   *authoring-order* (a message written first but synced later gets a higher
   version). Choosing an ordering key is a design decision with the same
   intent-vs-arrival tension as M3.

**How real systems do it:** don't order a distributed log by wall clock. **Lamport
timestamps** give a total order consistent with causality (no synchronized clocks).
**Hybrid Logical Clocks (HLC)** combine physical time + a logical counter, so
timestamps stay human-readable *and* respect causality (CockroachDB). **Vector
clocks** detect concurrency. The move: derive order from causality, not from
untrusted clocks.
