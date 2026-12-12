// Test-only stand-in for `wowsimcli sim --infile REQ --outfile RES`. No real
// engine is ever downloaded or run by the tests. Behaviour comes from
// FAKE_WOWSIM_MODE:
//   ok (default)  write test/fixtures/sim/raid-sim-result.fury.json
//   item-error    write a RaidSimResult whose error is the engine's unknown-item panic
//   exit          print to stderr and exit 1, like a protojson load failure
//   garbage       write a result that is not JSON
//   hang          never finish (timeout / cancel tests)
// FAKE_WOWSIM_CAPTURE, when set, receives a copy of the request file.
import fs from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
if (args[0] !== "sim" || !flag("--infile") || !flag("--outfile")) {
  console.error("usage: wowsimcli sim --infile FILE --outfile FILE");
  process.exit(2);
}
const request = JSON.parse(fs.readFileSync(flag("--infile"), "utf8"));
if (!request.simOptions) {
  console.error("a RaidSimRequest needs simOptions");
  process.exit(1);
}
if (process.env.FAKE_WOWSIM_CAPTURE) fs.writeFileSync(process.env.FAKE_WOWSIM_CAPTURE, JSON.stringify(request));
const mode = process.env.FAKE_WOWSIM_MODE || "ok";
const outfile = flag("--outfile");
if (mode === "hang") {
  setInterval(() => {}, 1000);
} else if (mode === "exit") {
  console.error("2026/12/11 10:00:00 failed to load input file \"request.json\":\nproto: syntax error");
  process.exit(1);
} else if (mode === "garbage") {
  fs.writeFileSync(outfile, "{not json");
} else if (mode === "item-error") {
  fs.writeFileSync(outfile, JSON.stringify({
    raidMetrics: null, encounterMetrics: null, logs: "", firstIterationDuration: 0, avgIterationDuration: 0,
    error: { type: "ErrorOutcomeError", message: "No item with id: 99999\nStack Trace:\ngoroutine 1 [running]:\n/home/runner/work/forever/sim/core/database.go:567" },
    iterationsDone: 0, errorPct: 0,
  }));
} else {
  fs.copyFileSync(new URL("../test/fixtures/sim/raid-sim-result.fury.json", import.meta.url), outfile);
}
