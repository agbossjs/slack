import type { ListedPause, Page, PausesQuery, ResumeOptions, ResumeRequest } from "@agboss/core";
import { SlackConfigError } from "./errors.js";

/** One tenant (or the default one), or every tenant: how a listing is scoped. */
export type PauseScope =
  | { readonly tenantId?: string; readonly allTenants?: never }
  | { readonly allTenants: true; readonly tenantId?: never };

/**
 * What this package calls on an application: an application of `createApp` is one, tenanted or not
 * (`AnyTenantApp` too). It reads pauses (`app.listPauses`), records their answers for a worker to go on with
 * (`app.enqueueResume`, which runs nothing: an answer never waits for a run) and resolves the runtime services a listener
 * reads when its options do not name them (`app.resolve(Clock)`, `app.resolve(Logger)`).
 */
export interface SlackPauseApp {
  enqueueResume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown>;
  listPauses(query?: PausesQuery & PauseScope): Promise<Page<ListedPause>>;
  resolve<T>(token: abstract new (...args: never[]) => T): T;
}

/** Fails a listener's start on an application that cannot record an answer for a worker (a core before 0.1.4). */
export function assertQueuesAnswers(app: Partial<SlackPauseApp>): void {
  if (typeof app.enqueueResume !== "function")
    throw new SlackConfigError("app.enqueueResume (@agboss/core 0.1.4 or newer)");
}
