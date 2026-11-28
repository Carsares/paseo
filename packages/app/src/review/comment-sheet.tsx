import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ListTodo } from "lucide-react-native";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { FormTextInput } from "@/components/ui/form-field";
import { Button } from "@/components/ui/button";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { extraMutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import type { InlineReviewActions, InlineReviewEditorState } from "./geometry";
import type { ReviewSurfaceActions } from "./surface";
import type { ReviewDraftComment } from "./state";

const ThemedListTodo = withUnistyles(ListTodo);

export function ReviewCommentSheet({
  editor,
  reviewActions,
  onChangeBody,
  enabled,
}: {
  enabled: boolean | undefined;
  editor: InlineReviewEditorState | null;
  reviewActions: InlineReviewActions;
  onChangeBody: (body: string) => void;
}) {
  if (enabled === false || !editor) return null;
  return (
    <OpenReviewCommentSheet
      editor={editor}
      reviewActions={reviewActions}
      onChangeBody={onChangeBody}
    />
  );
}

export function ReviewCommentListAction({
  enabled,
  compact,
  reviewActions,
}: {
  enabled: boolean | undefined;
  compact: boolean;
  reviewActions: ReviewSurfaceActions;
}) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  const comments = reviewActions.attentionComments ?? [];
  const rebinding = Boolean(reviewActions.rebindingCommentId);
  const { onCancelRebind } = reviewActions;
  const openList = useCallback(() => {
    if (rebinding) onCancelRebind?.();
    else setVisible(true);
  }, [onCancelRebind, rebinding]);
  const closeList = useCallback(() => setVisible(false), []);
  const listHeader = useMemo(
    () => ({ title: t("review.comment.list", { defaultValue: "Review notes" }) }),
    [t],
  );
  if (enabled === false || comments.length === 0) return null;
  return (
    <>
      <ToolbarButton
        compact={compact}
        label={
          rebinding
            ? t("review.comment.rebindHint", {
                defaultValue: "Select a diff line to rebind, or click here to cancel",
              })
            : t("review.comment.list", { defaultValue: "Review notes" })
        }
        selected={rebinding}
        testID="review-comment-list-action"
        onPress={openList}
      >
        <ThemedListTodo
          size={paneContentToolbarIconSize(compact)}
          uniProps={extraMutedIconColorMapping}
        />
      </ToolbarButton>
      <AdaptiveModalSheet
        visible={visible}
        header={listHeader}
        onClose={closeList}
        snapPoints={REVIEW_LIST_SNAP_POINTS}
        testID="review-comment-list-sheet"
      >
        <View style={styles.list}>
          {comments.map((comment) => (
            <ReviewCommentListRow
              key={comment.id}
              comment={comment}
              reviewActions={reviewActions}
              onClose={closeList}
              lastComment={comments.length === 1}
            />
          ))}
        </View>
      </AdaptiveModalSheet>
    </>
  );
}

function ReviewCommentListRow({
  comment,
  reviewActions,
  onClose,
  lastComment,
}: {
  comment: ReviewDraftComment;
  reviewActions: ReviewSurfaceActions;
  onClose: () => void;
  lastComment: boolean;
}) {
  const { t } = useTranslation();
  const resolved = Boolean(comment.resolvedAt);
  const handleRestore = useCallback(() => {
    if (lastComment) onClose();
    reviewActions.onRestoreComment?.(comment.id);
  }, [comment.id, lastComment, onClose, reviewActions]);
  const handleRebind = useCallback(() => {
    onClose();
    reviewActions.onStartRebind?.(comment.id);
  }, [comment.id, onClose, reviewActions]);
  let status: string;
  if (resolved) {
    status = t("review.comment.resolved", { defaultValue: "Resolved" });
  } else if (comment.locationStatus === "legacy") {
    status = t("review.comment.unverified", {
      defaultValue: "Original position needs verification",
    });
  } else if (comment.locationStatus === "ambiguous") {
    status = t("review.comment.ambiguous", { defaultValue: "Multiple matching lines" });
  } else {
    status = t("review.comment.missing", { defaultValue: "Line unavailable in this diff" });
  }
  return (
    <View style={styles.listRow}>
      <View style={styles.listCopy}>
        <Text style={styles.listPath} numberOfLines={1}>
          {comment.filePath} · {comment.side === "old" ? "−" : "+"}
          {comment.lineNumber}
        </Text>
        <Text style={styles.listBody} numberOfLines={2}>
          {comment.body}
        </Text>
        <Text style={styles.listPath}>{status}</Text>
      </View>
      {resolved ? (
        <Button size="sm" variant="ghost" onPress={handleRestore}>
          {t("review.comment.restore", { defaultValue: "Restore" })}
        </Button>
      ) : (
        <Button size="sm" variant="secondary" onPress={handleRebind}>
          {t("review.comment.rebind", { defaultValue: "Rebind" })}
        </Button>
      )}
    </View>
  );
}

function OpenReviewCommentSheet({
  editor,
  reviewActions,
  onChangeBody,
}: {
  editor: InlineReviewEditorState;
  reviewActions: InlineReviewActions;
  onChangeBody: (body: string) => void;
}) {
  const { t } = useTranslation();
  const context = `${editor.target.filePath} · ${editor.target.side === "old" ? "−" : "+"}${editor.target.lineNumber}`;
  const header = useMemo(
    () => ({
      title: t("review.comment.label"),
      subtitle: <Text style={styles.context}>{context}</Text>,
    }),
    [context, t],
  );
  const { onSaveEditor, onCancelEditor } = reviewActions;
  const handleSave = useCallback(() => onSaveEditor(editor.body), [onSaveEditor, editor.body]);
  const canSave = editor.body.trim().length > 0;
  const footer = useMemo(
    () => (
      <View style={styles.actions}>
        <Button
          variant="secondary"
          accessibilityLabel={t("review.comment.cancelAccessibility")}
          onPress={onCancelEditor}
        >
          {t("review.comment.cancel")}
        </Button>
        <Button
          variant="default"
          accessibilityLabel={t("review.comment.saveAccessibility")}
          disabled={!canSave}
          onPress={handleSave}
        >
          {t("common.actions.save")}
        </Button>
      </View>
    ),
    [canSave, handleSave, onCancelEditor, t],
  );
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onCancelEditor}
      snapPoints={COMMENT_SNAP_POINTS}
      scrollable={false}
      testID="review-comment-sheet"
      footer={footer}
    >
      <FormTextInput
        key={editor.target.key + (editor.commentId ?? "new")}
        multiline
        accessibilityLabel={t("review.comment.label")}
        placeholder={t("review.comment.placeholder")}
        initialValue={editor.body}
        onChangeText={onChangeBody}
        style={styles.input}
      />
    </AdaptiveModalSheet>
  );
}

const COMMENT_SNAP_POINTS = ["50%", "90%"];
const REVIEW_LIST_SNAP_POINTS = ["50%", "90%"];

const styles = StyleSheet.create((theme) => ({
  context: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  input: { flex: 1, minHeight: 0, textAlignVertical: "top" },
  actions: { flex: 1, flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  list: { gap: theme.spacing[2] },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  listCopy: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  listPath: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  listBody: { color: theme.colors.foreground, fontSize: theme.fontSize.content },
}));
