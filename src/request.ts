const layerPattern = /^[a-z][a-z0-9_-]*$/;

export function validateLayerName(layer: string): void {
  if (!layerPattern.test(layer)) throw new Error(`Invalid duckdb layer name: ${layer}`);
}

/** Build the MapLibre XYZ template for a DuckDB layer. */
export function duckdbTiles(layer: string): string {
  // Old JavaScript callers must not silently get an unfiltered layer.
  if (arguments.length > 1)
    throw new Error('duckdbTiles accepts only a layer name; apply filters in DuckDB');
  validateLayerName(layer);
  return `duckdb://${layer}/{z}/{x}/{y}.mvt`;
}

export function parseTileRequest(url: string) {
  const match = /^duckdb:\/\/([a-z][a-z0-9_-]*)\/(\d+)\/(\d+)\/(\d+)\.mvt$/.exec(url);
  if (!match) throw new Error('Expected duckdb://layer/z/x/y.mvt');
  const [, layer, zoom, column, row] = match;
  const z = Number(zoom);
  const x = Number(column);
  const y = Number(row);
  if (z > 30 || x >= 2 ** z || y >= 2 ** z) throw new Error('Tile outside XYZ range');

  return { layer: layer!, z, x, y };
}
