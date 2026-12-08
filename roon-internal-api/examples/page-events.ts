/**
 * Page events (READ-ONLY): how a VirtualQuery delivers a retained page.
 *   ROON_HOST=192.168.1.50 ROON_SERVER_BROKER_ID=<32 hex> \
 *     npx ts-node examples/page-events.ts [pageSize] [pages]
 *
 * Builds an unfiltered VirtualAlbumQuery twice on one connection. For each
 * page it subscribes to the query's `Page` event, calls RetainPage(n), prints
 * the page's VirtualQueryElement oids (in the event's order) and the AlbumLite
 * each one's `::Data` refers to, then releases the page (fire-and-forget,
 * exactly once). The second query shows that membership comes from the event:
 * its elements are new objects, but the rows they point at were already in
 * the graph from the first query and are not pushed again.
 */
import { RoonClient } from '../src/proto/client';
import { PropertyType, isRef } from '../src/proto/objects';
import { BinaryWriter } from '../src/proto/writer';
import { Arg, buildArgs } from '../src/proto/serializer';
import { readFlexLong } from '../src/proto/flex';
import { pageElementOids } from '../src/proto/events';

const S = 'Sooloos.Broker.Api.';
const SIG_QUERY =
  `${S}Library::VirtualAlbumQuery(System.Sooid, ${S}AlbumQueryCriteria, ` +
  `${S}VirtualQueryParameters, Base.ResultCallback<${S}VirtualAlbumLiteQuery>)`;
const SIG_RETAIN = `${S}VirtualAlbumLiteQuery::RetainPage(int, Base.ResultCallback)`;
const SIG_RELEASE = `${S}VirtualAlbumLiteQuery::ReleasePage(int, Base.ResultCallback)`;

function parseBrokerId(value: string | undefined): Buffer {
  if (!value || !/^[0-9a-fA-F]{32}$/.test(value)) {
    throw new Error('set ROON_SERVER_BROKER_ID to the Core server broker ID (32 hex characters)');
  }
  return Buffer.from(value, 'hex');
}

async function main(): Promise<void> {
  const pageSize = Number(process.argv[2] ?? 5);
  const pages = Number(process.argv[3] ?? 2);
  const roon = new RoonClient({
    host: process.env.ROON_HOST || 'YOUR_CORE_IP',
    serverBrokerId: parseBrokerId(process.env.ROON_SERVER_BROKER_ID ?? process.env.ROON_BROKER_ID),
  });
  roon.graph.events.on((e) => {
    if (e.member !== 'Page') console.log(`  (event ${e.name ?? `#${e.remoteId}`} on ${e.target}: ${e.payload.kind})`);
  });
  try {
    await roon.connect();
    for (const run of [1, 2]) {
      const criteria = roon.structArg(`${S}AlbumQueryCriteria`, [
        { name: 'UiLanguage', propType: PropertyType.String, value: new BinaryWriter().string('en').toBuffer() },
      ]);
      const params = roon.structArg(`${S}VirtualQueryParameters`, [
        { name: 'PageSize', propType: PropertyType.Int, value: new BinaryWriter().integer(pageSize).toBuffer() },
      ]);
      const args = Buffer.concat([buildArgs([Arg.sooid(roon.profile())]), criteria, params]);
      const res = await roon.remoting.callMethod(roon.serviceOid('Library'), SIG_QUERY, args);
      if (!res.success) throw new Error(`VirtualAlbumQuery failed: ${res.status}`);
      const [query] = readFlexLong(Uint8Array.from(res.payload), 0);
      console.log(`query ${run}: oid ${query}`);
      for (let page = 0; page < pages; page++) {
        const objectsBefore = roon.graph.objects.size;
        const pageEvent = roon.graph.events.waitFor(
          query,
          (e) => e.member === 'Page' && e.payload.kind === 'page' && e.payload.page === page,
          5000
        );
        // Awaited below; this keeps a RetainPage failure from leaving it as an unhandled rejection.
        pageEvent.catch(() => {});
        const t0 = Date.now();
        const retained = await roon.remoting.callMethod(query, SIG_RETAIN, buildArgs([Arg.int(page)]));
        if (!retained.success) throw new Error(`RetainPage(${page}) failed: ${retained.status}`);
        try {
          const e = await pageEvent;
          const oids = pageElementOids(e.payload);
          console.log(
            `  page ${page}: ${e.name} (remote id ${e.remoteId}) after ${Date.now() - t0} ms, ` +
              `${oids.length} element(s), ${roon.graph.objects.size - objectsBefore} new object(s) in the graph`
          );
          for (const oid of oids) {
            const el = roon.graph.getObject(oid);
            const data = el && Object.entries(el.fields).find(([k]) => k.endsWith('::Data'))?.[1];
            const row = isRef(data) ? roon.graph.getObject(data.$ref) : undefined;
            console.log(
              `    element ${oid} (${el?.typeName.replace(S, '') ?? 'not in graph'}) -> ` +
                (row ? `${row.typeName.replace(S, '')} ${row.oid} "${roon.titleOf(row)}"` : 'row not in graph')
            );
          }
        } finally {
          roon.remoting.callMethodNoReply(query, SIG_RELEASE, buildArgs([Arg.int(page)]));
        }
      }
    }
  } finally {
    roon.close();
  }
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
