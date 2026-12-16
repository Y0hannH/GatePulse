import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as vscode from 'vscode';

import type { TenantEntry } from '../core/config';
import { checkConfig, checkTenants, isGuid } from '../core/config';
import { serializeError } from '../core/errors';
import type { FabricConnection } from '../core/fabricClient';
import type { ColumnInfo, SchemaObject } from '../core/runQuery';
import { runSingle } from '../core/runQuery';
import type { ScenarioContext, ScenarioReport } from '../core/scenarios';
import type { Session } from '../core/session';
import { compactRun } from '../core/session';
import { unknownTenant } from '../core/sessionPool';
import { findWriteOperations, isProductionEnvironment } from '../core/sqlGuard';

/**
 * Everything the panel needs from extension.ts, bundled instead of threaded as positional
 * arguments — session/auth, pipeline resolution, and the three metadata caches (databases, schema
 * objects, columns) are all owned by extension.ts and *shared* with the sidebar tree, so the panel
 * only ever calls through these, never touches a cache directly.
 */
export interface PanelServices {
  /** Session of one tenant. Throws if the tenant is no longer in the settings. */
  getSession: (alias: string) => Session;
  getTenants: () => TenantEntry[];
  /** Where a new tab opens when nothing says otherwise: the tenant of the tab last used. */
  getDefaultTenantAlias: () => string;
  setDefaultTenantAlias: (alias: string) => void;
  ensurePipelineResolved: (session: Session) => Promise<void>;
  getDatabases: (
    alias: string,
    connectionGuid: string,
    databaseNameHint: string,
    force: boolean,
  ) => Promise<string[]>;
  getSchemaObjects: (alias: string, connectionGuid: string, databaseName: string) => Promise<SchemaObject[]>;
  getColumns: (
    alias: string,
    connectionGuid: string,
    databaseName: string,
    schema: string,
    table: string,
  ) => Promise<ColumnInfo[]>;
  /** Fabric SQL connections that tenant can use (cached; `force` re-lists). Never throws. */
  getConnections: (alias: string, force?: boolean) => Promise<FabricConnection[]>;
  /** Display name remembered for a connection GUID, if it was ever listed. */
  getConnectionName: (guid: string | undefined) => string | undefined;
}

/** Where a query tab points, and optionally the text to put in its editor. */
export interface QueryTarget {
  tenantAlias: string;
  connectionGuid: string;
  databaseName: string;
  query?: string;
}

type TargetMessage = QueryTarget & { type: 'target'; run: boolean };

type FromWebview =
  | { type: 'ready' }
  | { type: 'run'; tenantAlias: string; connectionGuid: string; databaseName: string; query: string }
  | { type: 'cancel' }
  | { type: 'showLogs' }
  | { type: 'openSettings' }
  | { type: 'openGuide' }
  | { type: 'newTab'; connectionGuid: string; databaseName: string }
  | { type: 'editorState'; databaseName: string; empty: boolean }
  | { type: 'setTenant'; alias: string }
  | { type: 'setEnvironment' }
  | { type: 'loadHistory'; entry: HistoryEntry; run: boolean }
  | { type: 'addTenant' }
  | { type: 'refreshConnections' }
  | { type: 'listDatabases'; connectionGuid: string; databaseNameHint: string; force: boolean }
  | { type: 'listTables'; connectionGuid: string; databaseName: string }
  | { type: 'listTableColumns'; connectionGuid: string; databaseName: string; schema: string; table: string }
  | { type: 'exportCsv'; activityName: string; columns: string[]; rows: Record<string, unknown>[] };

interface HistoryEntry {
  query: string;
  timestamp: string;
  tenantAlias: string;
  connectionGuid: string;
  databaseName: string;
  succeeded: boolean;
}

const HISTORY_KEY = 'gatepulse.history';
const HISTORY_CAP = 50;

const PANEL_TITLE = 'GatePulse SQL';

