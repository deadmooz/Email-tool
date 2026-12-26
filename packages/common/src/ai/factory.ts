import { ConfigError } from "../util";
import { ClaudeAI } from "./claude";
import { MockAI, type AIFault } from "./mock";
import type { AIProvider } from "./port";

/** Mock unless AI_PROVIDER=claude. AI_FAULT is a test-only switch for the mock. */
export function createAI(env: NodeJS.ProcessEnv): AIProvider {
  const provider = env.AI_PROVIDER || "mock";
  if (provider === "mock") return new MockAI((env.AI_FAULT || undefined) as AIFault | undefined);
  if (provider !== "claude") throw new ConfigError("AI_PROVIDER");
  if (!env.ANTHROPIC_API_KEY) throw new ConfigError("ANTHROPIC_API_KEY");
  return ClaudeAI.create(env.ANTHROPIC_API_KEY, env.AI_REFUSAL_FALLBACK !== "off");
}
