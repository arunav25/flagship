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
| `POST /api/v1/flags/:key/kill` | Kill switch. Body `{"reason": string}` (3-500 chars, required). Sets `killed`, `killedReason`, `killedAt`, `killedBy`. |
| `POST /api/v1/flags/:key/revive` | Clear the kill switch. |
| `POST /api/v1/flags/:key/enable` | Set `enabled` to true. |
| `POST /api/v1/flags/:key/disable` | Set `enabled` to false. |

Kill, revive, enable and disable are idempotent: a repeat returns 200 with no version bump. They return 409 on an archived flag. `killedBy` comes from the unauthenticated `X-Actor` header, so treat it as a hint, not proof of identity. The evaluator applies the precedence killed > disabled > rules > fallthrough.

Errors use `{"error":{"code","message","details?"}}`. Validation errors list `details` as `{path, message}`. A boolean flag created without `variants` gets `on=true` and `off=false`.

## Fallthrough and rollouts

A flag has a `fallthrough` serve, set on `POST` and `PATCH`. It is `{"variant":"<key>"}` or `{"rollout":{"bucketBy":"<attribute>","salt":"<text>","weights":[{"variant":"<key>","weight":30},{"variant":"<key>","weight":70}]}}`. If unset, it serves `defaultVariant` and follows it when it changes.

Weights are percentages with at most 2 decimals, they list each variant once, and they sum to exactly 100. Each variant must exist on the flag. Anything else gives 400. `bucketBy` defaults to the context `key`; the evaluator resolves it.

The bucket is the first 48 bits of SHA-256 of `flagKey + "." + salt + "." + unitValue` (empty salt if unset), modulo 10000. Weights take contiguous bucket ranges in declaration order. This hash never changes.

## Targeting rules

A flag has an ordered `rules` list: `{ id?, description?, conditions, serve }`. The first rule whose conditions all match decides what is served. `id` is generated when missing, so a PATCH that sends rules without ids counts as a change. The evaluation context is `{ "key": string, ...attributes }`; attribute values are strings, numbers, booleans, or arrays of those.

A condition is `{ attribute, operator, values }`. It matches if any one value matches. For an array attribute, any element may match.

| Operator | Matches when |
| --- | --- |
| `eq`, `in` | an element strictly equals a value |
| `neq`, `notIn` | no element equals a value (the attribute must exist) |
| `contains`, `startsWith`, `endsWith` | a string contains, starts with, or ends with a value |
| `matches` | a string matches a regex (at most 200 characters, 10 patterns) |
| `gt`, `gte`, `lt`, `lte` | a number compares to a value; strings never match |
| `semverGt`, `semverLt` | a `major.minor.patch[-prerelease]` string compares to a value |
| `exists`, `notExists` | the attribute is present or absent (no `values`) |

A missing attribute matches only `notExists`. Regexes from users can be slow on hostile patterns; the length cap limits this but does not remove it.

## Evaluate

| Route | Notes |
| --- | --- |
| `POST /api/v1/evaluate` | Body `{flagKey, context}`. Returns `{flagKey, variant, value, reason, ruleId?, version}`. 404 for an unknown or archived flag. |
| `POST /api/v1/evaluate/batch` | Body `{context, flagKeys?}` (at most 200 keys). Returns `{items}` in request order, without duplicates. Omit `flagKeys` to evaluate every non-archived flag, sorted by key. An unknown or archived key gives `{flagKey, variant: null, value: null, reason: "NOT_FOUND"}`. |

`reason` is `KILLED` or `DISABLED` (both serve `offVariant`), `RULE_MATCH` (with the rule's `ruleId`), or `FALLTHROUGH`. The first one that applies wins, in that order.

The context is `{key, ...attributes}`: `key` is a string of 1-256 characters, there are at most 64 attributes, strings are at most 1024 characters, and arrays hold at most 50 scalars. Nested objects and `null` give 400.

A rollout buckets by `bucketBy`, or by `key` when unset. If a named `bucketBy` attribute is absent or is an array, the request gets the rollout's first variant and the server logs one warning per flag. The log has the flag key and attribute name, never the value.

Evaluation reads an in-memory cache of flag definitions, loaded at start and refreshed in the same request as every flag write. One process owns the database, so edit the file only while the server is stopped; a restart reloads the cache. Batch without `flagKeys` costs one evaluation per flag.

## Exposures

Add `?track=true` to `POST /api/v1/evaluate` or `/evaluate/batch` to record which variant a unit saw. Responses do not change. `track` must be `true` or `false`, else 400. `NOT_FOUND` is never recorded.

The unit is the rollout's bucketing value, or the context `key` when no rollout decided. If a rollout's `bucketBy` attribute is absent, nothing is recorded. The unit is hashed with SHA-256 before it is buffered, and only the hash is stored. The hash has no salt, so a guessable unit (such as a small integer id) can be reversed by brute force.

Exposures are buffered in memory and written in one transaction every second, at 500 events, and on shutdown. If a write fails, the server logs the count and drops that batch. The same (flag, unit, variant) is recorded once per hour. This memory is lost on restart, so a restart can record a duplicate.

| Route | Notes |
| --- | --- |
| `GET /api/v1/flags/:key/exposures` | Query: `from` (inclusive), `to` (exclusive), ISO 8601, both optional. Returns `{flagKey, from, to, total, uniqueUnits, variants, reasons}`, where `variants` and `reasons` map names to counts. 404 for a key that never existed. |

## Audit history

Every effective create, update, archive, restore, enable, disable, kill and revive writes one event to `audit_events`, in the same transaction as the change. A no-op or a failed request writes nothing. Events are append-only: no route changes or deletes them, and database triggers reject `UPDATE` and `DELETE`. A future purge migration must drop those triggers on purpose.

| Route | Notes |
| --- | --- |
| `GET /api/v1/flags/:key/history` | Events for one flag, newest first. 404 for a key that never existed. Query: `limit` (1-200, default 50), `cursor`. |
| `GET /api/v1/audit` | All events, newest first. Query: `actor`, `action`, `from` (inclusive), `to` (exclusive, ISO 8601), `limit`, `cursor`. |

Both return `{items, nextCursor}`. An event is `{id, flagKey, action, actor, reason, before, after, version, createdAt, diff}`. `before` is `null` on create. `before` and `after` are full flag snapshots, so they keep rule values and the kill reason. `diff` maps each changed field to `{from, to}` and ignores `version` and `updatedAt`. `reason` is set only for `kill`. `actor` comes from `X-Actor` (or `api-key`), so it is a hint, not proof. Flags that existed before the audit migration have no create event.
