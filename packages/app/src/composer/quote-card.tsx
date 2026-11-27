import { X } from "lucide-react-native";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const ThemedX = withUnistyles(X);
const removeIconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface ComposerQuoteCardEntry {
  id: string;
  text: string;
  label?: string;
  attachmentIndex: number;
}

export interface ComposerReplyContext {
  title: string;
  status?: string;
  onChangeRoute?: () => void;
  onCancel: () => void;
}

interface ComposerQuoteCardListProps {
  quotes: readonly ComposerQuoteCardEntry[];
  context?: ComposerReplyContext;
  disabled?: boolean;
  onRemove: (attachmentIndex: number) => void;
}

function singleLine(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function QuoteCardRow({
  title,
  preview,
  status,
  onChangeRoute,
  onRemove,
  removeLabel,
  testID,
  removeTestID,
  disabled,
}: {
  title: string;
  preview?: string;
  status?: string;
  onChangeRoute?: () => void;
  onRemove: () => void;
  removeLabel: string;
  testID: string;
  removeTestID: string;
  disabled?: boolean;
}) {
  return (
    <View style={styles.card} testID={testID}>
      <Text style={preview ? styles.quoteLabel : styles.text} numberOfLines={1}>
        {singleLine(title)}
      </Text>
      {preview ? (
        <Text style={styles.text} numberOfLines={1}>
          {singleLine(preview)}
        </Text>
      ) : null}
      {status &&
        (onChangeRoute ? (
          <PressHighlight
            accessibilityRole="button"
            disabled={disabled}
            onPress={onChangeRoute}
            style={styles.route}
            testID="compact-topic-reply-route-toggle"
          >
            <Text style={styles.status} numberOfLines={1}>
              {singleLine(status)}
            </Text>
          </PressHighlight>
        ) : (
          <Text style={[styles.status, styles.route]} numberOfLines={1}>
            {singleLine(status)}
          </Text>
        ))}
      <ToolbarButton
        compact
        style={styles.remove}
        label={removeLabel}
        onPress={onRemove}
        disabled={disabled}
        testID={removeTestID}
      >
        <ThemedX size={ICON_SIZE.sm} uniProps={removeIconProps} />
      </ToolbarButton>
    </View>
  );
}

function ComposerQuoteCard({
  quote,
  quoteNumber,
  disabled,
  onRemove,
}: Pick<ComposerQuoteCardListProps, "disabled" | "onRemove"> & {
  quote: ComposerQuoteCardEntry;
  quoteNumber: number;
}) {
  const { t } = useTranslation();
  const { attachmentIndex } = quote;
  const handleRemove = useCallback(() => onRemove(attachmentIndex), [attachmentIndex, onRemove]);
  return (
    <QuoteCardRow
      title={quote.label?.trim() || t("composer.quoteCard.title", { index: quoteNumber })}
      preview={quote.text}
      onRemove={handleRemove}
      removeLabel={t("composer.quoteCard.remove", { index: quoteNumber })}
      testID="composer-quote-card"
      removeTestID="composer-quote-card-remove"
      disabled={disabled}
    />
  );
}

export function ComposerQuoteCardList({
  quotes,
  context,
  disabled,
  onRemove,
}: ComposerQuoteCardListProps) {
  const { t } = useTranslation();
  if (!context && quotes.length === 0) return null;

  return (
    <View style={styles.list} testID="composer-quote-card-list">
      {context ? (
        <QuoteCardRow
          title={context.title}
          status={context.status}
          onChangeRoute={context.onChangeRoute}
          onRemove={context.onCancel}
          removeLabel={t("topicWorkbench.topicStream.cancelReplyContext")}
          testID="compact-topic-reply-context"
          removeTestID="compact-topic-reply-cancel"
          disabled={disabled}
        />
      ) : null}
      {quotes.map((quote, index) => (
        <ComposerQuoteCard
          key={quote.id}
          quote={quote}
          quoteNumber={index + 1}
          disabled={disabled}
          onRemove={onRemove}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: {
    width: "100%",
    minWidth: 0,
    gap: theme.spacing[1],
  },
  card: {
    width: "100%",
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[1],
  },
  quoteLabel: {
    minWidth: 0,
    flexShrink: 1,
    maxWidth: "40%",
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  text: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  status: {
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  route: {
    minWidth: 0,
    flexShrink: 0,
    maxWidth: "45%",
    paddingHorizontal: theme.spacing[1],
  },
  remove: { flexShrink: 0 },
}));
