import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { cardHash } from "../kernel/credentials.ts";
import { initialize, iso, type Change, type Fact, type Row, type Table } from "../kernel/evolve.ts";

export const DEFAULT_RETAIN_DAYS = 14;
export const DEFAULT_OBSERVATION_HOURS = 24;
export const DEFAULT_KEEP_LATEST_RUNS = 200;
export const DEFAULT_KEEP_LATEST_CARDS = 200;
const MIN_TAIL_FACTS = 50;
const AUTO_VACUUM_FREELIST_PAGES = 4096;

export type CompactOptions = {
  retainDays?: number;
  observationHours?: number;
  factHours?: number;
  keepLatestRuns?: number;
  keepLatestCards?: number;
  now?: number;
  vacuum?: boolean | "auto";
};

export type CompactResult = {
  cutoffSeq: number | null;
  deletedFacts: number;
  deletedEvents: number;
  deletedRuns: number;
  deletedRunEvents: number;
  deletedCards: number;
  deletedDeliveries: number;
  deletedConfigs: number;
  keptEvents: number;
  keptRuns: number;
  keptFacts: number;
  vacuumed: boolean;
};

export type CompactHomeResult = CompactResult & {
  database: string;
  beforeBytes: number;
  afterBytes: number;
  integrity: string;
};

const TEMP_TABLES = [
  "_compact_keep_cards",
  "_compact_keep_events",
  "_compact_keep_runs",
  "_compact_keep_sent_runs",
  "_compact_keep_deliveries",
  "_compact_keep_configs",
  "_compact_keep_rule_seqs",
  "_compact_re",
  "_compact_pre_refs",
];

// Non-numbered / small tables come first so config:<version> rows settle before config:rules on rebuild().
const CHECKPOINT_ORDER: readonly Table[] = [
  "keys",
  "pauses",
  "limits",
  "schedules",
  "seen",
  "timers",
  "due",
  "manual_operations",
  "events",
  "runs",
  "run_events",
  "cards",
  "deliveries",
];

function dropScratch(db: DatabaseSync) {
  for (const name of TEMP_TABLES) db.exec(`DROP TABLE IF EXISTS temp.${name}`);
}

