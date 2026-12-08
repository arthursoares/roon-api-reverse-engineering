/**
 * EventTable — DEFEVENT (server cmd 8) and EVENT (server cmd 2) decoding.
 *
 * Ported from RemotingClientV2.OnDefineEvent / OnEvent (Roon.Broker.Remoting):
 *
 *   DEFEVENT  flexInt(remoteEventId) + string("<DeclaringType>::<Event>")
 *   EVENT     flexLong(target oid) + flexInt(remoteEventId) + event arguments
 *
 * The remote id is only meaningful through the DEFEVENT that named it, and the
 * Core sends each definition once per connection, so the table must be
 * listening from the first frame of a session. The official client maps the
 * name to its own LOCAL id (RemoteQueryProxy's ElementAdded/ElementRemoved
 * are local 10001/10002); here the mapping is by name, which is what the
 * official mapping is keyed on.
 *
 * Events are NOTIFICATIONS. Nothing here changes the object graph: a query's
 * membership stays whatever Populate (PUSHOBJ/UPDATEOBJ) last sent, exactly
 * like RemoteQueryProxy.NotifyEvent, which fires its handler without touching
 * the backing list.
 *
 * Lifetime: definitions live for the connection. Listeners bound to a target
 * object should be dropped when that object is released (`releaseTarget`) —
 * the same ownership point as GCOBJS (see docs/events.md).
 */
import type { ObjRef } from './objects';
import { BinaryReader } from './reader';

/** Server → client remoting commands carried by this table. */
export const ServerCmd = { EVENT: 2, DEFEVENT: 8 } as const;

/** Decoded event arguments. The decoder is chosen by the event's declaring type and member name. */
export type EventPayload =
  /** `VirtualQuery::Page(VirtualQuery, int page, IList<VirtualQueryElement>)`: page n's elements, in order. */
  | { kind: 'page'; page: number; elements: unknown[] }
  /** `ElementAdded` / `ElementRemoved`: one T, serialized with the Object (GetObject) encoding. */
  | { kind: 'element'; element: unknown }
  /** An event with no known argument layout (or no DEFEVENT): the raw argument bytes. */
  | { kind: 'raw'; bytes: Buffer }
  /** A known layout whose bytes did not decode; never silently dropped. */
  | { kind: 'malformed'; error: string; bytes: Buffer };

export interface RoonEvent {
  /** The object the event fired on (e.g. the VirtualAlbumLiteQuery). */
  target: bigint;
  /** The Core's id for this event on this connection. */
  remoteId: number;
  /** `"<DeclaringType>::<Event>"` from DEFEVENT; undefined if no definition was seen. */
  name: string | undefined;
  /** The part after `::` (e.g. `"Page"`); undefined if no definition was seen. */
  member: string | undefined;
  payload: EventPayload;
}

export type EventListener = (event: RoonEvent) => void;

/** Reads one Object-encoded value (marker 0 = null, 1 = inline struct, else a ref). */
export type ObjectReader = (r: BinaryReader) => unknown;

export class EventTable {
  private readonly names = new Map<number, string>();
  private readonly listeners = new Set<EventListener>();
  private readonly byTarget = new Map<string, Set<EventListener>>();
  /** Outstanding waitFor promises, so reset/releaseTarget can reject them at once. */
  private readonly waiters = new Set<{ target: string; fail: (err: Error) => void }>();

  /**
   * Called when a listener throws; the frame loop and the other listeners keep
   * going either way. Does nothing by default: assign it to log or rethrow.
   */
  onListenerError: (err: unknown, event: RoonEvent) => void = () => {};

  constructor(private readonly readObject: ObjectReader) {}

  /** Event name for a remote id, if its DEFEVENT has arrived. */
  nameOf(remoteId: number): string | undefined {
    return this.names.get(remoteId);
  }

  /** Feed one inbound server frame. Returns true if it was DEFEVENT or EVENT. */
  ingest(frame: { isResponse: boolean; cmd: number; body: Uint8Array }): boolean {
    if (frame.isResponse) return false;
    if (frame.cmd === ServerCmd.DEFEVENT) {
      const r = new BinaryReader(Uint8Array.from(frame.body));
      const id = r.flexInt();
      const name = r.string();
      if (r.pos <= r.buf.length && name != null) this.names.set(id, name);
      return true;
    }
    if (frame.cmd === ServerCmd.EVENT) {
      const r = new BinaryReader(Uint8Array.from(frame.body));
      const target = r.flexLong();
      const remoteId = r.flexInt();
      if (r.pos > r.buf.length) return true; // header itself truncated: nothing to address
      const name = this.names.get(remoteId);
      const sep = name?.lastIndexOf('::') ?? -1;
      const member = name && sep >= 0 ? name.slice(sep + 2) : undefined;
      const declaringType = name && sep >= 0 ? name.slice(0, sep) : undefined;
      const args = Buffer.from(r.buf.subarray(r.pos));
      this.dispatch({ target, remoteId, name, member, payload: this.decodeArgs(declaringType, member, args) });
      return true;
    }
    return false;
  }

