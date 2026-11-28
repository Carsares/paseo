import { expect, test, vi } from "vitest";
import { MainControlAuxiliaryModel, type RouteCandidate } from "./main-control-auxiliary-model.js";

const draft = {
  workspaceId: "workspace",
  mainAgentId: "main",
  draftVersion: "draft",
  text: "Check the package build again",
};
const directory: RouteCandidate[] = [
  { title: "Build", target: { kind: "topic", id: "task:build" } },
  { title: "Release", target: { kind: "topic", id: "task:release" } },
];
const config = { provider: "openai", model: "small-api-model", fastRouteEnabled: true };
const signal = new AbortController().signal;

function modelResponse(output: unknown): Response {
  return Response.json({
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(output) }] }],
  });
}

test("unconfigured, deterministic, and explicitly targeted drafts make zero model calls", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const selection of [
    undefined,
    { ...config, provider: undefined },
    { ...config, model: undefined },
  ]) {
    const model = new MainControlAuxiliaryModel(selection, fetch, () => "local-test-key");
    expect(await model.recommend(draft, directory, signal)).toEqual([]);
  }
  const model = new MainControlAuxiliaryModel(config, fetch, () => "local-test-key");
  for (const input of [
    { ...draft, explicitTarget: true },
    { ...draft, topicId: "task:release" },
    { ...draft, text: "/resume" },
    { ...draft, text: "查看当前进度" },
    { ...draft, text: "@Build please continue" },
    { ...draft, text: "@path/to/attached.file please inspect", hasAttachments: true },
  ])
    expect(await model.recommend(input, directory, signal)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

test("ranks only supplied destinations and rejects unknown, repeated or low-confidence choices", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const model = new MainControlAuxiliaryModel(config, fetch, () => "local-test-key");
  fetch.mockResolvedValueOnce(
    modelResponse({
      confidence: "medium",
      choices: [
        { candidate: 1, reason: "release build" },
        { candidate: 0, reason: "package build" },
      ],
    }),
  );
  expect(await model.recommend(draft, directory, signal)).toEqual([
    { ...directory[1], reason: "release build" },
    { ...directory[0], reason: "package build" },
  ]);
  const options = fetch.mock.calls[0]?.[1];
  expect(JSON.parse(String(options?.body))).toMatchObject({
    model: config.model,
    store: false,
    background: false,
    tools: [],
    tool_choice: "none",
  });
  expect(options?.redirect).toBe("error");
  for (const output of [
    { confidence: "high", choices: [{ candidate: 100, reason: "invented" }] },
    {
      confidence: "medium",
      choices: [
        { candidate: 0, reason: "duplicate" },
        { candidate: 0, reason: "duplicate" },
      ],
    },
    { confidence: "low", choices: [{ candidate: 0, reason: "low" }] },
  ]) {
    fetch.mockResolvedValueOnce(modelResponse(output));
    expect(await model.recommend(draft, directory, signal)).toEqual([]);
  }
  expect(fetch).toHaveBeenCalledTimes(4);
});

test("ambiguous addresses bypass generation and cancellation aborts a regular draft request", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(
    (_url, options) =>
      new Promise((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
          once: true,
        });
      }),
  );
  const model = new MainControlAuxiliaryModel(config, fetch, () => "local-test-key");
  const controller = new AbortController();
  const ambiguous = [
    ...directory,
    { title: "Build", target: { kind: "topic" as const, id: "task:other-build" } },
  ];
  expect(
    await model.recommend(
      { ...draft, text: "@Build please continue" },
      ambiguous,
      controller.signal,
    ),
  ).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
  const pending = model.recommend(draft, directory, controller.signal);
  expect(fetch).toHaveBeenCalledTimes(1);
  controller.abort();
  await expect(pending).resolves.toEqual([]);
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

test("summary preserves exact current-report wording and falls back on errors or omitted qualifiers", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const report = "The build succeeded. No tests passed this round.\nReview is still pending.";
  const model = new MainControlAuxiliaryModel(
    { ...config, reportSummaryEnabled: true },
    fetch,
    () => "local-test-key",
  );
  fetch.mockResolvedValueOnce(
    modelResponse({ points: [{ text: "tests passed", evidence: report }] }),
  );
  await expect(model.summarize(report)).resolves.toMatchObject({
    points: [{ text: report, evidence: report }],
  });
  for (const [source, evidence] of [
    [report, "tests passed this round."],
    [report, "No tests passed this round."],
    [report, "Tests were skipped."],
    ["Expected output. Tests passed. No tests ran.", "Tests passed."],
    ["Expected output, not observed.\n\nTests passed.", "Tests passed."],
    ["以下为预期输出，未观察到。\n\nTests passed.\n\n未跑测试。", "Tests passed."],
    ['The example says "Tests passed."', "Tests passed."],
    ["\x60\x60\x60\nTests passed.\n\x60\x60\x60", "Tests passed."],
    ["> Tests passed.", "Tests passed."],
  ]) {
    fetch.mockResolvedValueOnce(modelResponse({ points: [{ evidence, text: evidence }] }));
    await expect(model.summarize(source)).resolves.toBeUndefined();
    fetch.mockReset();
  }
  fetch.mockRejectedValueOnce(new Error("provider unavailable"));
  await expect(model.summarize(report)).resolves.toBeUndefined();
});

test.each([
  "desired outcome",
  "expected",
  "target",
  "预期",
  "目标",
  "未验证",
  "_expected_",
  "_desired outcome_",
  "_target_",
  "__expected__",
  "___target___",
  "*target*",
  "**desired outcome**",
  "***expected***",
  "**_desired outcome_**",
  "_**target**_",
])(
  "a report highlight keeps the full evidence when %s qualifies a later paragraph",
  async (qualifier) => {
    const evidence = "All 27 checks passed.";
    const report = `${qualifier}\n\n${evidence}`;
    const fetch = vi.fn<typeof globalThis.fetch>();
    const model = new MainControlAuxiliaryModel(
      { ...config, reportSummaryEnabled: true },
      fetch,
      () => "local-test-key",
    );
    fetch.mockResolvedValueOnce(modelResponse({ points: [{ text: evidence, evidence }] }));
    await expect(model.summarize(report)).resolves.toBeUndefined();
    fetch.mockResolvedValueOnce(modelResponse({ points: [{ text: evidence, evidence: report }] }));
    await expect(model.summarize(report)).resolves.toMatchObject({
      points: [{ text: report, evidence: report }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

test("a complete emphasized result can be selected when the report has no qualifier", async () => {
  const evidence = "__All 27 checks passed.__";
  const report = `Package build finished.\n\n${evidence}`;
  const fetch = vi.fn<typeof globalThis.fetch>();
  const model = new MainControlAuxiliaryModel(
    { ...config, reportSummaryEnabled: true },
    fetch,
    () => "local-test-key",
  );
  fetch.mockResolvedValueOnce(
    modelResponse({ points: [{ text: "All 27 checks passed.", evidence }] }),
  );
  await expect(model.summarize(report)).resolves.toMatchObject({
    points: [{ text: evidence, evidence }],
  });
});
