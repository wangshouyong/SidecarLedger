import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';

const APPLICATION_ID = 0x534c4447; // SLDG
const SCHEMA_VERSION = 1;
const SQLITE_BUSY = 5;

const SCHEMA = `
  CREATE TABLE frames (
    task_id TEXT PRIMARY KEY NOT NULL,
    body TEXT NOT NULL
  ) STRICT;

  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES frames (task_id),
    bucket TEXT NOT NULL,
    item_key TEXT NOT NULL,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (task_id, bucket, item_key)
  ) STRICT;

  CREATE INDEX items_by_bucket ON items (task_id, bucket, id);
  CREATE INDEX items_by_revision ON items (task_id, bucket, revision, id);

  CREATE TABLE receipts (
    task_id TEXT NOT NULL REFERENCES frames (task_id),
    actor TEXT NOT NULL,
    op_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (task_id, actor, op_id)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES frames (task_id),
    revision INTEGER NOT NULL,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL,
    entity_id TEXT,
    at ANY NOT NULL,
    data TEXT NOT NULL
  ) STRICT;

  CREATE INDEX events_by_task ON events (task_id, seq);
`;

function needsInitialization(db) {
  const { appId, version, hasSchema } = db.prepare(`
    SELECT application_id AS appId, user_version AS version,
           EXISTS (SELECT 1 FROM sqlite_schema) AS hasSchema
    FROM pragma_application_id(), pragma_user_version()
  `).get();

  if (appId === APPLICATION_ID && version === SCHEMA_VERSION) return false;
  if (appId === 0 && version === 0 && !hasSchema) return true;
  if (appId === APPLICATION_ID) {
    throw new Error(`Unsupported Sidecar Ledger schema version ${version}; expected ${SCHEMA_VERSION}`);
  }
  throw new Error('Database does not belong to Sidecar Ledger');
}

function runTransaction(db, mode, fn) {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'SQLite transaction and rollback failed');
      }
    }
    throw error;
  }
}

function enableWal(db, busyTimeoutMs) {
  const deadline = performance.now() + busyTimeoutMs;
  const statement = db.prepare('PRAGMA journal_mode = WAL');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      const { journal_mode: mode } = statement.get();
      if (mode !== 'wal') throw new Error(`SQLite did not enable WAL (journal mode: ${mode})`);
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if ((error.errcode & 0xff) !== SQLITE_BUSY || remaining <= 0) throw error;
      // A journal-mode transition can report BUSY without using the busy handler.
      Atomics.wait(wait, 0, 0, Math.min(10, remaining));
    }
  }
}

