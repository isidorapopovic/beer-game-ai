import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function runMigrations(db, migrationsDir = new URL('./migrations/', import.meta.url)) {
  const dirPath = migrationsDir instanceof URL ? fileURLToPath(migrationsDir) : migrationsDir;

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const applied = new Set(
    db.all('SELECT version FROM schema_migrations').map((row) => row.version),
  );

  const files = readdirSync(dirPath)
    .filter((file) => file.endsWith('.sql'))
    .sort((first, second) => first.localeCompare(second));

  const newlyApplied = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = readFileSync(join(dirPath, file), 'utf8');
    db.transaction((tx) => {
      tx.exec(sql);
      tx.run('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
    });
    newlyApplied.push(file);
  }

  return newlyApplied;
}
