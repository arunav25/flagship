# flagship
Feature flag and experimentation service with deterministic rollouts, targeting rules, kill switches, and audit history.

## Development

Requires Node 22.13 or newer (see `.nvmrc`).

```
npm ci
npm run dev        # tsx watch
npm run typecheck
npm run lint
npm test
npm run build      # emits dist/
npm start          # node dist/server.js
```

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | Integer from 1 to 65535. |
| `HOST` | `0.0.0.0` | This address exposes the service on all interfaces. Use `127.0.0.1` for local-only use. |
| `FLAGSHIP_DB_PATH` | `./data/flagship.db` | SQLite file. `:memory:` is allowed. |
| `FLAGSHIP_API_KEYS` | none | Comma-separated. Required when `NODE_ENV=production`. API key auth arrives in a later task. |
| `LOG_LEVEL` | `info` | One of fatal, error, warn, info, debug, trace, silent. |

The service uses the built-in `node:sqlite` module. Node can print an `ExperimentalWarning` for it. This is expected.

`GET /health` returns `{"status":"ok","version":"<version>"}` and needs no auth.
