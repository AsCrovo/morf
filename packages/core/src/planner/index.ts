import { ZodError } from 'zod';

import type {
  ExecutionPlan,
  HardwareCapabilityReport,
  MediaProbeSummary,
} from '../schema/index.js';
import { ExecutionPlanSchema } from '../schema/index.js';
import { buildPlannerMessages } from './prompt.js';
import type { LLMClient } from './providers.js';

export interface GeneratePlanInput {
  files: MediaProbeSummary[];
  hardware: HardwareCapabilityReport;
  userPrompt: string;
}

/**
 * Extract the first complete JSON object from model text, tolerating markdown
 * code fences and leading/trailing prose.
 */
export function extractJsonObject(text: string): string {
  const trimmed = text.trim();

  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
  const candidate = fenced?.[1] !== undefined ? fenced[1].trim() : trimmed;

  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify(parsed);
    }
  } catch {
    // fall through to scanner
  }

  // Scan for the first balanced {...} block outside of string literals.
  const start = candidate.indexOf('{');
  if (start === -1) {
    throw new Error('No JSON object found in model response.');
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i] as string;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const slice = candidate.slice(start, i + 1);
        // Validate it is parseable now; if not, keep scanning for a later block.
        try {
          const parsed: unknown = JSON.parse(slice);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return slice;
          }
        } catch {
          // continue scanning
        }
      }
    }
  }
  throw new Error('No valid JSON object found in model response.');
}

function formatSchemaError(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
      .join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Generate and validate an ExecutionPlan. One automatic correction retry is
 * performed when the model output fails JSON extraction or Zod validation.
 */
export async function generatePlan(client: LLMClient, input: GeneratePlanInput): Promise<ExecutionPlan> {
  const messages = buildPlannerMessages(input);
  let lastError = '';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const requestMessages =
      attempt === 0
        ? messages
        : [
            ...messages,
            {
              role: 'assistant' as const,
              content: 'The previous response was invalid and must be corrected.',
            },
            {
              role: 'user' as const,
              content: `Your previous response was invalid. Error: ${lastError}\nReturn a corrected ExecutionPlan JSON object that satisfies the schema exactly. Do not include prose or code fences.`,
            },
          ];

    let rawText: string;
    try {
      const result = await client.generateStructured<unknown>({
        messages: requestMessages,
        schema: ExecutionPlanSchema,
        schemaName: 'morf_execution_plan',
        schemaDescription: 'A Morf FFmpeg execution plan',
      });
      // Providers may return already-parsed objects or raw text.
      if (typeof result === 'string') {
        rawText = extractJsonObject(result);
      } else {
        rawText = JSON.stringify(result);
      }
    } catch (error) {
      // A provider throw may already be a validation failure; retry once.
      lastError = formatSchemaError(error);
      continue;
    }

    try {
      const parsed: unknown = JSON.parse(rawText);
      return ExecutionPlanSchema.parse(parsed);
    } catch (error) {
      lastError = formatSchemaError(error);
    }
  }

  throw new Error(`Failed to produce a valid ExecutionPlan after retry: ${lastError}`);
}
