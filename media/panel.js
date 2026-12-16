// @ts-check
(function () {
  // eslint-disable-next-line no-undef
  const vscode = acquireVsCodeApi();
  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
  const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const inputs = {
    connectionGuid: /** @type {HTMLInputElement} */ ($('connectionGuid')),
    databaseName: /** @type {HTMLInputElement} */ ($('databaseName')),
  };
  const tenantSelect = /** @type {HTMLSelectElement} */ ($('tenantSelect'));
  const connectionSelect = /** @type {HTMLSelectElement} */ ($('connectionSelect'));
  const databaseSelect = /** @type {HTMLSelectElement} */ ($('databaseSelect'));

  const ERROR_TITLES = {
    config: ['Invalid configuration', 'Check the GatePulse settings.'],
    auth: ['Sign-in failed', 'Check tenantId/clientId and the Entra app redirect platform, or sign in again.'],
    permission: ['Insufficient permissions', 'The account needs a role on the workspace and the Fabric scopes consented.'],
    trigger: ['Could not start the pipeline', 'Check workspaceId/pipelineId (see errorCode).'],
    rateLimit: ['Fabric rate limit (429)', 'Too many requests or concurrent jobs.'],
    timeout: ['Timeout', 'The job did not finish in time and was cancelled.'],
    cancelled: ['Cancelled', ''],
    deduped: ['Job deduplicated by Fabric', 'Fabric did not run this job (status Deduped).'],
    sql: ['SQL error', 'The database rejected the query.'],
    unsupportedType: ['Column type not supported', 'A selected column has a type the pipeline cannot transfer (binary, XML, geography, sql_variant...) and it could not be converted automatically. Cast it to text in the SELECT, or leave it out.'],
    resultTooLarge: ['Result too large (> 4 MB)', 'The Lookup refuses results over 4 MB: select fewer columns (avoid SELECT *) or add TOP / WHERE.'],
    connection: ['Connection / gateway error', 'Connection GUID, gateway, credentials or database unreachable.'],
    pipelineFailed: ['Pipeline failed', 'Unclassified error: see the raw message.'],
    resultRetrieval: ['Result could not be retrieved', 'The job ran but the Lookup output could not be read through the API.'],
    provisioning: ['Generic pipeline unusable', 'A pipeline with the expected name exists in this workspace but is not valid (missing parameters, or no Lookup/Script activity): fix or rename it by hand.'],
    network: ['Network error', ''],
    unexpected: ['Unexpected error', ''],
  };
  /** Checks worth a banner in daily use (V1-SCOPE.md §4.B) — everything else stays out of the UI. */
  const ALERT_MESSAGES = {
    SILENT_FAILURE: (c) => `${activityLabel(c)}silent failure detected — ${c.message.replace(/^\[.*?\]\s*/, '')}`,
    ROW_CAP: (c) => `${activityLabel(c)}the result looks truncated at 5,000 rows without any error from Fabric — add TOP/WHERE or check the expected row count.`,
    PARAM_BINDING: (c) => `${activityLabel(c)}the query sent does not match the one the pipeline ran (default values were probably used).`,
    CONNECTION_RESOLUTION: (c) => `${activityLabel(c)}the pipeline used a different connection than the one selected.`,
    DATABASE_BINDING: (c) => `${activityLabel(c)}the selected database was not found in the run — check that it was applied.`,
    COLUMN_CONVERSION: (c) => c.message,
  };
  function activityLabel(c) {
    return c.activity ? `[${c.activity}] ` : '';
  }
  const MANUAL = '__manual__';

  // ---------------------------------------------------------------- state
  const saved = vscode.getState() || {};
  if (saved.connectionGuid) inputs.connectionGuid.value = saved.connectionGuid;
  if (saved.databaseName) inputs.databaseName.value = saved.databaseName;
  // The tenant this tab queries. The extension owns it; this is the copy the tab displays, and it
  // is sent with every Run so that a query can never leave for a tenant other than the one shown.
  let tenantAlias = typeof saved.tenantAlias === 'string' ? saved.tenantAlias : '';
  let tenants = [];
  let initialized = false;
  /** Height the user gave the editor with the splitter, in px; 0 = the stylesheet's default. */
  let editorHeight = Number(saved.editorHeight) || 0;

  // eslint-disable-next-line no-undef
  const cm = CodeMirror($('queryEditor'), {
    value: saved.query || '', // no canned example query — an empty editor, always (explicit request)
    mode: 'text/x-mssql',
    theme: 'gatepulse',
    lineNumbers: true,
    matchBrackets: true,
    autoCloseBrackets: true,
    indentUnit: 2,
    tabSize: 2,
    extraKeys: {
      'Ctrl-Enter': tryRun,
      'Cmd-Enter': tryRun,
      'Ctrl-Space': 'autocomplete',
      // CodeMirror's default Insert → overwrite mode: typed text replaces what follows, and nothing
      // on screen shows the mode is on (the vendored CSS leaves the overwrite cursor unstyled). Easy
      // to hit by accident, and VS Code's own editors don't toggle it here either — disabled.
      Insert: false,
    },
    hintOptions: { hint: gatepulseHint, completeSingle: false },
  });
  // CodeMirror doesn't notice on its own that its box changed size (splitter, window resize).
  new ResizeObserver(() => cm.refresh()).observe($('queryEditor'));
  // Auto-popup right after "." — Ctrl+Space above stays for anywhere-anytime completion. Checks the
  // actual character left of the cursor rather than change.text[0]: more robust than assuming the
  // change is exactly one typed character (IME, autoclose-pairs, etc. can shape it differently).
  cm.on('inputRead', (instance) => {
    const cur = instance.getCursor();
    if (instance.getLine(cur.line).charAt(cur.ch - 1) === '.') {
      // eslint-disable-next-line no-undef
      CodeMirror.showHint(instance, gatepulseHint, { completeSingle: false });
    }
  });

  // The extension only needs to know the database (tab title) and whether the editor is empty
  // (so "Select Top 100" can reuse an untouched tab) — sent when either changes, not per keystroke.
  let lastReported = '';
  const reportEditorState = () => {
    const databaseName = inputs.databaseName.value.trim();
    const empty = cm.getValue().trim() === '';
    const key = `${empty}:${databaseName}`;
    if (key === lastReported) return;
    lastReported = key;
    vscode.postMessage({ type: 'editorState', databaseName, empty });
  };
  const persist = () => {
    vscode.setState({
      tenantAlias,
      editorHeight,
      connectionGuid: inputs.connectionGuid.value,
      databaseName: inputs.databaseName.value,
      query: cm.getValue(),
    });
    reportEditorState();
  };
  inputs.connectionGuid.addEventListener('input', persist);
  inputs.databaseName.addEventListener('input', persist);
  cm.on('change', persist);

  let timer = 0;
  let startedAt = 0;

  // ---------------------------------------------------------------- actions
  const conn = () => ({ connectionGuid: inputs.connectionGuid.value, databaseName: inputs.databaseName.value });
  function tryRun() {
    if (!(/** @type {HTMLButtonElement} */ ($('run')).disabled)) run();
  }
  // With text selected, only that text runs, as in SSMS. A selection holding nothing but whitespace
  // is sent as it is and refused as an empty query: it must never fall back to the whole editor.
  const run = () =>
    vscode.postMessage({ type: 'run', tenantAlias, ...conn(), query: cm.somethingSelected() ? cm.getSelection() : cm.getValue() });
  cm.on('cursorActivity', () => {
    const selected = cm.somethingSelected();
    $('runLabel').textContent = selected ? 'Run selection' : 'Run';
    const hint = $('selectionHint');
    hint.classList.toggle('hidden', !selected);
    if (selected) {
      const lines = cm.getSelection().replace(/\r?\n$/, '').split('\n').length;
      hint.textContent = `${lines} ${lines === 1 ? 'line' : 'lines'} selected. Only the selection will run.`;
    }
  });
  $('run').addEventListener('click', run);
  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  $('refreshConnections').addEventListener('click', () => vscode.postMessage({ type: 'refreshConnections' }));
  connectionSelect.addEventListener('change', () => {
    if (connectionSelect.value === MANUAL) {
      manualMode = true;
      syncConnectionUI();
      inputs.connectionGuid.focus();
      return;
    }
    manualMode = false;
    inputs.connectionGuid.value = connectionSelect.value;
    onConnectionChanged();
  });
  $('newTab').addEventListener('click', () => vscode.postMessage({ type: 'newTab', ...conn() }));
  $('openGuide').addEventListener('click', () => vscode.postMessage({ type: 'openGuide' }));
  $('showLogs').addEventListener('click', () => vscode.postMessage({ type: 'showLogs' }));
  $('openSettings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
  tenantSelect.addEventListener('change', () => {
    vscode.postMessage({ type: 'setTenant', alias: tenantSelect.value });
    // The extension answers with a 'target' if the tab moves. Until then, keep showing where we are.
    tenantSelect.value = tenantAlias;
  });
  $('addTenant').addEventListener('click', () => vscode.postMessage({ type: 'addTenant' }));
  $('emptyAddTenant').addEventListener('click', () => vscode.postMessage({ type: 'addTenant' }));
  $('envBadge').addEventListener('click', () => vscode.postMessage({ type: 'setEnvironment' }));

  // ---------------------------------------------------------------- "more" menu
  function setMenuOpen(open) {
    $('moreMenu').classList.toggle('hidden', !open);
    $('more').setAttribute('aria-expanded', String(open));
  }
  $('more').addEventListener('click', () => {
    const open = $('moreMenu').classList.contains('hidden');
    setMenuOpen(open);
    if (open) /** @type {HTMLElement | null} */ ($('moreMenu').querySelector('button:not(:disabled)'))?.focus();
  });
  $('moreMenu').addEventListener('click', () => setMenuOpen(false));
  document.addEventListener('pointerdown', (e) => {
    if (!(/** @type {Element} */ (e.target).closest('.more'))) setMenuOpen(false);
  });
  window.addEventListener('blur', () => setMenuOpen(false));
  $('moreMenu').addEventListener('keydown', (e) => {
    const items = /** @type {HTMLElement[]} */ ([...$('moreMenu').querySelectorAll('button:not(:disabled)')]);
    const i = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    if (e.key === 'Escape') {
      setMenuOpen(false);
      $('more').focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    }
  });

  // ---------------------------------------------------------------- splitter
  function setEditorHeight(px) {
    const box = $('queryEditor');
    editorHeight = px ? Math.round(Math.max(72, px)) : 0;
    // Set through the CSSOM: the webview's CSP refuses style attributes.
    box.style.height = editorHeight ? `${editorHeight}px` : '';
    persist();
  }
  if (editorHeight) $('queryEditor').style.height = `${editorHeight}px`;
  {
    const splitter = $('splitter');
    let startY = 0;
    let startHeight = 0;
    splitter.addEventListener('pointerdown', (e) => {
      startY = e.clientY;
      startHeight = $('queryEditor').offsetHeight;
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add('dragging');
    });
    splitter.addEventListener('pointermove', (e) => {
      if (splitter.classList.contains('dragging')) setEditorHeight(startHeight + e.clientY - startY);
    });
    const stop = () => splitter.classList.remove('dragging');
    splitter.addEventListener('pointerup', stop);
    splitter.addEventListener('pointercancel', stop);
    splitter.addEventListener('dblclick', () => setEditorHeight(0));
    splitter.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      setEditorHeight($('queryEditor').offsetHeight + (e.key === 'ArrowDown' ? 24 : -24));
    });
  }

  // ---------------------------------------------------------------- results / history tabs
  function showTab(name) {
    const history = name === 'history';
    $('resultsView').classList.toggle('hidden', history);
    $('historyView').classList.toggle('hidden', !history);
    $('tabResults').setAttribute('aria-selected', String(!history));
    $('tabHistory').setAttribute('aria-selected', String(history));
    syncResultChrome();
  }
  $('tabResults').addEventListener('click', () => showTab('results'));
  $('tabHistory').addEventListener('click', () => showTab('history'));

  // ---------------------------------------------------------------- database picker
  // Fired on blur/commit (not every keystroke) so a half-typed GUID never triggers a run.
  inputs.connectionGuid.addEventListener('change', onConnectionChanged);
  inputs.databaseName.addEventListener('change', () => (persist(), warmTables()));
  databaseSelect.addEventListener('change', () => {
    if (databaseSelect.value === MANUAL) {
      databaseManual = true;
      syncDatabaseUI();
      inputs.databaseName.focus();
      return;
    }
    databaseManual = false;
    inputs.databaseName.value = databaseSelect.value;
    persist();
    syncDatabaseUI();
    warmTables();
  });
  $('refreshDatabases').addEventListener('click', () => requestDatabases(true));

  function onConnectionChanged() {
    persist();
    syncConnectionUI();
    requestDatabases(false);
    warmTables();
  }

  // ---------------------------------------------------------------- connection picker
  // The dropdown shows connection *names* (listed through the Fabric API); the GUID input below it
  // stays as the underlying value and as the manual fallback when the list is unavailable or the
  // connection isn't in it.
  let connections = [];
  let manualMode = false;

  function syncConnectionUI() {
    const guid = inputs.connectionGuid.value.trim();
    const known = connections.find((c) => c.id.toLowerCase() === guid.toLowerCase());
    const showManual = manualMode || connections.length === 0;
    const options = [];
    if (!guid && !showManual) options.push(el('option', { value: '' }, 'Select a connection…'));
    for (const c of connections) options.push(el('option', { value: c.id }, c.detail ? `${c.name} · ${c.detail}` : c.name));
    if (guid && !known) options.push(el('option', { value: guid }, `Unnamed connection (${guid.slice(0, 8)}…)`));
    options.push(el('option', { value: MANUAL }, connections.length ? 'Enter a GUID manually…' : 'Connection list unavailable — enter a GUID'));
    connectionSelect.replaceChildren(...options);
    connectionSelect.value = showManual ? MANUAL : guid || '';
    inputs.connectionGuid.classList.toggle('hidden', !showManual);
    syncDatabaseUI();
  }

  // ---------------------------------------------------------------- database dropdown
  // A real <select> over the databases listed for the connection: picking one never requires
  // clearing a text field first. The text input below it is only the manual fallback (list
  // unavailable, or a database that isn't listed) and the holder of the value either way.
  let databaseNames = [];
  let databasesGuid = ''; // connection the names above were listed for
  let databasesFailed = false;
  let databaseManual = false;

  function syncDatabaseUI() {
    const guid = inputs.connectionGuid.value.trim();
    const names = databasesGuid.toLowerCase() === guid.toLowerCase() ? databaseNames : [];
    const failed = databasesFailed && databasesGuid.toLowerCase() === guid.toLowerCase();
    const value = inputs.databaseName.value.trim();
    const showManual = databaseManual || failed;
    const options = [el('option', { value: '' }, 'Default (master)')];
    for (const n of names) options.push(el('option', { value: n }, n));
    if (value && !names.some((n) => n.toLowerCase() === value.toLowerCase())) options.push(el('option', { value }, value));
    options.push(el('option', { value: MANUAL }, failed ? 'Database list unavailable — enter a name' : 'Enter a name manually…'));
    databaseSelect.replaceChildren(...options);
    databaseSelect.value = showManual ? MANUAL : value;
    inputs.databaseName.classList.toggle('hidden', !showManual);
    reportEditorState(); // every programmatic change of the database ends up here
  }

  function requestDatabases(force) {
    const guid = inputs.connectionGuid.value.trim();
    if (!GUID_RE.test(guid)) return;
    setDatabasesLoading(true);
    vscode.postMessage({
      type: 'listDatabases',
      connectionGuid: guid,
      databaseNameHint: inputs.databaseName.value,
      force: !!force,
    });
  }

  function setDatabasesLoading(loading) {
    $('databasesLoading').classList.toggle('hidden', !loading);
    /** @type {HTMLButtonElement} */ ($('refreshDatabases')).disabled = loading;
  }

  function renderDatabaseOptions(guid, names, failed) {
    databasesGuid = guid;
    databaseNames = names;
    databasesFailed = failed;
    syncDatabaseUI();
  }

  // ---------------------------------------------------------------- autocomplete
  // Table/column names for the editor's Ctrl+Space / "." autocomplete, backed by the same
  // extension.ts cache the sidebar tree uses (V1-SCOPE.md §4) — whichever surface asks first
  // fetches, this just reuses it. This webview-side layer only avoids repeat postMessage chatter
  // within one session; a single "current schema" slot is enough since only one connection/database
  // is ever being typed against at a time (switching back re-asks the extension, which itself
  // answers from its own persistent cache — near-free).
  let schemaKey = '';
  let tablesForSchema = null;
  let tablesInFlightKey = null;
  const pendingTablesResolvers = [];
  const columnsBySchema = new Map(); // `${schemaKey}:${tableNameLower}` -> ColumnInfo[]
  const pendingColumnsResolvers = new Map(); // tableNameLower -> resolve[]

  /** Kicks off the table-list fetch as soon as connection+database are known, well before the user
   *  starts typing — a real discovery query can take real seconds (it's a genuine Fabric pipeline
   *  run, not a local lookup), and firing it only at the moment "." is typed made autocomplete look
   *  broken: by the time it resolved, the cursor had moved and CodeMirror silently drops the (now
   *  stale) completion. Warming it up removes that latency from the interaction entirely. */
  function warmTables() {
    const connectionGuid = inputs.connectionGuid.value.trim();
    const databaseName = inputs.databaseName.value.trim();
    if (GUID_RE.test(connectionGuid) && databaseName) ensureTables(connectionGuid, databaseName);
  }

  function ensureTables(connectionGuid, databaseName) {
    const key = `${connectionGuid}:${databaseName}`;
    if (key !== schemaKey) {
      schemaKey = key;
      tablesForSchema = null;
      columnsBySchema.clear();
    }
    if (tablesForSchema) return Promise.resolve(tablesForSchema);
    if (!GUID_RE.test(connectionGuid) || !databaseName) return Promise.resolve([]);
    return new Promise((resolve) => {
      pendingTablesResolvers.push({ connectionGuid, databaseName, resolve });
      if (tablesInFlightKey !== key) {
        tablesInFlightKey = key;
        vscode.postMessage({ type: 'listTables', connectionGuid, databaseName });
      }
    });
  }

  function ensureColumns(connectionGuid, databaseName, table) {
    const tableKey = table.name.toLowerCase();
    const cacheKey = `${schemaKey}:${tableKey}`;
    const cached = columnsBySchema.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    return new Promise((resolve) => {
      const waiting = pendingColumnsResolvers.get(tableKey);
      if (waiting) {
        waiting.push(resolve);
        return;
      }
      pendingColumnsResolvers.set(tableKey, [resolve]);
      vscode.postMessage({
        type: 'listTableColumns',
        connectionGuid,
        databaseName,
        schema: table.schema,
        table: table.name,
      });
    });
  }

  /** `word.partial` → schema/table members if `word` is known; bare `partial` → schemas + tables. */
  function wordContext(cmInst) {
    const cur = cmInst.getCursor();
    const line = cmInst.getLine(cur.line).slice(0, cur.ch);
    const qualified = /([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)?$/.exec(line);
    if (qualified) {
      return {
        qualifier: qualified[1],
        partial: qualified[2] || '',
        fromCh: cur.ch - (qualified[2] ? qualified[2].length : 0),
      };
    }
    const bare = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(line);
    return { qualifier: null, partial: bare ? bare[1] : '', fromCh: cur.ch - (bare ? bare[1].length : 0) };
  }

  const HINT_ICONS = {
    schema: 'symbol-namespace',
    table: 'table',
    view: 'eye',
    procedure: 'symbol-event',
    function: 'symbol-function',
    column: 'symbol-field',
  };

  /** A rich show-hint item: icon + name, classed by kind so schemas/tables/views/columns are told
   *  apart at a glance instead of one flat list of names. */
  function hintItem(name, kind) {
    return {
      text: name,
      className: `cm-hint-${kind}`,
      render: (elt) => {
        elt.appendChild(icon(HINT_ICONS[kind]));
        elt.appendChild(document.createTextNode(` ${name}`));
      },
    };
  }

  /**
   * Async CodeMirror hint (show-hint addon convention: `.async = true`, resolves via `callback`).
   * Bare word: matching schema names + matching table/view names (unqualified — most queries never
   * bother with the schema prefix). `schema.partial`: tables/views of that schema. `table.partial`:
   * that table's columns (fetched lazily, only for the one table actually being typed against).
   */
  function gatepulseHint(cmInst, callback) {
    const connectionGuid = inputs.connectionGuid.value.trim();
    const databaseName = inputs.databaseName.value.trim();
    const cur = cmInst.getCursor();
    const ctx = wordContext(cmInst);
    // eslint-disable-next-line no-undef
    const from = CodeMirror.Pos(cur.line, ctx.fromCh);
    const partialLower = ctx.partial.toLowerCase();

    ensureTables(connectionGuid, databaseName).then((objects) => {
      if (ctx.qualifier) {
        const qualifierLower = ctx.qualifier.toLowerCase();
        const isSchema = objects.some((o) => o.schema.toLowerCase() === qualifierLower);
        if (isSchema) {
          const list = objects
            .filter((o) => o.schema.toLowerCase() === qualifierLower && o.name.toLowerCase().startsWith(partialLower))
            .map((o) => hintItem(o.name, o.type));
          callback({ list, from, to: cur });
          return;
        }
        // Only tables and views have columns to offer — a procedure or function name stops here.
        const table = objects.find(
          (o) => (o.type === 'table' || o.type === 'view') && o.name.toLowerCase() === qualifierLower,
        );
        if (!table) return callback({ list: [], from, to: cur });
        ensureColumns(connectionGuid, databaseName, table).then((columns) => {
          const list = columns
            .filter((c) => c.name.toLowerCase().startsWith(partialLower))
            .map((c) => hintItem(c.name, 'column'));
          callback({ list, from, to: cur });
        });
        return;
      }
      const schemas = [...new Set(objects.map((o) => o.schema))];
      const list = [
        ...schemas.filter((s) => s.toLowerCase().startsWith(partialLower)).map((s) => hintItem(s, 'schema')),
        ...objects.filter((o) => o.name.toLowerCase().startsWith(partialLower)).map((o) => hintItem(o.name, o.type)),
      ];
      callback({ list, from, to: cur });
    });
  }
  gatepulseHint.async = true;

  // ---------------------------------------------------------------- messages
  window.addEventListener('message', (event) => {
    const m = event.data;
    switch (m.type) {
      case 'init': {
        if (m.tenantAlias !== tenantAlias) {
          // What was restored belongs to another tenant, or to none: start from this one's defaults.
          resetForTenant(m.tenantAlias);
          inputs.connectionGuid.value = m.defaults.connectionGuid || '';
          inputs.databaseName.value = m.defaults.databaseName || '';
          persist();
        } else if (!inputs.connectionGuid.value) {
          // Same tenant: a connection the user picked is never replaced. An empty one is filled in.
          inputs.connectionGuid.value = m.defaults.connectionGuid || '';
          if (!inputs.databaseName.value) inputs.databaseName.value = m.defaults.databaseName || '';
        }
        initialized = true;
        syncConnectionUI();
        renderTenants(m.tenants);
        const problems = m.configProblems.filter((p) => !p.startsWith('No tenant configured'));
        const banner = $('configProblems');
        banner.classList.toggle('hidden', problems.length === 0);
        banner.textContent = problems.length ? `Incomplete configuration: ${problems.join(' • ')}` : '';
        renderHistory(m.history || []);
        syncResultChrome();
        requestDatabases(false); // uses the extension-side cache if this connection was already resolved
        warmTables();
        break;
      }
      case 'target': {
        // Another target for this tab: its tenant menu, a history entry, or a query opened into it.
        if (m.tenantAlias !== tenantAlias) resetForTenant(m.tenantAlias);
        manualMode = false;
        databaseManual = false;
        inputs.connectionGuid.value = m.connectionGuid;
        inputs.databaseName.value = m.databaseName;
        if (typeof m.query === 'string') cm.setValue(m.query);
        persist();
        renderTenants(tenants);
        syncConnectionUI();
        requestDatabases(false);
        warmTables();
        if (m.run) run();
        break;
      }
      case 'refineQuery':
        if (cm.getValue() === m.expected) cm.setValue(m.query);
        break;
      case 'invalidateSchema':
        tablesForSchema = null;
        columnsBySchema.clear();
        warmTables();
        break;
      case 'setConnectionGuid':
        manualMode = false;
        inputs.connectionGuid.value = m.value;
        onConnectionChanged();
        break;
      case 'connections':
        if (m.tenantAlias !== tenantAlias) break; // listed for a tenant this tab has left
        connections = m.items;
        renderTenants(m.tenants);
        syncConnectionUI();
        break;
      case 'databasesLoading':
        if (m.tenantAlias === tenantAlias && m.connectionGuid === inputs.connectionGuid.value.trim())
          setDatabasesLoading(true);
        break;
      case 'databases':
        // stale: the tab changed tenant or connection meanwhile
        if (m.tenantAlias !== tenantAlias || m.connectionGuid !== inputs.connectionGuid.value.trim()) break;
        setDatabasesLoading(false);
        renderDatabaseOptions(m.connectionGuid, m.names, !!m.error);
        $('databaseHint').classList.toggle('hidden', !m.error);
        $('databaseHint').textContent = m.error ? 'Database list unavailable — type the name' : '';
        break;
      case 'tables': {
        const key = `${m.connectionGuid}:${m.databaseName}`;
        if (key === schemaKey) tablesForSchema = m.objects;
        // Only clear the in-flight marker if this response is for the request it was tracking — a
        // stale response for a key the schema already moved on from must not clear the marker for
        // whatever *newer* request is now actually in flight, or that one gets fired a second time.
        if (tablesInFlightKey === key) tablesInFlightKey = null;
        const remaining = [];
        for (const p of pendingTablesResolvers) {
          if (p.connectionGuid === m.connectionGuid && p.databaseName === m.databaseName) p.resolve(m.objects);
          else remaining.push(p);
        }
        pendingTablesResolvers.length = 0;
        pendingTablesResolvers.push(...remaining);
        break;
      }
      case 'tableColumns': {
        const tableKey = m.table.toLowerCase();
        columnsBySchema.set(`${schemaKey}:${tableKey}`, m.columns);
        const resolvers = pendingColumnsResolvers.get(tableKey) || [];
        pendingColumnsResolvers.delete(tableKey);
        resolvers.forEach((resolve) => resolve(m.columns));
        break;
      }
      case 'history':
        renderHistory(m.entries);
        break;
      case 'busy':
        setBusy(true);
        break;
      case 'progress':
        onProgress(m.event);
        break;
      case 'report':
        renderReport(m.report);
        break;
      case 'error':
        // A run that failed replaces what was on screen. A refusal before the run started does not.
        if (busy) clearResults();
        renderError(m.error);
        break;
      case 'idle':
        setBusy(false);
        break;
    }
  });
  vscode.postMessage({ type: 'ready' });

  // ---------------------------------------------------------------- tenants
  /** What belongs to the tenant being left — its lists, and the results on screen — goes with it. */
  function resetForTenant(alias) {
    tenantAlias = alias;
    connections = [];
    manualMode = false;
    databaseManual = false;
    databaseNames = [];
    databasesGuid = '';
    databasesFailed = false;
    setDatabasesLoading(false);
    if (initialized) clearResults();
  }

  function clearResults() {
    hideError();
    $('alertBanner').classList.add('hidden');
    $('alertBanner').replaceChildren();
    $('result').replaceChildren();
    tables = [];
    /** @type {HTMLInputElement} */ ($('rowFilter')).value = '';
    syncResultChrome();
  }

  function renderTenants(list) {
    tenants = list;
    const current = tenants.find((t) => t.alias === tenantAlias);
    tenantSelect.disabled = tenants.length === 0 || busy;
    if (tenants.length === 0 && !tenantAlias) {
      tenantSelect.replaceChildren(el('option', {}, 'No tenant configured'));
    } else {
      const options = tenants.map((t) => el('option', { value: t.alias }, t.alias));
      if (!current) {
        options.unshift(el('option', { value: tenantAlias, disabled: true }, tenantAlias ? `${tenantAlias} (no longer configured)` : 'Select a tenant…'));
      }
      tenantSelect.replaceChildren(...options);
      tenantSelect.value = tenantAlias;
    }
    const badge = $('envBadge');
    badge.classList.toggle('hidden', !current);
    badge.classList.toggle('unset', !!current && !current.environment);
    badge.classList.toggle('production', !!current && current.production);
    badge.replaceChildren(el('span', { className: 'env-text' }, current ? current.environment || 'Set environment' : ''));
    document.body.classList.toggle('production', !!current && current.production);

    const none = tenants.length === 0;
    $('emptyAddTenant').classList.toggle('hidden', !none);
    $('emptyHint').classList.toggle('hidden', none);
    $('emptyTitle').textContent = none ? 'Add a tenant to start querying.' : 'Your query results will appear here.';
    renderHistory(); // entries show the environment their tenant has now
  }

  // ---------------------------------------------------------------- history
  let historyEntries = [];
  const historySearch = /** @type {HTMLInputElement} */ ($('historySearch'));
  historySearch.addEventListener('input', () => renderHistory());

  function dayLabel(date) {
    const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((startOf(new Date()) - startOf(date)) / 86400000);
    if (days === 0) return 'Today';
    if (days === 1) return 'Yesterday';
    return date.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  }

  /** Clicking a row loads it into the editor for review — it does NOT run it. The ▶ button is the
   *  "load and run" shortcut, for when you do trust it as-is. */
  function renderHistory(entries) {
    if (entries) historyEntries = entries;
    const terms = historySearch.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = historyEntries.filter((h) => {
      const haystack = `${h.query} ${h.tenantAlias} ${h.databaseName}`.toLowerCase();
      return terms.every((t) => haystack.includes(t));
    });
    const nodes = [];
    let day = '';
    let list = null;
    for (const h of shown) {
      const date = new Date(h.timestamp);
      const label = dayLabel(date);
      if (!list || label !== day) {
        day = label;
        list = el('ul', { className: 'history-list' });
        nodes.push(el('div', { className: 'history-day' }, label), list);
      }
      list.append(historyItem(h, date));
    }
    if (!nodes.length) {
      nodes.push(el('div', { className: 'history-none' }, historyEntries.length ? 'No query matches this search.' : 'Queries you run will be listed here.'));
    }
    $('historyList').replaceChildren(...nodes);
  }

  function historyItem(h, date) {
    // Loading goes through the extension: an entry belongs to the tenant it ran on, and putting
    // its connection into a tab on another tenant would send it through the wrong workspace.
    const load = (execute) => {
      if (busy) return;
      vscode.postMessage({ type: 'loadHistory', entry: h, run: execute });
      showTab('results');
    };
    const tenant = tenants.find((t) => t.alias === h.tenantAlias);
    const where = [h.tenantAlias, h.databaseName].filter(Boolean).join(' › ');
    const item = el(
      'li',
      { className: 'history-item', tabIndex: 0, onclick: () => load(false), title: `${h.query.slice(0, 600)}\n\nClick to load into the editor without running` },
      icon(h.succeeded ? 'pass' : 'error'),
      el('span', { className: 'history-query' }, h.query.replace(/\s+/g, ' ').trim().slice(0, 300)),
      tenant && tenant.environment
        ? el('span', { className: tenant.production ? 'history-env production' : 'history-env' }, tenant.environment)
        : '',
      el('span', { className: 'history-where', title: where }, where),
      el('span', { className: 'history-time' }, date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })),
      el(
        'button',
        {
          className: 'history-run',
          title: 'Load and run',
          ariaLabel: 'Load and run',
          onclick: (e) => {
            e.stopPropagation();
            load(true);
          },
        },
        icon('play'),
      ),
    );
    item.addEventListener('keydown', (e) => {
      if (e.target === item && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        load(false);
      }
    });
    return item;
  }

  // ---------------------------------------------------------------- status
  // While a query is in flight: the steps it goes through and a live seconds counter. Nothing about
  // timings is kept once it finishes (explicit request: no query-log block in the results).
  let busy = false;

  function setBusy(on) {
    busy = on;
    document.querySelectorAll('.toolbar button, .toolbar select, .toolbar input')
      .forEach((b) => (/** @type {HTMLButtonElement} */ (b).disabled = b.id === 'cancel' ? !on : on));
    if (!on) tenantSelect.disabled = tenants.length === 0;
    $('run').classList.toggle('hidden', on);
    $('cancel').classList.toggle('hidden', !on);
    $('status').classList.toggle('hidden', !on);
    $('paneBody').classList.toggle('running', on);
    window.clearInterval(timer);
    if (on) {
      setMenuOpen(false);
      hideError();
      $('alertBanner').classList.add('hidden');
      showTab('results');
      $('statusText').textContent = 'Preparing…';
      setStep(-1);
      $('runningNote').classList.toggle('hidden', tables.length === 0);
      startedAt = performance.now();
      tick();
      timer = window.setInterval(tick, 200);
    }
    syncResultChrome();
  }

  function tick() {
    $('elapsed').textContent = `${Math.floor((performance.now() - startedAt) / 1000)} s`;
  }

  function setStep(active) {
    [...$('steps').children].forEach((li, i) => {
      const state = i < active ? 'done' : i === active ? 'active' : 'todo';
      li.className = state;
      li.querySelector('.codicon')?.remove();
      const glyph = icon(state === 'done' ? 'pass-filled' : state === 'active' ? 'loading' : 'circle-outline');
      if (state === 'active') glyph.classList.add('codicon-modifier-spin');
      li.prepend(glyph);
    });
  }

  /** The runner's phases, mapped to the five steps shown. A retry goes through them again. */
  function onProgress(event) {
    if (!busy) return;
    const step = { auth: 0, triggering: 1, fetchingResult: 4 }[event.phase] ?? (event.phase === 'waiting' ? (event.jobStatus === 'InProgress' ? 3 : 2) : undefined);
    if (step === undefined) return;
    const database = inputs.databaseName.value.trim();
    $('statusText').textContent = database ? `Running on ${database}` : 'Running…';
    setStep(step);
  }

  // ---------------------------------------------------------------- rendering
  /** The tables on screen, one per query activity that returned columns. */
  let tables = [];
  const rowFilter = /** @type {HTMLInputElement} */ ($('rowFilter'));
  let filterTimer = 0;
  rowFilter.addEventListener('input', () => {
    window.clearTimeout(filterTimer);
    filterTimer = window.setTimeout(() => {
      tables.forEach((t) => t.render());
      syncResultChrome();
    }, 120);
  });
  $('copyRows').addEventListener('click', () => tables[0] && copyTable(tables[0], $('copyLabel')));
  $('exportCsv').addEventListener('click', () => tables[0] && exportTable(tables[0]));

  function exportTable(t) {
    vscode.postMessage({ type: 'exportCsv', activityName: t.activityName, columns: t.columns, rows: t.getVisibleRows() });
  }

  function copyTable(t, label) {
    // Tab-separated, so it pastes into a spreadsheet as cells. Text that a spreadsheet would read
    // as a formula gets a leading quote; numbers don't. Same rule as the CSV export
    // (src/extension/csv.ts): keep the two in step.
    const field = (v) => {
      const text = cellText(v);
      const s = text.replace(/[\t\r\n]+/g, ' ');
      const quote =
        typeof v === 'string' && /^[=+\-@\t\r]/.test(text) && !/^-(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(text);
      return quote ? `'${s}` : s;
    };
    const lines = [t.columns.map(field).join('\t'), ...t.getVisibleRows().map((row) => t.columns.map((c) => field(row[c])).join('\t'))];
    const restore = label.textContent;
    const done = (text) => {
      label.textContent = text;
      window.setTimeout(() => (label.textContent = restore), 1500);
    };
    navigator.clipboard.writeText(lines.join('\n')).then(() => done('Copied'), () => done('Copy failed'));
  }

  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

  /** Row count badge, filter/copy/export tools, empty state and footer, from what is on screen. */
  function syncResultChrome() {
    const resultsShown = !$('resultsView').classList.contains('hidden');
    const hasError = !$('error').classList.contains('hidden');
    let visible = 0;
    let total = 0;
    for (const t of tables) {
      visible += t.getVisibleRows().length;
      total += t.total;
    }
    $('rowBadge').classList.toggle('hidden', tables.length === 0);
    $('rowBadge').textContent = total.toLocaleString();
    $('resultTools').classList.toggle('hidden', !resultsShown || tables.length === 0 || busy);
    // With several result sets, each one carries its own Copy and Export.
    $('copyRows').classList.toggle('hidden', tables.length > 1);
    $('exportCsv').classList.toggle('hidden', tables.length > 1);
    $('emptyState').classList.toggle('hidden', busy || hasError || $('result').childElementCount > 0);
    let footer = '';
    if (tables.length === 1) {
      const rows = visible === total ? plural(total, 'row') : `${visible.toLocaleString()} of ${plural(total, 'row')}`;
      footer = `${rows} · ${plural(tables[0].columns.length, 'column')}`;
    } else if (tables.length > 1) {
      footer = `${plural(tables.length, 'result')} · ${visible === total ? plural(total, 'row') : `${visible.toLocaleString()} of ${plural(total, 'row')}`}`;
    } else if (hasError) {
      footer = 'The query did not return a result';
    }
    $('footer').textContent = footer && busy ? `Previous result: ${footer}` : footer;
    $('footer').classList.toggle('hidden', !resultsShown || !footer || (busy && tables.length === 0));
  }

  function hideError() {
    $('error').classList.add('hidden');
    $('error').replaceChildren();
  }

  /** SQL Server's own sentence, dug out of the data-movement error Fabric wraps it in. */
  function sqlServerMessage(message) {
    const m = /SqlException,Message=([\s\S]+?),Source=/.exec(message) || /following error: '([\s\S]+?)'\.?',Source=/.exec(message);
    if (!m) return null;
    const number = /SqlErrorNumber=(\d+)/.exec(message);
    return { text: m[1].trim(), number: number ? number[1] : null };
  }

  function renderError(error) {
    const [title, hint] = ERROR_TITLES[error.kind] || ERROR_TITLES.unexpected;
    const sql = sqlServerMessage(error.message);
    const ids = [
      error.errorCode && `errorCode: ${error.errorCode}`,
      error.httpStatus && `HTTP ${error.httpStatus}`,
      error.jobInstanceId && `job: ${error.jobInstanceId}`,
      error.requestId && `requestId: ${error.requestId}`,
    ].filter(Boolean);
    const raw = [error.message, ...ids].join('\n');
    const copyLabel = el('span', {}, 'Copy error');
    const body = el(
      'div',
      { className: 'error-body' },
      el('div', { className: 'error-title' }, sql ? sql.text : title),
      sql
        ? el('div', { className: 'error-sub' }, sql.number ? `SQL Server error ${sql.number}. ${hint}` : hint)
        : el('div', { className: 'error-message' }, error.message),
      !sql && hint ? el('div', { className: 'error-sub' }, hint) : '',
      el(
        'div',
        { className: 'error-actions' },
        el(
          'button',
          {
            onclick: () => {
              const done = (text) => {
                copyLabel.textContent = text;
                window.setTimeout(() => (copyLabel.textContent = 'Copy error'), 1500);
              };
              navigator.clipboard.writeText(raw).then(() => done('Copied'), () => done('Copy failed'));
            },
          },
          icon('copy'),
          copyLabel,
        ),
        el('button', { onclick: () => vscode.postMessage({ type: 'showLogs' }) }, icon('output'), 'Show logs'),
      ),
      sql || ids.length
        ? el('details', {}, el('summary', {}, 'Raw message from Fabric'), el('div', { className: 'error-raw' }, raw))
        : '',
    );
    const box = $('error');
    box.classList.remove('hidden');
    box.replaceChildren(icon('error'), body);
    showTab('results');
  }

  /** One run per report since V1 (runQuery.ts). Just the outcome: alerts, error or result tables. */
  function renderReport(report) {
    const r = report.runs[0];
    clearResults();
    renderAlertBanner(r.checks);
    const several = r.activities.length > 1;
    $('result').replaceChildren(...r.activities.map((a) => resultBlock(a, several, several || !r.error)));
    if (!r.succeeded && r.error) renderError(r.error);
    syncResultChrome();
  }

  /** Surfaces only the checks a daily user needs to see; everything else lives in the logs. */
  function renderAlertBanner(checks) {
    const relevant = checks.filter((c) => ALERT_MESSAGES[c.name] && (c.status === 'WARN' || c.status === 'FAIL'));
    const banner = $('alertBanner');
    banner.classList.toggle('hidden', relevant.length === 0);
    if (relevant.length === 0) {
      banner.replaceChildren();
      return;
    }
    banner.replaceChildren(
      el('ul', {}, ...relevant.map((c) => el('li', { className: c.status }, ALERT_MESSAGES[c.name](c)))),
    );
  }

  /** One query activity (Lookup / Script): its error if any, then its sortable table. A name and its
   *  own Copy / Export appear only when the pipeline returned several. */
  function resultBlock(activity, several, ownError) {
    const block = el('div', { className: 'activity' });
    const table = activity.columns.length ? buildDataTable(activity) : null;
    if (table) tables.push(table);
    if (several) {
      const copyLabel = el('span', {}, 'Copy');
      block.append(
        el(
          'div',
          { className: 'activity-title' },
          activity.succeeded ? icon('pass-filled') : icon('error'),
          el('span', { className: 'activity-name' }, activity.activityName),
          table ? el('button', { onclick: () => copyTable(table, copyLabel) }, icon('copy'), copyLabel) : '',
          table ? el('button', { onclick: () => exportTable(table) }, icon('desktop-download'), 'Export CSV') : '',
        ),
      );
    }
    if (ownError && !activity.succeeded && activity.error) {
      const [title] = ERROR_TITLES[activity.errorKind] || ERROR_TITLES.unexpected;
      block.append(el('div', { className: 'error-message' }, `${title}: ${activity.error.message}`));
    }
    if (table) block.append(table.node);
    else if (activity.succeeded) block.append(el('div', { className: 'empty-state' }, el('p', {}, 'The query ran and returned no rows.')));
    return block;
  }

  /**
   * A table with row numbers and sortable headers (none → asc → desc → none, one column at a time),
   * filtered by the single "Filter rows" box: a row stays if every word typed appears in one of its
   * cells. All client-side. `getVisibleRows()` is exactly what's on screen, so Copy and Export CSV
   * give what the user filtered and sorted down to.
   */
  function buildDataTable(activity) {
    const columns = activity.columns;
    const allRows = activity.rows;
    const texts = new Map(allRows.map((row) => [row, columns.map((c) => cellText(row[c]).toLowerCase())]));
    const numeric = columns.map((c) => {
      const values = allRows.map((row) => row[c]).filter((v) => v !== null && v !== undefined);
      return values.length > 0 && values.every((v) => typeof v === 'number');
    });
    const state = { sortCol: null, sortDir: 1 };
    let visible = allRows;

    function compute() {
      let out = allRows;
      const terms = rowFilter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (terms.length) out = out.filter((row) => terms.every((t) => texts.get(row).some((cellValue) => cellValue.includes(t))));
      if (state.sortCol !== null) {
        const { sortCol, sortDir } = state;
        out = [...out].sort((a, b) => compareValues(a[sortCol], b[sortCol]) * sortDir);
      }
      return out;
    }

    const tbody = el('tbody', {});
    function render() {
      visible = compute();
      tbody.replaceChildren(
        ...visible.map((row, i) =>
          el('tr', {}, el('th', { scope: 'row', className: 'rownum' }, String(i + 1)), ...columns.map((c, j) => cell(row[c], numeric[j])), el('td', { className: 'filler' })),
        ),
      );
    }

    const headerCells = columns.map((c, j) => {
      const arrow = el('span', { className: 'sort-arrow' });
      const th = el('th', { scope: 'col', tabIndex: 0, className: numeric[j] ? 'sortable num' : 'sortable' }, el('span', {}, c), arrow);
      const sort = () => {
        if (state.sortCol !== c) {
          state.sortCol = c;
          state.sortDir = 1;
        } else if (state.sortDir === 1) {
          state.sortDir = -1;
        } else {
          state.sortCol = null;
          state.sortDir = 1;
        }
        headerCells.forEach((h, k) => {
          const on = state.sortCol === columns[k];
          h.classList.toggle('sorted', on);
          /** @type {HTMLElement} */ (h.querySelector('.sort-arrow')).textContent = on ? (state.sortDir === 1 ? '▲' : '▼') : '';
        });
        render();
      };
      th.addEventListener('click', sort);
      th.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          sort();
        }
      });
      return th;
    });

    render();

    const head = el('tr', {}, el('th', { scope: 'col', className: 'rownum' }, '#'), ...headerCells, el('th', { className: 'filler' }));
    return {
      activityName: activity.activityName,
      columns,
      total: allRows.length,
      node: el('table', { className: 'grid' }, el('thead', {}, head), tbody),
      render,
      getVisibleRows: () => visible,
    };
  }

  /** Numeric-aware, null-last comparison so sorting numbers/dates-as-strings behaves sanely. */
  function compareValues(a, b) {
    if (a === null || a === undefined) return b === null || b === undefined ? 0 : 1;
    if (b === null || b === undefined) return -1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    const [na, nb] = [Number(a), Number(b)];
    if (a !== '' && b !== '' && !Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  function cellText(v) {
    if (v === null || v === undefined) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }

  function cell(v, numeric) {
    if (v === null || v === undefined) return el('td', { className: numeric ? 'null num' : 'null' }, 'NULL');
    return el('td', numeric ? { className: 'num' } : {}, cellText(v));
  }

  function icon(name) {
    return el('i', { className: `codicon codicon-${name}` });
  }

  /** Minimal DOM builder; text is always inserted as text nodes (no innerHTML). */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, props);
    for (const c of children) if (c !== '' && c !== null && c !== undefined) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return node;
  }
})();
