import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const NPM_LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"] as const;
const BUN_LOCKS = ["bun.lock", "bun.lockb"] as const;
const GITHUB_ACTIONS_ROOT_FILES = [
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml",
  "action.yml",
  "action.yaml",
] as const;
const GITHUB_ACTIONS_DIRECTORY_FILES = ["*.yml", "*.yaml"] as const;

type FindingRule = "missing-manifest" | "lockfile-mismatch";

export type Finding = {
  directory: string;
  ecosystem: string;
  rule: FindingRule;
  detail: string;
};

export type DependabotUpdate = {
  ecosystem: string;
  directory: string | null;
  directories: string[];
};

const MANIFESTS: Record<string, readonly string[]> = {
  apm: ["apm.yml", "apm.lock.yaml"],
  bazel: ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"],
  bundler: ["Gemfile", "Gemfile.lock"],
  cargo: ["Cargo.toml", "Cargo.lock"],
  composer: ["composer.json", "composer.lock"],
  conda: ["environment.yml", "environment.yaml"],
  deno: ["deno.json", "deno.jsonc", "deno.lock"],
  devcontainers: [
    "devcontainer.json",
    ".devcontainer.json",
    ".devcontainer/devcontainer.json",
    ".devcontainer/*/devcontainer.json",
  ],
  docker: ["Dockerfile", "dockerfile", "Dockerfile.*", "*.dockerfile"],
  "docker-compose": ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"],
  "dotnet-sdk": ["global.json"],
  elm: ["elm.json"],
  gitsubmodule: [".gitmodules"],
  gomod: ["go.mod", "go.sum"],
  gradle: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle/libs.versions.toml"],
  helm: ["Chart.yaml", "Chart.yml"],
  julia: ["Project.toml", "Manifest.toml"],
  maven: ["pom.xml"],
  mix: ["mix.exs", "mix.lock"],
  nix: ["flake.nix", "flake.lock"],
  nuget: ["packages.config", "nuget.config", "Directory.Packages.props", "*.csproj", "*.fsproj", "*.vbproj"],
  opentofu: ["terragrunt.hcl", "*.tf", "*.tofu"],
  pip: ["pyproject.toml", "Pipfile", "Pipfile.lock", "poetry.lock", "setup.py", "setup.cfg", "*.txt"],
  "pre-commit": [".pre-commit-config.yaml"],
  pub: ["pubspec.yaml", "pubspec.lock"],
  "rust-toolchain": ["rust-toolchain", "rust-toolchain.toml"],
  sbt: ["build.sbt"],
  swift: ["Package.swift", "Package.resolved"],
  terraform: ["terragrunt.hcl", "*.tf"],
  uv: ["uv.lock", "pyproject.toml"],
  vcpkg: ["vcpkg.json"],
};

