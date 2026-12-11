import type { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import { addProtocol, type Map as MapLibreMap } from 'maplibre-gl';
import { createDuckDBProtocol, duckdbTiles } from '../src/index';

type Bounds = [number, number, number, number];
let fileId = 0;

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function importFile(connection: AsyncDuckDBConnection, url: URL): Promise<Bounds> {
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Use an HTTP or HTTPS URL.');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download returned HTTP ${response.status}.`);

  const db = connection.bindings;
  // DuckDB can cache Parquet metadata by path even after the buffer is dropped.
  const file = `remote_input_${++fileId}.parquet`;
  await db.registerFileBuffer(file, new Uint8Array(await response.arrayBuffer()));
  try {
    // Keep uncommitted replacements isolated from the map's tile queries.
    const writer = await db.connect();
    try {
      // Read the file's CRS ourselves: some Wasm builds cannot infer the
      // GeoParquet default (OGC:CRS84) when the metadata omits the CRS.
      await writer.query('SET SESSION enable_geoparquet_conversion = false');
      const metadata = await writer.query(`
        SELECT decode(value) AS json FROM parquet_kv_metadata('${file}') WHERE key = 'geo'
      `);
      const json = metadata.getChild('json')?.get(0);
      if (!json) throw new Error('File has no GeoParquet metadata.');
      const { primary_column, columns } = JSON.parse(json);
      if (
        typeof primary_column !== 'string' ||
        !columns ||
        !Object.hasOwn(columns, primary_column)
      ) {
        throw new Error('Missing GeoParquet primary geometry column.');
      }
      const { crs, encoding } = columns[primary_column];
      if (crs === null) throw new Error('File declares an unknown CRS.');
      // GeoParquet defaults to longitude/latitude when the CRS is omitted.
      let sourceCRS = 'OGC:CRS84';
      if (crs !== undefined) {
        sourceCRS = crs.id ? `${crs.id.authority}:${crs.id.code}` : JSON.stringify(crs);
      }
      const geom = identifier(primary_column);
      let geometry = geom;
      if (encoding === 'WKB') {
        geometry = `ST_GeomFromWKB(${geom}::WKB_BLOB)`;
      } else {
        await writer.query('SET SESSION enable_geoparquet_conversion = true');
      }
      const geometryColumns = Object.keys(columns).map(identifier).join(', ');
      await writer.query('BEGIN TRANSACTION');
      await writer.query(`
        CREATE OR REPLACE TABLE imported AS
        SELECT * EXCLUDE (${geometryColumns}),
          ST_SetCRS(ST_Transform(${geometry}, '${sourceCRS.replaceAll("'", "''")}', 'EPSG:3857', always_xy := true), 'EPSG:3857') AS ${geom}
        FROM read_parquet('${file}')
      `);
      const extent = await writer.query(`
        SELECT ST_XMin(box) AS west, ST_YMin(box) AS south, ST_XMax(box) AS east, ST_YMax(box) AS north
        FROM (SELECT ST_Transform(ST_Extent_Agg(${geom}), 'EPSG:3857', 'OGC:CRS84', always_xy := true) AS box FROM imported)
      `);
      const { west, south, east, north } = extent.get(0)!;
      const bounds: Bounds = [west, south, east, north];
      if (!bounds.every(Number.isFinite)) throw new Error('File has no mappable extent.');
      await writer.query('COMMIT');
      return bounds;
    } finally {
      await writer.close(); // Rolls back if validation or import failed.
    }
  } finally {
    await db.dropFile(file);
  }
}

export function enableGeoParquetLoader(map: MapLibreMap, connection: AsyncDuckDBConnection): void {
  const form = document.querySelector<HTMLFormElement>('#file-form')!;
  const input = document.querySelector<HTMLInputElement>('#file-url')!;
  const button = document.querySelector<HTMLButtonElement>('#load-file')!;
  const status = document.querySelector<HTMLOutputElement>('#file-status')!;
  button.disabled = false;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    status.value = 'Loading GeoParquet…';
    try {
      const bounds = await importFile(connection, new URL(input.value));
      // A replacement may have a different schema. Discover it on the next tile request.
      addProtocol('duckdb', createDuckDBProtocol(connection));
      if (map.getSource('imported')) {
        map.refreshTiles('imported');
      } else {
        map.addSource('imported', { type: 'vector', tiles: [duckdbTiles('imported')] });
        const source = { source: 'imported', 'source-layer': 'imported' };
        map.addLayer(
          {
            id: 'import-fill',
            type: 'fill',
            ...source,
            filter: ['==', '$type', 'Polygon'],
            paint: { 'fill-color': '#c05a19', 'fill-opacity': 0.4 },
          },
          'dots',
        );
        map.addLayer(
          {
            id: 'import-line',
            type: 'line',
            ...source,
            filter: ['==', '$type', 'LineString'],
            paint: { 'line-color': '#ab4710', 'line-width': 3 },
          },
          'dots',
        );
        map.addLayer(
          {
            id: 'import-point',
            type: 'circle',
            ...source,
            filter: ['==', '$type', 'Point'],
            paint: { 'circle-color': '#c05a19', 'circle-radius': 5 },
          },
          'dots',
        );
      }
      map.fitBounds(bounds, { padding: 40, maxZoom: 14, duration: 0 });
      status.value = 'GeoParquet loaded.';
    } catch (error) {
      status.value = `Could not load GeoParquet: ${error instanceof Error ? error.message : error}`;
    } finally {
      button.disabled = false;
    }
  };
}
