import path from 'node:path';

export interface AppConfig {
  host: string;
  port: number;
  dataFile: string;
  modelMain: string;
  geminiApiKey: string | undefined;
  anthropicApiKey: string | undefined;
  exaApiKey: string | undefined;
  allowAgentNow: boolean;
  agentNowRaw: string | undefined;
}

function parsePort(raw: string | undefined): number {
  if (!raw) return 3000;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return 3000;
  }
  return parsed;
}

function defaultModelMain(env: NodeJS.ProcessEnv): string {
  if (env.MODEL_MAIN && env.MODEL_MAIN.trim().length > 0) {
    return env.MODEL_MAIN.trim();
  }
  if (env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim().length > 0) {
    return 'gemini-3.5-flash-lite';
  }
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim().length > 0) {
    return 'claude-sonnet-4-5';
  }
  return 'gemini-3.5-flash-lite';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const geminiApiKey = env.GEMINI_API_KEY?.trim() || undefined;
  const anthropicApiKey = env.ANTHROPIC_API_KEY?.trim() || undefined;
  const exaApiKey = env.EXA_API_KEY?.trim() || undefined;
  const allowAgentNow = env.NODE_ENV === 'test' || env.MINIMI_DEMO_CLOCK === '1';

  return {
    host: env.HOST?.trim() || '127.0.0.1',
    port: parsePort(env.PORT),
    dataFile: path.resolve(process.cwd(), 'data/messages.jsonl'),
    modelMain: defaultModelMain(env),
    geminiApiKey,
    anthropicApiKey,
    exaApiKey,
    allowAgentNow,
    agentNowRaw: env.AGENT_NOW?.trim() || undefined,
  };
}

