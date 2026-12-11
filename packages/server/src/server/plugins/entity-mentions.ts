import {
  MentionCandidateSchema,
  type MentionSearchInput,
  type MentionSearchResult,
} from "@getpaseo/protocol/entity-mentions";
import type { PluginRuntime } from "./runtime.js";

export type MentionRuntime = Pick<
  PluginRuntime,
  "listMentionSources" | "searchMentionSource" | "resolveMentionTarget" | "executeMentionOperator"
>;

function normalize(source: string): string {
  return source.normalize("NFKC").toLowerCase();
}

export async function searchPluginMentions(
  runtime: Pick<MentionRuntime, "listMentionSources" | "searchMentionSource">,
  input: MentionSearchInput,
): Promise<MentionSearchResult> {
  const query = input.query.trim();
  const sources = runtime.listMentionSources().map(({ pluginId, channel, prefixes }) => ({
    pluginId,
    channel,
    names: [pluginId, channel, ...prefixes].map(normalize),
  }));
  const prefix = /^([^\s:：]+)(?:\s*[:：]\s*|\s+|$)/u.exec(query);
  const routing = prefix && sources.filter(({ names }) => names.includes(normalize(prefix[1])));
  const explicit = input.source === undefined ? undefined : normalize(input.source.trim());
  const matched = routing?.length ? routing : sources;
  const selected =
    explicit === undefined ? matched : sources.filter(({ names }) => names.includes(explicit));
  const matchedSourcePrefix = Boolean(routing?.some((source) => selected.includes(source)));
  const searchQuery = matchedSourcePrefix && prefix ? query.slice(prefix[0].length) : query;
  const results = await Promise.allSettled(
    selected.map(async ({ pluginId, channel }) =>
      (await runtime.searchMentionSource(pluginId, { query: searchQuery, live: input.live })).map(
        (candidate) => MentionCandidateSchema.parse({ ...candidate, pluginId, channel }),
      ),
    ),
  );
  return {
    matchedSourcePrefix,
    candidates: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
  };
}
