import { randomBytes, randomUUID } from "node:crypto";
import type { MentionGrant } from "@getpaseo/plugin/server";
import type {
  MentionAttachmentMetadata,
  MentionIdentity,
  MentionOperatorInput,
} from "@getpaseo/protocol/entity-mentions";
import type { MentionRuntime } from "../plugins/entity-mentions.js";

type Scope = Pick<MentionGrant, "workspaceId" | "topicKey">;
type Resolved = NonNullable<Awaited<ReturnType<MentionRuntime["resolveMentionTarget"]>>>;
interface GrantEntry {
  grant: MentionGrant;
  instanceId: string;
}

const MENTION_GRANT_PREFIX = "pmt_";
const MENTION_GRANT_PATTERN = /pmt_[A-Za-z0-9_-]{39}/g;
const MENTION_GRANT_PARTIAL_SUFFIX = /p(?:m(?:t(?:_[A-Za-z0-9_-]{0,38})?)?)?(?![\s\S])/;

export function redactMentionGrantText(text: string): string {
  return text.replace(MENTION_GRANT_PATTERN, "[redacted]");
}

export function redactMentionGrantTextChunk(text: string): { text: string; pending: string } {
  const redacted = redactMentionGrantText(text);
  const pending = MENTION_GRANT_PARTIAL_SUFFIX.exec(redacted.slice(-42))?.[0] ?? "";
  return { text: redacted.slice(0, redacted.length - pending.length), pending };
}

const TTL_MS = 10 * 60_000;
const MAX_GRANTS = 2_048;

export class MentionGrantStore {
  private readonly grants = new Map<string, GrantEntry>();

  constructor(
    private readonly runtime: Pick<
      MentionRuntime,
      "resolveMentionTarget" | "executeMentionOperator"
    >,
    private readonly now = Date.now,
  ) {}

  private prune() {
    for (const [token, { grant }] of this.grants) {
      if (grant.expiresAt <= this.now()) this.grants.delete(token);
    }
  }

  async issue(scope: Scope, mention: MentionAttachmentMetadata) {
    const resolved = await this.runtime.resolveMentionTarget(mention.pluginId, mention.contactId);
    if (
      !resolved ||
      resolved.candidate.contactId !== mention.contactId ||
      resolved.channel !== mention.channel ||
      resolved.candidate.operator !== mention.operator
    )
      return null;
    const identity =
      mention.identity ?? resolved.candidate.identity ?? resolved.candidate.identities[0];
    if (!identity) return null;
    return this.save(scope, mention.pluginId, resolved, identity);
  }

  private save(scope: Scope, pluginId: string, resolved: Resolved, identity: MentionIdentity) {
    if (!resolved.candidate.identities.includes(identity)) return null;
    this.prune();
    if (this.grants.size >= MAX_GRANTS) throw new Error("Too many active contact grants");
    const token = MENTION_GRANT_PREFIX + randomBytes(30).toString("base64url").slice(0, 39);
    const { candidate, channel, targetSummary, instanceId } = resolved;
    const grant: MentionGrant = {
      ...scope,
      grantId: randomUUID(),
      expiresAt: this.now() + TTL_MS,
      pluginId,
      contactId: candidate.contactId,
      operator: candidate.operator,
      channel,
      displayName: candidate.displayName,
      targetType: candidate.targetType,
      identity,
      deliveryPolicy: candidate.deliveryPolicy ?? "always_confirm",
      target: resolved.target,
      targetSummary,
      external: resolved.external ?? false,
    };
    this.grants.set(token, { grant, instanceId });
    return token;
  }

  forScope(tokens: readonly string[], scope: Scope) {
    this.prune();
    return tokens.flatMap((token) => {
      const found = this.grants.get(token);
      return found &&
        found.grant.workspaceId === scope.workspaceId &&
        found.grant.topicKey === scope.topicKey
        ? [{ token, ...found.grant }]
        : [];
    });
  }

  async execute(input: MentionOperatorInput, scope: Scope, tokens: readonly string[]) {
    this.prune();
    const entry = this.grants.get(input.grantToken);
    if (
      !entry ||
      !tokens.includes(input.grantToken) ||
      entry.grant.workspaceId !== scope.workspaceId ||
      entry.grant.topicKey !== scope.topicKey ||
      entry.grant.pluginId !== input.pluginId ||
      entry.grant.operator !== input.operator
    )
      throw new Error("Contact grant is invalid or expired");
    const grant = entry.grant;
    if (input.identity !== undefined && input.identity !== grant.identity)
      throw new Error("The requested identity does not match the contact grant");
    if (!input.dryRun) {
      if (grant.deliveryPolicy === "preview_only")
        throw new Error("This contact allows preview only");
      if (
        !input.confirm &&
        (grant.deliveryPolicy === "always_confirm" ||
          (grant.deliveryPolicy === "group_or_external_confirm" &&
            (grant.targetType === "group" || grant.external)))
      )
        throw new Error("Delivery requires --confirm");
    }
    return this.runtime.executeMentionOperator(input.pluginId, entry.instanceId, input.input, {
      grant,
      options: { dryRun: input.dryRun, confirm: input.confirm },
    });
  }
}
