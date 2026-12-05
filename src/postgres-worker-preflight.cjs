'use strict';

// Match the table-level grants in the PostgreSQL rehearsal. This is a
// catalog-only diagnostic, not permission to start a writer or proof that
// constraints, triggers, RLS or the signed-intent store are usable.
const required = [
  { name: 'linked_positions', privileges: ['SELECT', 'INSERT', 'UPDATE'],
    columns: ['genesis', 'owner', 'id', 'entry', 'slot', 'evidence', 'evidence_sha256', 'conflict_slot', 'conflict_sha256'] },
  { name: 'position_inbox', privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    columns: ['seq', 'sha', 'evidence', 'reason', 'attempts', 'retry_at'] },
  { name: 'position_indexer_cursors', privileges: ['SELECT', 'INSERT', 'UPDATE'],
    columns: ['source', 'genesis', 'seq'] },
  { name: 'paired_chain_cursors', privileges: ['SELECT', 'INSERT', 'UPDATE'],
    columns: ['genesis', 'owner', 'id', 'anchor', 'anchor_slot', 'through_slot'] },
];

async function inspectPostgresWorkerDatabase(pool) {
  // One snapshot of system catalogs only: never query receipt bodies, call
  // nextval, probe DML, lock queue rows, or open the proof journal.
  const { rows } = await pool.query(`
    WITH target AS (
      SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = 'hedge_bet'
    ), relations AS (
      SELECT c.oid, c.relname, c.relkind FROM pg_catalog.pg_class c JOIN target t ON t.oid = c.relnamespace
    )
    SELECT 'read-only-target' AS check,
           NOT pg_catalog.pg_is_in_recovery() AND pg_catalog.current_setting('transaction_read_only') = 'off' AS ok
    UNION ALL
    SELECT 'schema-usage', coalesce((SELECT pg_catalog.has_schema_privilege(oid, 'USAGE') FROM target), false)
    UNION ALL
    SELECT wanted.name, CASE WHEN r.relkind = 'r' THEN
      NOT EXISTS (
        SELECT 1 FROM pg_catalog.unnest(wanted.privileges) AS p(privilege)
        WHERE NOT pg_catalog.has_table_privilege(r.oid, p.privilege)
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.unnest(wanted.columns) AS wanted_col(name)
        WHERE NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid = r.oid AND a.attname = wanted_col.name AND a.attnum > 0 AND NOT a.attisdropped
        )
      ) ELSE false END
    FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS wanted(name text, privileges text[], columns text[])
    LEFT JOIN relations r ON r.relname = wanted.name
    UNION ALL
    SELECT 'inbox-identity-usage', EXISTS (
      SELECT 1 FROM relations s
      JOIN pg_catalog.pg_depend d ON d.objid = s.oid AND d.deptype = 'i'
        AND d.classid = 'pg_catalog.pg_class'::regclass
        AND d.refclassid = 'pg_catalog.pg_class'::regclass
      JOIN relations q ON q.oid = d.refobjid AND q.relname = 'position_inbox' AND q.relkind = 'r'
      JOIN pg_catalog.pg_attribute a ON a.attrelid = q.oid AND a.attnum = d.refobjsubid
        AND a.attname = 'seq' AND NOT a.attisdropped AND a.attidentity = 'a'
      WHERE s.relname = 'position_inbox_seq_seq'
        AND CASE WHEN s.relkind = 'S' THEN pg_catalog.has_sequence_privilege(s.oid, 'USAGE') ELSE false END
    )`, [JSON.stringify(required)]);
  const failures = rows.filter(row => row.ok !== true).map(row => row.check).sort();
  return failures.length ? { state: 'worker-database-not-ready', failures } : { state: 'worker-database-ready' };
}

module.exports = { inspectPostgresWorkerDatabase };
