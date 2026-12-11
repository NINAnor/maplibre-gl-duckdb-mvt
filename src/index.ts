import type { AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import type { AddProtocolAction } from 'maplibre-gl';
import { parseTileRequest, validateLayerName } from './request.js';

export { duckdbTiles } from './request.js';

export interface DuckDBLayer {
  /** Name of a table or view on the supplied connection. */
  table: string;
  schema?: string;
  /** GEOMETRY column, with coordinates in x/y order. */
  geometry: string;
  /** Source CRS understood by DuckDB spatial, e.g. EPSG:32632. */
  crs: string;
  /** Columns included as MVT properties. */
  properties?: readonly string[];
}

// null uses the CRS carried by DuckDB's GEOMETRY type.
type ResolvedLayer = Omit<DuckDBLayer, 'crs'> & { crs: string | null };

// These are the scalar column types accepted by DuckDB's ST_AsMVT aggregate.
const propertyTypes = new Set(['VARCHAR', 'FLOAT', 'DOUBLE', 'INTEGER', 'BIGINT', 'BOOLEAN']);

async function discoverLayer(
  connection: AsyncDuckDBConnection,
  table: string,
): Promise<ResolvedLayer> {
  const columns = await connection.query(`DESCRIBE SELECT * FROM ${identifier(table)}`);
  const properties: string[] = [];
  let geometry: string | undefined;
  let crs: ResolvedLayer['crs'] = 'EPSG:4326';
  for (const { column_name: name, column_type: type } of columns) {
    if (type === 'GEOMETRY' || type.startsWith('GEOMETRY(')) {
      if (geometry !== undefined) {
        throw new Error(
          `Layer ${table} has multiple GEOMETRY columns; select one in a view or layer map`,
        );
      }
      geometry = name;
      if (type === "GEOMETRY('EPSG:3857')") crs = 'EPSG:3857';
      else if (type !== 'GEOMETRY') crs = null;
    } else if (propertyTypes.has(type)) {
      properties.push(name);
    }
  }
  if (geometry === undefined) throw new Error(`Layer ${table} has no GEOMETRY column`);
  return { table, geometry, crs, properties };
}

function identifier(name: string): string {
  if (!name || name.includes('\0')) throw new Error('Expected a non-empty SQL identifier');
  return `"${name.replaceAll('"', '""')}"`;
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const extent = 4096;
const buffer = 64;

function tileQuery(layer: ResolvedLayer, request: ReturnType<typeof parseTileRequest>): string {
  const { z, x, y } = request;
  const properties = layer.properties ?? [];
  const relation =
    layer.schema === undefined
      ? identifier(layer.table)
      : `${identifier(layer.schema)}.${identifier(layer.table)}`;
  const geometry = `src.${identifier(layer.geometry)}`;
  const transformCRS = layer.crs === null ? "'EPSG:3857'" : `${literal(layer.crs)}, 'EPSG:3857'`;
  const projected =
    layer.crs === 'EPSG:3857'
      ? geometry
      : `ST_Transform(${geometry}, ${transformCRS}, always_xy := true)`;

  const fields = [
    `${literal(layer.geometry)}: ST_AsMVTGeom(${projected}, ST_Extent(b.tile), ${extent}, ${buffer}, true)`,
    ...properties.map((name) => `${literal(name)}: src.${identifier(name)}`),
  ];

  // Match the clip buffer when selecting candidates so symbols near an edge
  // are available in both neighboring tiles. ST_AsMVTGeom uses unpadded bounds.
  return `
    WITH clipped AS (
      SELECT {${fields.join(', ')}} AS feature
      FROM ${relation} AS src CROSS JOIN (SELECT ST_TileEnvelope(${z}, ${x}, ${y}) AS tile) AS b
      WHERE ST_Intersects_Extent(${projected},
        ST_Expand(b.tile, (ST_XMax(b.tile) - ST_XMin(b.tile)) * ${buffer}.0 / ${extent}))
    )
    SELECT ST_AsMVT(feature, ${literal(request.layer)}, ${extent}, ${literal(layer.geometry)}) AS tile
    FROM clipped WHERE NOT ST_IsEmpty(feature[${literal(layer.geometry)}])`;
}

/** Discover layers on the connection, or restrict requests to an explicit layer map. */
export function createDuckDBProtocol(
  connection: AsyncDuckDBConnection,
  layers?: Readonly<Record<string, DuckDBLayer>>,
): AddProtocolAction {
  const catalog = new Map<string, ResolvedLayer>(Object.entries(layers ?? {}));
  for (const name of catalog.keys()) validateLayerName(name);

  // One worker connection: skip stale queued tiles before they enter DuckDB.
  let pending = Promise.resolve();
  return ({ url }, { signal }) => {
    const run = pending.then(async () => {
      signal.throwIfAborted();
      const request = parseTileRequest(url);
      let layer = catalog.get(request.layer);
      if (!layer) {
        if (layers !== undefined) throw new Error(`Unknown duckdb layer: ${request.layer}`);
        layer = await discoverLayer(connection, request.layer);
        catalog.set(request.layer, layer);
        signal.throwIfAborted();
      }
      const result = await connection.query(tileQuery(layer, request));
      signal.throwIfAborted();
      const bytes = result.getChild('tile')!.get(0) as Uint8Array | null;
      // Arrow values can be subviews; MapLibre transfers the returned buffer.
      return { data: bytes ? new Uint8Array(bytes).buffer : new ArrayBuffer(0) };
    });
    pending = run.then(
      () => {},
      () => {},
    );
    return run;
  };
}
