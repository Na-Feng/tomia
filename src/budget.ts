import type { Budget, RunRecord, Spend, TaskRecord, TurnInput } from "./types.js";

export function emptySpend(): Spend {
  return { usd: 0, input_tokens: 0, output_tokens: 0, turns: 0 };
}

export function addSpend(target: Spend, delta: Partial<Spend>): void {
  target.usd += delta.usd ?? 0;
  target.input_tokens += delta.input_tokens ?? 0;
  target.output_tokens += delta.output_tokens ?? 0;
  target.turns += delta.turns ?? 0;
}

export function budgetExceeded(budget: Budget, spend: Spend, startedAt?: string): string | undefined {
  if (budget.max_usd !== undefined && spend.usd >= budget.max_usd) return "max_usd";
  if (budget.max_tokens !== undefined && spend.input_tokens + spend.output_tokens >= budget.max_tokens) return "max_tokens";
  if (budget.max_turns !== undefined && spend.turns >= budget.max_turns) return "max_turns";
  if (budget.max_wall_minutes !== undefined && startedAt && Date.now() - Date.parse(startedAt) >= budget.max_wall_minutes * 60_000) return "max_wall_minutes";
  return undefined;
}

export function runBudgetExceeded(run: RunRecord, tasks: TaskRecord[]): string | undefined {
  const own = budgetExceeded(run.budget, run.spend, run.created_at);
  if (own) return own;
  for (const task of tasks) if (budgetExceeded(run.budget, task.spend, task.started_at)) return "task_budget";
  return undefined;
}

export function turnLimits(budget: Budget, spend: Spend, startedAt?: string): Pick<TurnInput, "maxTurns" | "maxBudgetUsd"> {
  const limits: Pick<TurnInput, "maxTurns" | "maxBudgetUsd"> = {};
  if (budget.max_turns !== undefined) limits.maxTurns = Math.max(1, budget.max_turns - spend.turns);
  if (budget.max_usd !== undefined) limits.maxBudgetUsd = Math.max(0.01, budget.max_usd - spend.usd);
  void startedAt;
  return limits;
}
