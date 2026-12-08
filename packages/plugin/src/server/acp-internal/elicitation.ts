import type { CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { ProviderPermissionResponse } from "../provider.js";

const optionSchema = z.object({
  const: z.string(),
  title: z.string(),
  description: z.string().nullish(),
});
const optionsSchema = z.array(optionSchema).min(1);
const formSchema = z.object({
  type: z.literal("object"),
  properties: z.record(z.string(), z.unknown()),
});
const titledQuestion = z.object({ title: z.string() });
const choiceSchema = z.discriminatedUnion("type", [
  titledQuestion.extend({ type: z.literal("string"), oneOf: optionsSchema }),
  titledQuestion.extend({
    type: z.literal("array"),
    items: z.object({ anyOf: optionsSchema }),
  }),
]);
const textFieldSchema = z.object({ type: z.literal("string") });
const selectionsSchema = z.array(
  z.object({ selected: z.array(z.int().nonnegative()), other: z.string() }),
);

interface ChoiceField {
  key: string;
  otherKey: string | null;
  question: string;
  multiSelect: boolean;
  options: z.infer<typeof optionsSchema>;
}

export function parseQuestionForm(request: CreateElicitationRequest) {
  if (request.mode !== "form") return null;
  const form = formSchema.safeParse(request.requestedSchema);
  if (!form.success) return null;

  const fields: ChoiceField[] = [];
  const consumed = new Set<string>();
  const { properties } = form.data;
  for (const [key, property] of Object.entries(properties)) {
    const choice = choiceSchema.safeParse(property);
    if (!choice.success) continue;
    const companion = `${key}_other`;
    const otherKey = textFieldSchema.safeParse(properties[companion]).success ? companion : null;
    consumed.add(key);
    if (otherKey) consumed.add(otherKey);
    const value = choice.data;
    fields.push({
      key,
      otherKey,
      question: value.title,
      multiSelect: value.type === "array",
      options: value.type === "array" ? value.items.anyOf : value.oneOf,
    });
  }
  if (fields.length === 0 || consumed.size !== Object.keys(properties).length) return null;

  return {
    questions: fields.map(({ question, multiSelect, otherKey, options }) => ({
      question,
      header: question,
      multiSelect,
      allowOther: otherKey !== null,
      options: options.map((option) => ({
        label: option.title,
        ...(option.description ? { description: option.description } : {}),
      })),
    })),
    respond: (response: ProviderPermissionResponse) => answerQuestionForm(fields, response),
  };
}

interface QuestionAnswer {
  response: CreateElicitationResponse;
  answers?: Record<string, string>;
}

function answerQuestionForm(
  fields: ChoiceField[],
  response: ProviderPermissionResponse,
): QuestionAnswer {
  if (response.behavior === "deny") {
    return { response: { action: response.interrupt ? "cancel" : "decline" } };
  }

  const selections = selectionsSchema.parse(response.updatedInput?.answerSelections);
  if (selections.length !== fields.length) throw new Error("Incomplete ACP question answer");
  const content: Record<string, string | string[]> = {};
  const answers = new Map<string, string>();
  for (const [index, field] of fields.entries()) {
    const { selected, other } = selections[index];
    const options = selected.map((optionIndex) => field.options.at(optionIndex));
    const choices = options.flatMap((option) => (option ? [option] : []));
    const invalid =
      choices.length !== selected.length ||
      new Set(selected).size !== selected.length ||
      (!field.multiSelect && selected.length + Number(Boolean(other)) > 1) ||
      (other && !field.otherKey) ||
      (!other && selected.length === 0);
    if (invalid) throw new Error(`Invalid ACP question answer for field '${field.key}'`);

    const values = choices.map((choice) => choice.const);
    if (values.length > 0) content[field.key] = field.multiSelect ? values : values[0];
    if (field.otherKey && other) content[field.otherKey] = other;
    const labels = choices.map((choice) => choice.title);
    if (other) labels.push(other);
    answers.set(field.question, labels.join(", "));
  }
  return { response: { action: "accept", content }, answers: Object.fromEntries(answers) };
}
