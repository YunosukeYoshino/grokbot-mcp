import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const NPM_LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"] as const;
const BUN_LOCKS = ["bun.lock", "bun.lockb"] as const;

type FindingRule = "missing-manifest" | "lockfile-mismatch";

export type Finding = {
  directory: string;
  ecosystem: string;
  rule: FindingRule;
  detail: string;
};

export type DependabotUpdate = {
  ecosystem: string;
  directories: string[];
};

type ManifestRule = {
  files: readonly string[];
  scan?: (name: string) => boolean;
};

const MANIFESTS: Record<string, ManifestRule> = {
  apm: { files: ["apm.yml", "apm.lock.yaml"] },
  bazel: { files: ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"] },
  bundler: { files: ["Gemfile", "Gemfile.lock"] },
  cargo: { files: ["Cargo.toml", "Cargo.lock"] },
  composer: { files: ["composer.json", "composer.lock"] },
  conda: { files: ["environment.yml", "environment.yaml"] },
  deno: { files: ["deno.json", "deno.jsonc", "deno.lock"] },
  devcontainers: { files: ["devcontainer.json", ".devcontainer/devcontainer.json", ".devcontainer.json"] },
  docker: {
    files: ["Dockerfile", "dockerfile"],
    scan: (name) => name.startsWith("Dockerfile.") || name.endsWith(".dockerfile"),
  },
  "docker-compose": { files: ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"] },
  "dotnet-sdk": { files: ["global.json"] },
  elm: { files: ["elm.json"] },
  gitsubmodule: { files: [".gitmodules"] },
  gomod: { files: ["go.mod", "go.sum"] },
  gradle: { files: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle/libs.versions.toml"] },
  helm: { files: ["Chart.yaml", "Chart.yml"] },
  julia: { files: ["Project.toml", "Manifest.toml"] },
  maven: { files: ["pom.xml"] },
  mix: { files: ["mix.exs", "mix.lock"] },
  nix: { files: ["flake.nix", "flake.lock"] },
  nuget: {
    files: ["packages.config", "nuget.config", "Directory.Packages.props"],
    scan: (name) => name.endsWith(".csproj") || name.endsWith(".fsproj") || name.endsWith(".vbproj"),
  },
  opentofu: {
    files: ["terragrunt.hcl"],
    scan: (name) => name.endsWith(".tf") || name.endsWith(".tofu"),
  },
  pip: {
    files: ["pyproject.toml", "Pipfile", "Pipfile.lock", "poetry.lock", "setup.py", "setup.cfg"],
    scan: (name) => name.endsWith(".txt"),
  },
  "pre-commit": { files: [".pre-commit-config.yaml"] },
  pub: { files: ["pubspec.yaml", "pubspec.lock"] },
  "rust-toolchain": { files: ["rust-toolchain", "rust-toolchain.toml"] },
  sbt: { files: ["build.sbt"] },
  swift: { files: ["Package.swift", "Package.resolved"] },
  terraform: {
    files: ["terragrunt.hcl"],
    scan: (name) => name.endsWith(".tf"),
  },
  uv: { files: ["uv.lock", "pyproject.toml"] },
  vcpkg: { files: ["vcpkg.json"] },
};

export function parseDependabotUpdates(yaml: string): DependabotUpdate[] {
  const config: unknown = Bun.YAML.parse(yaml);
  if (!isRecord(config) || !Array.isArray(config.updates)) return [];
  return config.updates.filter(isRecord).flatMap((item) => {
    const ecosystem = item["package-ecosystem"];
    if (typeof ecosystem !== "string" || ecosystem === "") return [];
    return [{ ecosystem, directories: [...stringList(item.directory), ...stringList(item.directories)] }];
  });
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkDependabot(root: string, yaml: string): Finding[] {
  const findings: Finding[] = [];
  for (const update of parseDependabotUpdates(yaml)) {
    const directories = update.directories.length > 0 ? update.directories : [""];
    for (const directory of directories) {
      if (!directory.includes("*")) {
        findings.push(...checkUpdateDirectory(root, update.ecosystem, directory));
        continue;
      }
      const matches = expandDirectoryGlob(root, directory);
      if (matches.length === 0) {
        findings.push(finding(directory, update.ecosystem, "missing-manifest", "no directory matches the pattern"));
      }
      for (const match of matches) {
        findings.push(...checkUpdateDirectory(root, update.ecosystem, match));
      }
    }
  }
  return findings;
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
  const relative = pattern.trim().replace(/^\/+/, "");
  if (relative.split("/").some((part) => part === "..")) return [];
  return [...new Bun.Glob(relative).scanSync({ cwd: root, onlyFiles: false })]
    .filter((match) => isDir(join(root, match)))
    .sort()
    .map((match) => `/${match}`);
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
  if (ecosystem === "github-actions") return checkGithubActions(dir, directory);
  const rule = MANIFESTS[ecosystem];
  if (!rule) {
    return [finding(directory, ecosystem, "missing-manifest", `no manifest rule for package-ecosystem ${ecosystem}`)];
  }
  if (!ruleMatches(dir, rule)) {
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

function checkGithubActions(dir: string, directory: string): Finding[] {
  const names = listNames(join(dir, ".github", "workflows"));
  const workflows = names.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
  if (workflows.length === 0) {
    return [finding(directory, "github-actions", "missing-manifest", "no workflow file under .github/workflows")];
  }
  return [];
}

function ruleMatches(dir: string, rule: ManifestRule): boolean {
  if (rule.files.some((file) => isFile(join(dir, file)))) return true;
  if (!rule.scan) return false;
  return listNames(dir).some(rule.scan);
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

function listNames(path: string): string[] {
  if (!isDir(path)) return [];
  return readdirSync(path);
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
