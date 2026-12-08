import { ObjectGraph, PropertyType } from './objects';
import { RoonEvent, ServerCmd, pageElementOids } from './events';
import { encodeRequest, FrameParser } from './frame';
import { BinaryWriter } from './writer';
import { writeFlexInt } from './flex';

// Verbatim server frame bodies from a live Core (2.73), captured on a
// PageSize-5 VirtualAlbumLiteQuery (oid 3073646): RetainPage(0) is followed by
// DEFEVENT 174 "...VirtualAlbumLiteQuery::Page", then an EVENT carrying page 0
// and its five VirtualQueryElement oids in page order.
const LIVE_DEFEVENT = Buffer.from(
  '812e2e536f6f6c6f6f732e42726f6b65722e4170692e5669727475616c416c62756d4c69746551756572793a3a50616765',
  'hex'
);
const LIVE_EVENT = Buffer.from('81bbcc6e812e00150581bbce5b81bbce6881bbce6f81bbce7681bbcf03', 'hex');
const LIVE_QUERY = 3073646n;
const LIVE_ELEMENTS = [3073883n, 3073896n, 3073903n, 3073910n, 3073923n];
const PAGE_NAME = 'Sooloos.Broker.Api.VirtualAlbumLiteQuery::Page';

function feed(g: ObjectGraph, ...packets: Buffer[]) {
  for (const p of packets) for (const f of new FrameParser().push(p)) g.ingest(f);
}
const frame = (cmd: number, body: Buffer) => encodeRequest(cmd, body, null);
const defEvent = (id: number, name: string) =>
  frame(ServerCmd.DEFEVENT, new BinaryWriter().flexInt(id).string(name).toBuffer());
const event = (target: bigint, id: number, args: Buffer) =>
  frame(ServerCmd.EVENT, Buffer.concat([new BinaryWriter().long(target).flexInt(id).toBuffer(), args]));
/** Page args: int page, then IList<T> length-prefixed: len, count, count × Object(ref). Oids 0/1 are the Object codec's null/inline markers, so fixtures use larger ones. */
function pageArgs(page: number, oids: bigint[]): Buffer {
  const list = new BinaryWriter().integer(oids.length);
  for (const o of oids) list.long(o);
  const body = list.toBuffer();
  return Buffer.concat([new BinaryWriter().integer(page).integer(body.length).toBuffer(), body]);
}
function defType(typeId: number, name: string, members: [string, PropertyType][]): Buffer {
  const w = new BinaryWriter().flexInt(typeId).string(name).flexInt(members.length);
  for (const [mn, pt] of members) {
    w.string(mn);
    const tmp: number[] = [];
    writeFlexInt(tmp, pt);
    w.bytes(tmp);
  }
  return frame(7, w.toBuffer());
}
function collect(g: ObjectGraph): RoonEvent[] {
  const seen: RoonEvent[] = [];
  g.events.on((e) => seen.push(e));
  return seen;
}

