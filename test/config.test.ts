import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig({})).toEqual({
      nodeEnv: 'development',
      port: 3000,
      host: '0.0.0.0',
      dbPath: './data/flagship.db',
      apiKeys: [],
      logLevel: 'info',
    });
  });

  it('accepts overrides and :memory:', () => {
    const c = loadConfig({ PORT: '3999', HOST: '127.0.0.1', FLAGSHIP_DB_PATH: ':memory:', LOG_LEVEL: 'debug' });
    expect(c).toMatchObject({ port: 3999, host: '127.0.0.1', dbPath: ':memory:', logLevel: 'debug' });
  });

  it('treats empty strings as unset and de-duplicates keys', () => {
    const c = loadConfig({ PORT: '', HOST: '', FLAGSHIP_DB_PATH: '', FLAGSHIP_API_KEYS: 'a,b,a' });
    expect(c).toMatchObject({ port: 3000, host: '0.0.0.0', dbPath: './data/flagship.db', apiKeys: ['a', 'b'] });
  });

  it.each(['abc', '3000abc', '0', '65536', '-1', '1.5'])('rejects PORT=%j and names PORT', (port) => {
    expect(() => loadConfig({ PORT: port })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: port })).toThrow(ConfigError);
  });

  it('rejects an invalid LOG_LEVEL', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'loud' })).toThrow(/LOG_LEVEL/);
  });

  it('splits and trims API keys, dropping empties', () => {
    expect(loadConfig({ FLAGSHIP_API_KEYS: ' a , b,,c ' }).apiKeys).toEqual(['a', 'b', 'c']);
  });

  it('requires API keys in production', () => {
    for (const keys of [undefined, '', ' , ']) {
      expect(() => loadConfig({ NODE_ENV: 'production', FLAGSHIP_API_KEYS: keys })).toThrow(/FLAGSHIP_API_KEYS/);
    }
    expect(loadConfig({ NODE_ENV: 'production', FLAGSHIP_API_KEYS: 'short' }).apiKeys).toEqual(['short']);
  });

  it('drops empty entries between keys', () => {
    expect(loadConfig({ FLAGSHIP_API_KEYS: 'a,,b' }).apiKeys).toEqual(['a', 'b']);
  });

  it('reports the variables that failed', () => {
    const fail = (env: NodeJS.ProcessEnv) => {
      try {
        loadConfig(env);
      } catch (err) {
        return err as ConfigError;
      }
      throw new Error('expected loadConfig to throw');
    };
    expect(fail({ PORT: 'abc' }).variables).toEqual(['PORT']);
    expect(fail({ PORT: 'abc', LOG_LEVEL: 'loud' }).variables).toEqual(['PORT', 'LOG_LEVEL']);
  });

  it('defaults NODE_ENV to development and rejects unknown values', () => {
    expect(loadConfig({}).nodeEnv).toBe('development');
    expect(() => loadConfig({ NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });

  it('never echoes API key values in errors', () => {
    const secret = 'super-secret-key-value';
    expect(() => loadConfig({ PORT: 'abc', FLAGSHIP_API_KEYS: secret })).toThrow(/PORT/);
    try {
      loadConfig({ PORT: 'abc', FLAGSHIP_API_KEYS: secret });
    } catch (err) {
      expect((err as Error).message).not.toContain(secret);
    }
  });
});
