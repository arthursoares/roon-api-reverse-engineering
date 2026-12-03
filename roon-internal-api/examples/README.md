# Roon Internal API Examples

This directory contains both the current facade demo and historical protocol experiments.
Only run scripts against a Core you own and can restart.

## Read-only onboarding

`demo.ts` is the supported starting point. It uses the exported `RoonClient`, connects, and
prints object-graph lookups. It does not dispatch a service method that changes Core state.

```bash
ROON_HOST=192.168.1.50 ROON_SERVER_BROKER_ID=0123456789abcdef0123456789abcdef \
  npx ts-node examples/demo.ts
```

The script validates that `ROON_HOST` is present and that `ROON_SERVER_BROKER_ID` is a 16-byte
hex value before opening a connection. `ROON_BROKER_ID` is accepted as a legacy alias.

## Historical protocol experiments

The remaining scripts preserve capture-driven research and are not maintained onboarding
examples. Their names and old comments do not establish current behavior.

`debug-flow.ts` is a mutation attempt, not a read-only example: after the handshake and schema
request it registers and dispatches `FavoriteOrBan`. Treat its outcome as historical evidence,
not a supported or safe control workflow. Other `favorite-*`, `live-*`, `edit-*`, and
`test-*` scripts may likewise send commands or make assumptions tied to one captured Core.

## Read-only play-history export

### `play-history.ts`
**Status: WORKING** (validated live against a 2.71 Core with a 10,630-play
history: a single-page run and a 150-play multi-page run — newest-first
order, unique play identities, zero unresolvable skips)

Exports the profile's play history, newest first, via
`Library::VirtualHistoryQuery` + per-page `RetainPage`/`ReleasePage`,
printing one JSON line per play (playedAt / artist / title / album /
completionPct / roonTrackId). The header documents the HistoryPlay wire
layout: `Time` is a .NET DateTime int64 (Kind bits + ticks), `HistoryPlayId`
is an opaque stable identity (it must not be interpreted as the play time), and
`TrackBase` is an inline TrackLink carrying the stable TrackId.

```bash
ROON_HOST=192.0.2.10 ROON_SERVER_BROKER_ID=0123456789abcdef0123456789abcdef \
  npx ts-node examples/play-history.ts 50
```

The optional limit must be a non-negative integer (default `50`); `0` reports
the history count without retaining a page. `ROON_BROKER_ID` remains accepted
as a legacy alias for `ROON_SERVER_BROKER_ID`. Run each export with a fresh
client connection so its object graph contains only that query's history.

## Read-only page events

### `page-events.ts`
**Status: WORKING** (validated live against a 2.75 build 1727 Core: two
consecutive unfiltered `VirtualAlbumQuery` runs, pages 0 and 1 each)

Shows how a retained page is delivered: subscribes to the query's `Page`
event, calls `RetainPage(n)`, prints the page's `VirtualQueryElement` oids in
event order and the AlbumLite each `::Data` refers to, then releases the page
once, fire-and-forget. The second run gets the same rows through new elements
without the Core pushing the rows again. See
[Events](../../site/src/content/docs/protocol/events.md).

```bash
ROON_HOST=192.0.2.10 ROON_SERVER_BROKER_ID=0123456789abcdef0123456789abcdef \
  npx ts-node examples/page-events.ts 5 2
```
