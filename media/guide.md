# GatePulse User Guide

GatePulse lets you run **ad hoc SQL from VS Code** against any SQL connection your Microsoft Fabric tenant authorizes — an on-premises or IP-restricted database reached through a **gateway**, or a **cloud** database you are allowed to use through a Fabric connection but cannot reach directly.

It does this without any server of its own: GatePulse drives a generic **Fabric Data Pipeline** through the Fabric REST API, and reads the result back.

**Contents**

1. [How it works](#1-how-it-works)
2. [Quick start](#2-quick-start)
3. [The sidebar](#3-the-sidebar)
4. [The SQL panel](#4-the-sql-panel)
5. [Results](#5-results)
6. [Unsupported column types](#6-unsupported-column-types)
7. [Limits to know about](#7-limits-to-know-about)
8. [Settings reference](#8-settings-reference)
9. [Commands reference](#9-commands-reference)
10. [Privacy and security](#10-privacy-and-security)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. How it works

```
VS Code ──(Azure sign-in)──> Entra ID
   │
   └──(Fabric REST API)──> Workspace ──> generic pipeline ──> Fabric connection ──> your SQL database
                               ▲                                (gateway or cloud)
                               └── result read back through the API
```

1. You write a query and press **Run**.
2. GatePulse starts a run of a generic pipeline in your Fabric **workspace**, passing three parameters: the **connection** GUID, the **database** name and the **query** text.
3. The pipeline's Lookup/Script activity executes the query *through the Fabric connection*. It runs with the credentials configured **on that connection**, not with yours — that is what makes it useful when you have no direct access to the database.
4. GatePulse waits for the job to finish, reads the activity output through the API and shows it as a table.

Consequences worth remembering:

- **Every query is a pipeline run.** Expect a few seconds per query, not milliseconds. Browsing the sidebar and autocomplete also run small queries behind the scenes (results are cached, see [Settings](#8-settings-reference)).
- **What you can do in SQL is decided by the connection's credentials**, not by GatePulse. GatePulse does not restrict statements to read-only: use a connection whose login has the permissions you intend.
- You need access to the Fabric **workspace** and to the **connection** itself.

## 2. Quick start

### Prerequisites

- A Microsoft Fabric tenant and a **workspace** where the pipeline can live. Your account needs at least the **Contributor** role on it (to create and run the pipeline).
- A Fabric **connection** to your SQL database that you are allowed to use.
- Optional but recommended: the Azure CLI, so that `az login` is reused and no browser pop-up is needed.

### Steps

1. **Add a tenant.** Open the GatePulse icon in the activity bar and click **+** (or run `GatePulse: Add Tenant`). Enter:
   - an **alias** (any name you like, e.g. `Client A - Prod`),
   - the **tenant ID** (Entra ID tenant GUID),
   - the **workspace ID** (the Fabric workspace GUID — visible in the workspace URL).
2. **Add a connection.** Click the **+** on the tenant row (`Add Connection to Tenant`). Pick one of the connections Fabric lists, or enter a connection GUID by hand. The first connection you add becomes the tenant's **default**.
3. **Open a query tab.** Click the tenant row, or the ▶ button in the sidebar title.
4. **Pick a database** in the *Database* dropdown (the list is filled from the server) and type a query. Or skip this step: the **New Query** icon on a database row opens a query tab already on that database.
5. Press **Run** or `Ctrl+Enter`.

The first run in a workspace **creates the generic pipeline automatically** (named *GatePulse — Generic SQL Lookup Pipeline*) and tells you so with a notification. Later runs — yours or a colleague's — reuse it. GatePulse never deletes or duplicates pipelines on its own.

Sign-in happens on first use: an existing `az login` session is reused silently; otherwise the browser opens.

## 3. The sidebar

The **GatePulse** view shows everything as a tree, loaded lazily — a level is only fetched when you expand it:

```
Tenant            ← "+" adds a connection
└─ Connection     ← "+" adds a database by hand
   └─ Database
      └─ Schema
         ├─ Tables
         │  └─ Table
         │     └─ Column (type, nullable)
         ├─ Views
         ├─ Procedures
         │  └─ Procedure
         │     └─ Parameter (type, mode)
         └─ Functions
```

- **Tenant** — the alias, with its environment label (if set) and the default connection's name next to it. Expanding a tenant only browses it. Clicking it opens a query tab on that tenant (or brings one that is already open to the front). Open query tabs never change tenant because of what you do in the tree. Right-click → **Set Tenant Environment**.
- **Connection** — shown by name when Fabric reports one, otherwise by GUID. The default one is marked *default*. Right-click → **Remove Connection From Tenant**.
- **Database** — listed from the server (`sys.databases`). If a database you can query is **not listed** (the login cannot see it in `sys.databases`), use **+** on the connection row to add it by hand. It shows as *added manually* and can be removed with a right-click.
- **Tables / Views / Procedures / Functions** — under a schema, objects are grouped by kind (only the groups that exist are shown, each with its count).
- **Table / View** — click to expand its columns. **Right-click → Select Top 100 Rows** opens the panel with a ready-made `SELECT TOP 100` query. Clicking never touches your editor.
- **Procedure / Function** — click to expand their parameters (a function also shows what it *returns*). They also appear in the editor's autocomplete.
- **Refresh** — right-click a **database**, a **schema**, or a **Tables / Views / Procedures / Functions** folder → **Refresh**. It re-reads only that part of the object list from the server (a schema or folder refresh does not re-read the whole database), and forgets the cached columns/parameters of the objects it covers, so a table that changed shows its new columns when you expand it again. A schema created since the list was loaded only appears with a refresh on the **database**. The title-bar refresh button still clears everything.
- **Search objects** — the magnifier on a database row (also in the title bar and the Command Palette: *Search Objects*) opens a search box over **every** table, view, procedure and function of that database, all schemas at once. Type part of a name (`dbo.ord` works, and typing `procedure` or `view` narrows by kind). **Enter** opens *Select Top 100 Rows* for a table or view, and *Script as CREATE* for a procedure or function; views also have a button for the script. It uses the loaded object list, so it is instant once the database has been expanded once.
- **Right-click → Script as CREATE** (view, procedure or function) opens the object's `CREATE` statement in a new SQL editor, so you can save it or re-run it elsewhere. It is the definition exactly as SQL Server stores it, preceded by the `SET ANSI_NULLS` / `SET QUOTED_IDENTIFIER` options it was created with, each followed by `GO`. If the object is encrypted (`WITH ENCRYPTION`) or the connection's login lacks `VIEW DEFINITION`, GatePulse tells you instead of opening an empty script. Scripting **tables** is not available yet.
- Title bar buttons: open the panel, add a tenant, pick a connection, **refresh** (clears all cached metadata and re-fetches), and a menu with *Pick Pipeline (Override)*, *Show Logs*, *Sign Out* and this guide.

## 4. The SQL panel

A query tab has three parts, top to bottom: the **toolbar** (run, and where the query runs), the **editor**, and the **results**.

### Toolbar: where the query runs

The toolbar reads as a sentence: **Run** *on* `PROD` *tenant* › *connection* › *database*.

| Part | Meaning |
|---|---|
| **Environment badge** | `PROD`, `RECETTE`, `DEV` or any label you choose for the tenant. Click it (or *Set environment*) to change it. On production the tab also gets a red line along its top. See [Production tenants](#production-tenants). |
| **Tenant** | The tenant **this tab** queries. Changing it moves this tab to the other tenant, on that tenant's default connection and database; other tabs stay where they are. |
| **Connection** | The Fabric connection the query goes through, by name. *Enter a GUID manually…* is the fallback if the list is unavailable or the connection is not in it. |
| **Database** | The database the query runs in, picked from a dropdown. Databases you added by hand are included. *Default (master)* uses the connection's default catalog; *Enter a name manually…* is the fallback for a database that is not listed (it is also what you get when the list cannot be loaded). |

On the right: **New tab**, and the **⋯** menu with *Add a tenant*, *Refresh connections*, *Refresh databases*, *Open the guide*, *Show logs* and *Settings*.

### Editor

- T-SQL syntax highlighting, line numbers, bracket matching and auto-closing.
- **Autocomplete**: `Ctrl+Space` anywhere, and automatically after a `.`
  - bare word → schemas, tables and views,
  - `schema.` → that schema's tables and views,
  - `table.` → that table's columns.
  
  Each kind has its own icon. Names come from the same cache as the sidebar, warmed as soon as connection and database are set.
- **Run** with the button or `Ctrl+Enter`.
- **Run a part of the editor**: select some text and the button becomes **Run selection** — only the selected text is sent, the rest of the editor is not executed. With nothing selected, Run sends the whole editor.
- **Resize** the editor by dragging the handle between the editor and the results (or focus the handle and use `↑` / `↓`). Double-click the handle to get the default height back. The tab remembers this height, along with your connection, database and query, across reloads.

### While a query runs

**Run** becomes **Stop**, which cancels the job. A card shows which step the run has reached — signing in, starting the pipeline, waiting in the Fabric queue, running the query, reading the result — and how many seconds it has taken so far. Your previous result stays on screen, dimmed, until the new one arrives.

### History

The **History** tab, next to Results, keeps your last 50 queries, grouped by day — text, tenant, connection, database and success flag, **never the results**. Search it by text, tenant or database. Click an entry to load it into the editor *without* running; hover it and click ▶ to load **and** run. An entry goes back where it ran: loading one from another tenant moves the tab to that tenant.

### Several query tabs

Each tab is independent: its own **tenant**, connection, database, query and results, and it can run while another tab runs. You can keep a tab on a client's production and another on their test environment side by side. Open one with:

- the **New Query** icon (or right-click) on a database row — the tab opens on that database;
- the **New tab** button in the toolbar — same tenant, connection and database as the current tab, empty editor;
- **GatePulse: New Query** in the Command Palette.

The tab title shows its tenant and its database. `Select Top 100 Rows` and `Search Objects` open on the tenant of the object you picked: they fill an untouched (empty) tab, or open a new one if the current tab already holds a query — they never overwrite what you are writing, and never move it to another tenant. The query history is shared.

### Production tenants

Give a tenant an environment label: right-click it in the sidebar → **Set Tenant Environment**, click the badge in the panel, or add `"environment"` to the tenant in the settings. The label is free text and is shown next to the tenant.

When the label **starts with `prod`** (`PROD`, `Production`, `prod-eu`…), the badge turns red and GatePulse **asks for confirmation before running a query that can modify data or schema**. The dialog shows the tenant, the connection, the database and the query, and nothing is sent until you confirm.

It asks when the text to run contains `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `CREATE`, `ALTER`, `DROP`, `SELECT … INTO` a permanent table, `EXEC` or a procedure call, `BULK INSERT`, `GRANT`, `REVOKE`, `DENY`, `RESTORE`, `DBCC` or `KILL`. Comments, string literals and quoted identifiers are ignored, as is `INTO` a `#temp` table or a `@table` variable. With a selection, only the selection is checked, since only the selection is sent.

This is a guard against a slip, **not a permission system**: it reads the query text, so a function with side effects, for example, goes through. What a query is allowed to do is decided by the connection's credentials.

## 5. Results

- Each query activity of the pipeline run produces a result table (normally one; with several, each has its own name, **Copy** and **Export CSV**).
- **Sort** by clicking a column header (ascending → descending → none).
- **Filter** with the *Filter rows…* box: a row stays if every word you type appears in one of its cells (case-insensitive).
- **Copy** puts the rows currently shown on the clipboard, with their headers, tab-separated — they paste into a spreadsheet as cells.
- **Export CSV** saves the rows **currently shown** (after filter and sort) through a save dialog. Numbers, negative ones included, are exported as numbers. Text starting with `=`, `+`, `-` or `@` is prefixed with a quote so spreadsheets don't interpret it as a formula. **Copy** follows the same rule.
- The bottom line gives the row and column count (`12 of 340 rows` while filtering). `NULL` values are shown dimmed, numeric columns are right-aligned.

Above the table, a coloured **banner** appears only when something deserves attention:

| Banner | Meaning |
|---|---|
| Result looks truncated at 5,000 rows | The Lookup silently caps output; add `TOP`/`WHERE`. |
| Query sent doesn't match the one executed | The pipeline probably used default parameter values. |
| Different connection / database than selected | The run did not use what you picked. |
| Converted to text | Some columns were cast automatically, see below. |

When a query fails, the results area shows the error instead: for a SQL error, SQL Server's own sentence and error number; otherwise the category (connection/gateway, permission, timeout…) with a hint. **Copy error** and **Show logs** are next to it, and the full message from Fabric is under *Raw message from Fabric*.

## 6. Unsupported column types

Fabric's data-transfer engine cannot move some SQL Server types — `varbinary`/`binary`/`image`, `timestamp`/`rowversion`, `xml`, `geography`/`geometry`, `hierarchyid`, `sql_variant`. A plain `SELECT *` over a table containing one fails with *DataTypeNotSupported*.

GatePulse handles this for you:

1. If a query fails for that reason, GatePulse **describes the result set** (one extra pipeline run), then **re-runs the query once** with those columns cast to text. A banner lists which columns were converted.
2. **Select Top 100 Rows** casts such columns up front, so it works the first time.

| Type | Shown as |
|---|---|
| binary, varbinary, image, timestamp, rowversion | Hex text (`0x…`), cut at **128 bytes** |
| xml | Text (`nvarchar(max)`) |
| geography, geometry | Well-known text (`STAsText()`) |
| hierarchyid | Text (`ToString()`) |
| sql_variant | Text (`nvarchar(4000)`) |

Limits of the automatic rewrite: a query that can modify data or schema is never re-run, since its write would be sent a second time; queries starting with `WITH` (CTE) or `EXEC` are not rewritten; a result with unnamed or duplicate column names is not rewritten; and an `ORDER BY` without `TOP` inside a query that has to be wrapped is rejected by SQL Server. In those cases you keep the original error — cast the columns yourself (`CONVERT(varchar(max), col, 1)`, `CAST(col AS nvarchar(max))`, `col.STAsText()`) or leave them out. Turn the feature off with `gatepulse.autoConvertUnsupportedColumns`.

## 7. Limits to know about

| Limit | Detail |
|---|---|
| **5,000 rows** per activity | The Lookup activity silently truncates beyond this. GatePulse flags it in a banner when it detects it, but cannot recover the rest — use `TOP`, `WHERE` or paging. |
| **Large databases** in the tree | The list of tables, views, procedures and functions is fetched in pages of 4,000 (the Lookup's 5,000-row cap would otherwise cut it silently). A database with 10,000 objects therefore costs three pipeline runs — a few seconds each — the first time it is expanded; the result is then cached. |
| **4 MB** of output | Larger results make the run fail (*Result too large*). Select fewer columns instead of `SELECT *`. |
| **Latency** | Each query is a pipeline job: queueing plus execution is typically seconds. |
| **Concurrency** | One query at a time per panel. Many parallel jobs can hit Fabric rate limits (HTTP 429, retried automatically). |
| **Large data movement** | Not a goal. GatePulse is for ad hoc inspection, not bulk export or copy to a Lakehouse. |
| **Timeout** | A job not finished after `gatepulse.timeoutMs` (default 2 minutes) is cancelled. |

## 8. Settings reference

Settings live in **User Settings** (the sensitive ones cannot be overridden by a workspace's `.vscode/settings.json`). Open them with **⋯ → Settings** in a query tab, or search for `gatepulse`.

### Tenants — `gatepulse.tenants`

An array, normally edited through the **+** buttons, but plain JSON works too:

```jsonc
"gatepulse.tenants": [
  {
    "alias": "Client A - Prod",
    "tenantId": "00000000-0000-0000-0000-000000000000",
    "workspaceId": "00000000-0000-0000-0000-000000000000",
    "connectionGuid": "00000000-0000-0000-0000-000000000000",   // default connection
    "databaseName": "MyDb",                                      // pre-filled in the panel
    "environment": "PROD",                                       // optional badge; "prod…" = confirm writes
    "connections": [
      { "id": "…", "name": "Gateway A", "extraDatabases": ["HiddenDb"] }
    ],
    "clientId": "",      // optional app registration for this tenant
    "pipelineId": ""     // optional: skip auto-provisioning, use this pipeline
  }
]
```

### Everything else

| Setting | Default | Purpose |
|---|---|---|
| `gatepulse.authFlow` | `auto` | `auto` reuses the Azure CLI session, else opens the browser. Also `azureCli`, `interactive`, `deviceCode`. |
| `gatepulse.clientId` | empty | Leave empty to use Microsoft's first-party public client — **no app registration needed**. |
| `gatepulse.scopes` | Fabric `.default` | Token scopes. |
| `gatepulse.cacheSchemaMetadata` | `true` | Keep discovered databases/tables/columns across restarts (stored locally). Off = memory only. |
| `gatepulse.autoConvertUnsupportedColumns` | `true` | Auto-retry with text casts, see [section 6](#6-unsupported-column-types). |
| `gatepulse.timeoutMs` | `120000` | Maximum wait for a job. |
| `gatepulse.pollIntervalMs` | `2000` | How often job status is checked. |
| `gatepulse.activityNames` | `[]` | Restrict which pipeline activities are read. Empty = every Lookup and Script activity. |
| `gatepulse.parameterNames` | `connectionGuid` / `databaseName` / `query` | Parameter names, if you use a hand-made pipeline that names them differently. |
| `gatepulse.parameterPayloadFormat` | `executionData` | How parameters are sent to the job API. |
| `gatepulse.logDirectory` | empty | Where JSONL logs and reports are written (empty = extension storage). |

## 9. Commands reference

All commands are in the Command Palette under **GatePulse:**.

| Command | What it does |
|---|---|
| Open SQL Panel | Opens (or reveals) the query panel. |
| New Query | Opens a new query tab (on a database when used from its row in the tree). |
| Add Tenant / Switch Tenant | Create a tenant entry / move the current query tab to another tenant. |
| Set Tenant Environment | Set the tenant's badge (`PROD`, `RECETTE`, `DEV`, your own label, or none). |
| Add Connection to Tenant | Attach a Fabric connection to a tenant (also the **+** on the tenant row). |
| Remove Connection From Tenant | Detach a connection (right-click a connection). |
| Add Database to Tenant | Add a database by hand under a connection (the **+** on the connection row). |
| Remove Manually Added Database | Remove such a database (right-click). |
| Pick Connection | Choose the connection used by the open panel; can be saved as the tenant default. |
| Refresh Connections | Re-list the connections Fabric exposes. |
| Refresh | Right-click a database, schema or object-type folder: re-read that part of the object list. |
| Search Objects | Magnifier on a database row, or title bar: search every object of a database and act on it. |
| Select Top 100 Rows | Right-click a table or view in the tree. |
| Script as CREATE | Right-click a view, procedure or function in the tree: opens its `CREATE` script in a new editor. |
| Refresh Schema Tree | Clear all cached metadata and re-fetch on demand. |
| Pick Pipeline (Override) | Choose an existing pipeline for the tenant instead of the auto-provisioned one. |
| Show Logs | Open the GatePulse output channel. |
| Sign Out | Forget the session; the next run asks you to sign in again. |
| Open Documentation | Opens this guide. |

Shortcuts in the editor: `Ctrl+Enter` run (the selection if there is one, otherwise the whole editor), `Ctrl+Space` autocomplete.

## 10. Privacy and security

- **Nothing leaves your machine except calls to the Fabric API** and the sign-in with Entra ID. There is no GatePulse backend and no telemetry.
- **Tokens stay in memory** for the VS Code session. Sign Out clears them.
- **Credentials of the SQL database are never seen by GatePulse**: they belong to the Fabric connection.
- **Logs and reports** (JSONL, in the log directory) contain the query text, run metadata and a sample of result rows. Treat that folder as sensitive, and point `gatepulse.logDirectory` somewhere appropriate if needed. They are *not* shown in the panel; use **Show Logs** for the live output.
- **Query history** (last 50) is stored locally in VS Code's state: query text and metadata only, never result rows.
- **Cached metadata** (database, table and column names) is stored locally; turn it off with `gatepulse.cacheSchemaMetadata`.
- **Sensitive settings** (tenants, client ID, scopes, log folder) are application-scoped, so an untrusted repository cannot silently redirect your queries to another tenant or workspace.
- GatePulse does not restrict SQL to read-only — see [section 1](#1-how-it-works). A write you send is executed with the connection's credentials. On a tenant marked as production it [asks first](#production-tenants).

## 11. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| Sign-in loops or fails | Run `az login --tenant <tenantId>` and retry, or set `gatepulse.authFlow` to `interactive`. |
| *Permission* error / 403 when listing or creating the pipeline | You need the **Contributor** role on the workspace, and rights on the connection. Ask the workspace admin. |
| Connection list is empty or says *unavailable* | Your account may not be allowed to list connections. Use *Enter a GUID manually…*; the run itself is the source of truth. |
| Database list is empty or missing one | The login may not see it in `sys.databases`. Add it with **+** on the connection row, or just type its name in the panel. |
| *Generic pipeline unusable* | A pipeline with the expected name exists but is malformed (parameters or Lookup activity missing). Fix or rename it in Fabric, or use *Pick Pipeline (Override)*. |
| Two pipelines with the same name | Two colleagues created it at the same moment. GatePulse picks the smallest id deterministically and logs a warning; delete the duplicate in Fabric when convenient. |
| *Column type not supported* | See [section 6](#6-unsupported-column-types). |
| Result truncated at 5,000 rows | Add `TOP` or `WHERE`. |
| *Result too large* | Select fewer columns or fewer rows. |
| *Connection / gateway error* | Check the connection's credentials and gateway status in Fabric. |
| A query seems to hang | The job is queued in Fabric; it is cancelled after `gatepulse.timeoutMs`. Use **Stop** to stop earlier. |
| Autocomplete is empty | Connection and database must be set; the first fetch takes a few seconds. Use **Refresh Schema Tree** if the schema changed. |
| Something unexpected | Open **Show Logs**, then check the JSONL log in the log directory (its path is printed when the session starts). |
