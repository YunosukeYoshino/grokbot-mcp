import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { checkDependabot, parseDependabotUpdates, runCheck } from "./check-dependabot";

const repoRoot = join(import.meta.dir, "..");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("parseDependabotUpdates", () => {
  test("reads ecosystem and directory, and ignores nested label lists", () => {
    const updates = parseDependabotUpdates(`
version: 2
updates:
  - package-ecosystem: "npm"
    directory: "/"
    labels:
      - dependencies
  - package-ecosystem: github-actions
    directory: /
    labels:
      - dependencies
`);
    expect(updates).toEqual([
      { ecosystem: "npm", directory: "/", directories: [] },
      { ecosystem: "github-actions", directory: "/", directories: [] },
    ]);
  });

  test("reads a directories list", () => {
    const updates = parseDependabotUpdates(`
version: 2
updates:
  - package-ecosystem: npm
    directories:
      - /apps/a
      - "/apps/b"
`);
    expect(updates).toEqual([{ ecosystem: "npm", directory: null, directories: ["/apps/a", "/apps/b"] }]);
  });

  test("reads update items indented four spaces under updates", () => {
    const updates = parseDependabotUpdates(`
version: 2
updates:
    - package-ecosystem: npm
      directory: /
      labels:
          - dependencies
    - package-ecosystem: cargo
      directory: /rust
`);
    expect(updates).toEqual([
      { ecosystem: "npm", directory: "/", directories: [] },
      { ecosystem: "cargo", directory: "/rust", directories: [] },
    ]);
  });

  test("reads directory when it is the first key of an item", () => {
    const updates = parseDependabotUpdates(`
version: 2
updates:
  - directory: /web
    package-ecosystem: npm
`);
    expect(updates).toEqual([{ ecosystem: "npm", directory: "/web", directories: [] }]);
  });

  test("drops trailing comments from directory but keeps a quoted hash", () => {
    const updates = parseDependabotUpdates(`
version: 2
updates:
  - package-ecosystem: npm
    directory: / # root
  - package-ecosystem: npm
    directory: "/a#b"
`);
    expect(updates).toEqual([
      { ecosystem: "npm", directory: "/", directories: [] },
      { ecosystem: "npm", directory: "/a#b", directories: [] },
    ]);
  });

  test("reads an inline directories array", () => {
    const updates = parseDependabotUpdates(`
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/a", /apps/b]
`);
    expect(updates).toEqual([{ ecosystem: "npm", directory: null, directories: ["/apps/a", "/apps/b"] }]);
  });
});

