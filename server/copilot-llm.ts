/**
 * Ops copilot phrasing pass on Claude Haiku 5.5 (server-only).
 *
 * Credentials: the zero-arg `new Anthropic()` client, which resolves
 * ANTHROPIC_API_KEY or an `ant auth login` profile. No other token is used.
 * The model only rewords the deterministic answer; runCopilot() rejects any
 * output with a number that is not in the tool results and falls back to the
 * fixed Romanian/English text on timeout (1.75 s) or error.
 */
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import * as z from 'zod/v4';
import { LLM_MODEL, type CopilotRephraser } from '../src/engine/copilot-engine.js';

const Rewrite = z.object({
  headline: z.string(),
  bullets: z.array(z.string()),
});

const SYSTEM =
  'You are the Ops copilot for a festival crowd-rebalancing tool. Rewrite the given answer for a busy Ops lead: ' +
  'a one-sentence headline and at most 4 short bullets. Use only numbers that appear in the tool output, copied ' +
  'exactly; never compute, round or invent a number. Keep "estimat"/"modelled" markers on modelled figures.';

let client: Anthropic | null | undefined;

function getClient(): Anthropic | null {
  if (client !== undefined) return client;
  try {
    // timeout + no retries: the copilot must answer within ~1.75 s either way
    client = new Anthropic({ maxRetries: 0, timeout: 1_750 });
  } catch {
    client = null; // no credential configured: deterministic answers only
  }
  return client;
}

export function llmConfigured(): boolean {
  return getClient() !== null;
}

export const rephraseWithClaude: CopilotRephraser = async ({ query, locale, toolDump, timeoutMs }) => {
  const c = getClient();
  if (!c) return null;
  try {
    const res = await c.messages.parse(
      {
        model: LLM_MODEL,
        max_tokens: 1024,
        thinking: { type: 'disabled' },
        output_config: { effort: 'low', format: zodOutputFormat(Rewrite) },
        system: `${SYSTEM} Answer in ${
          locale === 'ro'
            ? 'Romanian. Write decimals with a comma (16,4 not 16.4) and say "blocat" instead of "jam"'
            : 'English'
        }.`,
        messages: [{ role: 'user', content: `Question: ${query}\nTool output: ${toolDump}` }],
      },
      { timeout: timeoutMs },
    );
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return null;
    return res.parsed_output ?? null;
  } catch (err) {
    if (
      err instanceof Anthropic.AuthenticationError ||
      err instanceof Anthropic.PermissionDeniedError ||
      err instanceof Anthropic.CredentialsError // no key or profile: the constructor does not throw, the first request does
    ) {
      client = null; // stop trying until restart; the deterministic answer still works
    }
    return null;
  }
};
