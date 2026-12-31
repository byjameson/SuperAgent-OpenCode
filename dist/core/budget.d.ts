import type { EngineConfig } from "./config.ts";
export interface ComplexitySignals {
    messageCount: number;
    pendingCount: number;
    activeMemoryCount: number;
    hasErrors: boolean;
    hasOpenTasks: boolean;
    userMessageTokens?: number;
    toolHeavy?: boolean;
}
export interface BudgetDecision {
    /** Input context budget (after reserving output tokens and safety margin). */
    budgetTokens: number;
    /** The selected window tier before reservations. */
    tierTokens: number;
    ceilingTokens: number;
    reason: string;
}
export declare function assessComplexity(signals: ComplexitySignals): number;
/**
 * Chooses an input context budget adaptively. It never changes the user's model
 * context limit; it only decides how much of the window this request uses.
 */
export declare function decideBudget(input: {
    config: EngineConfig;
    modelLimitTokens?: number;
    signals: ComplexitySignals;
    /**
     * Tier already chosen for this session. When set (and `budgets.stickyTier` is on)
     * the tier is sticky: complexity re-scoring no longer changes it request-to-request,
     * so the compress/drop set of old messages stays identical and the provider prompt
     * cache prefix survives.
     */
    previousTierTokens?: number;
    /** True when the previous compile for this session still ended over budget. */
    previousOverBudget?: boolean;
}): BudgetDecision;
