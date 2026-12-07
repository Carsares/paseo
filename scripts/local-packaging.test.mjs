import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseApkArgs } from "./build-apk.mjs";
import { buildDesktopLocal } from "./build-desktop-local.mjs";
import { copyWithoutOverwrite } from "./packaging-output.mjs";

vi.mock("node:child_process", { spy: true });
vi.mock("node:os", { spy: true });

let directory;
let downloads;

beforeEach(() => {
  vi.mocked(spawnSync).mockReset();
  directory = mkdtempSync(path.join(tmpdir(), "paseo-local-packaging-test-"));
  downloads = path.join(directory, "Downloads");
  vi.mocked(homedir).mockReturnValue(directory);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe("local desktop packaging", () => {
  it("publishes final packages only and removes the temporary build output", () => {
    let output;
    vi.mocked(spawnSync).mockImplementation((_command, args) => {
      output = args.at(-1).slice("-c.directories.output=".length);
      for (const file of [
        "Paseo.dmg",
        "Paseo.zip",
        "Paseo.AppImage",
        "Paseo.exe",
        "Paseo.deb",
        "Paseo.rpm",
        "Paseo.tar.gz",
        "Paseo.dmg.blockmap",
        "builder-effective-config.yaml",
        "builder-debug.yml",
        "latest-mac.yml",
      ]) {
        writeFileSync(path.join(output, file), file);
      }
      mkdirSync(path.join(output, "mac-arm64"));
      writeFileSync(path.join(output, "mac-arm64", "nested.zip"), "intermediate file");
      mkdirSync(path.join(output, "unpacked.zip"));
      return { status: 0 };
    });

    expect(buildDesktopLocal(["--arm64"])).toBe(0);
    expect(readdirSync(downloads).sort()).toEqual([
      "Paseo.AppImage",
      "Paseo.deb",
      "Paseo.dmg",
      "Paseo.exe",
      "Paseo.rpm",
      "Paseo.tar.gz",
      "Paseo.zip",
    ]);
    expect(readFileSync(path.join(downloads, "Paseo.dmg"), "utf8")).toBe("Paseo.dmg");
    expect(existsSync(output)).toBe(false);
  });

  it.each([
    { override: ["-c.directories.output=/some/build output"] },
    { override: ["--config.directories.output", "/some/build output"] },
  ])("forwards the explicit output override $override", ({ override }) => {
    vi.mocked(spawnSync).mockReturnValue({ status: 0 });
    const args = ["--dir", ...override];

    expect(buildDesktopLocal(args)).toBe(0);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    const [command, forwarded, options] = vi.mocked(spawnSync).mock.calls[0];
    expect(command).toBe(process.execPath);
    expect(forwarded).toEqual([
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
    ]);
    expect(options.env.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(options.stdio).toBe("inherit");
    expect(existsSync(downloads)).toBe(false);
  });

  it("cleans partial build output and returns the child exit status", () => {
    let output;
    vi.mocked(spawnSync).mockImplementation((_command, args) => {
      output = args.at(-1).slice("-c.directories.output=".length);
      writeFileSync(path.join(output, "Paseo.dmg"), "partial package");
      return { status: 7 };
    });

    expect(buildDesktopLocal([])).toBe(7);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(downloads)).toBe(false);
  });
});

describe("package filename collisions", () => {
  it.each(["Paseo.dmg", "Paseo.tar.gz", "paseo-dogfood-arm64.apk"])(
    "preserves older copies of %s",
    (filename) => {
      const source = path.join(directory, "source");
      writeFileSync(source, "first");
      const first = copyWithoutOverwrite(source, downloads, filename);
      writeFileSync(source, "second");
      const second = copyWithoutOverwrite(source, downloads, filename);
      writeFileSync(source, "third");
      const third = copyWithoutOverwrite(source, downloads, filename);

      expect(path.basename(first)).toBe(filename);
      expect(path.basename(second)).toBe(filename.replace(/\./, "-2."));
      expect(path.basename(third)).toBe(filename.replace(/\./, "-3."));
      expect([first, second, third].map((file) => readFileSync(file, "utf8"))).toEqual([
        "first",
        "second",
        "third",
      ]);
    },
  );
});

describe("APK arguments", () => {
  it("defaults to the universal APK and accepts the existing positional target", () => {
    expect(parseApkArgs([])).toEqual({ target: "universal", outputDir: undefined });
    expect(parseApkArgs(["arm64"])).toEqual({ target: "arm64", outputDir: undefined });
  });

  it("accepts the CI output directory and an output directory with spaces", () => {
    expect(parseApkArgs(["arm64", "--output-dir", "artifacts"])).toEqual({
      target: "arm64",
      outputDir: "artifacts",
    });
    expect(parseApkArgs(["--output-dir=/some/build output"])).toEqual({
      target: "universal",
      outputDir: "/some/build output",
    });
  });

  it("rejects unknown targets and missing output directories", () => {
    expect(() => parseApkArgs(["x64"])).toThrow(/APK target/);
    expect(() => parseApkArgs(["arm64", "universal"])).toThrow(/APK target/);
    expect(() => parseApkArgs(["--output-dir"])).toThrow(/output-dir/);
    expect(() => parseApkArgs(["--output-dir="])).toThrow(/output-dir/);
  });
});
