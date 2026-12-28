import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function isUniqueConstraintError(error) {
  if (!error || typeof error !== 'object') return false;
  // PostgreSQL unique_violation code.
  if (error.code === '23505') return true;
  // SQLite extended error code SQLITE_CONSTRAINT_UNIQUE = 2067.
  if (error.errcode === 2067) return true;
  return error.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint failed/i.test(String(error.message ?? ''));
}

function bindPostgresPlaceholders(sql, params = []) {
  if (!Array.isArray(params)) {
    throw new TypeError('SQL parameters must be an array.');
  }

  const bound = [];
  const rewritten = sql.replace(/('(?:''|[^'])*')|\$(\d+)/g, (match, literal, indexText) => {
    if (literal) return literal;
    const index = Number(indexText) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= params.length) {
      throw new RangeError(`Missing SQL parameter for placeholder $${indexText}.`);
    }
    const value = params[index];
    bound.push(value === undefined ? null : value);
    return '?';
  });

  return { sql: rewritten, params: bound };
}

function toPlainRow(row) {
  return row ? { ...row } : null;
}

export const DEFAULT_GAME_DB_PATH = '.local/beer-game.sqlite';

export function resolveDatabasePath(filePath = DEFAULT_GAME_DB_PATH) {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
  if (!trimmed) {
    return resolve(DEFAULT_GAME_DB_PATH);
  }
  if (trimmed === ':memory:') {
    return ':memory:';
  }
  return resolve(trimmed);
}

export function createSqliteDatabase(filePath = DEFAULT_GAME_DB_PATH) {
  const targetPath = resolveDatabasePath(filePath);
  const isMemory = targetPath === ':memory:';
  if (!isMemory) {
    const parentDir = dirname(targetPath);
    try {
      mkdirSync(parentDir, { recursive: true });
    } catch (error) {
      throw new Error(
        `Failed to create SQLite parent directory "${parentDir}" for GAME_DB_PATH "${targetPath}": ${error.message}`,
        { cause: error },
      );
    }
  }

  let db;
  try {
    db = new DatabaseSync(targetPath);
  } catch (error) {
    throw new Error(
      `Failed to open SQLite database at "${targetPath}". Ensure the directory exists and is writable: ${error.message}`,
      { cause: error },
    );
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!isMemory) {
    db.exec('PRAGMA journal_mode = WAL;');
  }

  let inTransaction = false;
  let closed = false;

  const adapter = {
    dialect: 'sqlite',
    path: targetPath,
    // PostgreSQL adapters set ' FOR UPDATE'; SQLite serializes writes via BEGIN IMMEDIATE.
    forUpdateClause: '',
    isClosed() {
      return closed;
    },
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params = []) {
      const statement = bindPostgresPlaceholders(sql, params);
      return db.prepare(statement.sql).run(...statement.params);
    },
    get(sql, params = []) {
      const statement = bindPostgresPlaceholders(sql, params);
      return toPlainRow(db.prepare(statement.sql).get(...statement.params));
    },
    all(sql, params = []) {
      const statement = bindPostgresPlaceholders(sql, params);
      return db.prepare(statement.sql).all(...statement.params).map((row) => ({ ...row }));
    },
    transaction(fn) {
      if (inTransaction) {
        return fn(adapter);
      }

      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      try {
        const result = fn(adapter);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback errors if SQLite already aborted the transaction.
        }
        throw error;
      } finally {
        inTransaction = false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };

  return adapter;
}
