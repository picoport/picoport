import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const source = (path) =>
  readFileSync(new URL("../" + path, import.meta.url), "utf8");
const script = source("site/install.sh");
const install =
  "install --locked --git https://github.com/picoport/picoport.git --bin picoport";

// Keep the real toolchain, shell profiles and network out of these tests.
function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), "picoport test "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    PATH: join(home, "tools"),
    CARGO_HOME: join(home, "cargo home"),
    CARGO_INSTALL_ROOT: join(home, "custom root"),
  };
  function stub(name, body, directory = env.PATH) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, name), "#!/bin/bash\n" + body + "\n", {
      mode: 0o755,
    });
  }
  function run(input = script) {
    return spawnSync("/bin/bash", [], {
      cwd: home,
      env,
      input,
      encoding: "utf8",
    });
  }
  return { env, run, stub };
}

test("the public snippet and direct Cargo command match the installer", () => {
  const snippet = "curl -fsSL https://picoport.github.io/install.sh | bash";
  assert.ok(
    source("site/index.html").includes(
      '<pre id="install">' + snippet + "</pre>",
    ),
  );
  assert.ok(source("README.md").includes(snippet));
  assert.ok(source("README.md").includes("cargo " + install));
});

test("both onboarding buttons share a prompt that resolves to the shipped skill", () => {
  const html = source("site/index.html");
  const prompt = html.match(/<p id="agent-prompt">([^<]+)<\/p>/)?.[1];
  assert.ok(prompt && source("README.md").includes(prompt));
  assert.equal(html.match(/data-copy="agent-prompt"/g)?.length, 2);

  const raw = "https://raw.githubusercontent.com/picoport/picoport/main/";
  const guide = prompt.match(/https:\/\/\S+?\.md\b/)?.[0];
  assert.equal(guide, raw + "agent-setup/prompt.md");
  const instructions = source(guide.slice(raw.length));
  const command = html.match(/<pre id="skill">([^<]+)<\/pre>/)?.[1];
  assert.ok(command && instructions.includes(command));
  assert.ok(source("README.md").includes(command));
  const skill = "skills/picoport/SKILL.md";
  assert.ok(instructions.includes(raw + skill));
  assert.match(source(skill), /^---\nname: picoport\n/);
});

test("the installer uses Cargo from PATH and respects custom installation roots", (t) => {
  const { env, run, stub } = sandbox(t);
  stub("cargo", 'echo "$*"');
  stub("picoport", "exit 1", join(env.CARGO_INSTALL_ROOT, "bin"));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], install);
  assert.match(result.stdout, /export PATH=.*custom\\ root\/bin/);
});

test("an unusable system Cargo falls back to rustup with stable Rust", (t) => {
  const { env, run, stub } = sandbox(t);
  stub("cargo", "exit 1");
  stub("rustup", 'echo "$*"', join(env.CARGO_HOME, "bin"));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], "run stable cargo " + install);
});

test("missing Rust produces installation guidance", (t) => {
  const result = sandbox(t).run();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("https://rustup.rs/"));
});

test("an installation failure propagates without retrying or claiming success", (t) => {
  const { run, stub } = sandbox(t);
  stub("cargo", "if [[ $1 == --version ]]; then exit 0; fi\nexit 42");
  stub("rustup", "exit 0");
  const result = run();
  assert.equal(result.status, 42);
  assert.equal(result.stdout, "");
});

test("a truncated function never invokes the installer", (t) => {
  const { run, stub } = sandbox(t);
  stub("cargo", 'echo "$*"');
  const result = run(script.slice(0, script.indexOf("local bin=")));
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
});
