/**
 * Offline self-test for what protects a query from running on the wrong target:
 * the production write detection (sqlGuard) and the per-tenant session pool.
 */
import assert from 'assert';

import type { TenantEntry } from '../src/core/config';
import { buildConfigForTenant } from '../src/core/config';
import { runSingle } from '../src/core/runQuery';
import type { ScenarioContext } from '../src/core/scenarios';
import { SessionPool } from '../src/core/sessionPool';
import { findWriteOperations, isProductionEnvironment } from '../src/core/sqlGuard';

function test(name: string, fn: () => void): void {
  fn();
  console.log(`✔ ${name}`);
}

console.log('--- findWriteOperations ---');
const cases: [string, string[]][] = [
  ['SELECT * FROM dbo.Orders', []],
  ['select top 10 * from dbo.Orders where id = 1;', []],
  [';WITH c AS (SELECT 1 AS a) SELECT a FROM c', []],
  ['(SELECT 1) UNION (SELECT 2)', []],
  ['DECLARE @d date = GETDATE(); SELECT @d', []],
  ['', []],
  ['-- only a comment', []],
  ['DELETE FROM dbo.Orders', ['DELETE']],
  ['delete from dbo.Orders', ['DELETE']],
  ['/*x*/DELETE FROM t', ['DELETE']],
  ['/* outer /* nested */ still a comment */ SELECT 1', []],
  ['-- DELETE FROM t\nSELECT 1', []],
  ["SELECT 'delete from t' AS txt", []],
  ["SELECT 'it''s a delete' AS txt", []],
  ["SELECT N'update' AS txt", []],
  ['SELECT [Update], [a]]drop] FROM t', []],
  ['SELECT "delete" FROM t', []],
  ['SELECT updated_at, delete_flag, created FROM t', []],
  ['SELECT @delete', []],
  ['WITH c AS (SELECT 1 AS a) DELETE FROM c', ['DELETE']],
  ['UPDATE t SET a = 1', ['UPDATE']],
  [
    'SELECT COUNT(*) FROM t;\nDELETE FROM t;\nUPDATE t SET a = 1;\nDELETE FROM u;',
    ['DELETE', 'UPDATE'],
  ],
  ['INSERT INTO t VALUES (1)', ['INSERT']],
  ['MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1;', ['MERGE', 'UPDATE']],
  ['SELECT * FROM a INNER MERGE JOIN b ON a.id = b.id', []],
  ['SELECT 1 UNION SELECT 2 OPTION (MERGE UNION)', []],
  ['TRUNCATE TABLE t', ['TRUNCATE']],
  ['DROP TABLE t', ['DROP']],
  ['ALTER TABLE t ADD c int', ['ALTER']],
  ['CREATE TABLE t (a int)', ['CREATE']],
  ['GRANT SELECT ON t TO u', ['GRANT']],
  ['EXEC dbo.purge', ['EXEC']],
  ['execute sp_who', ['EXEC']],
  ['dbo.purge_orders', ['procedure call']],
  ['[dbo].[purge_orders]', ['procedure call']],
  ['sp_rename', ['procedure call']],
  ['SELECT * INTO dbo.copy FROM t', ['SELECT INTO']],
  ['SELECT * INTO [dbo].[copy] FROM t', ['SELECT INTO']],
  ['SELECT * INTO #tmp FROM t', []],
  ['BULK INSERT t FROM "x.csv"', ['BULK INSERT', 'INSERT']],
  ['BEGIN TRAN; DELETE FROM t; ROLLBACK', ['DELETE']],
];
for (const [sql, expected] of cases) {
  test(`${JSON.stringify(sql)} → ${expected.length ? expected.join(', ') : 'read only'}`, () => {
    assert.deepStrictEqual(findWriteOperations(sql), expected);
  });
}

console.log('--- isProductionEnvironment ---');
for (const [value, expected] of [
  ['PROD', true],
  ['prod', true],
  ['Production', true],
  ['PROD-EU', true],
  ['RECETTE', false],
  ['PREPROD', false],
  ['DEV', false],
  ['', false],
  [undefined, false],
] as [string | undefined, boolean][]) {
  test(`${String(value)} → ${expected}`, () => {
    assert.strictEqual(isProductionEnvironment(value), expected);
  });
}

