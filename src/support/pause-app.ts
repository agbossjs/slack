import type { ResumeOptions, ResumeRequest } from "@agboss/core";

/**
 * What this package calls on an application: an application of `createApp` is one, tenanted or not
 * (`AnyTenantApp` too). It records answers for a worker to go on with (`app.enqueueResume`, which runs nothing: an answer
 * never waits for a run) and resolves the runtime services a listener
 * reads when its options do not name them (`app.resolve(Clock)`, `app.resolve(Logger)`). Give the listener that very
 * application, not an object that wraps it: the core finds a message's pause (`findChannelPauses`) by the instance.
 */
export interface SlackPauseApp {
  enqueueResume(request: ResumeRequest, options?: ResumeOptions): Promise<unknown>;
  resolve<T>(token: abstract new (...args: never[]) => T): T;
}
