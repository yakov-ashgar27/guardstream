import { demoServer } from "../demo/engine";
import type { Decision, SimulatorState, Transaction } from "../types/transaction";

// Browser demo: the same calls, answered by the engine running in this tab.
const delay = <T,>(fn: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => { try { resolve(fn()); } catch (e) { reject(e); } }, 120));

export const api = {
  updateSimulator: (body: Partial<Pick<SimulatorState, "running" | "tps" | "fraud_rate">>) =>
    delay(() => demoServer().updateSimulator(body)),

  fraudBurst: (size = 8) => delay(() => demoServer().burst(size)),

  review: (id: string, action: Exclude<Decision, "REVIEW">, _notes?: string): Promise<Transaction> =>
    delay(() => demoServer().review(id, action)),
};
