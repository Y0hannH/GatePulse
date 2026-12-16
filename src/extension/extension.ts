import type { AuthUi } from '@evolve-data/pulse-core';
import * as path from 'path';
import * as vscode from 'vscode';

import type { AuthFlow, ParameterNames, ParameterPayloadFormat, TenantEntry } from '../core/config';
import { buildConfigForTenant, isGuid, tenantConnections } from '../core/config';
import { serializeError } from '../core/errors';
import type { FabricConnection } from '../core/fabricClient';
import { isSupportedSqlConnection } from '../core/fabricClient';
import type { LogEntry, LogSink } from '../core/logger';
import { formatEntry } from '../core/logger';
import { ensurePipeline } from '../core/provision';
import type { ColumnInfo, ListScope, ParameterInfo, SchemaObject, ScriptableKind } from '../core/runQuery';
import {
  convertedColumnExpression,
  getCreateScript,
  listColumns,
  listDatabases,
  listRoutineParameters,
  listSchemaObjects,
  sqlIdentifier,
} from '../core/runQuery';
import type { ScenarioContext } from '../core/scenarios';
import type { Session } from '../core/session';
import { createSession } from '../core/session';
import { SessionPool, unknownTenant } from '../core/sessionPool';
import type { PanelServices } from './panel';
import { SqlPanel } from './panel';
import type {
  ConnectionTreeItem,
  DatabaseTreeItem,
  ObjectGroupTreeItem,
  RoutineTreeItem,
  SchemaTreeItem,
  TableTreeItem,
} from './tenantTree';
import { TenantTreeProvider } from './tenantTree';

/** Resolves and caches the pipeline id on `session.cfg` — shared by a query run, the panel's
 *  database picker, and the sidebar's schema tree, since all three need a working pipeline before
 *  they can execute anything (V1-SCOPE.md §1). */
async function ensurePipelineResolved(session: Session): Promise<void> {
  if (session.cfg.pipelineId) return;
  const resolved = await ensurePipeline(session.client, session.logger, session.cfg.parameterNames);
  session.cfg.pipelineId = resolved.id;
  if (resolved.created) {
    void vscode.window.showInformationMessage(
      `GatePulse: pipeline "${resolved.displayName}" was provisioned automatically in this workspace.`,
    );
  }
}

function scenarioContext(session: Session): ScenarioContext {
  return { cfg: session.cfg, runner: session.runner, client: session.client, logger: session.logger };
}

const CACHE_STORAGE_KEY = 'gatepulse.schemaMetadataCache';
const CONNECTION_NAMES_KEY = 'gatepulse.connectionNames';

/** Bumped when the shape of what is cached changes. 2: `objects` now also holds procedures and
 *  functions — an older cache would show a database without any until the next manual refresh. */
const CACHE_VERSION = 2;

interface PersistedSchemaCache {
  version?: number;
  databases: Record<string, string[]>;
  objects: Record<string, SchemaObject[]>;
  columns: Record<string, ColumnInfo[]>;
}

function schemaCachingEnabled(): boolean {
  return vscode.workspace.getConfiguration('gatepulse').get<boolean>('cacheSchemaMetadata', true);
}

class OutputChannelSink implements LogSink {
  constructor(private readonly channel: vscode.OutputChannel) {}
  write(entry: LogEntry): void {
    // Debug entries (HTTP calls) stay in the JSONL file only, to keep the demo output readable.
    if (entry.level === 'debug') return;
    this.channel.appendLine(formatEntry(entry));
  }
}

/** Everything settings-based except tenant identity/targeting — merged with one TenantEntry by buildConfigForTenant. */
function readGlobalConfig() {
  const c = vscode.workspace.getConfiguration('gatepulse');
  return {
    clientId: c.get<string>('clientId')?.trim(),
    authFlow: c.get<AuthFlow>('authFlow'),
    scopes: c.get<string[]>('scopes'),
    pollIntervalMs: c.get<number>('pollIntervalMs'),
    timeoutMs: c.get<number>('timeoutMs'),
    activityNames: c.get<string[]>('activityNames'),
    parameterPayloadFormat: c.get<ParameterPayloadFormat>('parameterPayloadFormat'),
    parameterNames: c.get<Partial<ParameterNames>>('parameterNames'),
  };
}

/** Unfiltered read of `gatepulse.tenants`, kept separate from readTenants() below so a write-back
 *  (addTenant, updateActiveTenant) never has to round-trip through the filtered list — doing so
 *  would silently drop any entry a user has mid-edit (e.g. an alias typed before tenantId/workspaceId)
 *  the next time any unrelated tenant action wrote the setting. */
function readRawTenants(): unknown[] {
  return vscode.workspace.getConfiguration('gatepulse').get<unknown[]>('tenants', []);
}

/**
 * `gatepulse.tenants`: no `scope: "resource"` — lives in User Settings by default, not tied to a
 * project/repo. GatePulse is used standalone, like the mssql extension (V1-SCOPE.md §2).
 */
export function readTenants(): TenantEntry[] {
  return readRawTenants().filter(
    (t): t is TenantEntry =>
      !!t &&
      typeof (t as TenantEntry).alias === 'string' &&
      typeof (t as TenantEntry).tenantId === 'string' &&
      typeof (t as TenantEntry).workspaceId === 'string',
  );
}

/** Rewrites one connection's manual databases. The default connection's legacy tenant-level list is
 *  folded in and cleared so it can't resurrect a database that was just removed. */