function scalar(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
  const row = db.prepare(sql).get(...params) as { n?: number | null } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Compacts settled history inside `hub.db` while keeping active state, consumer log tail, and
 * cross-table references (open cards, paused skips, held config snapshots, session resume, `why`).
 */
export function compactHubDatabase(db: DatabaseSync, options: CompactOptions = {}): CompactResult {
  initialize(db);
  const now = options.now ?? Date.now();
  const retainDays = Math.max(0, options.retainDays ?? DEFAULT_RETAIN_DAYS);
  const observationHours = Math.max(0, options.observationHours ?? DEFAULT_OBSERVATION_HOURS);
  const factHours = Math.max(observationHours, options.factHours ?? observationHours);
  const keepLatestRuns = Math.max(1, Math.floor(options.keepLatestRuns ?? DEFAULT_KEEP_LATEST_RUNS));
  const keepLatestCards = Math.max(1, Math.floor(options.keepLatestCards ?? DEFAULT_KEEP_LATEST_CARDS));
  const nowIso = iso(now);
  const cutoffGeneralIso = iso(now - retainDays * 86_400_000);
  const cutoffObsIso = iso(now - observationHours * 3_600_000);
  const cutoffFactMs = now - factHours * 3_600_000;
  const vacuumMode = options.vacuum ?? true;

  let cutoffSeq: number | null = null;
  let deletedFacts = 0;
  let deletedEvents = 0;
  let deletedRuns = 0;
  let deletedRunEvents = 0;
  let deletedCards = 0;
  let deletedDeliveries = 0;
  let deletedConfigs = 0;
  let keptEvents = 0;
  let keptRuns = 0;
  let keptFacts = 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    dropScratch(db);
    const meta = db.prepare("SELECT seq, next, format FROM projection_meta WHERE id = 1").get() as
      | { seq: number; next: string; format: string }
      | undefined;
    const maxFactSeq = scalar(db, "SELECT COALESCE(MAX(seq), 0) AS n FROM facts");
    const totalFacts = scalar(db, "SELECT COUNT(*) AS n FROM facts");

    if (!meta || maxFactSeq === 0) {
      db.exec("COMMIT");
      return {
        cutoffSeq: null,
        deletedFacts: 0,
        deletedEvents: 0,
        deletedRuns: 0,
        deletedRunEvents: 0,
        deletedCards: 0,
        deletedDeliveries: 0,
        deletedConfigs: 0,
        keptEvents: 0,
        keptRuns: 0,
        keptFacts: totalFacts,
        vacuumed: false,
      };
    }
    if (Number(meta.seq) !== maxFactSeq) {
      throw new Error(`projection_meta.seq (${meta.seq}) 与 facts 最新序号 (${maxFactSeq}) 不一致，已中止压缩`);
    }

    db.exec(`
      CREATE TEMP TABLE _compact_keep_cards(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE _compact_keep_events(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE _compact_keep_runs(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE _compact_keep_sent_runs(id INTEGER PRIMARY KEY);
      CREATE TEMP TABLE _compact_keep_deliveries(key TEXT PRIMARY KEY);
      CREATE TEMP TABLE _compact_keep_configs(key TEXT PRIMARY KEY);
      CREATE TEMP TABLE _compact_keep_rule_seqs(seq INTEGER PRIMARY KEY);
      CREATE TEMP TABLE _compact_re(run_id INTEGER NOT NULL, event_id INTEGER NOT NULL);
      CREATE TEMP TABLE _compact_pre_refs(collection TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY(collection, key));
      INSERT INTO _compact_re(run_id, event_id)
      SELECT CAST(json_extract(data, '$.run_id') AS INTEGER), CAST(json_extract(data, '$.event_id') AS INTEGER)
      FROM projections WHERE collection = 'run_events';
      CREATE INDEX temp._compact_re_run ON _compact_re(run_id);
      CREATE INDEX temp._compact_re_ev ON _compact_re(event_id);
    `);

    // 1. Cards to retain: open/decided, pending deliveries, within retainDays, recent per-thread done/closed, latest deliveries per channel.
    db.prepare(
      `INSERT OR IGNORE INTO _compact_keep_cards(id)
       SELECT CAST(key AS INTEGER) FROM projections
       WHERE collection = 'cards'
         AND (
           json_extract(data, '$.state') NOT IN ('done', 'closed')
           OR json_extract(data, '$.created_at') >= ?
           OR COALESCE(json_extract(data, '$.closed_at'), json_extract(data, '$.decided_at'), json_extract(data, '$.created_at')) >= ?
         )`,
    ).run(cutoffGeneralIso, cutoffGeneralIso);
    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_cards(id)
      SELECT DISTINCT card_id FROM projection_pending WHERE card_id IS NOT NULL;
      INSERT OR IGNORE INTO _compact_keep_cards(id)
      SELECT MAX(json_extract(data, '$.card_id')) FROM projections
      WHERE collection = 'deliveries' GROUP BY json_extract(data, '$.channel');
    `);
    db.prepare(
      `INSERT OR IGNORE INTO _compact_keep_cards(id)
       SELECT CAST(key AS INTEGER) FROM projections
       WHERE collection = 'cards'
       ORDER BY json_extract(data, '$.id') DESC LIMIT ?`,
    ).run(keepLatestCards);
    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_cards(id)
      SELECT id FROM (
        SELECT CAST(key AS INTEGER) AS id,
          ROW_NUMBER() OVER (
            PARTITION BY json_extract(data, '$.rule'), json_extract(data, '$.lane'), json_extract(data, '$.state')
            ORDER BY json_extract(data, '$.id') DESC
          ) AS rn
        FROM projections
        WHERE collection = 'cards' AND json_extract(data, '$.state') IN ('done', 'closed')
      ) WHERE rn <= 20;
    `);

    // 2. Seed events from cards, timers, active pauses, sent=1 requests, observation horizon, and non-observation events.
    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT json_extract(data, '$.answer_event') FROM projections
      WHERE collection = 'cards'
        AND CAST(key AS INTEGER) IN (SELECT id FROM _compact_keep_cards)
        AND json_extract(data, '$.answer_event') IS NOT NULL;
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT json_extract(data, '$.event_id') FROM projections
      WHERE collection = 'timers' AND json_extract(data, '$.event_id') IS NOT NULL;
    `);
    db.prepare(
      `INSERT OR IGNORE INTO _compact_keep_events(id)
       SELECT CAST(e.key AS INTEGER)
       FROM projections e
       WHERE e.collection = 'events'
         AND json_extract(e.data, '$.paused') > ''
         AND EXISTS (
           SELECT 1 FROM projections p
           WHERE p.collection = 'pauses'
             AND (json_extract(p.data, '$.until') IS NULL OR json_extract(p.data, '$.until') > ?)
             AND json_extract(e.data, '$.received_at') >= json_extract(p.data, '$.since')
             AND EXISTS (
               SELECT 1 FROM json_each(json_extract(e.data, '$.paused')) j
               WHERE j.value = json_extract(p.data, '$.name')
             )
         )`,
    ).run(nowIso);

    const isEphemeralObs = `(
      (
        json_extract(data, '$.type') LIKE '%.observed'
        OR json_extract(data, '$.type') LIKE '%.evidence'
      )
      AND json_extract(data, '$.routed') = '[]'
      AND json_extract(data, '$.paused') IS NULL
      AND COALESCE(json_extract(data, '$.sent'), 0) != 1
    )`;

    db.prepare(
      `INSERT OR IGNORE INTO _compact_keep_events(id)
       SELECT CAST(key AS INTEGER) FROM projections
       WHERE collection = 'events'
         AND (
           json_extract(data, '$.received_at') >= ?
           OR (json_extract(data, '$.sent') = 1 AND json_extract(data, '$.received_at') >= ?)
           OR (NOT ${isEphemeralObs} AND json_extract(data, '$.received_at') >= ?)
         )`,
    ).run(cutoffObsIso, cutoffGeneralIso, cutoffGeneralIso);

    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT CAST(key AS INTEGER) FROM projections
      WHERE collection = 'events' AND json_extract(data, '$.routed') = '[]' AND NOT ${isEphemeralObs}
      ORDER BY json_extract(data, '$.id') DESC LIMIT 100;
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT id FROM (
        SELECT CAST(key AS INTEGER) AS id,
          ROW_NUMBER() OVER (
            PARTITION BY json_extract(data, '$.source')
            ORDER BY json_extract(data, '$.id') DESC
          ) AS rn
        FROM projections WHERE collection = 'events'
      ) WHERE rn <= 20;
    `);

    // 3. Runs to retain: active, within retainDays, latest page+history, latest settled per thread for resume, card-linked, sent=1 linked.
    db.prepare(
      `INSERT OR IGNORE INTO _compact_keep_runs(id)
       SELECT CAST(key AS INTEGER) FROM projections
       WHERE collection = 'runs'
         AND (
           json_extract(data, '$.state') IN ('queued', 'claimed', 'unknown')
           OR json_extract(data, '$.created_at') >= ?
           OR (json_extract(data, '$.finished_at') IS NOT NULL AND json_extract(data, '$.finished_at') >= ?)
         )`,
    ).run(cutoffGeneralIso, cutoffGeneralIso);
    db.prepare(
      `INSERT OR IGNORE INTO _compact_keep_runs(id)
       SELECT CAST(key AS INTEGER) FROM projections
       WHERE collection = 'runs'
       ORDER BY json_extract(data, '$.id') DESC LIMIT ?`,
    ).run(keepLatestRuns);
    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_runs(id)
      SELECT id FROM (
        SELECT CAST(key AS INTEGER) AS id,
          ROW_NUMBER() OVER (
            PARTITION BY json_extract(data, '$.rule'), json_extract(data, '$.lane')
            ORDER BY json_extract(data, '$.id') DESC
          ) AS rn
        FROM projections
        WHERE collection = 'runs' AND json_extract(data, '$.state') IN ('done', 'nothing', 'cancelled')
      ) WHERE rn = 1;
      INSERT OR IGNORE INTO _compact_keep_runs(id)
      SELECT json_extract(data, '$.run_id') FROM projections
      WHERE collection = 'cards'
        AND CAST(key AS INTEGER) IN (SELECT id FROM _compact_keep_cards)
        AND json_extract(data, '$.run_id') IS NOT NULL;
      INSERT OR IGNORE INTO _compact_keep_sent_runs(id)
      SELECT DISTINCT re.run_id
      FROM _compact_keep_events ke
      JOIN projections ev ON ev.collection = 'events' AND ev.key = CAST(ke.id AS TEXT)
      JOIN _compact_re re ON re.event_id = ke.id
      WHERE json_extract(ev.data, '$.sent') = 1;
      INSERT OR IGNORE INTO _compact_keep_runs(id)
      SELECT id FROM _compact_keep_sent_runs;
    `);

    // 4. Referential closure: keep events linked via run_events, and emitted events for kept sent=1 trigger runs (`eventOutcome`).
    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_cards(id)
      SELECT CAST(key AS INTEGER) FROM projections
      WHERE collection = 'cards' AND json_extract(data, '$.run_id') IN (SELECT id FROM _compact_keep_runs);
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT json_extract(c.data, '$.answer_event')
      FROM _compact_keep_cards kc
      JOIN projections c ON c.collection = 'cards' AND c.key = CAST(kc.id AS TEXT)
      WHERE json_extract(c.data, '$.answer_event') IS NOT NULL;
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT re.event_id
      FROM _compact_keep_runs kr
      JOIN _compact_re re ON re.run_id = kr.id;
      INSERT OR IGNORE INTO _compact_keep_events(id)
      SELECT CAST(em.value AS INTEGER)
      FROM _compact_keep_sent_runs sr
      JOIN projections r ON r.collection = 'runs' AND r.key = CAST(sr.id AS TEXT)
      JOIN json_each(COALESCE(json_extract(r.data, '$.emitted'), '[]')) em;
    `);

    // 5. Deliveries & config versions referenced by kept cards / runs.
    db.exec(`
      INSERT OR IGNORE INTO _compact_keep_deliveries(key)
      SELECT key FROM projections
      WHERE collection = 'deliveries' AND json_extract(data, '$.card_id') IN (SELECT id FROM _compact_keep_cards);
      INSERT OR IGNORE INTO _compact_keep_deliveries(key)
      SELECT key FROM projection_pending;
      INSERT OR IGNORE INTO _compact_keep_deliveries(key)
      SELECT key FROM (
        SELECT key,
          ROW_NUMBER() OVER (
            PARTITION BY json_extract(data, '$.channel')
            ORDER BY json_extract(data, '$.card_id') DESC
          ) AS rn
        FROM projections WHERE collection = 'deliveries'
      ) WHERE rn = 1;

      INSERT OR IGNORE INTO _compact_keep_configs(key) VALUES ('rules');
      INSERT OR IGNORE INTO _compact_keep_configs(key)
      SELECT CAST(json_extract(data, '$.version') AS TEXT) FROM projections
      WHERE collection = 'config' AND key = 'rules' AND json_extract(data, '$.version') IS NOT NULL;
      INSERT OR IGNORE INTO _compact_keep_configs(key)
      SELECT DISTINCT CAST(json_extract(data, '$.rules_version') AS TEXT) FROM projections
      WHERE collection = 'runs'
        AND CAST(key AS INTEGER) IN (SELECT id FROM _compact_keep_runs)
        AND json_extract(data, '$.rules_version') IS NOT NULL;

      INSERT OR IGNORE INTO _compact_keep_rule_seqs(seq)
      SELECT DISTINCT CAST(json_extract(data, '$.rules_version') AS INTEGER) FROM projections
      WHERE collection = 'runs'
        AND CAST(key AS INTEGER) IN (SELECT id FROM _compact_keep_runs)
        AND json_extract(data, '$.rules_version') IS NOT NULL;
    `);

    // 6. Pick contiguous prefix cutoff in facts while keeping tail and any referenced rules_version facts for `why(id)`.
    const tailKeep = totalFacts > MIN_TAIL_FACTS ? MIN_TAIL_FACTS : 1;
    const maxAllowedCutoff = Math.max(0, maxFactSeq - tailKeep);
    if (maxAllowedCutoff >= 1) {
      const candidate = db
        .prepare(
          `SELECT MAX(seq) AS s FROM facts
           WHERE seq <= ?
             AND json_extract(fact, '$.at') < ?
             AND seq NOT IN (SELECT seq FROM _compact_keep_rule_seqs)`,
        )
        .get(maxAllowedCutoff, cutoffFactMs) as { s: number | null } | undefined;
      if (candidate?.s && candidate.s >= 1) {
        const prefixCount = scalar(
          db,
          "SELECT COUNT(*) AS n FROM facts WHERE seq <= ? AND seq NOT IN (SELECT seq FROM _compact_keep_rule_seqs)",
          candidate.s,
        );
        // Only synthesize a checkpoint if we are actually compacting at least 2 historical facts (avoids rewriting an already-1-fact checkpoint).
        const existingCheckpoint = db
          .prepare("SELECT json_extract(fact, '$.type') AS t FROM facts WHERE seq = ?")
          .get(candidate.s) as { t: string | null } | undefined;
        if (prefixCount > 1 || (prefixCount === 1 && existingCheckpoint?.t !== "checkpoint")) {
          cutoffSeq = candidate.s;
        }
      }
    }

    // 7. Prune projections & projection_refs.
    deletedRunEvents = db
      .prepare(
        `DELETE FROM projections
         WHERE collection = 'run_events'
           AND (
             json_extract(data, '$.run_id') NOT IN (SELECT id FROM _compact_keep_runs)
             OR json_extract(data, '$.event_id') NOT IN (SELECT id FROM _compact_keep_events)
           )`,
      )
      .run().changes as number;
    deletedEvents = db
      .prepare(
        `DELETE FROM projections
         WHERE collection = 'events' AND CAST(key AS INTEGER) NOT IN (SELECT id FROM _compact_keep_events)`,
      )
      .run().changes as number;
    deletedRuns = db
      .prepare(
        `DELETE FROM projections
         WHERE collection = 'runs' AND CAST(key AS INTEGER) NOT IN (SELECT id FROM _compact_keep_runs)`,
      )
      .run().changes as number;
    deletedDeliveries = db
      .prepare(
        `DELETE FROM projections
         WHERE collection = 'deliveries' AND key NOT IN (SELECT key FROM _compact_keep_deliveries)`,
      )
      .run().changes as number;
    deletedCards = db
      .prepare(
        `DELETE FROM projections
         WHERE collection = 'cards' AND CAST(key AS INTEGER) NOT IN (SELECT id FROM _compact_keep_cards)`,
      )
      .run().changes as number;
    deletedConfigs = db
      .prepare(
        `DELETE FROM projections
         WHERE collection = 'config' AND key NOT IN (SELECT key FROM _compact_keep_configs)`,
      )
      .run().changes as number;

    db.exec(`
      DELETE FROM projection_refs
      WHERE collection IN ('events', 'runs', 'cards')
        AND NOT EXISTS (
          SELECT 1 FROM projections p WHERE p.collection = projection_refs.collection AND p.key = projection_refs.key
        );
    `);

    // 8. Consolidate facts <= cutoffSeq into one self-contained checkpoint fact so `rebuild()` & `why()` stay lossless.
    if (cutoffSeq !== null) {
      const cutoffRow = db.prepare("SELECT fact FROM facts WHERE seq = ?").get(cutoffSeq) as { fact: string } | undefined;
      const cutoffAt = cutoffRow ? Number((JSON.parse(cutoffRow.fact) as Fact).at) : cutoffFactMs;

      db.prepare(
        `INSERT OR IGNORE INTO _compact_pre_refs(collection, key)
         SELECT DISTINCT collection, key FROM projection_refs WHERE seq <= ?`,
      ).run(cutoffSeq);

      const changes: Change[] = [];
      for (const row of db
        .prepare("SELECT key, data FROM projections WHERE collection = 'config' AND key <> 'rules' ORDER BY key")
        .all() as { key: string; data: string }[]) {
        changes.push({ table: "config", key: row.key, row: JSON.parse(row.data) as Row });
      }
      const activeConfig = db
        .prepare("SELECT data FROM projections WHERE collection = 'config' AND key = 'rules'")
        .get() as { data: string } | undefined;
      if (activeConfig) changes.push({ table: "config", key: "rules", row: JSON.parse(activeConfig.data) as Row });

      const readTable = db.prepare("SELECT key, data FROM projections WHERE collection = ? ORDER BY key");
      const hasPostOnlyRef = new Set(["events", "runs", "cards"]);
      for (const table of CHECKPOINT_ORDER) {
        if (!hasPostOnlyRef.has(table)) {
          for (const row of readTable.all(table) as { key: string; data: string }[]) {
            changes.push({ table, key: row.key, row: JSON.parse(row.data) as Row });
          }
          continue;
        }
        for (const row of db
          .prepare(
            `SELECT p.key, p.data FROM projections p
             WHERE p.collection = ?
               AND (
                 EXISTS (SELECT 1 FROM _compact_pre_refs r WHERE r.collection = p.collection AND r.key = p.key)
                 OR NOT EXISTS (
                   SELECT 1 FROM projection_refs r WHERE r.collection = p.collection AND r.key = p.key AND r.seq > ?
                 )
               )
             ORDER BY p.key`,
          )
          .all(table, cutoffSeq) as { key: string; data: string }[]) {
          changes.push({ table, key: row.key, row: JSON.parse(row.data) as Row });
        }
      }

      db.prepare("DELETE FROM projection_refs WHERE seq <= ?").run(cutoffSeq);
      db.prepare("INSERT OR IGNORE INTO projection_refs(collection, key, seq) SELECT collection, key, ? FROM _compact_pre_refs").run(
        cutoffSeq,
      );

      deletedFacts = db
        .prepare("DELETE FROM facts WHERE seq <= ? AND seq NOT IN (SELECT seq FROM _compact_keep_rule_seqs)")
        .run(cutoffSeq).changes as number;
      const checkpoint: Fact = { version: 1, seq: cutoffSeq, at: cutoffAt, type: "checkpoint", changes };
      db.prepare("INSERT INTO facts(seq, fact) VALUES (?, ?)").run(cutoffSeq, JSON.stringify(checkpoint));
      deletedFacts = Math.max(0, deletedFacts - 1);
    }

    keptEvents = scalar(db, "SELECT COUNT(*) AS n FROM projections WHERE collection = 'events'");
    keptRuns = scalar(db, "SELECT COUNT(*) AS n FROM projections WHERE collection = 'runs'");
    keptFacts = scalar(db, "SELECT COUNT(*) AS n FROM facts");
    dropScratch(db);
    db.exec("COMMIT");
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {}
    throw error;
  }

  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  let vacuumed = false;
  const shouldVacuum =
    vacuumMode === true || (vacuumMode === "auto" && scalar(db, "PRAGMA freelist_count") >= AUTO_VACUUM_FREELIST_PAGES);
  if (shouldVacuum) {
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    vacuumed = true;
  }

  return {
    cutoffSeq,
    deletedFacts,
    deletedEvents,
    deletedRuns,
    deletedRunEvents,
    deletedCards,
    deletedDeliveries,
    deletedConfigs,
    keptEvents,
    keptRuns,
    keptFacts,
    vacuumed,
  };
}

