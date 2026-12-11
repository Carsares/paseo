import type {
  MentionCandidate,
  MentionOperatorInput,
  MentionOperatorResult,
  MentionSearchInput,
} from "@getpaseo/protocol/entity-mentions";
import type { output, ZodType } from "zod";

export type MentionSourceCandidate = Omit<MentionCandidate, "pluginId" | "channel">;

/** The source resolves this payload on the server. It never travels with the UI candidate. */
export interface MentionResolvedTarget {
  candidate: MentionSourceCandidate;
  target: Readonly<Record<string, string>>;
  targetSummary: string;
  external?: boolean;
}

export interface MentionSource {
  channel: string;
  prefixes: readonly string[];
  search(input: Pick<MentionSearchInput, "query" | "live">): Promise<MentionSourceCandidate[]>;
  resolve(contactId: string): Promise<MentionResolvedTarget | null>;
}

export interface MentionGrant extends Omit<
  MentionCandidate,
  "identities" | "subtitle" | "metadata"
> {
  grantId: string;
  workspaceId: string;
  topicKey: string;
  expiresAt: number;
  target: Readonly<Record<string, string>>;
  targetSummary: string;
  external: boolean;
}

export interface MentionOperatorContext {
  grant: Readonly<MentionGrant>;
  options: Pick<MentionOperatorInput, "dryRun" | "confirm">;
}

export interface MentionOperator<Schema extends ZodType> {
  name: string;
  input: Schema;
  execute(
    input: output<Schema>,
    context: MentionOperatorContext,
  ): MentionOperatorResult | Promise<MentionOperatorResult>;
}
