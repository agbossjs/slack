import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Action,
  Application,
  Budget,
  BudgetPeriod,
  BudgetScope,
  DatabaseStorage,
  ExternalTask,
  HoldReason,
  PauseRespondent,
  PiiGroup,
  PiiPolicy,
  SqliteDriver,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  env,
  onStart,
} from "@agboss/core";
import { Bool, Integer, Text } from "@agboss/core/dto";
import { PausedExecutionRepository } from "@agboss/core/stores";
import type { TestApp } from "@agboss/core/testing";
import { days, hours, minutes, seconds, usd } from "@agboss/core/units";
import { afterAll, beforeEach } from "vitest";

/**
 * A whole application on a SQLite file: an order is priced, a gate waits for its owner, the order is paid. A deployment
 * that never priced it (`withoutOrder`) leaves the payment without its input, so the hold policy asks a person through the
 * channel under test. The application masks phones, which the ids of messages and chats look like.
 */

type Class = new (...args: never[]) => object;

/** What was paid, and what the payment does instead when a test says so. */
export const world = { paid: [] as unknown[], onPay: (): void => undefined };

class StartDto {
  @Text({ prompt: "the order id" })
  orderId!: string;
}

class OrderDto {
  @Text({ prompt: "the order id" })
  orderId!: string;

  @Integer({ prompt: "the amount", min: 0 })
  amount!: number;
}

class GateDto {
  @Bool({ prompt: "whether the gate passed" })
  approved!: boolean;
}

class DoneDto {
  @Text({ prompt: "what was paid" })
  status!: string;
}

@WorkflowStart({ name: "ask-workflow-start", description: "An order", input: StartDto })
export class AskStart {}

@WorkflowFinish({ name: "ask-workflow-finish", description: "Paid", output: DoneDto })
class AskFinish {}

@Action({
  name: "ask-order-action",
  description: "Prices the order",
  effect: "read-only",
  timeout: seconds(30),
  input: { start: StartDto },
  output: OrderDto,
})
class OrderAction {
  execute({ start }: { start: StartDto }): OrderDto {
    return { orderId: start.orderId, amount: 10 };
  }
}

@ExternalTask({
  name: "ask-gate-external-task",
  description: "A gate before the payment",
  input: StartDto,
  output: GateDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(24),
})
class GateTask {}

@Action({
  name: "ask-pay-action",
  description: "Pays the order",
  effect: "read-only",
  timeout: seconds(30),
  input: { order: OrderDto, decision: GateDto },
  output: DoneDto,
})
class PayAction {
  execute({ order }: { order: OrderDto }): DoneDto {
    world.onPay();
    world.paid.push({ orderId: order.orderId, amount: order.amount });
    return { status: "paid" };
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
  name: "ask-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [
    pathFrom(AskStart)
      .toAction(OrderAction)
      .toExternalTask(GateTask)
      .toAction(PayAction)
      .toFinish(AskFinish) as never,
  ],
})
class AskWorkflow {}

@PiiPolicy({
  name: "contact-pii-policy",
  description: "Hides phones and emails",
  rules: [PiiGroup.Contact.mask()],
})
class ContactPolicy {}

@DatabaseStorage({
  name: "ask-storage",
  driver: SqliteDriver({ path: env("AGBOSS_SQLITE_TEST_PATH") }),
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
})
class AskStorage {}

const budgetOf = (name: string, scope: BudgetScope, period?: BudgetPeriod): Class => {
  @Budget({ name, scope, ...(period === undefined ? {} : { period }) } as never)
  class AskBudget {
    maxSpend() {
      return usd(100);
    }
  }
  return AskBudget;
};

/** The application whose hold policy asks through `channel`; `providers`: what the channel is built of. */
export function askApplication(channel: Class, providers: readonly unknown[] = []): Class {
  @Application({
    name: "ask-application",
    version: "1.0.0",
    storage: AskStorage,
    workflows: [AskWorkflow],
    providers: [channel, ...providers] as never,
    piiPolicies: [ContactPolicy],
    budgets: [
      budgetOf("ask-application-daily-budget", BudgetScope.Application, BudgetPeriod.Day),
      budgetOf("ask-tenant-daily-budget", BudgetScope.Tenant, BudgetPeriod.Day),
      budgetOf("ask-execution-budget", BudgetScope.Execution),
    ],
    holdPolicy: {
      [HoldReason.RequiredInputMissing]: { ask: { channel, timeout: minutes(30) } },
    },
  })
  class AskApplication {}
  return AskApplication;
}

/** The calling test file's own database, empty before each test (a test's application opens it after the hooks). */
export function sqliteFilePerTest(): void {
  const folder = mkdtempSync(join(tmpdir(), "agboss-channel-"));
  const path = join(folder, "application.sqlite");
  process.env.AGBOSS_SQLITE_TEST_PATH = path;
  beforeEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    world.paid.length = 0;
    world.onPay = () => undefined;
  });
  afterAll(() => {
    delete process.env.AGBOSS_SQLITE_TEST_PATH;
    rmSync(folder, { recursive: true, force: true });
  });
}

/** The checkpoint as a deployment that never priced the order left it. */
function withoutOrder(rootExecutionId: string): void {
  const database = new DatabaseSync(process.env.AGBOSS_SQLITE_TEST_PATH ?? "");
  try {
    const rows = database
      .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
      .all(rootExecutionId) as { id: number; checkpoint: Uint8Array }[];
    for (const { id, checkpoint } of rows) {
      const parsed = JSON.parse(Buffer.from(checkpoint).toString("utf8")) as {
        channel_values?: { scope?: Record<string, unknown> };
      };
      const scope = parsed.channel_values?.scope;
      if (scope !== undefined) Reflect.deleteProperty(scope, OrderDto.name);
      database
        .prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?")
        .run(Buffer.from(JSON.stringify(parsed)), id);
    }
  } finally {
    database.close();
  }
}

/** Runs to the gate, loses the order, answers the gate on a restarted instance: the payment asks for its input. */
export async function askedApp(
  app: TestApp,
  recoverApp: () => Promise<TestApp>,
): Promise<{ readonly restarted: TestApp; readonly askStatus: () => Promise<string | undefined> }> {
  const atGate = await app.execute(AskStart as never, { orderId: "o-1" } as never, {
    threadId: "ask-1",
  });
  withoutOrder(atGate.executionId);
  const restarted = await recoverApp();
  await restarted.ready();
  const pauses = () =>
    restarted
      .resolve(PausedExecutionRepository)
      .findAllByTenantIdAndRootExecutionId("default", atGate.executionId);
  const [gate] = await pauses();
  await restarted.resume({ pauseId: gate?.pauseId ?? "", decision: { approved: true } });
  const askStatus = async () =>
    (await pauses()).find((one) => one.pauseId !== gate?.pauseId)?.status;
  return { restarted, askStatus };
}