function prepareStatements(db) {
  return {
    getFrame: db.prepare('SELECT body FROM frames WHERE task_id = ?'),
    createFrame: db.prepare('INSERT INTO frames (task_id, body) VALUES (?, ?)'),
    saveFrame: db.prepare('UPDATE frames SET body = ? WHERE task_id = ?'),
    getItem: db.prepare('SELECT body FROM items WHERE task_id = ? AND bucket = ? AND item_key = ?'),
    putItem: db.prepare(`
      INSERT INTO items (task_id, bucket, item_key, revision, body) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (task_id, bucket, item_key) DO UPDATE
      SET revision = excluded.revision, body = excluded.body
    `),
    listItems: db.prepare('SELECT body FROM items WHERE task_id = ? AND bucket = ? ORDER BY id'),
    listItemsAtRevision: db.prepare(`
      SELECT body FROM items WHERE task_id = ? AND bucket = ? AND revision = ? ORDER BY id
    `),
    getReceipt: db.prepare('SELECT fingerprint, result FROM receipts WHERE task_id = ? AND actor = ? AND op_id = ?'),
    insertReceipt: db.prepare('INSERT INTO receipts (task_id, actor, op_id, fingerprint, result) VALUES (?, ?, ?, ?, ?)'),
    appendEvent: db.prepare(`
      INSERT INTO events (task_id, revision, actor, kind, entity_id, at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    events: db.prepare(`
      SELECT seq, task_id AS taskId, revision, actor, kind, entity_id AS entityId, at, data
      FROM events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?
    `),
  };
}

export function openStore(filename, { busyTimeoutMs = 5000 } = {}) {
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 0x7fffffff) {
    throw new RangeError('busyTimeoutMs must be an integer from 0 through 2147483647');
  }

  const db = new DatabaseSync(filename);
  let statements;
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;`);
    if (needsInitialization(db)) {
      runTransaction(db, 'IMMEDIATE', () => {
        // Another opener may have initialized the file while we acquired the write lock.
        if (!needsInitialization(db)) return;
        db.exec(SCHEMA);
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`);
      });
    }
    statements = prepareStatements(db);
    enableWal(db, busyTimeoutMs);
  } catch (error) {
    try {
      db.close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Opening and closing the SQLite database failed');
    }
    throw error;
  }

  let transactionMode;

  function transaction(fn, { readOnly = false } = {}) {
    if (transactionMode) throw new Error('Nested store transactions are not supported');
    if (typeof fn !== 'function' || types.isAsyncFunction(fn)) {
      throw new TypeError('Store transactions require a synchronous callback');
    }
    const mode = readOnly ? 'DEFERRED' : 'IMMEDIATE';
    transactionMode = mode;
    try {
      return runTransaction(db, mode, () => {
        const result = fn();
        if (typeof result?.then === 'function') throw new TypeError('Store transactions require a synchronous callback');
        return result;
      });
    } finally {
      transactionMode = undefined;
    }
  }

  function write(fn) {
    if (transactionMode === 'DEFERRED') throw new Error('Cannot write in a read-only store transaction');
    return transactionMode === 'IMMEDIATE' ? fn() : transaction(fn);
  }

  return {
    transaction,
    close() {
      if (transactionMode) throw new Error('Cannot close the store during a transaction');
      if (db.isOpen) db.close();
    },
    getFrame(taskId) {
      const row = statements.getFrame.get(taskId);
      return row && JSON.parse(row.body);
    },
    createFrame(frame) {
      write(() => { statements.createFrame.run(frame.taskId, JSON.stringify(frame)); });
    },
    saveFrame(frame) {
      write(() => {
        const { changes } = statements.saveFrame.run(JSON.stringify(frame), frame.taskId);
        if (changes === 0) throw new Error(`No frame exists for task ${frame.taskId}`);
      });
    },
    getItem(taskId, bucket, key) {
      const row = statements.getItem.get(taskId, bucket, key);
      return row && JSON.parse(row.body);
    },
    putItem(taskId, bucket, key, revision, body) {
      write(() => { statements.putItem.run(taskId, bucket, key, revision, JSON.stringify(body)); });
    },
    // Upserting an existing item preserves its original position in the bucket.
    listItems(taskId, bucket, revision) {
      const rows = revision === undefined
        ? statements.listItems.all(taskId, bucket)
        : statements.listItemsAtRevision.all(taskId, bucket, revision);
      return rows.map(row => JSON.parse(row.body));
    },
    getReceipt(taskId, actor, opId) {
      const row = statements.getReceipt.get(taskId, actor, opId);
      return row && { fingerprint: row.fingerprint, result: JSON.parse(row.result) };
    },
    insertReceipt(taskId, actor, opId, fingerprint, result) {
      write(() => { statements.insertReceipt.run(taskId, actor, opId, fingerprint, JSON.stringify(result)); });
    },
    appendEvent({ taskId, revision, actor, kind, entityId, at, data }) {
      return write(() => statements.appendEvent.run(
        taskId, revision, actor, kind, entityId ?? null, at, JSON.stringify(data),
      ).lastInsertRowid);
    },
    events(taskId, after = 0, limit = 100) {
      return statements.events.all(taskId, after, limit).map(row => ({ ...row, data: JSON.parse(row.data) }));
    },
  };
}
