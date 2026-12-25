import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';

/** One clarifying question in an ask_user batch. */
interface NormalizedQuestion {
  header: string;
  question: string;
  options: string[];
  multiSelect: boolean;
}

/** Coerce whatever the model passed into a clean 1-3 question batch. */
function normalizeQuestions(
  args: Record<string, unknown>,
): NormalizedQuestion[] {
  const raw = Array.isArray(args.questions)
    ? args.questions
    : // Legacy single-question shape: { question, options, multiSelect }
      args.question
      ? [
          {
            header: args.header,
            question: args.question,
            options: args.options,
            multiSelect: args.multiSelect,
          },
        ]
      : [];

  return (
    raw
      .map((q) => {
        const item = (q ?? {}) as Record<string, unknown>;
        const question = String(item.question || '').trim();
        const options = Array.isArray(item.options)
          ? item.options
              .map((o) => String(o).trim())
              .filter(Boolean)
              .slice(0, 6)
          : [];
        const header =
          String(item.header || '').trim() || question.slice(0, 24);
        return {
          header,
          question,
          options,
          multiSelect: Boolean(item.multiSelect),
        };
      })
      // Only the question text is required. An option-less question is now a
      // real thing to ask — the card gives every question a free-text row of
      // its own, so an open question is answerable in place. It used to be
      // dropped here AND again in the service AND again on the frontend, so
      // relaxing any one of the three alone would have changed nothing.
      .filter((q) => q.question)
      .slice(0, 3)
  );
}

export function createInteractionTools(): AgentToolDefinition[] {
  return [
    {
      name: 'ask_user',
      description:
        'Ask the user 1-3 clarifying questions at once, each with selectable options. The UI renders them as a single panel — multiple questions appear as tabs (like a short wizard). ALWAYS use this instead of writing choices as a bullet/numbered list in your text. Use it only when you genuinely cannot proceed without the user picking. After calling this, STOP and end your turn — wait for the user to reply; do not keep talking or answer your own questions. In a long task (e.g. "make a LinkedIn post about our new hire"), call update_plan first, then this.',
      inputSchema: {
        questions: z
          .array(
            z.object({
              header: z
                .string()
                .describe(
                  'A very short tab label (1-3 words), e.g. "Tone", "Topic", "Format".',
                ),
              question: z
                .string()
                .describe('The full question to ask the user.'),
              options: z
                .array(z.string())
                .optional()
                .describe(
                  '2-6 short, action-oriented option labels to choose from. Omit ONLY for a genuinely open question (a name, a date, a sentence in their own words) — every question also shows a free-text field, so options are for when you can name the likely answers, which is most of the time.',
                ),
              multiSelect: z
                .boolean()
                .optional()
                .describe(
                  'True if the user may pick multiple options for THIS question; omit/false for a single choice.',
                ),
            }),
          )
          .describe(
            'A batch of 1-3 related questions. Prefer batching related questions together rather than asking one at a time across multiple turns.',
          ),
      },
      handler: async (args) => {
        const questions = normalizeQuestions(args);
        if (questions.length === 0) {
          return {
            kind: 'question' as const,
            shown: false,
            questions: [],
            instruction:
              'No valid questions were provided. Ask the user directly in one short line instead.',
          };
        }
        return {
          kind: 'question' as const,
          shown: true,
          questions,
          // Worded for what the card actually shows. "Clickable options" was
          // true of every question until one could be asked without any, and
          // a model told its open question is on screen as options may well
          // re-ask it in prose with a list.
          instruction: questions.some((q) => q.options.length === 0)
            ? 'The question(s) are now displayed to the user, each with a field to type into and any options you gave. End your turn now and wait for their reply.'
            : 'The question(s) are now displayed to the user as clickable options. End your turn now and wait for their reply.',
        };
      },
    },
  ];
}
