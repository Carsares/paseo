import { spawnSync, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMainModule } from "./is-main-module.mjs";
import { copyWithoutOverwrite, downloadsDirectory } from "./packaging-output.mjs";

const architecturesByTarget = {
  universal: "armeabi-v7a,arm64-v8a,x86,x86_64",
  arm64: "arm64-v8a",
};

export function parseApkArgs(args) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { "output-dir": { type: "string" } },
  });
  const [target = "universal"] = positionals;
  if (positionals.length > 1 || !Object.hasOwn(architecturesByTarget, target)) {
    throw new Error("Pass one APK target: universal or arm64.");
  }
  if (values["output-dir"] === "") throw new Error("--output-dir requires a directory.");
  return { target, outputDir: values["output-dir"] };
}

function main(argv) {
  const { target, outputDir } = parseApkArgs(argv);
  const root = fileURLToPath(new URL("..", import.meta.url));
  const app = path.join(root, "packages/app");
  const env = {
    ...process.env,
    APP_VARIANT: "production",
    PASEO_WATCHDOG_BUILD: "1",
    PASEO_DIAGNOSTIC_BUILD_TIME: new Date().toISOString(),
    PASEO_DIAGNOSTIC_REVISION:
      execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      }).trim() +
      (execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim()
        ? "-dirty"
        : ""),
  };
  function run(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, env, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  run("npm", ["run", "build:app-deps"], root);
  run("npx", ["expo", "prebuild", "--platform", "android", "--no-install"], app);
  // Gradle does not track Metro's environment flags. Always regenerate the JS artifact
  // so a previous ordinary release cannot silently bypass the profiling renderer.
  rmSync(path.join(app, "android/app/build/generated/assets"), { recursive: true, force: true });
  run(
    "./gradlew",
    [
      "assembleRelease",
      "--no-daemon",
      "--max-workers=2",
      "-Dorg.gradle.parallel=false",
      `-PreactNativeArchitectures=${architecturesByTarget[target]}`,
    ],
    path.join(app, "android"),
  );
  const downloads = downloadsDirectory();
  const directory = outputDir === undefined ? downloads : path.resolve(outputDir);
  const source = path.join(app, "android/app/build/outputs/apk/release/app-release.apk");
  const filename = `paseo-dogfood-${target}.apk`;
  let destination;
  if (directory === downloads) {
    destination = copyWithoutOverwrite(source, directory, filename);
  } else {
    destination = path.join(directory, filename);
    mkdirSync(directory, { recursive: true });
    copyFileSync(source, destination);
  }
  console.log(`\nDiagnostic release APK: ${destination}\nLogs: Downloads/Paseo diagnostics\n`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2));
}
