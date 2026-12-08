/**
 * The production spend ledger: SpendEntry rows, Project.budgetUsd / spentUsd and
 * LibtvRun.approvedBudgetUsd. Reservation is one transaction under a per-project advisory lock,
 * so overlapping ticks (approve request, status poll, cron) can never reserve past the budget.
 */
import { prisma } from "@/lib/db";
import { accountSpentThisMonth, payingAccount } from "./account-allowance";
import { budgetCheck, BudgetExceededError, type BudgetState, type SpendKind, type SpendLedger, type SpendReservation, type SpendScope } from "./budget-guard";

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
const round = (n: number) => Math.round(n * 1e6) / 1e6;

async function lockProject(tx: Tx, projectId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`spend:${projectId}`}))::text AS locked`;
}

// Queries inside an interactive transaction share one pg connection: run them one at a time
// (concurrent client.query() on one client is deprecated in pg 8 and an error in pg 9).
async function spentSum(tx: Tx, where: { projectId: string; runId?: string }): Promise<number> {
  const open = await tx.spendEntry.aggregate({ where: { ...where, actualUsd: null }, _sum: { estUsd: true } });
  const settled = await tx.spendEntry.aggregate({ where: { ...where, actualUsd: { not: null } }, _sum: { actualUsd: true } });
  return round((open._sum.estUsd ?? 0) + (settled._sum.actualUsd ?? 0));
}

async function state(tx: Tx, projectId: string, runId?: string | null): Promise<{ project: BudgetState; run: BudgetState | null }> {
  const project = await tx.project.findUnique({ where: { id: projectId }, select: { budgetUsd: true } });
  const run = runId ? await tx.libtvRun.findUnique({ where: { id: runId }, select: { approvedBudgetUsd: true } }) : null;
  const projectSpent = await spentSum(tx, { projectId });
  const runSpent = runId ? await spentSum(tx, { projectId, runId }) : 0;
  return {
    project: { budgetUsd: project?.budgetUsd ?? null, spentUsd: projectSpent },
    run: runId ? { budgetUsd: run?.approvedBudgetUsd ?? null, spentUsd: runSpent } : null,
  };
}

export class PrismaSpendLedger implements SpendLedger {
  async reserve(scope: SpendScope, estUsd: number): Promise<SpendReservation> {
    return prisma.$transaction(
      async (tx) => {
        await lockProject(tx, scope.projectId);
        const s = await state(tx, scope.projectId, scope.runId);
        const refusal = budgetCheck(estUsd, s.project, s.run);
        if (refusal) throw new BudgetExceededError(scope, estUsd, refusal);
        // The paying account's monthly allowance across all its projects (account-allowance.ts) —
        // the acting coworker on a shared project, else the project's own account — serialized per
        // account so two projects can't both reserve the last dollar.
        const { limit: account, actorId } = await payingAccount(scope.projectId, tx);
        if (account) {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`spend-account:${account.tenant}`}))::text AS locked`;
          const spentUsd = await accountSpentThisMonth(account.tenant, tx);
          if (spentUsd + estUsd > account.allowanceUsd + 1e-9) {
            throw new BudgetExceededError(scope, estUsd, { level: "account", limitUsd: account.allowanceUsd, spentUsd });
          }
        }
        const row = await tx.spendEntry.create({
          data: { projectId: scope.projectId, runId: scope.runId ?? null, jobId: scope.jobId ?? null, kind: scope.kind, model: scope.model.slice(0, 120), estUsd, actorId },
          select: { id: true },
        });
        await tx.project.updateMany({ where: { id: scope.projectId }, data: { spentUsd: round(s.project.spentUsd + estUsd) } });
        return { id: row.id, estUsd };
      },
      { timeout: 20_000, maxWait: 20_000 }
    );
  }

  async settle(entryId: string, actualUsd: number): Promise<void> {
    await prisma.$transaction(
      async (tx) => {
        const row = await tx.spendEntry.findUnique({ where: { id: entryId }, select: { projectId: true } });
        if (!row) return;
        await lockProject(tx, row.projectId);
        // A completed provider job can be observed by both cron and a client poll.
        // Only the first settlement may replace the reservation; a stale callback
        // must not overwrite the recorded cost with a different estimate.
        const { count } = await tx.spendEntry.updateMany({
          where: { id: entryId, actualUsd: null },
          data: { actualUsd: round(actualUsd) },
        });
        if (!count) return;
        await tx.project.updateMany({ where: { id: row.projectId }, data: { spentUsd: await spentSum(tx, { projectId: row.projectId }) } });
      },
      { timeout: 20_000, maxWait: 20_000 }
    );
  }

  async openEntryForJob(jobId: string, kind: SpendKind): Promise<SpendReservation | null> {
    const row = await prisma.spendEntry.findFirst({ where: { jobId, kind, actualUsd: null }, orderBy: { createdAt: "desc" }, select: { id: true, estUsd: true } });
    return row ? { id: row.id, estUsd: row.estUsd } : null;
  }

  async setBudget(target: { projectId: string; runId?: string | null }, usd: number | null): Promise<void> {
    if (target.runId) {
      const { count } = await prisma.libtvRun.updateMany({ where: { id: target.runId, projectId: target.projectId }, data: { approvedBudgetUsd: usd } });
      if (!count) throw new Error("Run not found");
    } else {
      await prisma.project.update({ where: { id: target.projectId }, data: { budgetUsd: usd } });
    }
  }

  async budgets(projectId: string, runId?: string | null) {
    return prisma.$transaction((tx) => state(tx, projectId, runId));
  }

  async entries(filter: { projectId: string; runId?: string | null; since?: Date }) {
    return prisma.spendEntry.findMany({
      where: { projectId: filter.projectId, ...(filter.runId ? { runId: filter.runId } : {}), ...(filter.since ? { createdAt: { gte: filter.since } } : {}) },
      orderBy: { createdAt: "asc" },
      take: 5000,
    });
  }
}
