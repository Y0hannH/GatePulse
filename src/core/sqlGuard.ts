/**
 * What makes GatePulse ask "are you sure?" before a query runs on a production tenant.
 *
 * This is a safety net against slips — a `DELETE` run in the wrong tab — not a security boundary:
 * what a query is allowed to do is decided by the login behind the Fabric connection. It therefore
 * errs on the side of asking: a needless confirmation costs one click.
 */

/** Keywords that change data, schema or permissions, or run code that can. */
const WRITE_KEYWORDS: ReadonlySet<string> = new Set([
  'UPDATE',
  'DELETE',
  'INSERT',
  'MERGE',
  'TRUNCATE',
  'DROP',
  'ALTER',
  'CREATE',
  'EXEC',
  'EXECUTE',
  'GRANT',
  'REVOKE',
  'DENY',
  'RESTORE',
  'DBCC',
  'KILL',
]);

/** First words of a batch that is not a procedure call. T-SQL lets the first statement of a batch
 *  call a procedure without `EXEC` (`dbo.purge_orders`), so anything else is treated as one. */
const STATEMENT_STARTERS: ReadonlySet<string> = new Set([
  ...WRITE_KEYWORDS,
  'SELECT',
  'WITH',
  'DECLARE',
  'SET',
  'PRINT',
  'IF',
  'BEGIN',
  'END',
  'ELSE',
  'WHILE',
  'USE',
  'WAITFOR',
  'THROW',
  'RAISERROR',
  'RETURN',
  'OPEN',
  'FETCH',
  'CLOSE',
  'DEALLOCATE',
  'COMMIT',
  'ROLLBACK',
  'SAVE',
  'GO',
  'BULK',
]);

/** A word (keyword or bare identifier), or a `(` — the only punctuation a statement can start with. */
type Token = string;

/**
 * The words of a T-SQL text, upper-cased, with everything that cannot be a keyword left out:
 * comments (block comments nest in T-SQL), string literals, `[bracketed]` and `"quoted"`
 * identifiers.
 */
function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const word = /[\p{L}\p{N}_@#$]+/uy;
  let i = 0;
  const skipDelimited = (close: string): void => {
    i++;
    while (i < sql.length) {
      if (sql[i] === close) {
        // A doubled closing delimiter is an escaped one: 'it''s', [a]]b].
        if (sql[i + 1] === close) i += 2;
        else {
          i++;
          return;
        }
      } else i++;
    }
  };
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else i++;
      }
    } else if (c === "'" || c === '"') {
      skipDelimited(c);
      tokens.push('?');
    } else if (c === '[') {
      skipDelimited(']');
      tokens.push('?');
    } else if (c === '(') {
      tokens.push('(');
      i++;
    } else {
      word.lastIndex = i;
      const m = word.exec(sql);
      if (m) {
        tokens.push(m[0].toUpperCase());
        i += m[0].length;
      } else i++;
    }
  }
  return tokens;
}

/**
 * The reasons this query needs a confirmation on production, in the order they appear and without
 * duplicates: the write keywords it contains (`['DELETE']`), `SELECT INTO`, or `procedure call`.
 * Empty = it reads like a plain query.
 */
export function findWriteOperations(sql: string): string[] {
  const tokens = tokenize(sql);
  const found = new Set<string>();
  const first = tokens.find((t) => t !== '(');
  if (first !== undefined && !STATEMENT_STARTERS.has(first)) found.add('procedure call');
  tokens.forEach((token, i) => {
    const following = tokens[i + 1];
    if (token === 'MERGE' && (following === 'JOIN' || following === 'UNION')) return; // query hints
    if (WRITE_KEYWORDS.has(token)) found.add(token === 'EXECUTE' ? 'EXEC' : token);
    // SELECT ... INTO creates a table. Not into a variable (FETCH ... INTO @x), and a #temp table
    // disappears with the session.
    else if (token === 'INTO' && following !== undefined && !/^[@#]/.test(following)) {
      if (!found.has('INSERT') && !found.has('MERGE')) found.add('SELECT INTO');
    } else if (token === 'BULK') found.add('BULK INSERT');
  });
  return [...found];
}

/** An environment label is "production" when it starts with `prod`: PROD, Production, PROD-EU. */
export function isProductionEnvironment(environment: string | undefined): boolean {
  return typeof environment === 'string' && /^\s*prod/i.test(environment);
}
