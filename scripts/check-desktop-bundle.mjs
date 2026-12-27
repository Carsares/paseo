import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./is-main-module.mjs";

// `@gorhom/bottom-sheet` only exports BottomSheetModalInternalProvider after the root
// postinstall applies patches/@gorhom+bottom-sheet+5.2.14.patch. A dependency install that
// skipped that script still bundles fine, then every render of SheetHostScope throws
// "Minified React error #130" and the desktop window only shows the error boundary. Check the
// built web bundle before packaging so such a build fails instead of shipping a broken app.
const BUNDLE_DIRECTORY = "packages/app/dist/_expo/static/js/web";
const EXPORT_DECLARATION = /Object\.defineProperty\([A-Za-z_$][\w$]*,"([A-Za-z0-9_]+)"/g;
const MODULE_MARKER = "__d(function";

function exportNames(moduleSource) {
  const names = new Set();
  for (const match of moduleSource.matchAll(EXPORT_DECLARATION)) {
    names.add(match[1]);
  }
  return names;
}

// The bottom-sheet index module is the only one that exports both `BottomSheetModalProvider`
// and `useBottomSheetModal`; its smaller internal-context sibling exports the provider too, so
// the pair identifies the entry module whose export list must carry the patched binding.
export function checkWebBundles(sources) {
  const problems = [];
  let foundIndexModule = false;
  for (const source of sources) {
    const modules = source.split(MODULE_MARKER).slice(1);
    for (const moduleSource of modules) {
      const names = exportNames(moduleSource);
      if (!names.has("BottomSheetModalProvider") || !names.has("useBottomSheetModal")) {
        continue;
      }
      foundIndexModule = true;
      if (!names.has("BottomSheetModalInternalProvider")) {
        problems.push(
          "built web bundle is missing @gorhom/bottom-sheet BottomSheetModalInternalProvider. " +
            "The dependency patch did not apply (run `npm install` so postinstall-patches runs); " +
            "this build would crash at startup with React error #130.",
        );
      }
    }
  }
  if (!foundIndexModule) {
    problems.push("could not find the @gorhom/bottom-sheet entry module in the built web bundle");
  }
  return [...new Set(problems)];
}

function checkBuiltBundle() {
  const webDirectory = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    BUNDLE_DIRECTORY,
  );
  const files = readdirSync(webDirectory).filter((name) => name.endsWith(".js"));
  if (files.length === 0) {
    return [`no web bundle files found in ${webDirectory}`];
  }
  const sources = files.map((file) => readFileSync(path.join(webDirectory, file), "utf8"));
  return checkWebBundles(sources);
}

if (isMainModule(import.meta.url)) {
  const problems = checkBuiltBundle();
  for (const problem of problems) {
    console.error(`check-desktop-bundle: ${problem}`);
  }
  if (problems.length > 0) {
    process.exit(1);
  }
  console.log("check-desktop-bundle: bottom-sheet patch export present in the web bundle");
}
