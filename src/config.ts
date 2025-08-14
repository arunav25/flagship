import { z } from 'zod';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  dbPath: string;
  apiKeys: readonly string[];
  logLevel: (typeof LOG_LEVELS)[number];
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly variables: string[],
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Treats empty-string values as unset so defaults apply. */
function withoutEmpty(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z
    .string()
    .regex(/^\d+$/, 'must be an integer')
    .transform(Number)
    .pipe(z.number().int().min(1).max(65535))
    .default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  FLAGSHIP_DB_PATH: z.string().min(1).default('./data/flagship.db'),
  FLAGSHIP_API_KEYS: z.string().optional(),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

/** Validates the environment. Error messages name variables but never echo API keys. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(withoutEmpty(env));
  if (!parsed.success) {
    const variables = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    const lines = parsed.error.issues.map((i) => {
      const name = String(i.path[0]);
      const detail = name === 'FLAGSHIP_API_KEYS' ? 'is invalid' : i.message;
      return `  ${name}: ${detail}`;
    });
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`, variables);
  }
  const e = parsed.data;
  const apiKeys = [
    ...new Set(
      (e.FLAGSHIP_API_KEYS ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k.length > 0),
    ),
  ];
  if (e.NODE_ENV === 'production' && apiKeys.length === 0) {
    throw new ConfigError(
      'Invalid configuration:\n  FLAGSHIP_API_KEYS: required in production (comma-separated list)',
      ['FLAGSHIP_API_KEYS'],
    );
  }
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    dbPath: e.FLAGSHIP_DB_PATH,
    apiKeys,
    logLevel: e.LOG_LEVEL,
  };
}
