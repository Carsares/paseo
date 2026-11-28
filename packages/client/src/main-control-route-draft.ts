import type { MainControlRouteRecommendation } from "@getpaseo/protocol/messages";

type RouteTarget = MainControlRouteRecommendation["target"];
type Candidate = Pick<MainControlRouteRecommendation, "target" | "title">;
type DraftPart = string | { text: string; filePaths: readonly string[] };
type Classification =
  | { kind: "main" | "deterministic" | "unresolved" }
  | { kind: "target"; target: RouteTarget };

const pureStatusQuery =
  /^(?:(?:what(?:['’]s| is) (?:the )?(?:current )?(?:status|progress)|(?:show|check) (?:the )?(?:current )?(?:status|progress)|status|progress)[?!.]?|(?:查看|查询|看看)?(?:当前|现在)?(?:状态|进度)[？。！?!.]?|(?:现在|当前)(?:进度|状态)(?:如何|怎样|怎么样)[？?]?)$/iu;
const explicitMain = /^@(?:main|主控)(?=$|[\s:：,，])/iu;
const mentionAnywhere = /(?:^|[\s:：,，;；])@\S/u;
const fileLikeAddress =
  /^(?:[.~]|[^\s:：,，]*[/\\.]|(?:makefile|dockerfile|readme|license|gemfile|rakefile|procfile)(?=$|[\s:：,，]))/iu;
const addressBoundary = /^(?:$|[\s:：,，])/u;
const normalizeTitle = (value: string) => value.normalize("NFKC").toLowerCase();

function mentionLength(mention: string, name: string): number {
  if (!name || !mention.startsWith(name)) return 0;
  const tail = mention.slice(name.length);
  return addressBoundary.test(tail) ? name.length : 0;
}

function startsWithFileReference(text: string, filePaths: readonly string[]): boolean {
  if (!text.startsWith("@")) return false;
  const address = text.slice(1).replace(/^\.\//u, "");
  return filePaths.some((filePath) => {
    const path = filePath.replace(/^\.\//u, "");
    const name = path.slice(path.lastIndexOf("/") + 1);
    return [path, name].some((file) => {
      if (!file || !address.startsWith(file)) return false;
      const tail = address.slice(file.length);
      // Specialist titles normalize punctuation too. Keep the file path itself exact.
      return addressBoundary.test(tail.charAt(0).normalize("NFKC")) || /^#L\d/u.test(tail);
    });
  });
}

function classifyPart(
  part: string,
  targets: readonly Candidate[],
  canMatchTitle: boolean,
): Classification {
  if (part.startsWith("/") || pureStatusQuery.test(part)) return { kind: "deterministic" };
  if (!part.startsWith("@")) {
    // Embedded mentions are not an instruction to deliver the whole draft to someone else.
    return mentionAnywhere.test(part) ? { kind: "deterministic" } : { kind: "unresolved" };
  }
  const main = explicitMain.exec(part);
  if (main)
    return mentionAnywhere.test(part.slice(main[0].length))
      ? { kind: "deterministic" }
      : { kind: "main" };

  const mention = part.slice(1);
  const normalized = normalizeTitle(mention);
  const allowTitle = canMatchTitle && !fileLikeAddress.test(normalized);
  const matches = new Map<string, RouteTarget>();
  for (const { target, title } of targets) {
    const idLength = mentionLength(mention, target.id);
    const titleLength = allowTitle ? mentionLength(normalized, normalizeTitle(title.trim())) : 0;
    if (!idLength && !titleLength) continue;
    // Check the remainder in the same normalization as the matched address.
    const rest = idLength ? mention.slice(idLength) : normalized.slice(titleLength);
    if (mentionAnywhere.test(rest)) return { kind: "deterministic" };
    matches.set(JSON.stringify([target.kind, target.id]), target);
  }
  const [target] = matches.values();
  return matches.size === 1 && target ? { kind: "target", target } : { kind: "deterministic" };
}

export function classifyMainControlRouteDraft(
  parts: readonly DraftPart[],
  targets: readonly Candidate[],
  hasAttachments = false,
): Classification {
  const filePaths = parts.flatMap((part) => (typeof part === "string" ? [] : part.filePaths));
  // A boolean alone cannot distinguish a matching file from unrelated attachments.
  const canMatchTitle = !hasAttachments || parts.every((part) => typeof part !== "string");
  let first: Classification | undefined;
  for (const part of parts) {
    const text = (typeof part === "string" ? part : part.text).trim();
    if (!text) continue;
    if (filePaths.length && startsWithFileReference(text, filePaths)) {
      return { kind: "deterministic" };
    }
    const next = classifyPart(text, targets, canMatchTitle);
    if (next.kind === "deterministic") return next;
    if (!first) first = next;
    else if (
      first.kind !== next.kind ||
      (first.kind === "target" &&
        next.kind === "target" &&
        (first.target.kind !== next.target.kind || first.target.id !== next.target.id))
    )
      return { kind: "deterministic" };
  }
  return first ?? { kind: "deterministic" };
}
