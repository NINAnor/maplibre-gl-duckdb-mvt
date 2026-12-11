import assert from 'node:assert/strict';
import test from 'node:test';
import { createDuckDBProtocol, duckdbTiles } from '../dist/index.js';

const layers = {
  cities: {
    table: 'city points',
    geometry: 'geom',
    crs: 'EPSG:4326',
    properties: ['name', 'population'],
  },
};
const tile = 'duckdb://cities/0/0/0.mvt';

function tileResult(bytes = null) {
  return { getChild: () => ({ get: () => bytes }) };
}

test('explicit source CRS is passed to the spatial transform for filtering and clipping', async () => {
  const handler = createDuckDBProtocol(
    {
      async query(sql) {
        const projection =
          "ST_Transform(src.\"geom\", 'EPSG:32632', 'EPSG:3857', always_xy := true)";
        assert.ok(sql.includes(`ST_AsMVTGeom(${projection},`));
        assert.ok(sql.includes(`ST_Intersects_Extent(${projection},`));
        return tileResult();
      },
    },
    { cities: { ...layers.cities, crs: 'EPSG:32632' } },
  );
  await handler({ url: tile }, new AbortController());
});

test('refreshing the same tile rereads data but reuses discovered columns', async () => {
  let descriptions = 0;
  let bytes = Uint8Array.of(0, 17, 23, 0).subarray(1, 3);
  const handler = createDuckDBProtocol({
    async query(sql) {
      if (sql === 'DESCRIBE SELECT * FROM "cities"') {
        descriptions++;
        return [
          { column_name: 'shape', column_type: "GEOMETRY('EPSG:3857')" },
          { column_name: 'display name', column_type: 'VARCHAR' },
          { column_name: 'created', column_type: 'DATE' },
        ];
      }
      assert.match(sql, /ST_AsMVTGeom\(src\."shape"/);
      assert.match(sql, /'display name': src\."display name"/);
      assert.doesNotMatch(sql, /created/);
      return tileResult(bytes);
    },
  });
  const url = duckdbTiles('cities').replace('{z}/{x}/{y}', '0/0/0');
  assert.equal(url, tile);
  const request = () => handler({ url }, new AbortController());
  assert.deepEqual(new Uint8Array((await request()).data), Uint8Array.of(17, 23));
  bytes = Uint8Array.of(42);
  assert.deepEqual(new Uint8Array((await request()).data), bytes);
  assert.equal(descriptions, 1);
});

test('discovery rejects missing or ambiguous geometry and retries after a schema fix', async () => {
  const columns = [];
  const handler = createDuckDBProtocol({
    async query(sql) {
      if (sql.startsWith('DESCRIBE')) return columns;
      assert.match(sql, /ST_Transform\(src\."original", 'EPSG:4326', 'EPSG:3857'/);
      return tileResult();
    },
  });
  const request = () => handler({ url: tile }, new AbortController());
  await assert.rejects(request(), /cities has no GEOMETRY column/);
  columns.push(
    { column_name: 'original', column_type: 'GEOMETRY' },
    { column_name: 'simplified', column_type: 'GEOMETRY' },
  );
  await assert.rejects(request(), /cities has multiple GEOMETRY columns/);
  columns.pop();
  assert.equal((await request()).data.byteLength, 0);
});

test('invalid tiles and URLs with query parameters fail before reaching DuckDB', async () => {
  assert.throws(
    () => duckdbTiles('cities', [{ column: 'name', op: '=', value: 'Milan' }]),
    /only a layer name/,
  );
  const handler = createDuckDBProtocol({ query: () => assert.fail('Unexpected SQL') }, layers);
  for (const [url, error] of [
    ['duckdb://cities/1/2/0.mvt', /XYZ range/],
    ['duckdb://unknown/0/0/0.mvt', /Unknown duckdb layer/],
    [`${tile}?filter=[]`, /Expected duckdb:/],
    [`${tile}?revision=1`, /Expected duckdb:/],
  ]) {
    await assert.rejects(handler({ url }, new AbortController()), error);
  }
});

test('aborted queued tiles do not run; a query failure releases the queue', async () => {
  let queries = 0;
  const handler = createDuckDBProtocol(
    {
      async query() {
        if (++queries === 1) throw new Error('query failed');
        return tileResult();
      },
    },
    layers,
  );
  const first = handler({ url: tile }, new AbortController());
  const controller = new AbortController();
  const second = handler({ url: tile }, controller);
  controller.abort();
  const third = handler({ url: tile }, new AbortController());
  await Promise.all([
    assert.rejects(first, /query failed/),
    assert.rejects(second, { name: 'AbortError' }),
    third.then(({ data }) => assert.equal(data.byteLength, 0)),
  ]);
  assert.equal(queries, 2);
});
