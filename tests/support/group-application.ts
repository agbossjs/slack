import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  ChannelInterpretation,
  ChannelInterpreter,
  ExternalTask,
  PauseRespondent,
  TenantContext,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  onStart,
  type PauseAssignee,
} from "@agboss/core";
import { Bool, Text } from "@agboss/core/dto";
import type { TestApp } from "@agboss/core/testing";
import { days, hours, seconds, usd } from "@agboss/core/units";

/** A whole application of many tenants: an order waits for the review of whom a test names, through the channel under test. */

type Class = new (...args: never[]) => object;

/** Whom the next review is for. */
export const review = { assignees: undefined as readonly PauseAssignee[] | undefined };

class OrderDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

class DecisionDto {
  @Bool({ prompt: "whether the order ships" })
  approved!: boolean;
}

@WorkflowStart({ name: "review-workflow-start", description: "An order", input: OrderDto })
class ReviewStart {}

@WorkflowFinish({ name: "review-workflow-finish", description: "Reviewed", output: OrderDto })
class ReviewFinish {}

/** Reads the one reply it knows. */
@ChannelInterpreter({
  name: "review-reply-interpreter",
  description: "Reads the words that ship an order",
})
class ReviewReplyInterpreter {
  interpret({ reply }: { readonly reply: string }): ChannelInterpretation<DecisionDto> {
    return reply === "ship it"
      ? ChannelInterpretation.understood({ approved: true })
      : ChannelInterpretation.notUnderstood("not the words that ship an order");
  }
}

/** No `permitAnswer`: who may answer is the core's own rule for assignees. */
@ExternalTask({
  name: "review-external-task",
  description: "Reviews the order",
  input: OrderDto,
  output: DecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
  channelInterpreter: ReviewReplyInterpreter,
})
export class ReviewTask {
  assign(): readonly PauseAssignee[] | undefined {
    return review.assignees;
  }
}

@Action({
  name: "review-ship-action",
  description: "Ships the order",
  effect: "read-only",
  timeout: seconds(30),
  input: { order: OrderDto, decision: DecisionDto },
  output: OrderDto,
})
class ShipAction {
  execute({ order }: { order: OrderDto }): OrderDto {
    return order;
  }
}

/** The path builder without the types `agboss types` generates for a project: a package has none. */
interface Path {
  toAction(target: Class): Path;
  toExternalTask(target: Class): Path;
  toFinish(target: Class): Path;
}
const pathFrom: (source: Class) => Path = onStart as never;

@Workflow({
  name: "review-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [
    pathFrom(ReviewStart)
      .toExternalTask(ReviewTask)
      .toAction(ShipAction)
      .toFinish(ReviewFinish) as never,
  ],
})
class ReviewWorkflow {}

class ReviewTenantContext extends TenantContext {}

const budgetOf = (name: string, scope: BudgetScope, period?: BudgetPeriod): Class => {
  @Budget({ name, scope, ...(period === undefined ? {} : { period }) } as never)
  class ReviewBudget {
    maxSpend() {
      return usd(100);
    }
  }
  return ReviewBudget;
};

/** The application whose reviews are asked through `channel`; `providers`: what the channel is built of. */
export function groupApplication(channel: Class, providers: readonly unknown[] = []): Class {
  @Application({
    name: "review-application",
    version: "1.0.0",
    workflows: [ReviewWorkflow],
    providers: [channel, ...providers] as never,
    tenantContext: ReviewTenantContext,
    budgets: [
      budgetOf("review-application-daily-budget", BudgetScope.Application, BudgetPeriod.Day),
      budgetOf("review-tenant-daily-budget", BudgetScope.Tenant, BudgetPeriod.Day),
      budgetOf("review-execution-budget", BudgetScope.Execution),
    ],
  })
  class ReviewApplication {}
  return ReviewApplication;
}

/** Asks for the review of an order of the tenant "acme"; how its run stands ("paused" when it was asked). */
export async function askReview(
  app: TestApp,
  assignees: readonly PauseAssignee[] | undefined,
): Promise<string> {
  review.assignees = assignees;
  const run = await app.execute(
    ReviewStart as never,
    { orderId: "o-1" } as never,
    { threadId: "review-1", tenant: { tenantId: "acme" } } as never,
  );
  return run.status;
}
