import { copyFileSync, existsSync, readdirSync, unlinkSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { EventRecord } from "../types.js";

export type ListenerErrorHandler = (error: unknown, event: EventRecord) => void;

const SCHEMA_VERSION = 1;
const BACKUP_RETENTION = 5;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    type TEXT NOT NULL,
    run_id TEXT,
    task_id TEXT,
    worker_id TEXT,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);
  CREATE TABLE IF NOT EXISTS entities (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(kind, id)
  );
  CREATE INDEX IF NOT EXISTS entities_kind ON entities(kind);
  CREATE TABLE IF NOT EXISTS task_deps (
    task_id TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    PRIMARY KEY(task_id, depends_on)
  );
  CREATE TABLE IF NOT EXISTS artifacts (
    uri TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    producer TEXT NOT NULL,
    task_id TEXT,
    round INTEGER,
    commit_sha TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_items (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    item_key TEXT,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS thread_items_thread ON thread_items(thread_id, seq);
  CREATE UNIQUE INDEX IF NOT EXISTS thread_items_key ON thread_items(thread_id, item_key) WHERE item_key IS NOT NULL;
  CREATE TABLE IF NOT EXISTS thread_queue (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS thread_queue_thread ON thread_queue(thread_id, position);
  CREATE TABLE IF NOT EXISTS command_dedup (
    key TEXT PRIMARY KEY,
    method TEXT NOT NULL,
    result TEXT,
    created_at TEXT NOT NULL
  );
`;

export class SqliteConnection {
  readonly raw: DatabaseSync;
  private readonly listeners = new Set<(event: EventRecord) => void>();
  private readonly onListenerError?: ListenerErrorHandler;
  private readonly path: string;
  private currentSchemaVersion = 0;
  private txDepth = 0;
  private pendingEvents: EventRecord[] = [];

  constructor(path: string, options: { onListenerError?: ListenerErrorHandler } = {}) {
    this.onListenerError = options.onListenerError;
    this.path = path;
    this.raw = new DatabaseSync(path);
    const pages = Number((this.raw.prepare("PRAGMA page_count").get() as { page_count?: number } | undefined)?.page_count ?? 0);
    if (pages === 0) this.raw.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    this.raw.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
    this.currentSchemaVersion = this.migrate();
  }

  schemaVersion(): number {
    return this.currentSchemaVersion;
  }

  private migrate(): number {
    this.raw.exec("CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);");
    const row = this.raw.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value: string } | undefined;
    const current = row ? Number(row.value) : 0;
    if (current > SCHEMA_VERSION) throw new Error(`Database schema ${current} is newer than supported ${SCHEMA_VERSION}`);
    if (current === SCHEMA_VERSION) return current;
    if (current > 0 || this.hasLegacyTables()) this.backup();
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      this.raw.exec(SCHEMA);
      this.raw.prepare("INSERT INTO schema_meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(SCHEMA_VERSION));
      this.raw.exec("COMMIT");
    } catch (error) {
      try { this.raw.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
    return SCHEMA_VERSION;
  }

  private hasLegacyTables(): boolean {
    const row = this.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('entities','events','thread_items') LIMIT 1").get() as { name: string } | undefined;
    return Boolean(row);
  }

  private backup(): void {
    try { this.raw.exec("PRAGMA wal_checkpoint(FULL)"); } catch { /* best effort */ }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    for (const suffix of ["", "-wal", "-shm"]) {
      const source = `${this.path}${suffix}`;
      if (existsSync(source)) copyFileSync(source, `${this.path}.bak-${stamp}${suffix}`);
    }
    this.pruneBackups();
  }

  private pruneBackups(): void {
    const slash = this.path.lastIndexOf("/");
    const directory = slash >= 0 ? this.path.slice(0, slash) || "/" : ".";
    const basename = slash >= 0 ? this.path.slice(slash + 1) : this.path;
    const prefix = `${basename}.bak-`;
    const backups = readdirSync(directory).filter((name) => name.startsWith(prefix) && !name.endsWith("-wal") && !name.endsWith("-shm")).sort().reverse();
    for (const backup of backups.slice(BACKUP_RETENTION)) {
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = `${directory}/${backup}${suffix}`;
        if (existsSync(file)) unlinkSync(file);
      }
    }
  }

  onEvent(listener: (event: EventRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  emit(event: EventRecord): void {
    if (this.txDepth > 0) this.pendingEvents.push(event);
    else this.publish(event);
  }

  transaction<T>(operation: () => T): T {
    this.begin();
    try {
      const result = operation();
      this.end();
      return result;
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  close(): void {
    this.raw.close();
  }

  private begin(): void {
    if (this.txDepth === 0) this.raw.exec("BEGIN IMMEDIATE");
    this.txDepth++;
  }

  private end(): void {
    this.txDepth--;
    if (this.txDepth > 0) return;
    this.raw.exec("COMMIT");
    const events = this.pendingEvents;
    this.pendingEvents = [];
    for (const event of events) this.publish(event);
  }

  private abort(): void {
    this.txDepth = 0;
    this.pendingEvents = [];
    try { this.raw.exec("ROLLBACK"); } catch { /* transaction already closed */ }
  }

  private publish(event: EventRecord): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch (error) { this.onListenerError?.(error, event); }
    }
  }
}
