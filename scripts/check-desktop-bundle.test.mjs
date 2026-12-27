import assert from "node:assert/strict";
import test from "node:test";
import { checkWebBundles } from "./check-desktop-bundle.mjs";

function moduleSource(names) {
  return `__d(function(g,r,i,a,m,_e,d){${names
    .map((name) => `Object.defineProperty(_e,"${name}",{enumerable:!0,get:function(){return x}})`)
    .join(";")}},1,[2]);`;
}

const indexExports = [
  "BottomSheetBackdrop",
  "BottomSheetModalProvider",
  "useBottomSheet",
  "useBottomSheetModal",
];

test("passes when the bottom-sheet entry module exports the patched provider", () => {
  const bundle = moduleSource([...indexExports, "BottomSheetModalInternalProvider"]);
  assert.deepEqual(checkWebBundles([bundle]), []);
});

test("fails when the bottom-sheet entry module lacks the patched provider", () => {
  const contextSibling = moduleSource([
    "BottomSheetModalProvider",
    "BottomSheetModalInternalProvider",
  ]);
  const problems = checkWebBundles([moduleSource(indexExports), contextSibling]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /BottomSheetModalInternalProvider/);
  assert.match(problems[0], /postinstall-patches/);
});

test("fails when no bottom-sheet entry module is present", () => {
  const problems = checkWebBundles([moduleSource(["SomethingElse"])]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /could not find the @gorhom\/bottom-sheet entry module/);
});