  /** Every event on the connection. Returns an unsubscribe function. */
  on(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Events fired on one object. Returns an unsubscribe function. */
  onTarget(target: bigint, listener: EventListener): () => void {
    const key = target.toString();
    let set = this.byTarget.get(key);
    if (!set) this.byTarget.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size && this.byTarget.get(key) === set) this.byTarget.delete(key);
    };
  }

  /**
   * Drop every listener bound to `target` — call when the object is released.
   * A pending `waitFor` on it rejects straight away.
   */
  releaseTarget(target: bigint): void {
    const key = target.toString();
    this.byTarget.delete(key);
    for (const w of [...this.waiters]) {
      if (w.target === key) w.fail(new Error(`object ${target} released before a matching event`));
    }
  }

  /**
   * Resolve with the first event on `target` matching `match`, or reject after
   * `timeoutMs`. Subscribe BEFORE making the call that triggers the event
   * (e.g. RetainPage): an event that has already fired is not replayed.
   * Rejects early if `releaseTarget(target)` or `reset()` runs first.
   */
  waitFor(target: bigint, match: (e: RoonEvent) => boolean, timeoutMs: number): Promise<RoonEvent> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        off();
        this.waiters.delete(waiter);
      };
      const waiter = {
        target: target.toString(),
        fail: (err: Error) => {
          done();
          reject(err);
        },
      };
      const off = this.onTarget(target, (e) => {
        if (!match(e)) return;
        done();
        resolve(e);
      });
      const timer = setTimeout(
        () => waiter.fail(new Error(`no matching event on object ${target} within ${timeoutMs} ms`)),
        timeoutMs
      );
      this.waiters.add(waiter);
    });
  }

  /** Forget definitions and listeners (the connection is gone); pending `waitFor`s reject. */
  reset(): void {
    for (const w of [...this.waiters]) w.fail(new Error('event table reset: connection closed'));
    this.names.clear();
    this.listeners.clear();
    this.byTarget.clear();
  }

  private dispatch(event: RoonEvent): void {
    const targeted = this.byTarget.get(event.target.toString());
    for (const fn of [...this.listeners, ...(targeted ?? [])]) {
      try {
        fn(event);
      } catch (err) {
        this.onListenerError(err, event);
      }
    }
  }

  private decodeArgs(declaringType: string | undefined, member: string | undefined, args: Buffer): EventPayload {
    try {
      // Only the VirtualQuery Page layout is known; a `Page` event on any other type stays raw.
      if (member === 'Page' && declaringType && isVirtualQueryType(declaringType)) return this.decodePage(args);
      if (member === 'ElementAdded' || member === 'ElementRemoved') {
        const r = new BinaryReader(args);
        const element = this.readObject(r);
        if (r.pos > r.buf.length) throw new Error('element truncated');
        return { kind: 'element', element };
      }
    } catch (err) {
      return { kind: 'malformed', error: (err as Error).message, bytes: args };
    }
    return { kind: 'raw', bytes: args };
  }

  /** int page + IList<VirtualQueryElement> (length-prefixed: int len, int count, count × Object; `int` is the flexInt wire encoding). */
  private decodePage(args: Buffer): EventPayload {
    const r = new BinaryReader(args);
    const page = r.integer();
    const len = r.integer();
    if (r.pos > r.buf.length || len < 0 || r.pos + len > r.buf.length) {
      throw new Error(`Page list truncated (${Math.max(0, r.buf.length - r.pos)}/${len} bytes)`);
    }
    const body = new BinaryReader(r.bytes(len));
    const count = body.integer();
    const elements: unknown[] = [];
    for (let i = 0; i < count; i++) {
      if (body.pos >= body.buf.length) throw new Error(`Page list holds ${i}/${count} elements`);
      elements.push(this.readObject(body));
    }
    if (body.pos > body.buf.length) throw new Error(`Page list truncated in element ${count - 1}`);
    return { kind: 'page', page, elements };
  }
}

/** `Sooloos.Broker.Api.VirtualAlbumLiteQuery`, `…VirtualQuery<T>`: simple name `Virtual*Query`. */
function isVirtualQueryType(declaringType: string): boolean {
  const lt = declaringType.indexOf('<');
  const outer = lt >= 0 ? declaringType.slice(0, lt) : declaringType;
  return /^Virtual\w*Query$/.test(outer.slice(outer.lastIndexOf('.') + 1));
}

/** The oids of a Page payload's elements (VirtualQueryElement objects; each `::Data` refs the row). */
export function pageElementOids(payload: EventPayload): bigint[] {
  if (payload.kind !== 'page') return [];
  return payload.elements.flatMap((e) =>
    typeof e === 'object' && e !== null && '$ref' in e ? [(e as ObjRef).$ref] : []
  );
}
