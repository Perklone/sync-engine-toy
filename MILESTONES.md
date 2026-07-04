# MILESTONES.md

The full briefing for each milestone: the idea, the failing scenario to code
against, the checks, and the design questions. This is the "what to build" doc.

- **What I built + what I learned** → `PROGRESS.md`
- **Distilled concepts + real-system references** → `LESSONS.md`
- **Rules of engagement + learning profile** → `CLAUDE.md`

Each `.sqlite` file is git-ignored. `node` runs `.ts` directly (Node 25). Start
the server with `npm run server`; run a device with
`node client/device.ts <id> <command> [args...]`.

---

## Milestone 1 — Optimistic local write ✅

**The idea:** a local-first write must feel instant and must not depend on the
network. The client commits to its own DB first, marks the row `pending` (not yet
confirmed by the server), then later pushes it and clears the flag.

**Failing scenario:**

```sh
npm run server                                       # terminal 1, then Ctrl-C it
node client/device.ts A create-project "Redesign"    # server DOWN on purpose
sqlite3 client-A.sqlite "select * from projects;"
# start the server again, then:
node client/device.ts A push
sqlite3 server.sqlite   "select * from projects;"
sqlite3 client-A.sqlite "select * from projects;"
```

**Checks:**
1. The write succeeds with the server **down** (instant, no crash).
2. The local row is marked `pending`.
3. After `push`, the server has the project **with the same id**.
4. After `push`, the local row flips to `confirmed`.

**Design questions:**
1. What columns does a *client* row need that a *server* row doesn't?
2. Who invents the id, and when? (The write happens offline → the client must.)
3. How does the client know what's pending, and what does it do on server ack?

**Nasty scenario (idempotency / the poison pill):** simulate a lost ack — the
server commits but the client never records it, so the row stays `pending` and the
client retries.

```sh
sqlite3 client-A.sqlite "update projects set state='pending';"   # server already has it
node client/device.ts A push                                     # the retry
```

A plain `INSERT` on a duplicate PK throws → 500 → the client never confirms → the
row is wedged on `pending` forever. **Fix:** a duplicate id is a *success*, not an
error (`INSERT OR IGNORE` / `ON CONFLICT(id) DO NOTHING`).

---

## Milestone 2 — Pull with a sync cursor ✅

**The idea:** push is one-way; `pull` is how a device catches up. It asks "what's
changed since the last time I checked?", gets only the **delta**, applies it
locally, and **remembers where it got to** so the next pull is incremental.

**Failing scenario:**

```sh
rm -f *.sqlite && npm run server
node client/device.ts A create-project "Redesign"
node client/device.ts A push
node client/device.ts B pull
sqlite3 client-B.sqlite "select * from projects;"   # B now has Redesign

node client/device.ts A create-project "Marketing"
node client/device.ts A push
node client/device.ts B pull                        # should be a DELTA
node client/device.ts B pull                        # empty delta, clean no-op
```

**Checks:**
1. After `B pull`, B has "Redesign" (a project B never created).
2. Pulled rows are `confirmed`, not `pending` (they came from the source of truth).
3. The second pull transfers **only** "Marketing" (delta, not a full dump).
4. A pull with nothing new is a clean no-op; the cursor doesn't move; nothing errors.

**Design questions:**
1. The server has no notion of order. What does it add so every change gets a place
   in line and it can return "everything after X"? (A monotonic version.)
2. Where does the client persist its cursor between fresh process runs?
3. Per-row version, or one server-wide sequence? (The client carries one cursor.)
4. Applying a delta must be safe to repeat (idempotency, on the read path).

**Nasty scenario (the cursor is only as correct as its ordering):** `MAX(version)+1`
per transaction is not safe under concurrent writers. Simulate a second writer that
computed `version=1` at the same instant and committed a hair later:

```sh
# after A pushed "Alpha" (v1) and B pulled (cursor -> 1):
sqlite3 server.sqlite "INSERT INTO projects (id, name, version) VALUES ('beta-id','Beta',1)"
node client/device.ts B pull                        # asks version > 1
sqlite3 client-B.sqlite "SELECT name FROM projects;" # Beta is NEVER there
```

Beta's version (1) is at/under B's cursor (1), so `> 1` skips it **forever** — no
error, no warning. `>= since` doesn't fix it (a late writer can land arbitrarily
far below the cursor). The single-process server hides this by serializing writes;
a real one wouldn't. **Not fixed** in the toy — see `LESSONS.md` L7 and the
bookmarked concurrency side-quest in `PROGRESS.md`.

---

## Milestone 3 — Last-write-wins (the lost update) ✅

