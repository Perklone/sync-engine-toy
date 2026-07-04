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
]);

const app = Fastify({ logger: true });

app.get('/health', async () => {
  return { ok: true };
});

// TODO(milestone 1): add the endpoint the client PUSHES local writes to.
app.post('/push', async (request, reply) => {
  const projectData = request.body;
  const projects = projectData.projects

  if (!Array.isArray(projects)) {
    return reply.status(400).send({error: 'projects must be an array'})
  }

  projects.forEach(project => {
    const {id, name} = project
    const insert = db.prepare('INSERT INTO projects (id, name, version) VALUES (?, ?, (SELECT COALESCE(MAX(version),0) + 1 FROM projects)) ON CONFLICT(id) DO UPDATE SET name = ?, version = (SELECT COALESCE(MAX(version),0) + 1 FROM projects)' );
    insert.run(id, name, name)
  })

  return reply.send({success: true})

})
// TODO(milestone 2): add the endpoint the client PULLS deltas from.
app.post('/sync', async (request, reply) => {
  const data = request.body
  const since = data.since

  const query = db.prepare(`SELECT * FROM projects WHERE version > ?`)
  const projects = query.all(since)
  const cursor = projects.length > 0 ? Math.max(...projects.map((p) => p.version)) : since; 

  return reply.send( { projects: projects, cursor: cursor} )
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
