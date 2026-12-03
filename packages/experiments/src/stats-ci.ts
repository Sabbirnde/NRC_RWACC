/**
 * Statistical 95% confidence interval helpers for binomial rates (Wilson score)
 * and continuous settlement latencies (normal / t-approximation around sample mean).
 */

const Z_95 = 1.959963984540054; // Two-sided 95% quantile Phi^{-1}(0.975)

export interface ProportionCi95 {
  rate: number;
  ci95Low: number;
  ci95High: number;
}

export interface ContinuousCi95 {
  mean: number;
  stdDev: number;
  ci95HalfWidth: number;
  ci95Low: number;
  ci95High: number;
}

/**
 * Computes exact 95% Wilson score confidence interval for binomial proportions `k / n`.
 * Well-behaved at boundary probabilities `p = 0` and `p = 1` (never collapses to +/-0).
 */
export function wilsonCi95(successes: number, total: number, decimals = 4): ProportionCi95 {
  if (total <= 0) {
    return { rate: 0, ci95Low: 0, ci95High: 0 };
  }
  const p = Math.min(1, Math.max(0, successes / total));
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const rad = Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  const low = Math.max(0, (center - rad) / denom);
  const high = Math.min(1, (center + rad) / denom);
  const round = (v: number) => Number(v.toFixed(decimals));
  return {
    rate: round(p),
    ci95Low: round(low),
    ci95High: round(high),
  };
}

/**
 * Computes sample mean, unbiased sample standard deviation, and 95% confidence interval
 * (`mean +/- t_0.975 * s / sqrt(n)`) for sample latencies.
 */
export function meanCi95(samples: number[], decimals = 2): ContinuousCi95 {
  const n = samples.length;
  if (n === 0) {
    return { mean: 0, stdDev: 0, ci95HalfWidth: 0, ci95Low: 0, ci95High: 0 };
  }
  const mean = samples.reduce((acc, x) => acc + x, 0) / n;
  let variance = 0;
  if (n > 1) {
    const sumSq = samples.reduce((acc, x) => acc + (x - mean) * (x - mean), 0);
    variance = sumSq / (n - 1);
  }
  const stdDev = Math.sqrt(variance);
  // Small-sample critical multiplier adjustment up to df >= 60 -> Z_95
  const tCrit = n >= 60 ? Z_95 : 2.0;
  const hw = n > 1 ? tCrit * (stdDev / Math.sqrt(n)) : 0;
  const round = (v: number) => Number(v.toFixed(decimals));
  return {
    mean: round(mean),
    stdDev: round(stdDev),
    ci95HalfWidth: round(hw),
    ci95Low: round(Math.max(0, mean - hw)),
    ci95High: round(mean + hw),
  };
}

/**
 * Formats a proportion rate `[0..1]` and its 95% Wilson CI as a LaTeX-friendly range.
 */
export function formatPctCi95Tex(rate: number, low: number, high: number): string {
  const pStr = (rate * 100).toFixed(1);
  const loStr = (low * 100).toFixed(1);
  const hiStr = (high * 100).toFixed(1);
  return `${pStr}\\% [${loStr}, ${hiStr}]`;
}