export class SqlPanel {
  /** Every open query tab. Each one is its own webview (own tenant, editor, results, run). */
  private static readonly panels = new Set<SqlPanel>();
  private static lastActive: SqlPanel | undefined;
  private controller: AbortController | undefined;
  /** True while the production confirmation dialog is open. */
  private confirming = false;
  private disposed = false;
  /** Reported by the webview: lets "Select Top 100" reuse an untouched tab instead of opening another. */
  private editorEmpty = true;
  private databaseName = '';
  /** A postMessage sent before the webview's listener is attached is lost: what has to reach a tab
   *  that is still loading waits here for its 'ready'. */
  private ready = false;
  private pendingTarget: TargetMessage | undefined;
  /** UI-level dedup only (avoid two 'databasesLoading' messages in flight) — the actual fetch and
   *  its cache live in extension.ts, shared with the sidebar tree. */
  private readonly databasesInFlight = new Set<string>();

  /** The tab the user was last in (or, failing that, the most recently opened one). */
  static get current(): SqlPanel | undefined {
    if (SqlPanel.lastActive && SqlPanel.panels.has(SqlPanel.lastActive)) return SqlPanel.lastActive;
    return [...SqlPanel.panels].pop();
  }

  /** Settings changed: every tab re-reads what is displayed around it. None changes target. */
  static refreshAllDefaults(): void {
    for (const p of SqlPanel.panels) p.refreshDefaults();
  }

  static invalidateAllSchemas(): void {
    for (const p of SqlPanel.panels) p.invalidateSchema();
  }

  /** Brings the current tab forward, or opens the first one. */
  static show(
    context: vscode.ExtensionContext,
    services: PanelServices,
    channel: vscode.OutputChannel,
  ): SqlPanel {
    const existing = SqlPanel.current;
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    return SqlPanel.create(context, services, channel);
  }

