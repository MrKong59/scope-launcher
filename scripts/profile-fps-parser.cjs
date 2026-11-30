"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const inspector = require("node:inspector");
const { performance } = require("node:perf_hooks");
const { parseFpsCsv } = require("../electron/services/fps-recorder.cjs");

const rowCount = Number(process.env.PROFILE_ROWS || 100_000);
const warmupIterations = Number(process.env.PROFILE_WARMUP || 2);
const measuredIterations = Number(process.env.PROFILE_ITERATIONS || 5);
const profileIterations = Number(process.env.PROFILE_SAMPLES || 3);
const label = process.argv[2] || "run";

if (!/^[a-z0-9_-]+$/i.test(label)) {
  throw new Error("Profile label may contain only letters, numbers, underscores, and hyphens");
}
if (![rowCount, warmupIterations, measuredIterations, profileIterations].every(Number.isInteger) ||
    rowCount < 1 || warmupIterations < 0 || measuredIterations < 1 || profileIterations < 1) {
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

function post(session, method) {
  return new Promise((resolve, reject) => {
    session.post(method, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

async function main() {
  const csv = makeCsvFixture(rowCount);
  let parsed;

  for (let index = 0; index < warmupIterations; index += 1) {
    parsed = parseFpsCsv(csv, { provider: "profile-fixture" });
  }

  const startedAt = performance.now();
  for (let index = 0; index < measuredIterations; index += 1) {
    parsed = parseFpsCsv(csv, { provider: "profile-fixture" });
  }
  const elapsedMs = performance.now() - startedAt;

  const session = new inspector.Session();
  session.connect();
  try {
    await post(session, "Profiler.enable");
    await post(session, "Profiler.start");
    for (let index = 0; index < profileIterations; index += 1) {
      parsed = parseFpsCsv(csv, { provider: "profile-fixture" });
    }
    const { profile } = await post(session, "Profiler.stop");

    const profileDirectory = path.join(os.tmpdir(), "scope-launcher-profiles");
    const profilePath = path.join(profileDirectory, `fps-parser-${label}.cpuprofile`);
    fs.mkdirSync(profileDirectory, { recursive: true });
    fs.writeFileSync(profilePath, JSON.stringify(profile));

    const hottestFunctions = profile.nodes
      .filter((node) => node.callFrame.url.includes("fps-recorder.cjs"))
      .map((node) => ({
        function: node.callFrame.functionName || "(anonymous)",
        samples: node.hitCount || 0,
        line: node.callFrame.lineNumber + 1,
      }))
      .filter((node) => node.samples > 0)
      .sort((left, right) => right.samples - left.samples)
      .slice(0, 10);

    console.log(JSON.stringify({
      label,
      fixtureRows: rowCount,
      fixtureBytes: Buffer.byteLength(csv),
      warmupIterations,
      measuredIterations,
      profiledIterations: profileIterations,
      sampleCount: parsed?.sampleCount || 0,
      totalElapsedMs: Number(elapsedMs.toFixed(2)),
      averageElapsedMs: Number((elapsedMs / measuredIterations).toFixed(2)),
      profilePath,
      hottestFunctions,
    }, null, 2));
  } finally {
    session.disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
