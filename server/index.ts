import Fastify from 'fastify';
import { openDb } from '../shared/db.ts';
import { runMigrations } from '../shared/migrate.ts';

// The server owns the source of truth (stand-in for Postgres).
const db = openDb('server.sqlite');

runMigrations(db, [
  {
    name: 'create projects',
    up: (db) =>
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id      TEXT PRIMARY KEY,
          name    TEXT NOT NULL,
          version INTEGER NOT NULL
        )
      `),
  },
  {
    name: 'create messages',
    up : (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages(
          id TEXT PRIMARY KEY,
          project_id TEXT REFERENCES projects(id),
          content TEXT,
          created_at INTEGER,
          version INTEGER NOT NULL
        )
      `);
    }
  },
  {
    name: 'create sync_version',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sync_version (
          id       INTEGER PRIMARY KEY CHECK (id = 1),
          value INTEGER NOT NULL DEFAULT 0
        )
      `);
      db.exec(`INSERT OR IGNORE INTO sync_version (id, value) VALUES (1, 0)`);
    }
  },
]);

const app = Fastify({ logger: true });

app.get('/health', async () => {
  return { ok: true };
});

// TODO(milestone 1): add the endpoint the client PUSHES local writes to.
app.post('/push', async (request, reply) => {
  const projectData = request.body;
  const projects = projectData.projects
  const messages = projectData.messages

  if (!Array.isArray(projects)) {
    return reply.status(400).send({error: 'projects must be an array'})
  }

  projects.forEach(project => {
    const {id, name} = project
    const { value } = db.prepare('UPDATE sync_version SET value = value + 1 WHERE id = 1 RETURNING value').get();
    const insert = db.prepare('INSERT INTO projects (id, name, version) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = ?, version = ?' );
    insert.run(id, name, value, name, value)
  })

  messages.forEach(message => {
    const {id, project_id, content, created_at} = message
    const { value } = db.prepare('UPDATE sync_version SET value = value + 1 WHERE id = 1 RETURNING value').get();
    const insert = db.prepare('INSERT OR IGNORE INTO messages (id, project_id, content, created_at, version) VALUES (?, ?, ?, ?, ?)' );
    insert.run(id, project_id, content, created_at, value)
  })

  return reply.send({success: true})

})
// TODO(milestone 2): add the endpoint the client PULLS deltas from.
app.post('/sync', async (request, reply) => {
  const data = request.body
  const since = data.since

  const queryProjects = db.prepare(`SELECT * FROM projects WHERE version > ?`)
  const queryMessages = db.prepare(`SELECT * FROM messages WHERE version > ?`)
  const projects = queryProjects.all(since)
  const messages = queryMessages.all(since)
  const projectCursor = projects.length > 0 ? Math.max(...projects.map((p) => p.version)) : since; 
  const messageCursor = messages.length > 0 ? Math.max(...messages.map((m) => m.version)) : since; 


  return reply.send( { projects: projects, messages: messages, cursor: Math.max(projectCursor, messageCursor)} )
})

const port = Number(process.env.PORT ?? 3000);

app
  .listen({ port })
  .then(() => {
    app.log.info('server up — source of truth = server.sqlite');
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
