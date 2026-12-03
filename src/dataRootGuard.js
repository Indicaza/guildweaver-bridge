// Test-isolation guard for the bridge's data roots.
//
// Under the Node test runner (`node --test` sets NODE_TEST_CONTEXT in every
// test process, and testSupport/isolateTestEnvironment.js sets
// GUILDWEAVER_TEST_ISOLATION), a data root resolved from the environment or the
// OS defaults must sit inside the temp directory. A machine-wide
// GUILDWEAVER_DATA_ROOT or the user's real app-data folder is refused, so a
// test can never write into the real bridge's data. Outside the test runner this
// is a no-op and production paths are unchanged.
import os from "node:os";
import path from "node:path";

export function underTestRunner(env = process.env, execArgv = process.execArgv) {
  return Boolean(env.NODE_TEST_CONTEXT) || env.GUILDWEAVER_TEST_ISOLATION === "1" || execArgv.includes("--test");
}

function isInside(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// Whether a path may be used: always in production, only inside the temp
// directory (or the test sandbox) under the test runner.
export function isTestSafePath(target, { env = process.env, execArgv = process.execArgv, tmpdir = os.tmpdir() } = {}) {
  if (!underTestRunner(env, execArgv)) return true;
  return [tmpdir, env.GUILDWEAVER_TEST_SANDBOX].filter(Boolean).some((parent) => isInside(target, parent));
}

export function guardDataRoot(root, options = {}) {
  if (!root || isTestSafePath(root, options)) return root;
  throw new Error(`Refusing data root outside the temp directory while running tests: ${root}. Run tests with npm test (it isolates GUILDWEAVER_DATA_ROOT, APPDATA, LOCALAPPDATA and HOME) or pass a temp directory.`);
}
