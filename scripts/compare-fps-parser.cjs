"use strict";

const { performance } = require("node:perf_hooks");
const { parseFpsCsv: baselineParser } = require("../electron/services/fps-recorder-original.cjs");
const { parseFpsCsv: currentParser } = require("../electron/services/fps-recorder.cjs");

const rowCount = Number(process.env.PROFILE_ROWS || 100_000);
const warmupPairs = Number(process.env.PROFILE_WARMUP || 3);
const measuredPairs = Number(process.env.PROFILE_PAIRS || 7);

if (![rowCount, warmupPairs, measuredPairs].every(Number.isInteger) ||
    rowCount < 1 || warmupPairs < 0 || measuredPairs < 1) {
  throw new Error("Profiling row and iteration counts must be valid positive integers");
}

function makeCsvFixture(rows) {
  const lines = new Array(rows + 1);
  lines[0] = "TimeInSeconds,MsBetweenPresents,FPS,cpu_load,gpu_load";
  for (let index = 0; index < rows; index += 1) {
    const frameTimeMs = index % 997 === 0 ? 70 : 14 + (index % 23) / 10;
    const fps = 1_000 / frameTimeMs;
    lines[index + 1] = `${(index / 60).toFixed(3)},${frameTimeMs.toFixed(3)},${fps.toFixed(3)},${index % 100},${(index * 7) % 100}`;
  }
  return lines.join("\n");
}

function measure(parser, csv) {
  const startedAt = performance.now();
  const result = parser(csv, { provider: "profile-fixture" });
  return { elapsedMs: performance.now() - startedAt, sampleCount: result?.sampleCount || 0 };
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(values) {
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    medianMs: Number(median(values).toFixed(2)),
    meanMs: Number((total / values.length).toFixed(2)),
    minMs: Number(Math.min(...values).toFixed(2)),
    maxMs: Number(Math.max(...values).toFixed(2)),
  };
}

function main() {
  const csv = makeCsvFixture(rowCount);
  const parsers = { baseline: baselineParser, current: currentParser };
  const samples = { baseline: [], current: [] };

  for (let pair = 0; pair < warmupPairs; pair += 1) {
    const first = pair % 2 === 0 ? "baseline" : "current";
    const second = first === "baseline" ? "current" : "baseline";
    measure(parsers[first], csv);
    measure(parsers[second], csv);
  }

  let sampleCount = 0;
  for (let pair = 0; pair < measuredPairs; pair += 1) {
    const first = pair % 2 === 0 ? "baseline" : "current";
    const second = first === "baseline" ? "current" : "baseline";
    for (const variant of [first, second]) {
      const result = measure(parsers[variant], csv);
      samples[variant].push(result.elapsedMs);
      sampleCount = result.sampleCount;
    }
  }

  const baseline = summarize(samples.baseline);
  const current = summarize(samples.current);
  const improvementPercent = ((baseline.medianMs - current.medianMs) / baseline.medianMs) * 100;
  console.log(JSON.stringify({
    baselineSource: "electron/services/fps-recorder-original.cjs",
    fixtureRows: rowCount,
    fixtureBytes: Buffer.byteLength(csv),
    warmupPairs,
    measuredPairs,
    sampleCount,
    baseline,
    current,
    medianImprovementPercent: Number(improvementPercent.toFixed(2)),
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
