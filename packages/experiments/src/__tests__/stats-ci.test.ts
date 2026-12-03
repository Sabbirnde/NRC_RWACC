import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatPctCi95Tex, meanCi95, wilsonCi95 } from "../stats-ci.js";

describe("Statistical 95% Confidence Intervals", () => {
  it("computes non-degenerate Wilson 95% CI at boundaries p=1 and p=0", () => {
    const c1000 = wilsonCi95(1000, 1000);
    assert.equal(c1000.rate, 1);
    assert.ok(c1000.ci95Low > 0.995 && c1000.ci95Low < 1);
    assert.equal(c1000.ci95High, 1);

    const cZero = wilsonCi95(0, 60);
    assert.equal(cZero.rate, 0);
    assert.equal(cZero.ci95Low, 0);
    assert.ok(cZero.ci95High > 0.05 && cZero.ci95High < 0.07);

    const cMid = wilsonCi95(30, 60);
    assert.equal(cMid.rate, 0.5);
    assert.ok(cMid.ci95Low > 0.36 && cMid.ci95Low < 0.39);
    assert.ok(cMid.ci95High > 0.61 && cMid.ci95High < 0.64);

    assert.equal(formatPctCi95Tex(1, 0.9962, 1), "100.0\\% [99.6, 100.0]");
  });

  it("computes unbiased mean and 95% confidence half-width for samples", () => {
    const samples = [10, 12, 14, 16, 18];
    const ci = meanCi95(samples, 3);
    assert.equal(ci.mean, 14);
    assert.ok(Math.abs(ci.stdDev - Math.sqrt(10)) < 0.01);
    assert.ok(ci.ci95HalfWidth > 2.5 && ci.ci95HalfWidth < 3.0);
    assert.ok(ci.ci95Low < ci.mean && ci.ci95High > ci.mean);
  });
});
