# scraping-server

Unified local HTTP and WebSocket server for browser scraping workflows.

## Responsibilities

- accept normalized usage snapshots over HTTP
- preserve historical snapshots in SQLite
- expose latest and history APIs to downstream tools
- broker page-capture commands for the dangerous developer extension

## Storage

The snapshot store is backed by SQLite.

- default local path from the repository root: `.tmp/scraping-server/deterministic.sqlite`
- relative `--store-file` paths are resolved from the repository root, not the invoking shell directory
- access layer: Prisma 8 SQLite (Early Access) with Node’s built-in `node:sqlite`
- supported Node.js versions: `^22.20.0 || ^24.11.0 || >=26.0.0`
- retention model: append-only history plus latest-by-provider queries

The server follows the Prisma CLI's Node.js requirements with a higher
minimum for Node.js 22. Prisma binds numbered SQLite parameters (`?1`),
which fail on Node.js 22.19.0 and work on 22.20.0. On 22.13.x, a timestamp
validation error can even leave a partial update committed. The server
checks the Node.js version before opening the store or creating its
directory, and refuses unsupported versions without changing the file. The
range lives in `src/node-support.ts`, and tests keep it equal to
`engines.node`.

Prisma 8 has no `@prisma/client` or libSQL adapter, and its SQLite support is
Early Access. `@prisma/orm-sqlite` and `@prisma/orm-target-sqlite` are pinned
to `~8.0.1-ea.0` and the other Prisma packages to `~8.0.1`, as the Prisma
8.0.1 release notes ask, because any new Early Access release may break the
API. Upgrade them together and rerun the store compatibility tests.

Back up the SQLite file before upgrading. Startup keeps the existing tables
and index and normalizes Prisma 7 and SQLite timestamps to UTC ISO strings
with milliseconds in one transaction. Prisma 7 with the libSQL adapter wrote
`2025-01-01T01:00:00.123+00:00`, and SQLite’s `CURRENT_TIMESTAMP` default
writes `2025-01-01 01:00:00`; both are accepted. Any other value, such as an
integer epoch that this server never wrote, aborts startup and leaves the
file unchanged. Startup checks every row, so it slows as history grows.
The legacy tables have no Prisma 8 signature, so a missing-signature warning
is expected. Do not run `prisma db update` or `db sign` on these files.

After editing `prisma/contract.prisma`, run `bun run prisma:generate` from
the repository root and commit both `contract.json` and `contract.d.ts`.
Generation does not connect to the store.

## Start

From this package directory:

```sh
bun run build
bun run start -- --store-file .tmp/scraping-server/deterministic.sqlite
```

From the repository root:

```sh
bun run --filter @kitsuyui/browser-extensions-scraping-server build
bun run --filter @kitsuyui/browser-extensions-scraping-server start -- --store-file .tmp/scraping-server/deterministic.sqlite
```

## HTTP API

- `GET /health`
- `GET /api/status`
- `GET /api/providers`
- `GET /api/providers/:providerId`
- `GET /api/snapshots/latest`
- `GET /api/snapshots/history`
- `POST /api/snapshots/ingest`
- `GET /api/dev/clients`
- `POST /api/dev/commands`

## WebSocket API

- `ws://127.0.0.1:3929/ws/dev`

Clients must send `{"type":"hello","protocolVersion":"1",...}` and the server
replies with `{"type":"welcome","protocolVersion":"1",...}`. When versions do
not match, the server sends a `protocol-error` message and closes the socket
instead of silently accepting an incompatible peer.

Used by [scraping-extension-devtools](../scraping-extension-devtools/README.md).

## Dev Command Boundary

`POST /api/dev/commands` is intentionally unauthenticated for local development,
but it is not open to arbitrary web pages.

- browser requests must present an allowed `Origin` (`chrome-extension://...`
  or the local server origin)
- command requests must use `Content-Type: application/json`
- non-browser local clients may omit `Origin`, so local processes still remain
  in the trust boundary

This keeps the endpoint usable for local tooling while blocking blind cross-site
simple requests from unrelated sites opened in the browser.

## Latest Queries

`GET /api/snapshots/latest` accepts:

- `provider`
- `source`
- `rawVersion`
- `accountLabel`

When `provider` is present, the endpoint returns the latest matching snapshot
for that provider or `null`. Without `provider`, it returns the latest matching
snapshot per provider.

## History Queries

`GET /api/snapshots/history` accepts:

- `provider`
- `from`
- `to`
- `limit`

This is the main entry point for time-series analysis such as usage trends over the day.