console.log('--- SessionPool ---');
const A: TenantEntry = { alias: 'A', tenantId: 'ta', workspaceId: 'wa', connectionGuid: 'ca' };
const B: TenantEntry = { alias: 'B', tenantId: 'tb', workspaceId: 'wb' };
let tenants: TenantEntry[] = [A, B];
let globalTimeout = 1000;
let logDir = 'logs';
let created = 0;
const pool = new SessionPool({
  getTenants: () => tenants,
  configFor: (t) => buildConfigForTenant({ timeoutMs: globalTimeout }, t),
  create: (_t, cfg) => ({ id: ++created, cfg }),
  extraKey: () => logDir,
});

const a1 = pool.get('A');
const b1 = pool.get('B');
test('each tenant gets its own session, on its own workspace', () => {
  assert.notStrictEqual(a1, b1);
  assert.strictEqual(a1.cfg.workspaceId, 'wa');
  assert.strictEqual(b1.cfg.workspaceId, 'wb');
  assert.strictEqual(a1.cfg.tenantId, 'ta');
});
test('asking for one tenant does not disturb the other', () => {
  assert.strictEqual(pool.get('A'), a1);
  assert.strictEqual(pool.get('B'), b1);
  assert.strictEqual(pool.get('A'), a1);
});
test('a pipeline id resolved on a session survives the next lookup', () => {
  a1.cfg.pipelineId = '11111111-1111-1111-1111-111111111111';
  assert.strictEqual(pool.get('A').cfg.pipelineId, '11111111-1111-1111-1111-111111111111');
});
test('default connection, database, environment and manual databases keep the session', () => {
  tenants = [
    {
      ...A,
      connectionGuid: 'other',
      databaseName: 'Sales',
      environment: 'PROD',
      connections: [{ id: 'x', extraDatabases: ['Hidden'] }],
    },
    B,
  ];
  assert.strictEqual(pool.get('A'), a1);
});
test('a new workspace rebuilds that tenant only', () => {
  tenants = [{ ...A, workspaceId: 'wa2' }, B];
  const a2 = pool.get('A');
  assert.notStrictEqual(a2, a1);
  assert.strictEqual(a2.cfg.workspaceId, 'wa2');
  assert.strictEqual(pool.get('B'), b1);
});
test('a global setting the session is built from rebuilds it', () => {
  const before = pool.get('B');
  globalTimeout = 2000;
  assert.notStrictEqual(pool.get('B'), before);
});
test('the log folder rebuilds it too', () => {
  const before = pool.get('B');
  logDir = 'elsewhere';
  assert.notStrictEqual(pool.get('B'), before);
});
test('a tenant that no longer exists is an error, never another tenant', () => {
  tenants = [B];
  assert.throws(() => pool.get('A'), /"A" is no longer in the GatePulse settings/);
  assert.throws(() => pool.get(''), /No tenant is selected/);
});
test('all() lists every session opened, for sign-out', () => {
  assert.strictEqual(pool.all().length, 2);
});

/** Runs `query` against a runner whose first run fails on an xml column; returns every text sent. */
async function sentFor(query: string): Promise<string[]> {
  const sent: string[] = [];
  const logger = { child: () => logger, info() {}, warn() {}, error() {} };
  const run = (rows: Record<string, unknown>[], failed = false) => ({
    succeeded: !failed,
    error: failed ? { kind: 'unsupportedType', message: 'DataTypeNotSupported' } : undefined,
    activities: [{ rows }],
    checks: [],
  });
  const runner = {
    execute: async (p: { query: string }) => {
      sent.push(p.query);
      if (sent.length === 1) return run([], true);
      if (p.query.includes('dm_exec_describe_first_result_set'))
        return run([{ name: 'doc', system_type_name: 'xml' }]);
      return run([]);
    },
  };
  await runSingle(
    { logger, runner, cfg: {}, client: {} } as unknown as ScenarioContext,
    { connectionGuid: 'c', databaseName: 'd', query },
    { autoConvertUnsupportedTypes: true },
  );
  return sent;
}

void (async () => {
  console.log('--- automatic re-run after an unsupported column type ---');
  const read = await sentFor('SELECT * FROM t');
  assert.strictEqual(read.length, 3);
  assert.match(read[2], /CAST|CONVERT|nvarchar/i);
  console.log('✔ a read-only query is described, converted and run again');
  for (const q of [
    'SELECT * FROM t; DELETE FROM x',
    'SELECT * FROM t;\nINSERT INTO x VALUES (1)',
  ]) {
    assert.deepStrictEqual(await sentFor(q), [q]);
  }
  console.log('✔ a batch that can write is sent once and never re-run');
  console.log('\nall guard self-tests passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