async function updateConnectionExtras(
  tenant: TenantEntry,
  connectionGuid: string,
  change: (current: string[]) => string[],
): Promise<void> {
  const same = (id: string | undefined) => id?.toLowerCase() === connectionGuid.toLowerCase();
  const current = tenantConnections(tenant).find((c) => same(c.id))?.extraDatabases ?? [];
  const next = change(current);
  const connections = [...(tenant.connections ?? [])];
  const i = connections.findIndex((c) => same(c.id));
  if (i >= 0) connections[i] = { ...connections[i], extraDatabases: next };
  else connections.push({ id: connectionGuid, extraDatabases: next });
  await updateTenant(tenant.alias, {
    connections,
    ...(same(tenant.connectionGuid) ? { extraDatabases: [] } : {}),
  });
}

/** The tenant of the query tab the user was last in. It only decides where a *new* tab opens and
 *  which tenant a command without a tab acts on: every open tab keeps its own tenant. */
const DEFAULT_TENANT_KEY = 'gatepulse.activeTenantAlias';
const EMPTY_TENANT: TenantEntry = { alias: '', tenantId: '', workspaceId: '' };

/** globalState, not workspaceState — it must survive with no folder open (V1-SCOPE.md §2). */
function getDefaultTenant(context: vscode.ExtensionContext, tenants: TenantEntry[]): TenantEntry {
  const alias = context.globalState.get<string>(DEFAULT_TENANT_KEY);
  return tenants.find((t) => t.alias === alias) ?? tenants[0] ?? EMPTY_TENANT;
}

/** Merges a patch into one tenant's `gatepulse.tenants` entry — Global scope, never Workspace
 *  (V1-SCOPE.md §2/§3). Writes back over readRawTenants(), not readTenants(): any other malformed
 *  entry in the array is passed through untouched instead of being dropped by the round-trip. */
async function updateTenant(
  alias: string,
  patch: Partial<Omit<TenantEntry, 'alias' | 'tenantId' | 'workspaceId'>>,
): Promise<void> {
  const updated = readRawTenants().map((t) =>
    t && typeof t === 'object' && (t as TenantEntry).alias === alias ? { ...t, ...patch } : t,
  );
  await vscode.workspace
    .getConfiguration('gatepulse')
    .update('tenants', updated, vscode.ConfigurationTarget.Global);
}

