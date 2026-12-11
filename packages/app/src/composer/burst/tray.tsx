import { Layers, Pencil, X } from "lucide-react-native";
import {
  useCallback,
  useMemo,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { Button } from "@/components/ui/button";
import {
  controlSizingForLayout,
  toolbarGlyphsFor,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { PressHighlight } from "@/components/ui/press-highlight";
import { EditingTextInput } from "@/components/ui/text-input/text-input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import type { BurstSegment } from "./model";

const ThemedEditingTextInput = withUnistyles(EditingTextInput, (theme: Theme) => ({
  selectionColor: theme.colors.accent,
}));
const ThemedLayers = withUnistyles(Layers);
const foregroundLayers = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedLayers = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function fields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function attachmentName(value: unknown): string | undefined {
  const source = fields(value);
  const attachment = fields(source.attachment);
  const mention = fields(source.mention);
  const mentionDisplayName =
    typeof mention.displayName === "string" && mention.displayName.trim()
      ? `@${mention.displayName.trim()}`
      : undefined;
  const name = [
    typeof value === "string" ? value : undefined,
    mentionDisplayName,
    source.label,
    source.title,
    source.fileName,
    fields(source.metadata).fileName,
    attachment.fileName,
    attachment.title,
    attachment.tag,
    fields(source.item).title,
    fields(source.resource).title,
    source.path,
    source.name,
  ].find((candidate): candidate is string => typeof candidate === "string" && !!candidate.trim());
  return name;
}

interface BurstRowProps {
  segment: BurstSegment<unknown>;
  editing: boolean;
  disabled: boolean;
  onStartEdit: (id: string) => void;
  onStopEdit: () => void;
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
}

function BurstRow({
  segment,
  editing,
  disabled,
  onStartEdit,
  onStopEdit,
  onEdit,
  onRemove,
}: BurstRowProps) {
  const { t } = useTranslation();
  const start = useCallback(() => onStartEdit(segment.id), [onStartEdit, segment.id]);
  const save = useCallback(
    (text: string) => {
      onEdit(segment.id, text);
      onStopEdit();
    },
    [onEdit, onStopEdit, segment.id],
  );
  const remove = useCallback(() => onRemove(segment.id), [onRemove, segment.id]);
  const labels = segment.attachments.map((value) => {
    const name = attachmentName(value);
    if (name) return name;
    return fields(value).kind === "quote"
      ? t("message.quote.action")
      : t("message.attachments.file");
  });
  const attachmentPreview = labels.length ? (
    <Text style={styles.attachment} numberOfLines={2}>
      {labels.join(" · ")}
    </Text>
  ) : null;

  if (editing) {
    return (
      <BurstRowEditor
        text={segment.text}
        canSaveBlank={segment.attachments.length > 0}
        disabled={disabled}
        onSave={save}
        onCancel={onStopEdit}
      >
        {attachmentPreview}
      </BurstRowEditor>
    );
  }

  return (
    <View style={styles.row}>
      <View style={styles.content}>
        {segment.text.trim() ? (
          <Text style={styles.preview} numberOfLines={2}>
            {segment.text}
          </Text>
        ) : null}
        {attachmentPreview}
      </View>
      <View style={styles.actions}>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={Pencil}
          accessibilityLabel={t("composer.burst.edit")}
          disabled={disabled}
          onPress={start}
        />
        <Button
          variant="ghost"
          size="sm"
          leftIcon={X}
          accessibilityLabel={t("composer.burst.remove")}
          disabled={disabled}
          onPress={remove}
        />
      </View>
    </View>
  );
}

interface BurstRowEditorProps {
  children: ReactNode;
  text: string;
  canSaveBlank: boolean;
  disabled: boolean;
  onSave: (text: string) => void;
  onCancel: () => void;
}

function BurstRowEditor({
  children,
  text,
  canSaveBlank,
  disabled,
  onSave,
  onCancel,
}: BurstRowEditorProps) {
  const { t } = useTranslation();
  const [nextText, setNextText] = useState(text);
  const save = useCallback(() => onSave(nextText), [onSave, nextText]);

  return (
    <View style={styles.editRow}>
      <ThemedEditingTextInput
        accessibilityLabel={t("composer.burst.edit")}
        initialValue={text}
        onChangeText={setNextText}
        editable={!disabled}
        autoFocus
        multiline
        style={styles.input}
      />
      {children}
      <View style={styles.editActions}>
        <Button variant="ghost" size="sm" disabled={disabled} onPress={onCancel}>
          {t("composer.burst.cancel")}
        </Button>
        <Button size="sm" disabled={disabled || (!nextText.trim() && !canSaveBlank)} onPress={save}>
          {t("composer.burst.save")}
        </Button>
      </View>
    </View>
  );
}

interface BurstTrayProps<A> {
  boxes?: ReadonlyMap<string | null, BurstTrayBox>;
  destination?: string | null;
  onSelectDestination?: (destination: string | null) => void;
  segments: readonly BurstSegment<A>[];
  canUndo: boolean;
  disabled: boolean;
  onEdit: (id: string, text: string) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  onUndo: () => void;
  onRestoreText?: () => void;
}

interface BurstTrayBox {
  segments: readonly BurstSegment<unknown>[];
  previous?: BurstTrayBox;
}

interface BurstBoxButtonProps {
  destination: string | null;
  box: BurstTrayBox;
  selected: boolean;
  disabled: boolean;
  onSelect: (destination: string | null) => void;
}

function BurstBoxButton({ destination, box, selected, disabled, onSelect }: BurstBoxButtonProps) {
  const { t } = useTranslation();
  const select = useCallback(() => onSelect(destination), [destination, onSelect]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const preview = box.segments[0] ?? box.previous?.segments[0];
  const firstAttachment = preview?.attachments[0];
  const label =
    preview?.text.trim() ||
    attachmentName(firstAttachment) ||
    (fields(firstAttachment).kind === "quote"
      ? t("message.quote.action")
      : t("message.attachments.file"));
  return (
    <Button
      variant={selected ? "secondary" : "ghost"}
      accessibilityState={accessibilityState}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={select}
      size="sm"
      numberOfLines={1}
      textStyle={styles.boxLabel}
      testID="composer-burst-box"
    >
      {label}
    </Button>
  );
}

export function BurstTray<A>({
  boxes,
  destination,
  onSelectDestination,
  segments,
  canUndo,
  disabled,
  onEdit,
  onRemove,
  onClear,
  onUndo,
  onRestoreText,
}: BurstTrayProps<A>) {
  const { t } = useTranslation();
  const [editingId, setEditingId] = useState<string | null>(null);
  const stopEditing = useCallback(() => setEditingId(null), []);
  const clear = useCallback(() => {
    stopEditing();
    onClear();
  }, [onClear, stopEditing]);
  const undo = useCallback(() => {
    stopEditing();
    onUndo();
  }, [onUndo, stopEditing]);

  if (editingId !== null && !segments.some((segment) => segment.id === editingId)) {
    setEditingId(null);
  }

  const selectableBoxes = boxes && boxes.size > 1 && onSelectDestination ? boxes : null;
  if (segments.length === 0 && !canUndo && !selectableBoxes) return null;

  return (
    <View style={styles.tray} testID="composer-burst-tray">
      {selectableBoxes && onSelectDestination ? (
        <ScrollView horizontal keyboardShouldPersistTaps="handled">
          {[...selectableBoxes].map(([target, box]) => (
            <BurstBoxButton
              key={target ?? "ordinary"}
              destination={target}
              box={box}
              selected={destination === target}
              disabled={disabled}
              onSelect={onSelectDestination}
            />
          ))}
        </ScrollView>
      ) : null}
      <View style={styles.header}>
        <Text accessibilityLiveRegion="polite" style={styles.count} testID="composer-burst-count">
          {t("composer.burst.unsentCount", { count: segments.length })}
        </Text>
        <View style={styles.actions}>
          {onRestoreText ? (
            <Button variant="ghost" size="sm" disabled={disabled} onPress={onRestoreText}>
              {t("composer.burst.restoreText", { defaultValue: "Restore stashed text" })}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" disabled={disabled || !canUndo} onPress={undo}>
            {t("composer.burst.undo")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || segments.length === 0}
            onPress={clear}
          >
            {t("composer.burst.clear")}
          </Button>
        </View>
      </View>
      {segments.length > 0 ? (
        <ScrollView style={styles.list} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
          {segments.map((segment) => (
            <BurstRow
              key={segment.id}
              segment={segment}
              editing={editingId === segment.id}
              disabled={disabled}
              onStartEdit={setEditingId}
              onStopEdit={stopEditing}
              onEdit={onEdit}
              onRemove={onRemove}
            />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

interface BurstToggleProps {
  enabled: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
  segmentCount: number;
}

function keepEditorFocused(event: MouseEvent) {
  event.preventDefault();
}

// React Native Web only handles Space for buttons. A switch needs to handle it too.
function activateSwitchOnSpace(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== " ") return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat) event.currentTarget.click();
}

// Cancel mouse focus without suppressing the mouse events that paint the pressed highlight.
const webToggleProps = isWeb
  ? { onMouseDown: keepEditorFocused, onKeyDown: activateSwitchOnSpace }
  : null;

export function BurstToggle({ enabled, disabled, onChange, segmentCount }: BurstToggleProps) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const glyph = toolbarGlyphsFor(controlSizingForLayout(compact)).icon;
  const title = t("composer.burst.toggle");
  const unsentCount = t("composer.burst.unsentCount", { count: segmentCount });
  const subtitle = enabled ? unsentCount : t("composer.burst.settingDescription");
  const badge = segmentCount > 99 ? "99+" : segmentCount;
  const showBadge = enabled && segmentCount > 0;
  const toggle = useCallback(() => onChange(!enabled), [enabled, onChange]);
  const accessibilityState = useMemo(() => ({ checked: enabled, disabled }), [enabled, disabled]);
  const renderGlyph = ({ hovered, pressed }: PressableStateCallbackType) => (
    <>
      <ThemedLayers
        size={glyph.size}
        strokeWidth={glyph.strokeWidth}
        uniProps={enabled || hovered || pressed ? foregroundLayers : mutedLayers}
      />
      {showBadge ? (
        <View
          style={styles.toggleBadge}
          pointerEvents="none"
          aria-hidden
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          testID="composer-burst-toggle-badge"
        >
          <Text style={styles.toggleBadgeText}>{badge}</Text>
        </View>
      ) : null}
    </>
  );

  return (
    <Tooltip enabledOnCompactWeb>
      <TooltipTrigger asChild disabled={disabled}>
        <PressHighlight
          {...webToggleProps}
          accessibilityRole="switch"
          accessibilityLabel={enabled ? `${title}, ${unsentCount}` : title}
          accessibilityState={accessibilityState}
          aria-checked={enabled}
          onPress={toggle}
          style={[
            styles.toggle,
            enabled && styles.toggleEnabled,
            disabled && styles.toggleDisabled,
          ]}
          highlightStyle={styles.togglePressed}
          testID="composer-burst-toggle"
        >
          {renderGlyph}
        </PressHighlight>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipTitle}>{title}</Text>
        <Text style={styles.tooltipText}>{subtitle}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  toggle: {
    ...toolbarSlot(),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
  },
  toggleEnabled: {
    backgroundColor: theme.colors.surface3,
  },
  toggleDisabled: {
    opacity: theme.opacity[50],
  },
  togglePressed: {
    backgroundColor: theme.colors.surface2,
  },
  toggleBadge: {
    position: "absolute",
    top: 1,
    right: 1,
    minWidth: 10,
    height: 10,
    paddingHorizontal: 2,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  toggleBadgeText: {
    color: theme.colors.accentForeground,
    fontSize: 8,
    lineHeight: 10,
    fontWeight: theme.fontWeight.bold,
    includeFontPadding: false,
  },
  tooltipTitle: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  tooltipText: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.sm,
  },
  tray: {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[2],
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-between",
    alignItems: "center",
    minHeight: 32,
  },
  count: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  boxLabel: {
    maxWidth: 160,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
  },
  list: {
    maxHeight: { xs: 144, md: 216 },
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    gap: theme.spacing[1],
    paddingVertical: theme.spacing[1],
  },
  editRow: {
    gap: theme.spacing[1],
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    paddingVertical: theme.spacing[1],
  },
  editActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
  },
  content: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  preview: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  attachment: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  input: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    minHeight: 44,
    maxHeight: 96,
    padding: theme.spacing[2],
    textAlignVertical: "top",
  },
}));
