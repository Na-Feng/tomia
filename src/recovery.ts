import { errorMessage, type Logger } from "./log.js";

export interface RecoveryStep {
  name: string;
  recover: () => void | Promise<void>;
}

export interface RecoveryStepResult {
  name: string;
  status: "ok" | "failed";
  duration_ms: number;
  error?: string;
}

export interface RecoveryReport {
  already_ran: boolean;
  started_at: string;
  completed_at: string;
  steps: RecoveryStepResult[];
}

export class RecoveryCoordinator {
  private ran = false;

  constructor(private readonly log: Logger, private readonly steps: RecoveryStep[]) {}

  async run(): Promise<RecoveryReport> {
    const started_at = new Date().toISOString();
    if (this.ran) return { already_ran: true, started_at, completed_at: started_at, steps: [] };
    this.ran = true;
    this.log.info("recovery.started", { steps: this.steps.map((step) => step.name) });
    const steps: RecoveryStepResult[] = [];
    for (const step of this.steps) {
      const start = Date.now();
      try {
        await step.recover();
        const duration_ms = Date.now() - start;
        steps.push({ name: step.name, status: "ok", duration_ms });
        this.log.info("recovery.step", { step: step.name, status: "ok", duration_ms });
      } catch (error) {
        const duration_ms = Date.now() - start;
        const message = errorMessage(error);
        steps.push({ name: step.name, status: "failed", duration_ms, error: message });
        this.log.error("recovery.step.failed", { step: step.name, error: message });
        this.log.error("recovery.failed", { failed_step: step.name, completed: steps.length });
        throw new Error(`Recovery step failed: ${step.name}: ${message}`, { cause: error });
      }
    }
    this.log.info("recovery.completed", { steps: steps.length, duration_ms: steps.reduce((sum, step) => sum + step.duration_ms, 0) });
    return { already_ran: false, started_at, completed_at: new Date().toISOString(), steps };
  }
}
