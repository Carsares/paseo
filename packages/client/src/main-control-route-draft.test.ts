import { expect, test } from "vitest";
import { classifyMainControlRouteDraft } from "./main-control-route-draft.js";

const specialist = { kind: "agent", id: "99e2217a-475b-4ca0-97ba-814248465dee" } as const;
const directory = [{ title: "build", target: specialist }];

test.each([" ", ":", "：", ",", "，", "﹕"])(
  "keeps an attached @build reference with Main Control before separator %j",
  (separator) => {
    const text = `@build${separator}检查这个文件`;

    expect(classifyMainControlRouteDraft([text], directory)).toEqual({
      kind: "target",
      target: specialist,
    });
    expect(
      classifyMainControlRouteDraft([{ text, filePaths: ["build", "notes.txt"] }], directory, true),
    ).toEqual({ kind: "deterministic" });
    expect(
      classifyMainControlRouteDraft([{ text, filePaths: ["notes.txt"] }], directory, true),
    ).toEqual({ kind: "target", target: specialist });
    expect(classifyMainControlRouteDraft([{ text, filePaths: [] }], directory, true)).toEqual({
      kind: "target",
      target: specialist,
    });
  },
);

test("keeps a file range with Main Control when the file was attached to another part", () => {
  expect(
    classifyMainControlRouteDraft(
      [
        { text: "", filePaths: ["scripts/build"] },
        { text: "@build:12-15 review this", filePaths: [] },
      ],
      directory,
      true,
    ),
  ).toEqual({ kind: "deterministic" });
});

test("keeps a #L file reference with Main Control even when it matches a specialist title", () => {
  const text = "@build#L12 review this";
  const lineAddressDirectory = [{ title: "build#L12", target: specialist }];

  expect(classifyMainControlRouteDraft([text], lineAddressDirectory)).toEqual({
    kind: "target",
    target: specialist,
  });
  expect(
    classifyMainControlRouteDraft(
      [{ text, filePaths: ["scripts/build"] }],
      lineAddressDirectory,
      true,
    ),
  ).toEqual({ kind: "deterministic" });
});
