import type { GatePulseConfig, TenantEntry } from './config';
import { GatePulseError } from './errors';

/**
 * One session per tenant, keyed by alias: each query tab runs on its own tenant, so several sessions
 * live side by side (there is no "current" session).
 *
 * A session is rebuilt only when something it was built from has changed. Any write to the
 * `gatepulse.*` settings goes through here — adding a database by hand, setting a tenant's
 * environment — and none of those should throw away a signed-in session, let alone another
 * tenant's.
 */
export class SessionPool<S> {
  private readonly entries = new Map<string, { fingerprint: string; session: S }>();

  constructor(
    private readonly options: {
      getTenants: () => TenantEntry[];
      /** Config a session for this tenant would be built with right now. */
      configFor: (tenant: TenantEntry) => GatePulseConfig;
      create: (tenant: TenantEntry, cfg: GatePulseConfig) => S;
      /** Whatever else the session depends on (log folder...), folded into the fingerprint. */
      extraKey?: () => string;
    },
  ) {}

  /** Throws rather than falling back to another tenant: a query must never change target silently. */
  get(alias: string): S {
    const tenant = this.options.getTenants().find((t) => t.alias === alias);
    if (!tenant) throw unknownTenant(alias);
    const cfg = this.options.configFor(tenant);
    const fingerprint = this.fingerprint(cfg);
    const existing = this.entries.get(alias);
    if (existing?.fingerprint === fingerprint) return existing.session;
    const session = this.options.create(tenant, cfg);
    this.entries.set(alias, { fingerprint, session });
    return session;
  }

  /** Every session opened so far — what "Sign Out" has to clear. */
  all(): S[] {
    return [...this.entries.values()].map((e) => e.session);
  }

  private fingerprint(cfg: GatePulseConfig): string {
    // The tenant's default connection and database are pre-fills for a new tab: a run always sends
    // its own, so changing them is no reason to rebuild the session.
    const { connectionGuid: _connection, databaseName: _database, ...rest } = cfg;
    return JSON.stringify([rest, this.options.extraKey?.() ?? '']);
  }
}

export function unknownTenant(alias: string): GatePulseError {
  return new GatePulseError(
    'config',
    alias
      ? `The tenant "${alias}" is no longer in the GatePulse settings. Pick another tenant for this tab.`
      : 'No tenant is selected. Add a tenant, or pick one for this tab.',
  );
}