describe("checkDependabot", () => {
  test("fails when npm is set and bun.lock is the only lockfile", () => {
    const root = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      ".github/dependabot.yml": config("npm"),
      ".github/workflows/ci.yml": "name: CI\n",
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/",
        ecosystem: "npm",
        rule: "lockfile-mismatch",
        detail:
          "bun.lock is present but package-ecosystem is npm, and no package-lock.json, yarn.lock, or pnpm-lock.yaml is present",
      },
    ]);
  });

  test("fails when the directory has no manifest for the ecosystem", () => {
    const root = tree({
      "js/readme.txt": "no package manifest\n",
      "actions/readme.txt": "no workflows\n",
      "rust/readme.txt": "no Cargo.toml\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directory: /js
  - package-ecosystem: github-actions
    directory: /actions
  - package-ecosystem: cargo
    directory: /rust
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/js",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "no package.json, package-lock.json, npm-shrinkwrap.json, yarn.lock, or pnpm-lock.yaml",
      },
      {
        directory: "/actions",
        ecosystem: "github-actions",
        rule: "missing-manifest",
        detail: "no .yml or .yaml file in the directory",
      },
      {
        directory: "/rust",
        ecosystem: "cargo",
        rule: "missing-manifest",
        detail: "no manifest for package-ecosystem cargo",
      },
    ]);
  });

  test("passes npm when an npm, yarn, or pnpm lockfile is present", () => {
    for (const lock of ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"]) {
      const root = tree({
        "package.json": "{}\n",
        [lock]: "{}\n",
        ".github/dependabot.yml": config("npm"),
      });
      expect(checkDependabot(root, read(root))).toEqual([]);
    }
  });

  test("passes npm when package-lock.json is present beside bun.lock", () => {
    const root = tree({
      "package.json": "{}\n",
      "package-lock.json": "{}\n",
      "bun.lock": "{}\n",
      ".github/dependabot.yml": config("npm"),
    });
    expect(checkDependabot(root, read(root))).toEqual([]);
  });

  test("passes bun when bun.lock is present, including a github-actions entry", () => {
    const root = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      ".github/workflows/ci.yml": "name: CI\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: bun
    directory: /
  - package-ecosystem: github-actions
    directory: /
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([]);
  });

  test("fails the four-space indented npm item when bun.lock is the only lockfile", () => {
    const root = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      ".github/dependabot.yml": "version: 2\nupdates:\n    - package-ecosystem: npm\n      directory: /\n",
    });
    expect(runCheck(root, join(root, ".github", "dependabot.yml")).status).toBe(1);
  });

  test("expands a directories glob and checks each matched directory", () => {
    const root = tree({
      "apps/a/package.json": "{}\n",
      "apps/a/package-lock.json": "{}\n",
      "apps/b/package.json": "{}\n",
      "apps/b/bun.lock": "{}\n",
      "apps/readme.txt": "not a directory\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories:
      - "/apps/*"
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/apps/b",
        ecosystem: "npm",
        rule: "lockfile-mismatch",
        detail:
          "bun.lock is present but package-ecosystem is npm, and no package-lock.json, yarn.lock, or pnpm-lock.yaml is present",
      },
    ]);
  });

  test("fails a directories glob that matches no directory", () => {
    const root = tree({
      "readme.txt": "no apps directory\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/*"]
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/apps/*",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "no directory matches the pattern",
      },
    ]);
  });

  test("passes devcontainers when only a named configuration exists", () => {
    const root = tree({
      ".devcontainer/api/devcontainer.json": "{}\n",
      ".github/dependabot.yml": config("devcontainers"),
    });
    expect(checkDependabot(root, read(root))).toEqual([]);
  });

  test("passes github-actions when the directory has action.yml or action.yaml and no workflows", () => {
    for (const action of ["action.yml", "action.yaml"]) {
      const root = tree({
        [action]: "name: demo\n",
        ".github/dependabot.yml": config("github-actions"),
      });
      expect(checkDependabot(root, read(root))).toEqual([]);
    }
  });

  test("skips glob matches without a manifest when another match has one", () => {
    const root = tree({
      "apps/a/package.json": "{}\n",
      "apps/a/package-lock.json": "{}\n",
      "apps/docs/readme.txt": "no package manifest\n",
      "packages/x/y/package.json": "{}\n",
      "packages/x/y/package-lock.json": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories:
      - "/apps/*"
      - "/packages/**/*"
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([]);
  });

  test("fails a directories glob when no matched directory has a manifest", () => {
    const root = tree({
      "apps/docs/readme.txt": "no package manifest\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/*"]
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/apps/*",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "no directory matching the pattern has a manifest for package-ecosystem npm",
      },
    ]);
  });

  test("does not expand a glob in directory, which Dependabot reads literally", () => {
    const root = tree({
      "apps/a/package.json": "{}\n",
      "apps/a/package-lock.json": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directory: "/apps/*"
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/apps/*",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "directory does not exist",
      },
    ]);
  });

  test("passes docker, terraform, and nuget when only a wildcard manifest name matches", () => {
    for (const [ecosystem, file] of [
      ["docker", "Dockerfile.prod"],
      ["terraform", "main.tf"],
      ["nuget", "app.csproj"],
    ]) {
      const root = tree({ [file]: "x\n", ".github/dependabot.yml": config(ecosystem) });
      expect(checkDependabot(root, read(root))).toEqual([]);
    }
  });

  test("expands ? and character classes in directories like dependabot-core", () => {
    const root = tree({
      "apps/a/package.json": "{}\n",
      "apps/a/package-lock.json": "{}\n",
      "apps/b/package.json": "{}\n",
      "apps/b/bun.lock": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/?", "/apps/[b]"]
`,
    });
    const mismatch = {
      directory: "/apps/b",
      ecosystem: "npm",
      rule: "lockfile-mismatch",
      detail:
        "bun.lock is present but package-ecosystem is npm, and no package-lock.json, yarn.lock, or pnpm-lock.yaml is present",
    };
    expect(checkDependabot(root, read(root))).toEqual([mismatch, mismatch]);
  });

  test("expands directories globs into hidden directories", () => {
    const root = tree({
      "apps/a/package.json": "{}\n",
      "apps/a/package-lock.json": "{}\n",
      "apps/.hidden/package.json": "{}\n",
      "apps/.hidden/bun.lock": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/*"]
`,
    });
    expect(checkDependabot(root, read(root)).map((item) => item.directory)).toEqual(["/apps/.hidden"]);
  });

  test("reads YAML files in a non-root github-actions directory, not its .github/workflows", () => {
    const root = tree({
      ".github/actions/setup/action.yml": "name: setup\n",
      "nested/.github/workflows/ci.yml": "name: CI\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: github-actions
    directories: ["/.github/actions/setup", "/nested"]
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/nested",
        ecosystem: "github-actions",
        rule: "missing-manifest",
        detail: "no .yml or .yaml file in the directory",
      },
    ]);
  });

  test("treats a trailing ** like * as Ruby Dir.glob does", () => {
    const root = tree({
      "packages/x/y/package.json": "{}\n",
      "packages/x/y/package-lock.json": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/packages/**"]
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/packages/**",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "no directory matching the pattern has a manifest for package-ecosystem npm",
      },
    ]);
  });

  test("includes the parent directory when * matches . as with FNM_DOTMATCH", () => {
    const root = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      "web/package.json": "{}\n",
      "web/package-lock.json": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/*"]
`,
    });
    expect(checkDependabot(root, read(root)).map((item) => [item.directory, item.rule])).toEqual([
      ["/", "lockfile-mismatch"],
    ]);
  });

  test("normalizes a ./ segment so the root match is still checked", () => {
    const root = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      "web/package.json": "{}\n",
      "web/package-lock.json": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/./*"]
`,
    });
    expect(checkDependabot(root, read(root)).map((item) => [item.directory, item.rule])).toEqual([
      ["/", "lockfile-mismatch"],
    ]);
  });

  test("matches only the parent for **/. as Ruby Dir.glob does", () => {
    const root = tree({
      "apps/a/package.json": "{}\n",
      "apps/a/package-lock.json": "{}\n",
      "apps/a/deep/package.json": "{}\n",
      "apps/a/deep/bun.lock": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/**/."]
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/apps/**/.",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "no directory matching the pattern has a manifest for package-ecosystem npm",
      },
    ]);
  });

  test("expands brace alternatives inside a directories glob", () => {
    const root = tree({
      "apps/a/web/package.json": "{}\n",
      "apps/a/web/package-lock.json": "{}\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/apps/{a,b}/*"]
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([]);
  });

  test("does not follow a symlinked directory in a directories glob", () => {
    const outside = tree({ "pkg/package.json": "{}\n", "pkg/package-lock.json": "{}\n" });
    const root = tree({
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/link/*"]
`,
    });
    symlinkSync(outside, join(root, "link"));
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/link/*",
        ecosystem: "npm",
        rule: "missing-manifest",
        detail: "no directory matches the pattern",
      },
    ]);
  });

  test("passes cargo when Cargo.toml is in the directory", () => {
    const root = tree({
      "rust/Cargo.toml": "[package]\nname = \"demo\"\n",
      ".github/dependabot.yml": `
version: 2
updates:
  - package-ecosystem: cargo
    directory: /rust
`,
    });
    expect(checkDependabot(root, read(root))).toEqual([]);
  });

  test("fails when bun is set but the lockfile is package-lock.json", () => {
    const root = tree({
      "package.json": "{}\n",
      "package-lock.json": "{}\n",
      ".github/dependabot.yml": config("bun"),
    });
    expect(checkDependabot(root, read(root))).toEqual([
      {
        directory: "/",
        ecosystem: "bun",
        rule: "lockfile-mismatch",
        detail: "package-lock.json is present but package-ecosystem is bun, and bun.lock is absent",
      },
    ]);
  });

  test("passes a bun copy of this repo config against the working tree", () => {
    const live = readFileSync(join(repoRoot, ".github", "dependabot.yml"), "utf8");
    const fixed = live.replace("package-ecosystem: npm", "package-ecosystem: bun");
    expect(checkDependabot(repoRoot, fixed)).toEqual([]);
  });

  test("cli exits 1 with a message when the config is not valid YAML", () => {
    const root = tree({ ".github/dependabot.yml": "updates: [\n" });
    const result = runCheck(root, join(root, ".github", "dependabot.yml"));
    expect(result.status).toBe(1);
    expect(result.output).toStartWith("dependabot config check failed\ninvalid YAML in ");
  });

  test("cli exits 1 for the npm plus bun.lock tree and 0 for the corrected tree", () => {
    const broken = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      ".github/workflows/ci.yml": "name: CI\n",
      ".github/dependabot.yml": config("npm"),
    });
    const failed = runCheck(broken, join(broken, ".github", "dependabot.yml"));
    expect(failed.status).toBe(1);
    expect(failed.output).toContain("dependabot config check failed");
    expect(failed.output).toContain("lockfile disagrees with package-ecosystem");

    const fixedRoot = tree({
      "package.json": "{}\n",
      "bun.lock": "{}\n",
      ".github/workflows/ci.yml": "name: CI\n",
      ".github/dependabot.yml": config("bun"),
    });
    const passed = runCheck(fixedRoot, join(fixedRoot, ".github", "dependabot.yml"));
    expect(passed.status).toBe(0);
    expect(passed.output).toBe("dependabot config check passed\n");
  });
});

function config(ecosystem: string): string {
  return `version: 2\nupdates:\n  - package-ecosystem: ${ecosystem}\n    directory: /\n    labels:\n      - dependencies\n`;
}

function read(root: string): string {
  return readFileSync(join(root, ".github", "dependabot.yml"), "utf8");
}

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "dependabot-check-"));
  roots.push(root);
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}