/** Asks for a tenant's environment label. '' = remove the badge, undefined = the user backed out. */
async function pickEnvironment(tenant: TenantEntry): Promise<string | undefined> {
  const CUSTOM = 'custom';
  const items = [
    { label: 'PROD', description: 'Red badge, and a confirmation before any query that writes', value: 'PROD' },
    { label: 'RECETTE', description: 'Badge only', value: 'RECETTE' },
    { label: 'DEV', description: 'Badge only', value: 'DEV' },
    { label: '$(edit) Other…', description: 'Type your own label (one starting with "prod" asks before writes)', value: CUSTOM },
    ...(tenant.environment ? [{ label: '$(close) No badge', description: 'Remove the environment', value: '' }] : []),
  ];
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `GatePulse: environment of "${tenant.alias}"${tenant.environment ? ` (now ${tenant.environment})` : ''}`,
  });
  if (!picked) return undefined;
  if (picked.value !== CUSTOM) return picked.value;
  const typed = await vscode.window.showInputBox({
    prompt: `GatePulse: environment label for "${tenant.alias}"`,
    placeHolder: 'UAT',
    value: tenant.environment,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? (v.trim().length > 24 ? 'Keep it short: it is shown as a badge' : null) : 'Label required'),
  });
  return typed?.trim() || undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const channel = vscode.window.createOutputChannel('GatePulse');
  context.subscriptions.push(channel);
  const authUi: AuthUi = {
    showDeviceCode(info) {
      channel.appendLine(info.message);
      channel.show(true);
      void vscode.window
        .showInformationMessage(
          `GatePulse sign-in: enter code ${info.userCode} at ${info.verificationUri}`,
          'Copy code & open browser',
        )
        .then(async (choice) => {
          if (!choice) return;
          await vscode.env.clipboard.writeText(info.userCode);
          await vscode.env.openExternal(vscode.Uri.parse(info.verificationUri));
        });
    },
  };

  const logDirectory = (): string =>
    vscode.workspace.getConfiguration('gatepulse').get<string>('logDirectory')?.trim() ||
    path.join(context.globalStorageUri.fsPath, 'logs');

  // One session per tenant, rebuilt only when what it was built from changes — see SessionPool.
  const sessions = new SessionPool<Session>({
    getTenants: readTenants,
    configFor: (tenant) => buildConfigForTenant(readGlobalConfig(), tenant),
    extraKey: logDirectory,
    create: (tenant, cfg) => {
      const session = createSession({
        cfg,
        logDir: logDirectory(),
        authUi,
        sinks: [new OutputChannelSink(channel)],
      });
      session.logger.info('extension.session', `Session ready — JSONL log: ${session.logFile}`, {
        tenantAlias: tenant.alias,
        workspaceId: cfg.workspaceId,
        pipelineId: cfg.pipelineId,
        parameterPayloadFormat: cfg.parameterPayloadFormat,
      });
      return session;
    },
  });
  const getSession = (alias: string): Session => sessions.get(alias);

  const getDefaultTenantAlias = (): string => getDefaultTenant(context, readTenants()).alias;
  const setDefaultTenantAlias = (alias: string): void => {
    if (!alias || alias === context.globalState.get<string>(DEFAULT_TENANT_KEY)) return;
    void context.globalState.update(DEFAULT_TENANT_KEY, alias).then(() => tenantTree.refresh());
  };
  /** For a command that is not attached to anything: the tenant of the tab the user is in. */
  const currentTenantAlias = (): string => SqlPanel.current?.tenantAlias || getDefaultTenantAlias();

  // Schema-metadata caches, shared by the panel (database picker + editor autocomplete) and the
  // sidebar tree — whichever surface asks first fetches, the other reuses it (no reason to run the
  // same discovery query twice). Loaded from globalState at startup so a VS Code reload doesn't
  // throw away what was already discovered; gated by gatepulse.cacheSchemaMetadata.
  const persisted = context.globalState.get<PersistedSchemaCache>(CACHE_STORAGE_KEY);
  const databaseCache = new Map<string, string[]>(
    schemaCachingEnabled() && persisted ? Object.entries(persisted.databases) : [],
  );
  const schemaCache = new Map<string, SchemaObject[]>(
    schemaCachingEnabled() && persisted && persisted.version === CACHE_VERSION
      ? Object.entries(persisted.objects)
      : [],
  );
  // Parameters of procedures/functions: in memory only (cheap, and nothing but the tree reads them).
  const parametersCache = new Map<string, ParameterInfo[]>();
  const columnsCache = new Map<string, ColumnInfo[]>(
    schemaCachingEnabled() && persisted ? Object.entries(persisted.columns) : [],
  );

  const persistSchemaCaches = (): void => {
    if (!schemaCachingEnabled()) return;
    void context.globalState.update(CACHE_STORAGE_KEY, {
      version: CACHE_VERSION,
      databases: Object.fromEntries(databaseCache),
      objects: Object.fromEntries(schemaCache),
      columns: Object.fromEntries(columnsCache),
    } satisfies PersistedSchemaCache);
  };

  // guid -> display name, remembered across restarts (and across tenants: the dropdown/tree show the
  // default connection's name for tenants that aren't the active one, whose token can't list it now).
  const connectionNames: Record<string, string> = {
    ...context.globalState.get<Record<string, string>>(CONNECTION_NAMES_KEY, {}),
  };
  const getConnectionName = (guid: string | undefined): string | undefined =>
    guid ? connectionNames[guid.toLowerCase()] : undefined;
  const rememberConnectionNames = (connections: FabricConnection[]): void => {
    let changed = false;
    for (const c of connections) {
      const key = c.id.toLowerCase();
      if (connectionNames[key] !== c.displayName) {
        connectionNames[key] = c.displayName;
        changed = true;
      }
    }
    if (changed) void context.globalState.update(CONNECTION_NAMES_KEY, connectionNames);
  };

  /** Listed databases + the ones the user added by hand under this connection of that tenant. */
  const withExtraDatabases = (alias: string, names: string[], connectionGuid: string): string[] => {
    const tenant = readTenants().find((t) => t.alias === alias);
    const extras =
      (tenant ? tenantConnections(tenant) : []).find(
        (c) => c.id.toLowerCase() === connectionGuid.toLowerCase(),
      )?.extraDatabases ?? [];
    const seen = new Set(names.map((n) => n.toLowerCase()));
    return [...names, ...extras.filter((e) => !seen.has(e.toLowerCase()))].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
  };

  // Per tenant, and tied to the session that listed them: a rebuilt session lists again.
  const connectionCache = new Map<string, { session: Session; items: FabricConnection[] }>();

  /** Never throws: a listing failure degrades to "no connections found", never blocks manual entry. */
  const getConnections = async (alias: string, force = false): Promise<FabricConnection[]> => {
    let s: Session;
    try {
      s = getSession(alias);
    } catch {
      return [];
    }
    const cached = connectionCache.get(alias);
    if (!force && cached?.session === s) return cached.items;
    try {
      const items = (await s.client.listConnections()).filter(isSupportedSqlConnection);
      rememberConnectionNames(items);
      connectionCache.set(alias, { session: s, items });
      return items;
    } catch (err) {
      s.logger.warn('connections.listFailed', `Could not list Fabric connections: ${(err as Error).message}`);
      return [];
    }
  };

  // In-flight dedup for the three discovery calls below: the panel and the sidebar tree can both
  // ask for the same (connection, database[, schema, table]) within the same tick — e.g. opening
  // the panel while its schema tree node is already expanding — and each is a real Fabric pipeline
  // run, not a local lookup. Sharing the pending promise means a second caller awaits the first
  // one's result instead of triggering a second run for data the first is already fetching.
  const databasesInFlight = new Map<string, Promise<string[]>>();
  const schemaObjectsInFlight = new Map<string, Promise<SchemaObject[]>>();
  const columnsInFlight = new Map<string, Promise<ColumnInfo[]>>();

  const getDatabases = async (
    alias: string,
    connectionGuid: string,
    databaseNameHint: string,
    force: boolean,
  ): Promise<string[]> => {
    const flight = `${alias}\n${connectionGuid}`;
    if (!force) {
      const cached = databaseCache.get(connectionGuid);
      if (cached) return cached;
      const pending = databasesInFlight.get(flight);
      if (pending) return pending;
    }
    const promise = (async () => {
      const s = getSession(alias);
      await ensurePipelineResolved(s);
      const names = await listDatabases(scenarioContext(s), connectionGuid, databaseNameHint);
      databaseCache.set(connectionGuid, names);
      persistSchemaCaches();
      return names;
    })();
    databasesInFlight.set(flight, promise);
    try {
      return await promise;
    } finally {
      if (databasesInFlight.get(flight) === promise) databasesInFlight.delete(flight);
    }
  };

  const getSchemaObjects = async (
    alias: string,
    connectionGuid: string,
    databaseName: string,
  ): Promise<SchemaObject[]> => {
    const key = `${connectionGuid}:${databaseName}`;
    const flight = `${alias}\n${key}`;
    const cached = schemaCache.get(key);
    if (cached) return cached;
    const pending = schemaObjectsInFlight.get(flight);
    if (pending) return pending;
    const promise = (async () => {
      const s = getSession(alias);
      await ensurePipelineResolved(s);
      const objects = await listSchemaObjects(scenarioContext(s), connectionGuid, databaseName);
      schemaCache.set(key, objects);
      persistSchemaCaches();
      return objects;
    })();
    schemaObjectsInFlight.set(flight, promise);
    try {
      return await promise;
    } finally {
      if (schemaObjectsInFlight.get(flight) === promise) schemaObjectsInFlight.delete(flight);
    }
  };

  const getColumns = async (
    alias: string,
    connectionGuid: string,
    databaseName: string,
    schema: string,
    table: string,
  ): Promise<ColumnInfo[]> => {
    const key = `${connectionGuid}:${databaseName}:${schema}:${table}`;
    const flight = `${alias}\n${key}`;
    const cached = columnsCache.get(key);
    if (cached) return cached;
    const pending = columnsInFlight.get(flight);
    if (pending) return pending;
    const promise = (async () => {
      const s = getSession(alias);
      await ensurePipelineResolved(s);
      const columns = await listColumns(scenarioContext(s), connectionGuid, databaseName, schema, table);
      columnsCache.set(key, columns);
      persistSchemaCaches();
      return columns;
    })();
    columnsInFlight.set(flight, promise);
    try {
      return await promise;
    } finally {
      if (columnsInFlight.get(flight) === promise) columnsInFlight.delete(flight);
    }
  };

  const parametersInFlight = new Map<string, Promise<ParameterInfo[]>>();

  const getParameters = async (
    alias: string,
    connectionGuid: string,
    databaseName: string,
    schema: string,
    routine: string,
  ): Promise<ParameterInfo[]> => {
    const key = `${connectionGuid}:${databaseName}:${schema}:${routine}`;
    const flight = `${alias}\n${key}`;
    const cached = parametersCache.get(key);
    if (cached) return cached;
    const pending = parametersInFlight.get(flight);
    if (pending) return pending;
    const promise = (async () => {
      const s = getSession(alias);
      await ensurePipelineResolved(s);
      const parameters = await listRoutineParameters(
        scenarioContext(s),
        connectionGuid,
        databaseName,
        schema,
        routine,
      );
      parametersCache.set(key, parameters);
      return parameters;
    })();
    parametersInFlight.set(flight, promise);
    try {
      return await promise;
    } finally {
      if (parametersInFlight.get(flight) === promise) parametersInFlight.delete(flight);
    }
  };

  const panelServices: PanelServices = {
    getSession,
    getTenants: readTenants,
    getDefaultTenantAlias,
    setDefaultTenantAlias,
    ensurePipelineResolved,
    getDatabases: async (alias, connectionGuid, hint, force) =>
      withExtraDatabases(alias, await getDatabases(alias, connectionGuid, hint, force), connectionGuid),
    getSchemaObjects,
    getColumns,
    getConnections,
    getConnectionName,
  };

  const tenantTree = new TenantTreeProvider(
    readTenants,
    getDefaultTenantAlias,
    getConnectionName,
    async (alias) => void (await getConnections(alias)),
    (alias, connectionGuid) => getDatabases(alias, connectionGuid, '', false),
    getSchemaObjects,
    getColumns,
    getParameters,
  );
  const tenantTreeView = vscode.window.createTreeView('gatepulse.tenantsView', {
    treeDataProvider: tenantTree,
  });

  /** Builds `SELECT TOP 100 ...` for "GatePulse: Select Top 100 Rows". Uses `*` unless a column has
   *  a type the Lookup can't transfer (binary, xml, spatial...): then every column is listed and
   *  those are cast to text, so the query just works instead of failing on its first run. Falls back
   *  to `*` if the column list can't be fetched at all (metadata is never a precondition to querying). */
  const buildTableQuery = async (
    alias: string,
    connectionGuid: string,
    databaseName: string,
    schema: string,
    table: string,
  ): Promise<string> => {
    try {
      const columns = await getColumns(alias, connectionGuid, databaseName, schema, table);
      const items = columns.map((c) => {
        const id = sqlIdentifier(c.name);
        const expr = convertedColumnExpression(id, c.dataType);
        return { text: expr ? `${expr} AS ${id}` : id, converted: !!expr };
      });
      if (items.some((i) => i.converted)) {
        return `SELECT TOP 100 ${items.map((i) => i.text).join(', ')} FROM ${sqlIdentifier(schema)}.${sqlIdentifier(table)}`;
      }
    } catch {
      // Fall through to the plain `*`.
    }
    return `SELECT TOP 100 * FROM ${sqlIdentifier(schema)}.${sqlIdentifier(table)}`;
  };

  /** What a command needs to act on one object — a tree item, or a row of the search box. */
  interface ObjectTarget {
    tenantAlias: string;
    connectionGuid: string;
    databaseName: string;
    schemaName: string;
    name: string;
  }

  const selectTop100For = async (t: ObjectTarget): Promise<void> => {
    const { tenantAlias, connectionGuid, databaseName, schemaName, name } = t;
    // An untouched tab is reused; one with a query in it is left alone and a new tab is opened.
    // Immediate `*` first — the exclusion check is itself a real query and can take a few seconds;
    // no reason to leave the panel empty that whole time when a plain SELECT * works right away.
    const query = `SELECT TOP 100 * FROM ${sqlIdentifier(schemaName)}.${sqlIdentifier(name)}`;
    const panel = SqlPanel.openQuery(context, panelServices, channel, {
      tenantAlias,
      connectionGuid,
      databaseName,
      query,
    });
    // Silently upgraded to an explicit column list moments later if one needs excluding — unless
    // the tab has moved on by then (query edited, or another target picked).
    const refined = await buildTableQuery(tenantAlias, connectionGuid, databaseName, schemaName, name);
    if (refined !== query) panel.refineQuery(query, refined);
  };

  /** "New Query": always a new tab, empty editor. From the palette (no database given) it opens on
   *  the default tenant. */
  const newQueryFor = (
    target?: { tenantAlias: string; connectionGuid: string; databaseName: string },
  ): void => {
    SqlPanel.create(context, panelServices, channel, target && { ...target, query: '' });
  };

  const scriptCreateFor = async (t: ObjectTarget, kind: ScriptableKind): Promise<void> => {
    const { tenantAlias, connectionGuid, databaseName, schemaName, name } = t;
    try {
      const script = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `GatePulse: scripting ${sqlIdentifier(schemaName)}.${sqlIdentifier(name)}…`,
        },
        async () => {
          const s = getSession(tenantAlias);
          await ensurePipelineResolved(s);
          return getCreateScript(scenarioContext(s), connectionGuid, databaseName, schemaName, name, kind);
        },
      );
      const doc = await vscode.workspace.openTextDocument({ language: 'sql', content: script });
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (err) {
      const error = serializeError(err);
      channel.appendLine(`scriptCreate.failed — [${error.kind}] ${error.message}`);
      void vscode.window.showErrorMessage(`GatePulse: could not script the ${kind} — ${error.message}`);
    }
  };

  /**
   * "Refresh" on a database, a schema or a Tables/Views/Procedures/Functions folder: re-reads that
   * part of the object list from the server and replaces it in the shared cache. Only the scope is
   * queried — a schema refresh does not page through a 10,000-object database — and the cached
   * columns/parameters of the objects in scope are dropped too, so a changed table shows its new
   * columns the next time it is expanded. A *new* schema only appears with a database refresh.
   */
  const refreshObjects = async (
    item?: DatabaseTreeItem | SchemaTreeItem | ObjectGroupTreeItem,
  ): Promise<void> => {
    if (!item) return;
    const { tenantAlias, connectionGuid, databaseName } = item;
    const scope: ListScope | undefined =
      'kind' in item
        ? { schema: item.schemaName, kind: item.kind }
        : 'schemaName' in item
          ? { schema: item.schemaName }
          : undefined;
    const label =
      'kind' in item
        ? `${item.schemaName} › ${item.kind}s`
        : 'schemaName' in item
          ? item.schemaName
          : databaseName;
    const key = `${connectionGuid}:${databaseName}`;
    const inScope = (o: SchemaObject): boolean =>
      (scope?.schema === undefined || o.schema === scope.schema) &&
      (scope?.kind === undefined || o.type === scope.kind);
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: `GatePulse: refreshing ${label}…`,
        },
        async () => {
          const s = getSession(tenantAlias);
          await ensurePipelineResolved(s);
          const fresh = await listSchemaObjects(scenarioContext(s), connectionGuid, databaseName, scope);
          const old = schemaCache.get(key);
          // No cached list to patch (cleared meanwhile): the scoped result would be a partial list.
          if (scope && !old) return;
          schemaCache.set(key, scope && old ? [...old.filter((o) => !inScope(o)), ...fresh] : fresh);
          for (const o of [...(old ?? []).filter(inScope), ...fresh]) {
            const objectKey = `${key}:${o.schema}:${o.name}`;
            columnsCache.delete(objectKey);
            parametersCache.delete(objectKey);
          }
          persistSchemaCaches();
        },
      );
    } catch (err) {
      const error = serializeError(err);
      channel.appendLine(`refreshObjects.failed — [${error.kind}] ${error.message}`);
      void vscode.window.showErrorMessage(`GatePulse: could not refresh ${label} — ${error.message}`);
      return;
    }
    SqlPanel.invalidateAllSchemas();
    tenantTree.refresh();
  };

  const OBJECT_KIND_ICON: Record<SchemaObject['type'], string> = {
    table: 'table',
    view: 'eye',
    procedure: 'symbol-event',
    function: 'symbol-function',
  };
  const OBJECT_KIND_LABEL: Record<SchemaObject['type'], string> = {
    table: 'table',
    view: 'view',
    procedure: 'stored procedure',
    function: 'function',
  };

  interface ObjectPickItem extends vscode.QuickPickItem {
    object: SchemaObject;
  }

  /**
   * Search box over every object of one database (tables, views, procedures, functions of all
   * schemas), fed by the same cache as the tree — so it is instant once the database was expanded
   * (and loads the list first otherwise). The tree itself only knows what has been expanded, which
   * is why VS Code's own tree filter cannot do this job. Enter acts on the object: tables and views
   * open "Select Top 100 Rows", procedures and functions open "Script as CREATE" (views also get a
   * button for the script).
   */
  const searchObjects = async (item?: DatabaseTreeItem): Promise<void> => {
    let db: { tenantAlias: string; connectionGuid: string; databaseName: string } | undefined = item;
    if (!db) {
      // Palette / title bar: offer the loaded databases of the tenant of the tab the user is in.
      const alias = currentTenantAlias();
      const tenant = readTenants().find((t) => t.alias === alias) ?? EMPTY_TENANT;
      const guids = new Set(tenantConnections(tenant).map((c) => c.id.toLowerCase()));
      const loaded = [...schemaCache.keys()]
        .map((key) => {
          const i = key.indexOf(':'); // a GUID has no colon, a database name might
          return { connectionGuid: key.slice(0, i), databaseName: key.slice(i + 1) };
        })
        .filter((k) => guids.has(k.connectionGuid.toLowerCase()));
      if (loaded.length === 0) {
        void vscode.window.showInformationMessage(
          'GatePulse: expand a database in the tree first, then search its objects (magnifier on the database row).',
        );
        return;
      }
      const picked =
        loaded.length === 1
          ? loaded[0]
          : (
              await vscode.window.showQuickPick(
                loaded.map((k) => ({
                  label: k.databaseName,
                  description: getConnectionName(k.connectionGuid) ?? k.connectionGuid,
                  value: k,
                })),
                { placeHolder: 'GatePulse: search the objects of which database?' },
              )
            )?.value;
      if (!picked) return;
      db = { tenantAlias: tenant.alias, ...picked };
    }
    const { tenantAlias, connectionGuid, databaseName } = db;
    let objects: SchemaObject[];
    try {
      objects = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: `GatePulse: loading the objects of ${databaseName}…`,
        },
        () => getSchemaObjects(tenantAlias, connectionGuid, databaseName),
      );
    } catch (err) {
      void vscode.window.showErrorMessage(
        `GatePulse: could not list the objects of ${databaseName} — ${serializeError(err).message}`,
      );
      return;
    }
    if (objects.length === 0) {
      void vscode.window.showInformationMessage(`GatePulse: no object found in ${databaseName}.`);
      return;
    }
    const target = (o: SchemaObject): ObjectTarget => ({
      tenantAlias,
      connectionGuid,
      databaseName,
      schemaName: o.schema,
      name: o.name,
    });
    const act = (o: SchemaObject): Promise<void> =>
      o.type === 'table' || o.type === 'view'
        ? selectTop100For(target(o))
        : scriptCreateFor(target(o), o.type);
    const scriptButton: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon('file-code'),
      tooltip: 'Script as CREATE',
    };
    const qp = vscode.window.createQuickPick<ObjectPickItem>();
    qp.title = `GatePulse: ${databaseName} — ${objects.length} object${objects.length > 1 ? 's' : ''}`;
    qp.placeholder = 'Type part of a name (schema.name works) — Enter: Select Top 100 / Script as CREATE';
    qp.matchOnDescription = true; // typing "procedure" or "view" narrows by kind
    // Label is `schema.name` so a qualified search matches; the icon tells the kind at a glance.
    qp.items = objects
      .slice()
      .sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`, undefined, { sensitivity: 'base' }))
      .map((o) => ({
        label: `$(${OBJECT_KIND_ICON[o.type]}) ${o.schema}.${o.name}`,
        description: OBJECT_KIND_LABEL[o.type],
        buttons: o.type === 'view' ? [scriptButton] : [],
        object: o,
      }));
    qp.onDidAccept(() => {
      const picked = qp.selectedItems[0];
      qp.hide();
      if (picked) void act(picked.object);
    });
    qp.onDidTriggerItemButton((e) => {
      qp.hide();
      void scriptCreateFor(target(e.item.object), 'view');
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  };

  context.subscriptions.push(
    tenantTreeView,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gatepulse.cacheSchemaMetadata')) {
        if (schemaCachingEnabled()) persistSchemaCaches();
        else void context.globalState.update(CACHE_STORAGE_KEY, undefined);
      }
      if (!e.affectsConfiguration('gatepulse')) return;
      // Sessions rebuild themselves if they need to (SessionPool); open tabs keep their tenant,
      // connection and database, and only re-read what is displayed around them.
      SqlPanel.refreshAllDefaults();
      tenantTree.refresh();
    }),
    vscode.commands.registerCommand('gatepulse.openPanel', () =>
      SqlPanel.show(context, panelServices, channel),
    ),
    // Icon on a database row, the panel's "new tab" button, or the palette: always a new tab.
    vscode.commands.registerCommand('gatepulse.newQuery', (item?: DatabaseTreeItem) => newQueryFor(item)),
    // Sidebar tree row click: one step from "pick a tenant" to "query it", no palette involved.
    vscode.commands.registerCommand('gatepulse.openTenant', (alias: string) => {
      SqlPanel.openTenant(context, panelServices, channel, alias);
    }),
    // Right-click on a table/view in the tree — deliberately NOT a plain-click side effect anymore:
    // that used to overwrite whatever the user was typing in the editor the moment they clicked a
    // row just to browse it. VS Code passes the clicked TreeItem itself as the sole argument for a
    // view/item/context command.
    vscode.commands.registerCommand('gatepulse.selectTop100', async (item?: TableTreeItem) => {
      if (!item) return;
      await selectTop100For({ ...item, name: item.tableName });
    }),
    // Right-click on a view/procedure/function: opens its CREATE script in an untitled SQL editor.
    // Tables are not offered (their DDL is not stored by SQL Server, it would have to be rebuilt).
    vscode.commands.registerCommand('gatepulse.scriptCreate', async (item?: TableTreeItem | RoutineTreeItem) => {
      if (!item) return;
      const target =
        'routineName' in item
          ? { ...item, name: item.routineName, kind: item.routineType as 'table' | ScriptableKind }
          : { ...item, name: item.tableName, kind: item.objectType as 'table' | ScriptableKind };
      if (target.kind === 'table') {
        void vscode.window.showInformationMessage(
          'GatePulse: scripting a table is not available yet — only views, procedures and functions.',
        );
        return;
      }
      await scriptCreateFor(target, target.kind);
    }),
    // Magnifier on a database row, or the title bar / palette (then it asks which loaded database).
    vscode.commands.registerCommand('gatepulse.searchObjects', (item?: DatabaseTreeItem) =>
      searchObjects(item),
    ),
    vscode.commands.registerCommand('gatepulse.refreshObjects', (item?: DatabaseTreeItem | SchemaTreeItem | ObjectGroupTreeItem) =>
      refreshObjects(item),
    ),
    vscode.commands.registerCommand('gatepulse.refreshSchemaTree', () => {
      databaseCache.clear();
      schemaCache.clear();
      columnsCache.clear();
      parametersCache.clear();
      void context.globalState.update(CACHE_STORAGE_KEY, undefined);
      SqlPanel.invalidateAllSchemas();
      tenantTree.refresh();
    }),
    // "+" on a tenant row: attach another connection to browse under it.
    vscode.commands.registerCommand('gatepulse.addConnection', async (item?: { tenant: TenantEntry }) => {
      const alias = item?.tenant.alias ?? currentTenantAlias();
      const tenant = readTenants().find((t) => t.alias === alias) ?? EMPTY_TENANT;
      if (!tenant.alias) {
        void vscode.window.showWarningMessage('GatePulse: add a tenant first.');
        return;
      }
      const already = new Set(tenantConnections(tenant).map((c) => c.id.toLowerCase()));
      const listed = (await getConnections(tenant.alias)).filter((c) => !already.has(c.id.toLowerCase()));
      const MANUAL = 'manual';
      const picked = await vscode.window.showQuickPick(
        [
          ...listed.map((c) => ({
            label: c.displayName,
            description: c.id,
            detail: c.gatewayId ? 'Gateway' : c.connectivityType,
            id: c.id as string,
            name: c.displayName as string | undefined,
          })),
          { label: '$(edit) Enter a connection GUID…', description: '', detail: undefined, id: MANUAL, name: undefined },
        ],
        { placeHolder: `GatePulse: add a connection to "${tenant.alias}"` },
      );
      if (!picked) return;
      let id = picked.id;
      let name = picked.name;
      if (id === MANUAL) {
        id =
          (
            await vscode.window.showInputBox({
              prompt: 'GatePulse: connection GUID',
              placeHolder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
              ignoreFocusOut: true,
              validateInput: (v) =>
                !isGuid(v.trim())
                  ? 'GUID expected'
                  : already.has(v.trim().toLowerCase())
                    ? 'This connection is already on the tenant'
                    : null,
            })
          )?.trim() ?? '';
        if (!id) return;
        name = getConnectionName(id);
      }
      const patch: Partial<TenantEntry> = {
        connections: [...(tenant.connections ?? []), { id, ...(name ? { name } : {}) }],
      };
      if (!tenant.connectionGuid) patch.connectionGuid = id; // first connection becomes the default
      await updateTenant(tenant.alias, patch);
    }),
    vscode.commands.registerCommand('gatepulse.removeConnection', async (item?: ConnectionTreeItem) => {
      const tenant = item && readTenants().find((t) => t.alias === item.tenantAlias);
      if (!item || !tenant) return;
      const same = (id: string | undefined) => id?.toLowerCase() === item.connectionGuid.toLowerCase();
      await updateTenant(tenant.alias, {
        connections: (tenant.connections ?? []).filter((c) => !same(c.id)),
        ...(same(tenant.connectionGuid) ? { connectionGuid: '', extraDatabases: [] } : {}),
      });
    }),
    // "+" on a connection row: databases `sys.databases` does not list for this login (queryable all
    // the same) are added by hand, under that connection.
    vscode.commands.registerCommand('gatepulse.addDatabase', async (item?: ConnectionTreeItem) => {
      const tenant = readTenants().find((t) => t.alias === (item?.tenantAlias ?? currentTenantAlias()));
      const connection =
        tenant &&
        tenantConnections(tenant).find((c) =>
          item ? c.id.toLowerCase() === item.connectionGuid.toLowerCase() : c.isDefault,
        );
      if (!tenant || !connection) {
        void vscode.window.showWarningMessage('GatePulse: pick a connection first.');
        return;
      }
      const name = (
        await vscode.window.showInputBox({
          prompt: `GatePulse: database to add under "${connection.name ?? getConnectionName(connection.id) ?? connection.id}"`,
          placeHolder: 'MyDatabase',
          ignoreFocusOut: true,
          validateInput: (v) => (v.trim() ? null : 'Name required'),
        })
      )?.trim();
      if (!name || connection.extraDatabases.some((d) => d.toLowerCase() === name.toLowerCase())) return;
      await updateConnectionExtras(tenant, connection.id, (cur) => [...cur, name]);
    }),
    vscode.commands.registerCommand('gatepulse.removeDatabase', async (item?: DatabaseTreeItem) => {
      const tenant = item && readTenants().find((t) => t.alias === item.tenantAlias);
      if (!item || !tenant) return;
      await updateConnectionExtras(tenant, item.connectionGuid, (cur) =>
        cur.filter((d) => d.toLowerCase() !== item.databaseName.toLowerCase()),
      );
    }),
    vscode.commands.registerCommand('gatepulse.showLogs', () => channel.show()),
    // The user guide ships inside the extension (media/guide.md); VS Code's built-in Markdown
    // preview renders it, so it works offline and needs no webview of our own.
    vscode.commands.registerCommand('gatepulse.openGuide', () =>
      vscode.commands.executeCommand(
        'markdown.showPreview',
        vscode.Uri.joinPath(context.extensionUri, 'media', 'guide.md'),
      ),
    ),
    vscode.commands.registerCommand('gatepulse.signOut', () => {
      for (const s of sessions.all()) s.auth.signOut();
      void vscode.window.showInformationMessage(
        'GatePulse: signed out — the next run will ask you to sign in again.',
      );
    }),
    // Changes the tenant of the query tab the user is in (the panel's own dropdown does the same
    // for its tab), and where the next new tab opens. Other tabs are not touched.
    vscode.commands.registerCommand('gatepulse.switchTenant', async () => {
      const tenants = readTenants();
      if (tenants.length === 0) {
        void vscode.window.showWarningMessage(
          'GatePulse: no tenant configured ("gatepulse.tenants" is empty).',
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        tenants.map((t) => ({ label: t.alias, description: t.environment, detail: t.tenantId, tenant: t })),
        {
          placeHolder: SqlPanel.current
            ? 'GatePulse: tenant for the current query tab'
            : 'GatePulse: tenant for new query tabs',
        },
      );
      if (!picked) return;
      setDefaultTenantAlias(picked.tenant.alias);
      SqlPanel.current?.changeTenant(picked.tenant.alias);
    }),
    vscode.commands.registerCommand(
      'gatepulse.setTenantEnvironment',
      async (item?: string | { tenant: TenantEntry }) => {
        const tenants = readTenants();
        let alias = typeof item === 'string' ? item : item?.tenant.alias;
        if (!alias) {
          const picked = await vscode.window.showQuickPick(
            tenants.map((t) => ({ label: t.alias, description: t.environment, alias: t.alias })),
            { placeHolder: 'GatePulse: set the environment of which tenant?' },
          );
          alias = picked?.alias;
        }
        const tenant = tenants.find((t) => t.alias === alias);
        if (!tenant) return;
        const environment = await pickEnvironment(tenant);
        if (environment === undefined) return;
        await updateTenant(tenant.alias, { environment: environment || undefined });
      },
    ),
    vscode.commands.registerCommand('gatepulse.addTenant', async () => {
      // Raw, not readTenants(): the duplicate-alias check should also catch a malformed entry that
      // already has this alias, and the write-back below must preserve every existing entry as-is
      // (including malformed ones still being edited by hand) rather than dropping them.
      const existingRaw = readRawTenants();
      const existingAliases = existingRaw
        .map((t) => (t && typeof t === 'object' ? (t as TenantEntry).alias : undefined))
        .filter((a): a is string => typeof a === 'string');
      // ignoreFocusOut: filling in a tenantId/workspaceId almost always means copying it from
      // elsewhere (Azure / Fabric portal) — without it the box closed as soon as the window lost focus.
      const alias = (
        await vscode.window.showInputBox({
          prompt: 'GatePulse: tenant name (alias)',
          placeHolder: 'Client A - Prod',
          ignoreFocusOut: true,
          validateInput: (v) => {
            const trimmed = v.trim();
            if (!trimmed) return 'Alias required';
            if (existingAliases.some((a) => a.toLowerCase() === trimmed.toLowerCase()))
              return `The alias "${trimmed}" already exists`;
            return null;
          },
        })
      )?.trim();
      if (!alias) return;
      const tenantId = (
        await vscode.window.showInputBox({
          prompt: 'GatePulse: tenant ID (Entra ID GUID)',
          placeHolder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
          ignoreFocusOut: true,
          validateInput: (v) => (isGuid(v.trim()) ? null : 'GUID expected'),
        })
      )?.trim();
      if (!tenantId) return;
      const workspaceId = (
        await vscode.window.showInputBox({
          prompt: 'GatePulse: workspace ID (Fabric GUID)',
          placeHolder: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
          ignoreFocusOut: true,
          validateInput: (v) => (isGuid(v.trim()) ? null : 'GUID expected'),
        })
      )?.trim();
      if (!workspaceId) return;
      // Global, never Workspace: GatePulse is used without an open folder (V1-SCOPE.md §2).
      await vscode.workspace
        .getConfiguration('gatepulse')
        .update('tenants', [...existingRaw, { alias, tenantId, workspaceId }], vscode.ConfigurationTarget.Global);
      setDefaultTenantAlias(alias);
      // An untouched tab moves to the new tenant; a tab with a query in it stays where it is.
      if (SqlPanel.current?.isReusable) SqlPanel.current.changeTenant(alias);
    }),
    vscode.commands.registerCommand('gatepulse.pickConnection', async () => {
      const alias = currentTenantAlias();
      if (!alias) {
        void vscode.window.showWarningMessage(`GatePulse: ${unknownTenant(alias).message}`);
        return;
      }
      const connections = await getConnections(alias);
      if (connections.length === 0) {
        void vscode.window.showInformationMessage(
          'GatePulse: no SQL connection found (or the list is unavailable) — enter the GUID by hand in the panel.',
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        connections.map((c) => ({
          label: c.displayName,
          description: c.id,
          // No gatewayId on a cloud connection — detail then just shows the connection's own type.
          detail: c.gatewayId ? `gateway ${c.gatewayId}` : c.connectivityType,
          connection: c,
        })),
        { placeHolder: `GatePulse: choose a SQL connection for "${alias}"` },
      );
      if (!picked) return;
      // The list is this tenant's: it only goes into the tab if the tab is still on that tenant.
      if (SqlPanel.current?.tenantAlias === alias) SqlPanel.current.setConnectionGuid(picked.connection.id);
      const choice = await vscode.window.showInformationMessage(
        `GatePulse: using connection "${picked.connection.displayName}".`,
        'Save as default for this tenant',
      );
      if (choice) await updateTenant(alias, { connectionGuid: picked.connection.id });
    }),
    vscode.commands.registerCommand('gatepulse.pickPipelineOverride', async () => {
      const alias = currentTenantAlias();
      let items: { id: string; displayName: string; type: string }[];
      try {
        items = await getSession(alias).client.listItems('DataPipeline');
      } catch (err) {
        void vscode.window.showErrorMessage(
          `GatePulse: could not list the workspace's pipelines (${(err as Error).message}).`,
        );
        return;
      }
      if (items.length === 0) {
        void vscode.window.showInformationMessage('GatePulse: no pipeline found in this workspace.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        items.map((i) => ({ label: i.displayName, description: i.id, item: i })),
        { placeHolder: `GatePulse: manual override — choose the pipeline for "${alias}"` },
      );
      if (!picked) return;
      await updateTenant(alias, { pipelineId: picked.item.id });
      void vscode.window.showInformationMessage(
        `GatePulse: pipeline "${picked.item.displayName}" set as the override for "${alias}".`,
      );
    }),
    vscode.commands.registerCommand('gatepulse.refreshConnections', async () => {
      const connections = await getConnections(currentTenantAlias(), true);
      SqlPanel.refreshAllDefaults();
      void vscode.window.showInformationMessage(
        `GatePulse: ${connections.length} SQL connection(s) found.`,
      );
    }),
  );
}

export function deactivate(): void {}