  /** Always opens a new tab (next to the current one, so tabs stay grouped). Without a target it
   *  opens on the default tenant and that tenant's default connection and database. */
  static create(
    context: vscode.ExtensionContext,
    services: PanelServices,
    channel: vscode.OutputChannel,
    target?: QueryTarget,
  ): SqlPanel {
    const beside = SqlPanel.current?.panel.viewColumn;
    const panel = vscode.window.createWebviewPanel(
      'gatepulse.sql',
      PANEL_TITLE,
      beside ?? vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      },
    );
    const tab = new SqlPanel(
      panel,
      context,
      services,
      channel,
      target?.tenantAlias ?? services.getDefaultTenantAlias(),
    );
    if (target) tab.applyTarget(target);
    return tab;
  }

  /** For a command that fills in a query: reuses the current tab when it is untouched, otherwise
   *  opens a new one — never overwrites what the user is writing, never moves it to another tenant. */
  static openQuery(
    context: vscode.ExtensionContext,
    services: PanelServices,
    channel: vscode.OutputChannel,
    target: QueryTarget,
  ): SqlPanel {
    const existing = SqlPanel.current;
    if (existing?.isReusable) {
      existing.panel.reveal();
      existing.applyTarget(target);
      return existing;
    }
    return SqlPanel.create(context, services, channel, target);
  }

  /** A query tab on this tenant: one that is already open, else an untouched one, else a new one. */
  static openTenant(
    context: vscode.ExtensionContext,
    services: PanelServices,
    channel: vscode.OutputChannel,
    alias: string,
  ): void {
    const current = SqlPanel.current;
    const open =
      current?.tenantAlias === alias
        ? current
        : [...SqlPanel.panels].reverse().find((p) => p.tenantAlias === alias);
    if (open) {
      open.panel.reveal();
      return;
    }
    if (current?.isReusable) {
      current.panel.reveal();
      current.changeTenant(alias);
      return;
    }
    const tenant = services.getTenants().find((t) => t.alias === alias);
    SqlPanel.create(context, services, channel, {
      tenantAlias: alias,
      connectionGuid: tenant?.connectionGuid ?? '',
      databaseName: tenant?.databaseName ?? '',
    });
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly services: PanelServices,
    private readonly channel: vscode.OutputChannel,
    /** The tenant this tab queries. It changes only through applyTarget(): an action on this tab, or
     *  the reuse of this tab while it is untouched. Never because of another tab or the sidebar. */
    private alias: string,
  ) {
    SqlPanel.panels.add(this);
    SqlPanel.lastActive = this;
    services.setDefaultTenantAlias(alias);
    panel.webview.html = this.html();
    this.updateTitle();
    panel.onDidChangeViewState((e) => {
      if (!e.webviewPanel.active) return;
      SqlPanel.lastActive = this;
      services.setDefaultTenantAlias(this.alias);
    });
    panel.onDidDispose(() => {
      this.disposed = true;
      this.controller?.abort();
      SqlPanel.panels.delete(this);
      if (SqlPanel.lastActive === this) SqlPanel.lastActive = undefined;
    });
    panel.webview.onDidReceiveMessage((m: FromWebview) =>
      // onMessage's own handlers already catch what they expect to fail (listDatabases, run...);
      // this is the backstop for anything that doesn't — an unhandled rejection here would
      // otherwise vanish silently instead of surfacing anywhere a user could see it.
      this.onMessage(m).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.channel.appendLine(`[panel] unhandled error handling "${m.type}": ${message}`);
      }),
    );
  }

  get tenantAlias(): string {
    return this.alias;
  }

  /** Untouched: nothing written, nothing running. Only such a tab may be given another target from
   *  outside (tree click, Select Top 100...). */
  get isReusable(): boolean {
    return this.editorEmpty && !this.controller && !this.confirming;
  }

  private get tenant(): TenantEntry | undefined {
    return this.services.getTenants().find((t) => t.alias === this.alias);
  }

  private updateTitle(): void {
    // Tenant first: with several tabs open, it is what must not be confused.
    this.panel.title = this.alias
      ? [this.alias, this.databaseName || PANEL_TITLE].join(' · ')
      : PANEL_TITLE;
  }

  /** Points this tab at a target (and fills its editor, if the target carries a query). */
  private applyTarget(target: QueryTarget, run = false): void {
    this.alias = target.tenantAlias;
    this.databaseName = target.databaseName.trim();
    // Known now, without waiting for the webview's report.
    if (target.query !== undefined) this.editorEmpty = !target.query.trim();
    this.updateTitle();
    if (this.panel.active) this.services.setDefaultTenantAlias(this.alias);
    const message: TargetMessage = { type: 'target', ...target, run };
    if (!this.ready) {
      this.pendingTarget = message;
      return;
    }
    void this.post(message);
    this.refreshDefaults();
  }

  /** Moves this tab to another tenant, on that tenant's default connection and database. */
  changeTenant(alias: string): void {
    if (alias === this.alias) return;
    if (this.controller || this.confirming) {
      void vscode.window.showWarningMessage(
        'GatePulse: a query is running in this tab. Wait for it to finish, or cancel it, before changing its tenant.',
      );
      return;
    }
    const tenant = this.services.getTenants().find((t) => t.alias === alias);
    if (!tenant) return;
    this.applyTarget({
      tenantAlias: alias,
      connectionGuid: tenant.connectionGuid ?? '',
      databaseName: tenant.databaseName ?? '',
    });
  }

  /** Replaces a query this tab was just given by a better version of it — unless it was edited. */
  refineQuery(expected: string, query: string): void {
    if (!this.ready) {
      if (this.pendingTarget?.query === expected) this.pendingTarget.query = query;
      return;
    }
    void this.post({ type: 'refineQuery', expected, query });
  }

  private problems(): string[] {
    const tenants = this.services.getTenants();
    if (!this.tenant) return [...checkTenants(tenants), unknownTenant(this.alias).message];
    return [...checkTenants(tenants), ...checkConfig(this.services.getSession(this.alias).cfg)];
  }

  private tenantOptions() {
    return this.services.getTenants().map((t) => ({
      alias: t.alias,
      tenantId: t.tenantId,
      environment: t.environment ?? '',
      production: isProductionEnvironment(t.environment),
      connectionName: this.services.getConnectionName(t.connectionGuid),
    }));
  }

  /** Re-sends what surrounds the query: tenants, problems, history. Never a new target. */
  refreshDefaults(): void {
    if (!this.alias) {
      // A tab opened before any tenant existed takes the first one that appears.
      const first = this.services.getDefaultTenantAlias();
      if (first) return this.changeTenant(first);
    }
    const tenant = this.tenant;
    void this.post({
      type: 'init',
      tenantAlias: this.alias,
      defaults: { connectionGuid: tenant?.connectionGuid ?? '', databaseName: tenant?.databaseName ?? '' },
      configProblems: this.problems(),
      tenants: this.tenantOptions(),
      history: this.getHistory(),
    });
    void this.sendConnections(false);
  }

  /** Posts the connection list (names + GUIDs) for the panel's connection dropdown. A failure just
   *  leaves the dropdown on manual GUID entry — and, once names are known, the tenant dropdown is
   *  re-sent so it can show the default connection's name. */
  private async sendConnections(force: boolean): Promise<void> {
    if (!this.tenant || checkConfig(this.services.getSession(this.alias).cfg).length) return; // nothing to list with yet
    const alias = this.alias;
    const connections = await this.services.getConnections(alias, force);
    if (alias !== this.alias) return; // the tab moved to another tenant meanwhile
    await this.post({
      type: 'connections',
      tenantAlias: alias,
      items: connections.map((c) => ({
        id: c.id,
        name: c.displayName,
        detail: c.gatewayId ? 'Gateway' : c.connectivityType,
      })),
      tenants: this.tenantOptions(),
    });
  }

  private post(message: unknown): Thenable<boolean> {
    // A tab closed mid-run (or mid-prefill) must not throw "Webview is disposed" from a late post.
    if (this.disposed) return Promise.resolve(false);
    return this.panel.webview.postMessage(message);
  }

  private getHistory(): HistoryEntry[] {
    return this.context.globalState.get<HistoryEntry[]>(HISTORY_KEY, []);
  }

  /** Query text + metadata only — never the result rows (V1-SCOPE.md §4, point D.1). */
  private async addHistory(entry: HistoryEntry): Promise<void> {
    const next = [entry, ...this.getHistory()].slice(0, HISTORY_CAP);
    await this.context.globalState.update(HISTORY_KEY, next);
    // The history is shared by every tab.
    for (const p of SqlPanel.panels) void p.post({ type: 'history', entries: next });
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.refreshDefaults();
        if (this.pendingTarget) {
          void this.post(this.pendingTarget);
          this.pendingTarget = undefined;
        }
        return;
      case 'cancel':
        this.controller?.abort();
        return;
      case 'showLogs':
        this.channel.show();
        return;
      case 'openGuide':
        await vscode.commands.executeCommand('gatepulse.openGuide');
        return;
      case 'newTab':
        // Same tenant, connection and database as this tab, empty editor.
        await vscode.commands.executeCommand('gatepulse.newQuery', {
          tenantAlias: this.alias,
          connectionGuid: m.connectionGuid.trim(),
          databaseName: m.databaseName.trim(),
        });
        return;
      case 'editorState':
        this.editorEmpty = m.empty;
        this.databaseName = m.databaseName.trim();
        this.updateTitle();
        return;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'gatepulse');
        return;
      case 'setTenant':
        return this.changeTenant(m.alias);
      case 'setEnvironment':
        await vscode.commands.executeCommand('gatepulse.setTenantEnvironment', this.alias);
        return;
      case 'loadHistory':
        return this.loadHistory(m.entry, m.run);
      case 'addTenant':
        return vscode.commands.executeCommand('gatepulse.addTenant');
      case 'refreshConnections':
        return this.sendConnections(true);
      case 'exportCsv':
        return this.exportCsv(m);
      case 'listDatabases':
        return this.handleListDatabases(m);
      case 'listTables':
        return this.handleListTables(m);
      case 'listTableColumns':
        return this.handleListTableColumns(m);
      case 'run':
        return this.execute(m);
    }
  }

  /** A history entry goes back where it ran: loading it moves this tab to the entry's tenant. */
  private async loadHistory(entry: HistoryEntry, run: boolean): Promise<void> {
    if (this.controller || this.confirming) return;
    if (!this.services.getTenants().some((t) => t.alias === entry.tenantAlias)) {
      await this.post({
        type: 'error',
        error: {
          kind: 'config',
          message: `This query ran on the tenant "${entry.tenantAlias}", which is no longer in the GatePulse settings. It was not loaded.`,
        },
      });
      return;
    }
    this.applyTarget(
      {
        tenantAlias: entry.tenantAlias,
        connectionGuid: entry.connectionGuid,
        databaseName: entry.databaseName,
        query: entry.query,
      },
      run,
    );
  }

  private async handleListDatabases(m: Extract<FromWebview, { type: 'listDatabases' }>): Promise<void> {
    const connectionGuid = m.connectionGuid.trim();
    if (!isGuid(connectionGuid)) return; // silently ignored: the field isn't a usable GUID yet
    const tenantAlias = this.alias;
    const flight = `${tenantAlias}\n${connectionGuid}`;
    if (this.databasesInFlight.has(flight)) return;
    this.databasesInFlight.add(flight);
    await this.post({ type: 'databasesLoading', tenantAlias, connectionGuid });
    try {
      const problems = this.problems();
      if (problems.length) throw new Error(problems.join(' • '));
      const names = await this.services.getDatabases(tenantAlias, connectionGuid, m.databaseNameHint, m.force);
      await this.post({ type: 'databases', tenantAlias, connectionGuid, names });
    } catch (err) {
      // Never blocking: the field stays a plain text input either way (V1-SCOPE.md §3's "repli").
      const error = serializeError(err);
      this.channel.appendLine(`panel.listDatabases.failed — [${error.kind}] ${error.message}`);
      await this.post({ type: 'databases', tenantAlias, connectionGuid, names: [], error: error.message });
    } finally {
      this.databasesInFlight.delete(flight);
    }
  }

  /** Table list for the editor's autocomplete — shares extension.ts's cache with the sidebar tree
   *  (V1-SCOPE.md §4, point D): whichever surface asks first fetches, the other reuses it. */
  private async handleListTables(m: Extract<FromWebview, { type: 'listTables' }>): Promise<void> {
    const connectionGuid = m.connectionGuid.trim();
    const databaseName = m.databaseName.trim();
    if (!isGuid(connectionGuid) || !databaseName) {
      await this.post({ type: 'tables', connectionGuid, databaseName, objects: [] });
      return;
    }
    try {
      const objects = await this.services.getSchemaObjects(this.alias, connectionGuid, databaseName);
      await this.post({ type: 'tables', connectionGuid, databaseName, objects });
    } catch (err) {
      const error = serializeError(err);
      this.channel.appendLine(`panel.listTables.failed — [${error.kind}] ${error.message}`);
      await this.post({ type: 'tables', connectionGuid, databaseName, objects: [] });
    }
  }

  private async handleListTableColumns(
    m: Extract<FromWebview, { type: 'listTableColumns' }>,
  ): Promise<void> {
    const connectionGuid = m.connectionGuid.trim();
    const databaseName = m.databaseName.trim();
    try {
      const columns = await this.services.getColumns(this.alias, connectionGuid, databaseName, m.schema, m.table);
      await this.post({ type: 'tableColumns', table: m.table, columns });
    } catch (err) {
      const error = serializeError(err);
      this.channel.appendLine(`panel.listTableColumns.failed — [${error.kind}] ${error.message}`);
      await this.post({ type: 'tableColumns', table: m.table, columns: [] });
    }
  }

  /** The shared object/column caches changed (a "Refresh" in the tree): the webview's own copy used
   *  by the autocomplete is dropped and re-requested. */
  invalidateSchema(): void {
    void this.post({ type: 'invalidateSchema' });
  }

  /** setConnectionGuid: applies a picked GUID directly to the open panel — see extension.ts's pickConnection. */
  setConnectionGuid(value: string): void {
    void this.post({ type: 'setConnectionGuid', value });
  }

  private async exportCsv(m: Extract<FromWebview, { type: 'exportCsv' }>): Promise<void> {
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(`${m.activityName || 'result'}.csv`),
      filters: { CSV: ['csv'] },
    });
    if (!uri) return;
    try {
      await fs.promises.writeFile(uri.fsPath, toCsv(m.columns, m.rows), 'utf8');
      void vscode.window.showInformationMessage(`GatePulse: exported to ${uri.fsPath}`);
    } catch (err) {
      // A locked/read-only target (e.g. the CSV still open in Excel) used to throw synchronously
      // and vanish — the write is now async and its failure is surfaced explicitly.
      void vscode.window.showErrorMessage(
        `GatePulse: CSV export to ${uri.fsPath} failed — ${(err as Error).message}`,
      );
    }
  }

  /** Modal, and on the extension's side: every way of running a query goes through here. */
  private async confirmProductionRun(
    tenant: TenantEntry,
    target: { connectionGuid: string; databaseName: string },
    query: string,
    operations: string[],
  ): Promise<boolean> {
    const button = `Run on ${tenant.environment}`;
    const lines = query.trim().split(/\r?\n/);
    const preview = lines.slice(0, 12).join('\n').slice(0, 800);
    this.confirming = true;
    try {
      const answer = await vscode.window.showWarningMessage(
        `This query can modify ${tenant.environment} (${operations.join(', ')}). Run it?`,
        {
          modal: true,
          detail: [
            `Tenant: ${tenant.alias}`,
            `Connection: ${this.services.getConnectionName(target.connectionGuid) ?? target.connectionGuid}`,
            `Database: ${target.databaseName || 'default'}`,
            '',
            preview + (preview.length < query.trim().length ? '\n…' : ''),
          ].join('\n'),
        },
        button,
      );
      return answer === button;
    } finally {
      this.confirming = false;
    }
  }

  private async execute(m: Extract<FromWebview, { type: 'run' }>): Promise<void> {
    if (this.controller || this.confirming) {
      void vscode.window.showWarningMessage('GatePulse: a query is already running.');
      return;
    }
    const alias = this.alias;
    if (m.tenantAlias !== alias) {
      await this.post({
        type: 'error',
        error: {
          kind: 'config',
          message: `Nothing was sent: Run was pressed for "${m.tenantAlias}" but this tab is now on "${alias}". Check the target and run again.`,
        },
      });
      return;
    }
    const problems = this.problems();
    const conn = { connectionGuid: m.connectionGuid.trim(), databaseName: m.databaseName.trim() };
    if (!isGuid(conn.connectionGuid))
      problems.push(`connectionGuid is not a GUID: "${conn.connectionGuid}"`);
    if (!m.query.trim()) problems.push('query is empty');
    const tenant = this.tenant;
    if (problems.length || !tenant) {
      await this.post({ type: 'error', error: { kind: 'config', message: problems.join(' • ') } });
      return;
    }

    if (isProductionEnvironment(tenant.environment)) {
      const operations = findWriteOperations(m.query);
      if (operations.length && !(await this.confirmProductionRun(tenant, conn, m.query, operations))) return;
      if (this.disposed || this.alias !== alias || this.controller) return;
    }

    const session = this.services.getSession(alias);
    this.controller = new AbortController();
    await this.post({ type: 'busy' });
    // Logs stay opt-in: the "Logs" button in the header calls channel.show() on demand — a run
    // should never yank focus/layout by popping the Output panel open on its own.
    const ctx: ScenarioContext = {
      cfg: session.cfg,
      runner: session.runner,
      client: session.client,
      logger: session.logger,
      signal: this.controller.signal,
      onProgress: (e) => void this.post({ type: 'progress', event: e }),
    };
    let succeeded = false;
    try {
      await this.services.ensurePipelineResolved(session);
      const report: ScenarioReport = await runSingle(
        ctx,
        { ...conn, query: m.query },
        {
          autoConvertUnsupportedTypes: vscode.workspace
            .getConfiguration('gatepulse')
            .get<boolean>('autoConvertUnsupportedColumns', true),
        },
      );
      succeeded = report.runs[0]?.succeeded ?? false;
      const file = session.saveReport(report);
      // Whole activity results shown (<= 5000 rows each, capped for the JSONL report only).
      const forUi = { ...report, runs: report.runs.map((r) => compactRun(r, 5000)) };
      await this.post({ type: 'report', report: forUi, reportFile: file });
    } catch (err) {
      succeeded = false;
      const error = serializeError(err);
      session.logger.error('panel.failed', `[${error.kind}] ${error.message}`, error.raw);
      await this.post({ type: 'error', error });
    } finally {
      this.controller = undefined;
      await this.post({ type: 'idle' });
      await this.addHistory({
        query: m.query,
        timestamp: new Date().toISOString(),
        tenantAlias: alias,
        connectionGuid: conn.connectionGuid,
        databaseName: conn.databaseName,
        succeeded,
      });
    }
  }

  private html(): string {
    const webview = this.panel.webview;
    const media = (file: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', file));
    const nonce = randomBytes(16).toString('base64');
    // CSP allows only nonce'd scripts and the webview's own resource origin for styles — every
    // vendored file below is served from media/ (covered by SqlPanel.show's localResourceRoots).
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${media('vendor/codicons/codicon.css')}">
  <link rel="stylesheet" href="${media('vendor/codemirror/codemirror.css')}">
  <link rel="stylesheet" href="${media('vendor/codemirror/addon/hint/show-hint.css')}">
  <link rel="stylesheet" href="${media('panel.css')}">
  <title>GatePulse SQL</title>
</head>
<body>
  <div class="shell">
    <header class="toolbar">
      <button id="run" class="primary run-btn"><i class="codicon codicon-play"></i><span id="runLabel">Run</span><kbd>Ctrl+Enter</kbd></button>
      <button id="cancel" class="stop-btn hidden" disabled><i class="codicon codicon-debug-stop"></i>Stop</button>
      <span class="on">on</span>
      <button id="envBadge" class="env-badge hidden" type="button" title="Change this tenant's environment badge"></button>
      <select id="tenantSelect" class="crumb" aria-label="Tenant" title="Tenant of this tab"></select>
      <i class="codicon codicon-chevron-right crumb-sep" aria-hidden="true"></i>
      <select id="connectionSelect" class="crumb" aria-label="Connection" title="Connection"></select>
      <input id="connectionGuid" class="crumb-input hidden" spellcheck="false" aria-label="Connection GUID" placeholder="Connection GUID">
      <i class="codicon codicon-chevron-right crumb-sep" aria-hidden="true"></i>
      <select id="databaseSelect" class="crumb crumb-strong" aria-label="Database" title="Database of this tab"></select>
      <input id="databaseName" class="crumb-input hidden" spellcheck="false" aria-label="Database name" placeholder="Database (default: master)">
      <i id="databasesLoading" class="codicon codicon-loading codicon-modifier-spin crumb-loading hidden" title="Loading databases…"></i>
      <span class="spacer"></span>
      <button id="newTab" title="New query tab on the same tenant, connection and database"><i class="codicon codicon-add"></i>New tab</button>
      <div class="more">
        <button id="more" class="icon-btn" aria-label="More actions" aria-haspopup="menu" aria-expanded="false" title="More actions"><i class="codicon codicon-ellipsis"></i></button>
        <div id="moreMenu" class="menu hidden" role="menu">
          <button id="addTenant" role="menuitem"><i class="codicon codicon-organization"></i>Add a tenant</button>
          <button id="refreshConnections" role="menuitem"><i class="codicon codicon-refresh"></i>Refresh connections</button>
          <button id="refreshDatabases" role="menuitem"><i class="codicon codicon-refresh"></i>Refresh databases</button>
          <button id="openGuide" role="menuitem"><i class="codicon codicon-book"></i>Open the guide</button>
          <button id="showLogs" role="menuitem"><i class="codicon codicon-output"></i>Show logs</button>
          <button id="openSettings" role="menuitem"><i class="codicon codicon-gear"></i>Settings</button>
        </div>
      </div>
    </header>

    <div id="configProblems" class="banner hidden"></div>
    <div id="databaseHint" class="field-hint hidden"></div>

    <div id="queryEditor" class="query-editor">
      <div id="selectionHint" class="selection-hint hidden"></div>
    </div>
    <div id="splitter" class="splitter" role="separator" aria-orientation="horizontal" aria-label="Resize the editor" tabindex="0"></div>

    <section class="pane">
      <div class="pane-tabs" role="tablist">
        <button id="tabResults" class="tab" role="tab" aria-selected="true">Results <span id="rowBadge" class="count hidden"></span></button>
        <button id="tabHistory" class="tab" role="tab" aria-selected="false">History</button>
        <div id="resultTools" class="result-tools hidden">
          <input id="rowFilter" type="text" spellcheck="false" aria-label="Filter rows" placeholder="Filter rows…">
          <button id="copyRows" title="Copy the rows shown, with their headers"><i class="codicon codicon-copy"></i><span id="copyLabel">Copy</span></button>
          <button id="exportCsv" title="Export the rows shown (filter and sort applied)"><i class="codicon codicon-desktop-download"></i>Export CSV</button>
        </div>
      </div>
      <div id="paneBody" class="pane-body">
        <div id="resultsView" class="view" role="tabpanel">
          <div class="results-scroll">
            <section id="alertBanner" class="alert-banner hidden"></section>
            <section id="error" class="error hidden"></section>
            <div id="emptyState" class="empty-state">
              <i class="codicon codicon-table empty-icon" aria-hidden="true"></i>
              <p id="emptyTitle" class="empty-title">Your query results will appear here.</p>
              <p id="emptyHint">Press Ctrl+Enter to run. Select part of the text to run only that part.</p>
              <button id="emptyAddTenant" class="primary hidden">Add a tenant</button>
            </div>
            <section id="result"></section>
          </div>
        </div>
        <div id="historyView" class="view history-view hidden" role="tabpanel">
          <input id="historySearch" type="text" spellcheck="false" aria-label="Search history" placeholder="Search history by text, tenant or database…">
          <div id="historyList" class="history-scroll"></div>
        </div>
        <div id="status" class="running-layer hidden" role="status">
          <div class="running-card">
            <div class="running-head"><b id="statusText">Preparing…</b><span id="elapsed" class="elapsed"></span></div>
            <ol id="steps" class="steps">
              <li>Signing in to Fabric</li>
              <li>Starting the pipeline</li>
              <li>Waiting in the Fabric queue</li>
              <li>Running the query</li>
              <li>Reading the result</li>
            </ol>
            <div id="runningNote" class="running-note hidden">Your previous result stays here until the new one arrives.</div>
          </div>
        </div>
      </div>
      <footer id="footer" class="pane-footer"></footer>
    </section>
  </div>

  <script nonce="${nonce}" src="${media('vendor/codemirror/codemirror.js')}"></script>
  <script nonce="${nonce}" src="${media('vendor/codemirror/mode/sql/sql.js')}"></script>
  <script nonce="${nonce}" src="${media('vendor/codemirror/addon/edit/matchbrackets.js')}"></script>
  <script nonce="${nonce}" src="${media('vendor/codemirror/addon/edit/closebrackets.js')}"></script>
  <script nonce="${nonce}" src="${media('vendor/codemirror/addon/hint/show-hint.js')}"></script>
  <script nonce="${nonce}" src="${media('panel.js')}"></script>
</body>
</html>`;
  }
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Formula injection: Excel/LibreOffice/Sheets can interpret a cell starting with =, +, -, @, a
  // tab or a CR as a formula when the CSV is later opened — a query result column isn't something
  // GatePulse controls the content of. Prefixing a single quote is Excel's own "force text" escape;
  // it's visible but harmless, and cheaper than rejecting/altering the exported value otherwise.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /["\n,\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(','));
  return lines.join('\r\n');
}
