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

const TIERS = [8_000, 16_000, 32_000, 64_000, 128_000, 262_144];

export function assessComplexity(signals: ComplexitySignals): number {
  let score = 0;
  score += Math.min(0.3, signals.messageCount / 200);
  score += Math.min(0.15, signals.activeMemoryCount / 200);
  if (signals.pendingCount > 1) score += 0.1;
  if (signals.hasErrors) score += 0.15;
  if (signals.hasOpenTasks) score += 0.1;
  if ((signals.userMessageTokens ?? 0) > 400) score += 0.1;
  if (signals.toolHeavy) score += 0.1;
  return Math.max(0, Math.min(1, score));
}

/**
 * Chooses an input context budget adaptively. It never changes the user's model
 * context limit; it only decides how much of the window this request uses.
 */
export function decideBudget(input: {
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
}): BudgetDecision {
  const { config, signals } = input;
  const { minTokens, maxTokens, defaultTokens, maxModelWindowRatio, reserveOutputTokens, safetyMarginRatio } = config.budgets;
  const modelCeiling = input.modelLimitTokens && input.modelLimitTokens > 0
    ? Math.floor(input.modelLimitTokens * maxModelWindowRatio)
    : maxTokens;
  const ceilingTokens = Math.max(minTokens, Math.min(maxTokens, modelCeiling));
  const complexity = assessComplexity(signals);

  let complexityDesired: number;
  if (complexity <= 0.3) complexityDesired = defaultTokens;
  else if (complexity <= 0.5) complexityDesired = 16_000;
  else if (complexity <= 0.65) complexityDesired = 32_000;
  else if (complexity <= 0.82) complexityDesired = 64_000;
  else complexityDesired = 128_000;
  // Never let a "complex" task end up with a smaller budget than a simple task's default.
  const desired = complexity <= 0.3 ? defaultTokens : Math.max(defaultTokens, complexityDesired);

  let tier = TIERS.find((t) => t >= desired) ?? TIERS[TIERS.length - 1];
  const clamp = (value: number) => {
    let t = Math.min(value, ceilingTokens);
    if (t < minTokens) t = minTokens;
    if (t > ceilingTokens) t = ceilingTokens;
    return t;
  };
  tier = clamp(tier);

  // Sticky tier: complexity re-scoring must not flip the budget request-to-request.
  // The tier only grows when the previous compile was actually still over budget.
  let sticky = "off";
  const prevTier = input.previousTierTokens;
  if (config.budgets.stickyTier && typeof prevTier === "number" && Number.isFinite(prevTier) && prevTier > 0) {
    const prev = clamp(prevTier);
    if (tier > prev) {
      if (input.previousOverBudget) {
        sticky = "grow";
      } else {
        tier = prev;
        sticky = "hold";
      }
    } else {
      tier = prev;
      sticky = "hold";
    }
  }

  const reserved = reserveOutputTokens + Math.floor(tier * safetyMarginRatio);
  const budgetTokens = Math.max(1, tier - reserved);
  return {
    budgetTokens,
    tierTokens: tier,
    ceilingTokens,
    reason: `complexity=${complexity.toFixed(2)} tier=${tier} reserve=${reserved}${sticky !== "off" ? ` sticky=${sticky}` : ""}${input.modelLimitTokens ? ` modelLimit=${input.modelLimitTokens}` : ""}`,
  };
}
