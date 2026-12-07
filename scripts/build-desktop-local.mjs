import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isMainModule } from "./is-main-module.mjs";
import { copyWithoutOverwrite, downloadsDirectory } from "./packaging-output.mjs";

const desktopPackageExtension =
  /\.(?:dmg|pkg|zip|7z|tar\.(?:gz|xz|bz2)|appimage|deb|rpm|exe|msi|appx|msix)$/i;

function build(args) {
  const result = spawnSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "run",
      "build:desktop",
      "--",
      "--publish",
      "never",
      "-c.mac.identity=-",
      "-c.mac.hardenedRuntime=false",
      "-c.mac.notarize=false",
      ...args,
    ],
    { env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" }, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

export function buildDesktopLocal(args) {
  if (args.some((arg) => /^(?:-c|--config)\.directories\.output(?:=|$)/.test(arg))) {
    return build(args);
  }

  const output = mkdtempSync(path.join(tmpdir(), "paseo-desktop-package-"));
  try {
    const status = build([...args, `-c.directories.output=${output}`]);
    if (status !== 0) return status;

    for (const entry of readdirSync(output, { withFileTypes: true })) {
      if (entry.isFile() && desktopPackageExtension.test(entry.name)) {
        const destination = copyWithoutOverwrite(
          path.join(output, entry.name),
          downloadsDirectory(),
        );
        console.log(`Desktop package: ${destination}`);
      }
    }
    return status;
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = buildDesktopLocal(process.argv.slice(2));
}
