import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function createOmpAutopilotExtension() {
  const directory = await mkdtemp(join(tmpdir(), "paseo-omp-autopilot-"));
  const extension = join(directory, "autopilot.mjs");
  const policy = join(directory, "autopilot.json");
  const close = () => rm(directory, { recursive: true, force: true });
  const clear = () => rm(policy, { force: true });
  try {
    await writeFile(
      extension,
      `
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
export default function paseoAutopilot(pi) {
  pi.on("before_agent_start", (event) => {
    const file = ${JSON.stringify(policy)};
    let policy;
    try {
      const data = readFileSync(file, "utf8");
      rmSync(file, { force: true });
      policy = JSON.parse(data);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (typeof event.prompt !== "string" || typeof policy.instructions !== "string") return;
    const hash = createHash("sha256").update(event.prompt).digest("hex");
    if (hash !== policy.hash) return;
    const base = event.systemPrompt;
    if (Array.isArray(base)) return { systemPrompt: [...base, policy.instructions] };
    if (typeof base === "string")
      return { systemPrompt: base + "\\n\\n" + policy.instructions };
  });
}
`,
      { mode: 0o600 },
    );
  } catch (error) {
    await close();
    throw error;
  }
  return {
    extension,
    prepare(prompt: string, instructions: string) {
      const hash = createHash("sha256").update(prompt).digest("hex");
      return writeFile(policy, JSON.stringify({ hash, instructions }), { mode: 0o600 });
    },
    clear,
    close,
  };
}
