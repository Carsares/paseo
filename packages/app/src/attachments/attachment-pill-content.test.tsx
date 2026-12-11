import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { getAgentAttachmentPillContent } from "./attachment-pill-content";

describe("agent attachment pill content", () => {
  it("presents external resources with their provider identity", () => {
    const content = getAgentAttachmentPillContent(
      {
        type: "text",
        mimeType: "text/plain",
        title: "ENG-123 Plugin attachments",
        text: "Linear issue ENG-123: Plugin attachments",
        externalResource: {
          provider: "linear",
          providerLabel: "Linear issue",
          resourceType: "issue",
          id: "issue-uuid",
          identifier: "ENG-123",
          title: "Plugin attachments",
          url: "https://linear.app/acme/issue/ENG-123/plugin-attachments",
        },
      },
      i18n.t,
    );

    expect(content.title).toBe("Plugin attachments");
    expect(content.subtitle).toBe("Linear issue ENG-123");
  });

  it("presents entity mention attachments with displayName, channel, and identity", () => {
    const content = getAgentAttachmentPillContent(
      {
        type: "text",
        mimeType: "text/plain",
        title: "@Alice Chen",
        text: "Mention target: @Alice Chen",
        mention: {
          contactId: "contact-1",
          displayName: "Alice Chen",
          channel: "team-chat",
          targetType: "person",
          pluginId: "generic-messenger",
          operator: "send_message",
          identity: "user",
          deliveryPolicy: "always_confirm",
        },
      },
      i18n.t,
    );

    expect(content.title).toBe("@Alice Chen");
    expect(content.subtitle).toBe("team-chat · User");
  });

  it("presents entity mention attachments without identity using channel only", () => {
    const content = getAgentAttachmentPillContent(
      {
        type: "text",
        mimeType: "text/plain",
        title: "@Release Squad",
        text: "Mention target: @Release Squad",
        mention: {
          contactId: "group-1",
          displayName: "Release Squad",
          channel: "team-chat",
          targetType: "group",
          pluginId: "generic-messenger",
          operator: "send_message",
        },
      },
      i18n.t,
    );

    expect(content.title).toBe("@Release Squad");
    expect(content.subtitle).toBe("team-chat");
  });
});
