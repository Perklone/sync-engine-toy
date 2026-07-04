import { openDb } from '../shared/db.ts';
import { runMigrations } from '../shared/migrate.ts';

// Each "device" is one run of this script against its own SQLite file.
//   node client/device.ts A create-project "Redesign"
//   node client/device.ts A push
//   node client/device.ts B pull
const [deviceId, command, ...args] = process.argv.slice(2);

if (!deviceId || !command) {
  console.error('usage: node client/device.ts <deviceId> <command> [args...]');
  console.error('example: node client/device.ts A create-project "Redesign"');
  process.exit(1);
}

// This device's local-first store. Its schema is YOUR design — think about
// what a client needs to remember that the server does not.
const db = openDb(`client-${deviceId}.sqlite`);

// Local schema via the same migration runner as the server.
// `projects.state` is this device's private sync bookkeeping (the server has no
// such column). `cursor` is a single-row table holding how far this device has
// pulled — seeded to 0 so the first pull means "give me everything".
runMigrations(db, [
  {
    name: 'create projects',
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id    TEXT PRIMARY KEY,
          name  TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed'))
        )
      `),
  },
  {
    name: 'create cursor',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS cursor (
          id       INTEGER PRIMARY KEY CHECK (id = 1),
          position INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.exec(`INSERT OR IGNORE INTO cursor (id, position) VALUES (1, 0)`);
    },
  },
  {
    name: 'create messages',
    up : (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages(
          id TEXT PRIMARY KEY,
          project_id TEXT REFERENCES projects(id),
          content TEXT,
          state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed')),
          created_at INTEGER 
        )
      `);
    }
  },
]);

const SERVER = process.env.SERVER_URL ?? 'http://localhost:3000';

async function main() {
  switch (command) {
    // TODO(milestone 1): implement `create-project` and `push`.
    case "create-project":
      {
        const insert = db.prepare('INSERT INTO projects (id, name, state) VALUES (?, ?, ?)');
        insert.run(crypto.randomUUID(), args[0], 'pending')
        break;
      }
    case "push": {
      const pendingProject = db.prepare('SELECT id, name FROM projects WHERE state = ?').all('pending');
      const res = await fetch(`${SERVER}/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projects: pendingProject })
      })

      if (res.ok) {
        pendingProject.forEach((project) => {
          const update = db.prepare('UPDATE projects SET state = ? WHERE id = ?')
          update.run('confirmed', project.id)
        })
      }

      break;
    }
    case "pull": {
      const since = db.prepare(`SELECT position FROM cursor`).get()
      const res = await fetch(`${SERVER}/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify( { since: since.position } )
      })

      const body = await res.json()
      body.projects.forEach((project) => {
        const insert = db.prepare('INSERT INTO projects (id, name, state) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = ?, state = ?');
        insert.run(project.id, project.name, 'confirmed', project.name, 'confirmed')
      })

      const update = db.prepare('UPDATE cursor SET position = ? WHERE id = 1')
      update.run(body.cursor)
      break;
    }
    case "edit-project": {
      const project = db.prepare('UPDATE PROJECTS SET name = ?, state = ? WHERE id = ?');
      project.run(args[1], 'pending', args[0])
      break;
    }
    case "send-message": {
      const insert = db.prepare('INSERT INTO messages (id, project_id,content,state, created_at) VALUES (?, ?, ?, ?, ?)');
      insert.run(crypto.randomUUID(),args[0], args[1], 'pending', Date.now());
      break;
    }
    default:
      console.error(`unknown command: ${command}`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