**The idea:** every write so far was a *create*. Now introduce **edits** — the
thing that makes conflict resolution a topic. Two devices rename the same project
offline, both sync, and one edit is **silently destroyed**. The goal is to make
that happen reliably and understand why LWW quietly discards real work — **not** to
prevent it.

**Failing scenario:**

```sh
rm -f *.sqlite && npm run server
node client/device.ts A create-project "Roadmap"
node client/device.ts A push
node client/device.ts B pull                        # A and B both have "Roadmap"

# both offline, both edit the SAME project's name:
node client/device.ts A edit-project <id> "Roadmap (Q3)"
node client/device.ts B edit-project <id> "Roadmap — FINAL"

# both sync:
node client/device.ts A push
node client/device.ts B push
node client/device.ts A pull
node client/device.ts B pull

sqlite3 server.sqlite   "SELECT name FROM projects;"
sqlite3 client-A.sqlite "SELECT name FROM projects;"
sqlite3 client-B.sqlite "SELECT name FROM projects;"
```

**Checks:**
1. `edit-project` changes the name locally and flips the row back to `pending`.
2. `push` now propagates an **edit**, not just a create (the server's name changes).
3. After both edits sync, all three DBs show **one** name; the other edit is gone —
   no error, no conflict, no notice.
4. You can explain which edit won and *why that one*.

**Design questions:**
1. `INSERT OR IGNORE` *ignores* an edit to an existing id → the edit never
   propagates. Push must become an **upsert + version bump** (the parked M1
   upsert). Bumping the version makes M2's cursor re-deliver the change.
2. What does "last" in last-write-wins mean — last *edited*, or last to *reach the
   server*? (Packet arrival order, not intent.)
3. When one name overwrites another, what did the system have to know, and what did
   it silently discard? (The seam where real systems use version vectors / CRDTs.)

**Rules:** only `projects.name`. Build `edit-project` (local edit → `pending`) and
change push from ignore-on-conflict to upsert + version bump. **We do NOT fix the
lost update** — reproducing and understanding it is the milestone.

**Nasty scenario (loaded):** what happens when you try to make "last" smarter with
a **timestamp** — clocks between devices disagree. (Details when we get there.)

---

## Milestone 4 — Append-only message log ⟵ CURRENT

**The idea:** every conflict in M3 came from two writers mutating **one row**.
Append-only changes the data *shape*: messages are only ever **created**, never
edited. Two devices posting at the same time can't conflict — there's no shared
cell to fight over. Build a message log, watch all messages from both devices
survive and interleave, and articulate *why* append-only sidesteps the entire M3
problem — and the one place it quietly doesn't (ordering).

**Failing scenario:**

```sh
rm -f *.sqlite && npm run server
node client/device.ts A create-project "Standup"
node client/device.ts A push
node client/device.ts B pull                 # both know the project; note its <id>

# both offline, both post to the SAME project:
node client/device.ts A send-message <id> "A: deploying now"
node client/device.ts B send-message <id> "B: found a bug"
node client/device.ts A send-message <id> "A: rolling back"
node client/device.ts B send-message <id> "B: nvm my mistake"

# everyone syncs:
node client/device.ts A push
node client/device.ts B push
node client/device.ts A pull
node client/device.ts B pull

node client/device.ts A log <id>
node client/device.ts B log <id>
```

**Checks:**
1. `send-message` writes locally, instantly, `pending`, no network (like create).
2. After both push and both pull, **all four messages exist** on the server and
   both clients — nothing overwritten, nothing lost.
3. `log <id>` shows all four interleaved in one timeline (by timestamp), identical
   on A and B.
4. You can explain why this needed **no upsert and no LWW** — why two concurrent
   sends never conflicted, when two name-edits did.

**Design questions:**
1. Messages are never edited. Which of your existing machinery changes for conflict
   handling? (How *little* of push/pull/apply do you actually touch?)
2. Why do two simultaneous sends never collide, when two name-edits did? What's
   structurally different?
3. A message belongs to a project — how do you tie them together, and what breaks
   if a message arrives before its project? (Ordering / foreign-key thought.)
4. Does message sync reuse the projects `version`/cursor, or get its own? Either
   works — decide and know the tradeoff.

**Rules:** append-only — no `edit-message`, no `delete-message`. Reuse M1/M2
machinery as-is; the point is how little changes. Build a `messages` table,
`send-message`, and a `log` view.

**Nasty scenario (loaded):** you'll order the log by wall-clock timestamp. Give B a
slow clock again. Append-only guaranteed no message is *lost* — but does it
guarantee the right *order*? Watch B's messages sort earlier than they happened.
Append-only saved your data, not your ordering — which is why real systems reach
for logical clocks (Lamport / HLC) even in append-only logs.