describe('EventTable (DEFEVENT / EVENT)', () => {
  test('decodes the live Page event: target, name, page and ordered element refs', () => {
    const g = new ObjectGraph();
    const seen = collect(g);
    feed(g, frame(ServerCmd.DEFEVENT, LIVE_DEFEVENT), frame(ServerCmd.EVENT, LIVE_EVENT));
    expect(g.events.nameOf(174)).toBe(PAGE_NAME);
    expect(seen).toHaveLength(1);
    const [e] = seen;
    expect(e.target).toBe(LIVE_QUERY);
    expect(e.remoteId).toBe(174);
    expect(e.name).toBe(PAGE_NAME);
    expect(e.member).toBe('Page');
    expect(e.payload).toMatchObject({ kind: 'page', page: 0 });
    expect(pageElementOids(e.payload)).toEqual(LIVE_ELEMENTS);
  });

  test('event frames never enter the object table', () => {
    const g = new ObjectGraph();
    feed(g, frame(ServerCmd.DEFEVENT, LIVE_DEFEVENT), frame(ServerCmd.EVENT, LIVE_EVENT));
    expect(g.objects.size).toBe(0);
    expect(g.types.size).toBe(0);
  });

  test('an EVENT whose DEFEVENT was missed is delivered unnamed with its raw bytes', () => {
    const g = new ObjectGraph();
    const seen = collect(g);
    feed(g, frame(ServerCmd.EVENT, LIVE_EVENT));
    expect(seen[0]).toMatchObject({ target: LIVE_QUERY, remoteId: 174, name: undefined, member: undefined });
    expect(seen[0].payload).toEqual({ kind: 'raw', bytes: LIVE_EVENT.subarray(6) });
    // Once defined, the same id decodes.
    feed(g, frame(ServerCmd.DEFEVENT, LIVE_DEFEVENT), frame(ServerCmd.EVENT, LIVE_EVENT));
    expect(seen[1].payload.kind).toBe('page');
  });

  test('an event with no known argument layout keeps its bytes', () => {
    const g = new ObjectGraph();
    const seen = collect(g);
    const args = Buffer.from([0x01, 0x02, 0x03]);
    feed(g, defEvent(9, 'Sooloos.Broker.Api.Zone::SomethingChanged'), event(42n, 9, args));
    expect(seen[0]).toMatchObject({ member: 'SomethingChanged', payload: { kind: 'raw', bytes: args } });
  });

  test('a Page event on a type that is not a Virtual*Query keeps its raw bytes', () => {
    const g = new ObjectGraph();
    const seen = collect(g);
    const args = pageArgs(0, [101n]);
    feed(
      g,
      defEvent(5, 'Sooloos.Broker.Api.Zone::Page'),
      defEvent(6, 'Sooloos.Broker.Api.VirtualQuery<Sooloos.Broker.Api.TrackLite>::Page'),
      event(9n, 5, args),
      event(9n, 6, args)
    );
    expect(seen[0].payload).toEqual({ kind: 'raw', bytes: args });
    expect(pageElementOids(seen[1].payload)).toEqual([101n]);
  });

  test('overlapping targets: one event id, two queries, listeners see only their own', () => {
    const g = new ObjectGraph();
    const a: RoonEvent[] = [];
    const b: RoonEvent[] = [];
    const all = collect(g);
    g.events.onTarget(100n, (e) => a.push(e));
    g.events.onTarget(200n, (e) => b.push(e));
    feed(
      g,
      defEvent(5, PAGE_NAME),
      event(100n, 5, pageArgs(0, [11n, 12n])),
      event(200n, 5, pageArgs(0, [21n])),
      event(100n, 5, pageArgs(1, [13n]))
    );
    expect(a.map((e) => [e.payload.kind === 'page' && e.payload.page, pageElementOids(e.payload)])).toEqual([
      [0, [11n, 12n]],
      [1, [13n]],
    ]);
    expect(b.map((e) => pageElementOids(e.payload))).toEqual([[21n]]);
    expect(all).toHaveLength(3);
  });

  test('ElementAdded / ElementRemoved payloads use the Object encoding: ref, inline struct, null', () => {
    const g = new ObjectGraph();
    const seen = collect(g);
    const Q = 'Sooloos.Broker.Api.Query<Sooloos.Broker.Api.AlbumLite>';
    const inline = new BinaryWriter().flexInt(1).string('Saudades').flexInt(0).toBuffer();
    feed(
      g,
      defType(30, 'Sooloos.Broker.Api.AlbumLite', [['Title', PropertyType.String]]),
      defEvent(1, `${Q}::ElementAdded`),
      defEvent(2, `${Q}::ElementRemoved`),
      event(7n, 1, new BinaryWriter().long(555n).toBuffer()),
      event(7n, 2, Buffer.concat([new BinaryWriter().long(1).integer(30).integer(inline.length).toBuffer(), inline])),
      event(7n, 2, new BinaryWriter().long(0).toBuffer())
    );
    expect(seen.map((e) => [e.member, e.payload])).toEqual([
      ['ElementAdded', { kind: 'element', element: { $ref: 555n } }],
      ['ElementRemoved', { kind: 'element', element: { $type: 'Sooloos.Broker.Api.AlbumLite', Title: 'Saudades' } }],
      ['ElementRemoved', { kind: 'element', element: null }],
    ]);
  });

  test('notifications leave Populate-driven membership alone', () => {
    const g = new ObjectGraph();
    const Q = 'Sooloos.Broker.Api.Query<Sooloos.Broker.Api.AlbumLite>';
    // Query<T> PUSHOBJ: count property (index 1) = 1, terminator, then one item ref.
    const push = new BinaryWriter().long(7).flexInt(31).flexInt(1).integer(1).flexInt(0).long(900).toBuffer();
    feed(g, defType(31, Q, []), frame(3, push));
    const before = JSON.parse(JSON.stringify(g.getObject(7n)!.fields, (_, v) => (typeof v === 'bigint' ? `${v}` : v)));
    feed(
      g,
      defEvent(1, `${Q}::ElementAdded`),
      defEvent(2, `${Q}::ElementRemoved`),
      defEvent(3, `${Q}::Page`),
      event(7n, 1, new BinaryWriter().long(901).toBuffer()),
      event(7n, 2, new BinaryWriter().long(900).toBuffer()),
      event(7n, 3, pageArgs(0, [902n]))
    );
    const after = JSON.parse(JSON.stringify(g.getObject(7n)!.fields, (_, v) => (typeof v === 'bigint' ? `${v}` : v)));
    expect(after).toEqual(before);
    expect(before).toEqual({ $count: 1, $items: [{ $ref: '900' }] });
  });

  test('a malformed Page is surfaced, not thrown, and later frames still decode', () => {
    const g = new ObjectGraph();
    const seen = collect(g);
    const good = pageArgs(0, [101n, 102n, 103n]);
    feed(g, defEvent(5, PAGE_NAME), event(9n, 5, good.subarray(0, good.length - 2)), event(9n, 5, good));
    expect(seen[0].payload).toMatchObject({ kind: 'malformed', error: expect.stringMatching(/truncated/) });
    // A list whose count promises more elements than its length holds.
    const short = Buffer.concat([new BinaryWriter().integer(0).integer(2).integer(3).toBuffer(), Buffer.from([0x05])]);
    feed(g, event(9n, 5, short));
    expect(seen[2].payload).toMatchObject({ kind: 'malformed', error: expect.stringMatching(/1\/3 elements/) });
    expect(pageElementOids(seen[1].payload)).toEqual([101n, 102n, 103n]);
  });

  test('lifetime: unsubscribe, releaseTarget, and reset', () => {
    const g = new ObjectGraph();
    const got: string[] = [];
    const off = g.events.onTarget(9n, () => got.push('a'));
    g.events.onTarget(9n, () => got.push('b'));
    feed(g, defEvent(5, PAGE_NAME), event(9n, 5, pageArgs(0, [])));
    off();
    feed(g, event(9n, 5, pageArgs(1, [])));
    g.events.releaseTarget(9n);
    feed(g, event(9n, 5, pageArgs(2, [])));
    expect(got).toEqual(['a', 'b', 'b']);
    // A new connection redefines its ids: after reset, the old definition is gone.
    const seen = collect(g);
    g.events.reset();
    const later = collect(g);
    feed(g, event(9n, 5, pageArgs(3, [])));
    expect(seen).toHaveLength(0);
    expect(later[0].name).toBeUndefined();
  });

  test('a throwing listener does not stop delivery to the others', () => {
    const g = new ObjectGraph();
    const errors: unknown[] = [];
    g.events.onListenerError = (err) => errors.push(err);
    g.events.on(() => {
      throw new Error('boom');
    });
    const seen = collect(g);
    feed(g, frame(ServerCmd.DEFEVENT, LIVE_DEFEVENT), frame(ServerCmd.EVENT, LIVE_EVENT));
    expect(seen).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  test('waitFor resolves on the first matching event and times out otherwise', async () => {
    const g = new ObjectGraph();
    feed(g, defEvent(5, PAGE_NAME));
    const page1 = g.events.waitFor(9n, (e) => e.payload.kind === 'page' && e.payload.page === 1, 1000);
    feed(g, event(9n, 5, pageArgs(0, [301n])), event(9n, 5, pageArgs(1, [302n])));
    expect(pageElementOids((await page1).payload)).toEqual([302n]);
    await expect(g.events.waitFor(9n, () => true, 10)).rejects.toThrow(/within 10 ms/);
  });

  test('a pending waitFor rejects at once on releaseTarget or reset', async () => {
    const g = new ObjectGraph();
    const released = g.events.waitFor(9n, () => true, 60_000);
    const other = g.events.waitFor(8n, () => true, 60_000);
    g.events.releaseTarget(9n);
    await expect(released).rejects.toThrow(/object 9 released/);
    g.events.reset();
    await expect(other).rejects.toThrow(/connection closed/);
    // Nothing is left behind: a later event reaches no stale waiter, and jest sees no open timers.
    feed(g, defEvent(5, PAGE_NAME), event(8n, 5, pageArgs(0, [])));
  });
});
