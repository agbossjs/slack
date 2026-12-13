import type { ListedPause, Page, PausesQuery, ResumeOptions, ResumeRequest } from "@agboss/core";

/** One tenant (or the default one), or every tenant: how a listing is scoped. */
export type PauseScope =
  | { readonly tenantId?: string; readonly allTenants?: never }
  | { readonly allTenants: true; readonly tenantId?: never };

/**
 * What this package calls on an application: an application of `createApp` is one, tenanted or not
 * (`AnyTenantApp` too), and so is `FakeTransportApp` of `@agboss/core/testing/contracts`. It reads
 * pauses (`app.listPauses`), answers them (`app.resume`) and resolves the runtime services a listener
 * reads when its options do not name them (`app.resolve(Clock)`, `app.resolve(Logger)`).
 */
export interface SlackPauseApp {
  resume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown>;
  listPauses(query?: PausesQuery & PauseScope): Promise<Page<ListedPause>>;
  resolve<T>(token: abstract new (...args: never[]) => T): T;
}