function dbTotalBytes(database: string): number {
  let total = existsSync(database) ? statSync(database).size : 0;
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${database}${suffix}`;
    if (existsSync(sidecar)) total += statSync(sidecar).size;
  }
  return total;
}

function ensureStopped(database: string) {
  const probe = new DatabaseSync(database);
  try {
    probe.exec("PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
  } catch (error) {
    if (/locked|busy/i.test(String(error))) {
      throw new Error("中台还在跑：先停掉它（例如 agent-autoloop service remove 或停掉服务），再执行离线瘦身");
    }
    throw error;
  } finally {
    probe.close();
  }
}

/** Opens `home/hub.db` offline with `card_hash` registered, compacts history, vacuums, and verifies index integrity. */
export function compactHome(home: string, options: CompactOptions = {}): CompactHomeResult {
  const database = path.join(home, "hub.db");
  const keyFile = path.join(home, "master.key");
  if (!existsSync(database)) throw new Error(`找不到数据库：${database}`);
  if (!existsSync(keyFile)) throw new Error(`找不到主密钥：${keyFile}`);
  const secret = readFileSync(keyFile, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    throw new Error(`${keyFile} 坏了，已中止压缩`);
  }
  ensureStopped(database);
  const beforeBytes = dbTotalBytes(database);
  const env = { secret, publicUrl: "" };
  const db = new DatabaseSync(database);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=10000;");
    db.function("card_hash", { deterministic: true }, (id, at) => cardHash(env, id, at));
    const compacted = compactHubDatabase(db, { ...options, vacuum: options.vacuum ?? true });
    const check = db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
    const integrity = String(Object.values(check ?? {})[0] ?? "unknown");
    if (integrity !== "ok") {
      throw new Error(`压缩后数据库校验未通过：${integrity}`);
    }
    return {
      database,
      beforeBytes,
      afterBytes: dbTotalBytes(database),
      integrity,
      ...compacted,
    };
  } finally {
    db.close();
  }
}
