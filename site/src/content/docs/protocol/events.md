---
title: Events
description: DEFEVENT and EVENT frames, how a VirtualQuery delivers a retained page through its Page event, and how long event listeners should live.
sidebar:
  order: 5
---

Besides pushing objects, the Core fires **events** on objects it has pushed. The SDK decodes
them in `src/proto/events.ts` (`ObjectGraph.events`) and delivers them as notifications.
They never change the object graph.

Evidence: verbatim frames from read-only live probes on Core 2.73 and on **2.75 build 1727**
(`examples/page-events.ts`). The `ElementAdded`/`ElementRemoved` details are static analysis of
Roon 2.74 build 1716, recorded in
[#36](https://github.com/arthursoares/roon-api-reverse-engineering/issues/36).

## Frames

Both are server → client requests (`RemotingClientV2.OnRequestReceived`):

| cmd | name | body |
|---|---|---|
| 8 | `DEFEVENT` | `flexInt(remoteEventId)` + `string("<DeclaringType>::<Event>")` |
| 2 | `EVENT` | `flexLong(target oid)` + `flexInt(remoteEventId)` + event arguments |

A remote id means nothing without the `DEFEVENT` that named it. The Core sends each
definition **once per connection**, just before the first event that uses it, so the table has
to be listening from the start of the session. The official client maps the name to its own
local id (`RemoteQueryProxy` uses local 10001/10002 for `ElementAdded`/`ElementRemoved`). The
SDK maps by name, which is what that mapping is keyed on. An `EVENT` whose definition was
missed is still delivered, but unnamed and with raw argument bytes.

Arguments are decoded by declaring type and event name:

| Event | Arguments | Payload |
|---|---|---|
| `Page` on a `Virtual*Query` type | `int page` + `IList<VirtualQueryElement<T>>`: `flexInt(len)`, `flexInt(count)`, `count` × Object | `{ kind: 'page', page, elements }` |
| `ElementAdded`, `ElementRemoved` | one `T` in the Object (GetObject) encoding | `{ kind: 'element', element }` |
| anything else (including `Page` on any other type) | not decoded | `{ kind: 'raw', bytes }` |

A known layout that fails to decode is delivered as `{ kind: 'malformed', error, bytes }`,
not dropped.

## How a retained page is delivered

`RetainPage(n)` on a `Virtual*Query` makes the Core:

1. push a fresh `VirtualQueryElement<T>` for each row on page n. Each has `::Data`, a ref to
   the row (for example an `AlbumLite`). Rows the connection doesn't hold yet are pushed too.
2. fire `Page(query, n, elements)` on the query: the page's membership, **in order**.

The event is the membership. Two consecutive unfiltered `VirtualAlbumQuery` runs with
`PageSize` 5 on one 2.75 connection, pages 0 and 1 each:

| run | page | Page event after the `RetainPage` reply | new objects in the graph | rows |
|---|---|---|---|---|
| 1 | 0 | 8 ms | 68 | 5 AlbumLites |
| 1 | 1 | 2 ms | 55 | 5 AlbumLites |
| 2 | 0 | 1 ms | 5 (the elements only) | the same 5 AlbumLites |
| 2 | 1 | 1 ms | 5 (the elements only) | the same 5 AlbumLites |

Both runs used remote event id 174 (the 2.73 probe saw 174 too). Don't rely on that: ids are
per connection.

On the second run the Core pushes no rows, because the connection already holds them. A
consumer that finds a page's rows by type scan or by graph diff gets nothing there (or the
wrong rows on a busy connection). The `Page` event names them directly. This is
[Object lifetime](/protocol/object-lifetime/) rule 4 ("attribute results by membership"), with the
membership coming from the Core.

The query's `$items` stays empty throughout. The 2026-06-12 search notes saw `RetainPage`
succeed with no `UPDATEOBJ` to the query, and the official client's session receive exactly
one `EVENT`. That fits this path if that session retained one page; re-decoding that capture's
`EVENT` would settle it. This page doesn't trace the `Sections` / `VirtualQuerySection` route,
and `searchAlbums` is unchanged.

```ts
const page0 = roon.graph.events.waitFor(
  queryOid,
  (e) => e.member === 'Page' && e.payload.kind === 'page' && e.payload.page === 0,
  5000,
);
const r = await roon.remoting.callMethod(queryOid, SIG_RETAIN_PAGE, buildArgs([Arg.int(0)]));
if (!r.success) throw new Error(r.status);
try {
  for (const oid of pageElementOids((await page0).payload)) {
    // graph.getObject(oid)?.fields['…::Data'] → the row
  }
} finally {
  roon.remoting.callMethodNoReply(queryOid, SIG_RELEASE_PAGE, buildArgs([Arg.int(0)]));
}
```

Subscribe **before** the call that triggers the event. Past events are not replayed.

## `ElementAdded` / `ElementRemoved`

From the 2.74 code (#36): `RemoteQueryProxy.NotifyEvent` fires its handler **without changing
the backing list**, and `Populate` replaces the list separately. The SDK does the same: these
events don't touch a collection's `$items`, which stays whatever the last `PUSHOBJ`/`UPDATEOBJ`
sent. Neither event has been observed live yet.

## Listener lifetime

- **Definitions** live for the connection. `RoonClient.close()` calls `events.reset()`, which
  drops definitions and listeners.
- **Per-object listeners** (`events.onTarget(oid, fn)`) belong to whoever owns that object. Drop
  them (`unsubscribe()` or `events.releaseTarget(oid)`) at the point where the object is
  released. Without `GCOBJS` (see [Object lifetime](/protocol/object-lifetime/)) that point is the
  disconnect. Once an ownership model exists, it is the same point at which `GCOBJS` would
  release the object.
- `waitFor` removes its listener when it resolves or times out. If `releaseTarget(oid)` or
  `reset()` runs first, it rejects at once, so `close()` leaves no timer running.
- A listener that throws goes to `events.onListenerError`, which does nothing by default. The
  frame loop and the other listeners keep running.
