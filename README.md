# sync-engine-toy

A tiny local-first sync engine, built from scratch to learn how they work.

Two "devices" (client scripts, each with its own SQLite file) sync through one
Fastify server (its own SQLite = source of truth, stand-in for Postgres).

## Run it

```sh
npm install
npm run server                              # terminal 1
node client/device.ts A create-project "Redesign"   # terminal 2
node client/device.ts A push
node client/device.ts B pull
```

`node` runs `.ts` files directly on Node 25 (no build step). `npm run typecheck`
runs `tsc` if you want type checking.

## Docs

- `MILESTONES.md` — full briefing per milestone: scenarios, checks, design questions.
- `PROGRESS.md` — what I built and what I learned, per milestone.
- `LESSONS.md` — distilled concepts + how real systems (Replicache, Linear) do it.
- `CLAUDE.md` — rules of engagement + learning profile.

## Milestones

- [x] **1. Optimistic local write** — client writes locally *instantly* with a
      `pending` flag, pushes to the server, then clears the flag.
      Client mints the id (offline writes + idempotency key); server push is
      idempotent (`INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`).
- [ ] **2. Pull with a sync cursor** — client asks "what changed since version
      X?" and applies deltas to its local DB.
- [ ] **3. Last-write-wins** — two devices edit a field offline, both sync, one
      edit is silently lost. Watch it happen.
- [ ] **4. Append-only message log** — two devices, interleaved by timestamp,
      and *why* append-only never conflicts.

## Layout

```
server/index.ts    Fastify server + server.sqlite (authoritative)
client/device.ts   one run = one device, against client-<id>.sqlite
shared/db.ts        openDb() helper (no schema — that part is yours)
```