export function parseDependabotUpdates(yaml: string): DependabotUpdate[] {
  const config: unknown = Bun.YAML.parse(yaml);
  if (!isRecord(config) || !Array.isArray(config.updates)) return [];
  return config.updates.filter(isRecord).flatMap((item) => {
    const ecosystem = item["package-ecosystem"];
    if (typeof ecosystem !== "string" || ecosystem === "") return [];
    const directory = typeof item.directory === "string" ? item.directory : null;
    return [{ ecosystem, directory, directories: stringList(item.directories) }];
  });
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkDependabot(root: string, yaml: string): Finding[] {
  return parseDependabotUpdates(yaml).flatMap((update) => {
    if (update.directories.length === 0) return checkUpdateDirectory(root, update.ecosystem, update.directory ?? "");
    return update.directories.flatMap((entry) =>
      isGlob(entry)
        ? checkDirectoryGlob(root, update.ecosystem, entry)
        : checkUpdateDirectory(root, update.ecosystem, entry),
    );
  });
}

function isGlob(directory: string): boolean {
  return directory.includes("*") || directory.includes("?") || (directory.includes("[") && directory.includes("]"));
}

function checkDirectoryGlob(root: string, ecosystem: string, pattern: string): Finding[] {
  const matches = expandDirectoryGlob(root, pattern);
  if (matches.length === 0) {
    return [finding(pattern, ecosystem, "missing-manifest", "no directory matches the pattern")];
  }
  const results = matches.map((match) => checkUpdateDirectory(root, ecosystem, match));
  const mismatches = results.flat().filter((item) => item.rule === "lockfile-mismatch");
  if (results.every((result) => result.some((item) => item.rule === "missing-manifest"))) {
    return [
      finding(
        pattern,
        ecosystem,
        "missing-manifest",
        `no directory matching the pattern has a manifest for package-ecosystem ${ecosystem}`,
      ),
      ...mismatches,
    ];
  }
  return mismatches;
}

export function runCheck(root: string, configPath: string): { status: number; output: string } {
  if (!isFile(configPath)) {
    return {
      status: 1,
      output: report([
        finding(".github", "dependabot", "missing-manifest", `${configPath} is absent`),
      ]),
    };
  }
  let findings: Finding[];
  try {
    findings = checkDependabot(root, readFileSync(configPath, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { status: 1, output: `dependabot config check failed\ninvalid YAML in ${configPath}: ${error.message}\n` };
  }
  return { status: findings.length === 0 ? 0 : 1, output: report(findings) };
}

function expandDirectoryGlob(root: string, pattern: string): string[] {
  const segments = pattern
    .trim()
    .split("/")
    .filter((segment) => segment !== "");
  if (segments.includes("..")) return [];
  const matches = segments.reduce((dirs, segment, index) => {
    const next = segments[index + 1];
    if (segment !== "**" || next === undefined) {
      return dirs.flatMap((dir) => matchSegment(root, dir, segment === "**" ? "*" : segment));
    }
    if (next === ".") return dirs;
    return dirs.flatMap((dir) => selfAndDescendants(root, dir));
  }, [""]);
  return [...new Set(matches)].sort().map((match) => `/${match}`);
}

function matchSegment(root: string, dir: string, segment: string): string[] {
  if (segment === ".") return [dir];
  if (!/[*?[{]/.test(segment)) return isRealDirectory(join(root, dir, segment)) ? [join(dir, segment)] : [];
  const glob = new Bun.Glob(segment);
  return [".", ...childDirectories(root, dir)]
    .filter((name) => glob.match(name))
    .map((name) => (name === "." ? dir : join(dir, name)));
}

function isRealDirectory(path: string): boolean {
  return existsSync(path) && lstatSync(path).isDirectory();
}

function selfAndDescendants(root: string, dir: string): string[] {
  return [dir, ...childDirectories(root, dir).flatMap((name) => selfAndDescendants(root, join(dir, name)))];
}

function childDirectories(root: string, dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function checkUpdateDirectory(root: string, ecosystem: string, directory: string): Finding[] {
  if (directory === "") {
    return [finding(directory, ecosystem, "missing-manifest", "directory is not set")];
  }
  const dir = directoryPath(root, directory);
  if (dir === null || !isDir(dir)) {
    return [finding(directory, ecosystem, "missing-manifest", "directory does not exist")];
  }
  if (ecosystem === "npm") return checkNpm(dir, directory);
  if (ecosystem === "bun") return checkBun(dir, directory);
  if (ecosystem === "github-actions") {
    return dir === root ? checkGithubActionsRoot(dir, directory) : checkGithubActionsDirectory(dir, directory);
  }
  const patterns = MANIFESTS[ecosystem];
  if (!patterns) {
    return [finding(directory, ecosystem, "missing-manifest", `no manifest rule for package-ecosystem ${ecosystem}`)];
  }
  if (!hasAnyFile(dir, patterns)) {
    return [finding(directory, ecosystem, "missing-manifest", `no manifest for package-ecosystem ${ecosystem}`)];
  }
  return [];
}

function checkNpm(dir: string, directory: string): Finding[] {
  const npmLocks = present(dir, NPM_LOCKS);
  const bunLocks = present(dir, BUN_LOCKS);
  const findings: Finding[] = [];
  if (!isFile(join(dir, "package.json")) && npmLocks.length === 0) {
    findings.push(
      finding(
        directory,
        "npm",
        "missing-manifest",
        "no package.json, package-lock.json, npm-shrinkwrap.json, yarn.lock, or pnpm-lock.yaml",
      ),
    );
  }
  if (bunLocks.length > 0 && npmLocks.length === 0) {
    findings.push(
      finding(
        directory,
        "npm",
        "lockfile-mismatch",
        `${bunLocks.join(" and ")} is present but package-ecosystem is npm, and no package-lock.json, yarn.lock, or pnpm-lock.yaml is present`,
      ),
    );
  }
  return findings;
}

function checkBun(dir: string, directory: string): Finding[] {
  if (isFile(join(dir, "bun.lock"))) return [];
  const npmLocks = present(dir, NPM_LOCKS);
  if (npmLocks.length > 0) {
    return [
      finding(
        directory,
        "bun",
        "lockfile-mismatch",
        `${npmLocks.join(" and ")} is present but package-ecosystem is bun, and bun.lock is absent`,
      ),
    ];
  }
  return [finding(directory, "bun", "missing-manifest", "no bun.lock")];
}

function checkGithubActionsRoot(dir: string, directory: string): Finding[] {
  if (hasAnyFile(dir, GITHUB_ACTIONS_ROOT_FILES)) return [];
  return [
    finding(
      directory,
      "github-actions",
      "missing-manifest",
      "no workflow file under .github/workflows and no action.yml or action.yaml",
    ),
  ];
}

function checkGithubActionsDirectory(dir: string, directory: string): Finding[] {
  if (hasAnyFile(dir, GITHUB_ACTIONS_DIRECTORY_FILES)) return [];
  return [finding(directory, "github-actions", "missing-manifest", "no .yml or .yaml file in the directory")];
}

function hasAnyFile(dir: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => !new Bun.Glob(pattern).scanSync({ cwd: dir, dot: true }).next().done);
}

function present(dir: string, names: readonly string[]): string[] {
  return names.filter((name) => isFile(join(dir, name)));
}

function directoryPath(root: string, directory: string): string | null {
  const relative = directory.trim().replace(/^\/+/, "");
  if (relative === "") return root;
  const parts = relative.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  return join(root, relative);
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

function finding(directory: string, ecosystem: string, rule: FindingRule, detail: string): Finding {
  return { directory, ecosystem, rule, detail };
}

function report(findings: Finding[]): string {
  if (findings.length === 0) return "dependabot config check passed\n";
  return `dependabot config check failed\n${findings.map(formatFinding).join("\n")}\n`;
}

function formatFinding(item: Finding): string {
  return `${ruleLabel(item.rule)}: directory ${item.directory} package-ecosystem ${item.ecosystem}: ${item.detail}`;
}

function ruleLabel(rule: FindingRule): string {
  switch (rule) {
    case "missing-manifest":
      return "missing manifest";
    case "lockfile-mismatch":
      return "lockfile disagrees with package-ecosystem";
    default: {
      const exhaustive: never = rule;
      return exhaustive;
    }
  }
}

function parseArgs(argv: string[]): { root: string; configPath: string } {
  let root = process.cwd();
  let configPath: string | null = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--root") {
      const value = argv[++index];
      if (!value) throw new Error("--root needs a directory");
      root = value;
      continue;
    }
    if (arg === "--config") {
      const value = argv[++index];
      if (!value) throw new Error("--config needs a file");
      configPath = value;
      continue;
    }
    throw new Error(`unknown argument ${arg}`);
  }
  return { root, configPath: configPath ?? join(root, ".github", "dependabot.yml") };
}

if (import.meta.main) {
  let parsed: { root: string; configPath: string };
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(2);
  }
  const result = runCheck(parsed.root, parsed.configPath);
  process.stdout.write(result.output);
  process.exit(result.status);
}
