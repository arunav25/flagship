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
| `FLAGSHIP_API_KEYS` | none | Comma-separated. Required when `NODE_ENV=production`. Clients send `Authorization: Bearer <key>`. |
| `LOG_LEVEL` | `info` | One of fatal, error, warn, info, debug, trace, silent. |

The service uses the built-in `node:sqlite` module. Node can print an `ExperimentalWarning` for it. This is expected.

`GET /health` returns `{"status":"ok","version":"<version>"}` and needs no auth.

## Flags API

Every `/api/v1` route needs `Authorization: Bearer <key>` with a key from `FLAGSHIP_API_KEYS`. Otherwise it returns 401. With no keys configured, every request gets 401. The optional `X-Actor` header names the caller (default `api-key`).

| Route | Purpose |
| --- | --- |
| `POST /api/v1/flags` | Create. 409 if the key exists, archived keys included. `enabled` can be set here only (default `false`). |
| `GET /api/v1/flags` | List by key. Query: `tag`, `enabled`, `includeArchived`, `limit` (1-200, default 50), `cursor`. Returns `{items, nextCursor}`. |
| `GET /api/v1/flags/:key` | Read one flag, archived ones too. |
| `PATCH /api/v1/flags/:key` | Edit. Needs the current `version`; a stale one gives 409. `key`, `type` and `enabled` cannot change. An archived flag gives 409. |
| `DELETE /api/v1/flags/:key` | Archive (soft delete). |
| `POST /api/v1/flags/:key/restore` | Restore an archived flag. |

Errors use `{"error":{"code","message","details?"}}`. Validation errors list `details` as `{path, message}`. A boolean flag created without `variants` gets `on=true` and `off=false`.

## Fallthrough and rollouts

A flag has a `fallthrough` serve, set on `POST` and `PATCH`. It is `{"variant":"<key>"}` or `{"rollout":{"bucketBy":"<attribute>","salt":"<text>","weights":[{"variant":"<key>","weight":30},{"variant":"<key>","weight":70}]}}`. If unset, it serves `defaultVariant` and follows it when it changes.

Weights are percentages with at most 2 decimals, they list each variant once, and they sum to exactly 100. Each variant must exist on the flag. Anything else gives 400. `bucketBy` defaults to the context `key`; the evaluator resolves it.

The bucket is the first 48 bits of SHA-256 of `flagKey + "." + salt + "." + unitValue` (empty salt if unset), modulo 10000. Weights take contiguous bucket ranges in declaration order. This hash never changes.
