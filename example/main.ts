import { AsyncDuckDB, VoidLogger } from '@duckdb/duckdb-wasm';
import workerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import wasmUrl from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import { Map, addProtocol, setWorkerUrl } from 'maplibre-gl';
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { createDuckDBProtocol, duckdbTiles } from '../src/index';
import { enableGeoParquetLoader } from './geoparquet';

const country = document.querySelector<HTMLSelectElement>('#country')!;
const status = document.querySelector<HTMLOutputElement>('#status')!;

async function main() {
  const db = new AsyncDuckDB(new VoidLogger(), new Worker(workerUrl));
  await db.instantiate(wasmUrl);
  const connection = await db.connect();
  await connection.query('INSTALL spatial; LOAD spatial');
  await connection.query(`
    CREATE TABLE city_data AS SELECT name, country, ST_Point(lon, lat) AS geom FROM (VALUES
      ('Lyon', 'France', 4.8357, 45.7640),
      ('Turin', 'Italy', 7.6869, 45.0703),
      ('Milan', 'Italy', 9.1900, 45.4642)
    ) AS cities(name, country, lon, lat);
    CREATE TEMP TABLE selection AS SELECT '' AS country;
    CREATE TEMP VIEW cities AS
      SELECT c.* FROM city_data AS c CROSS JOIN selection AS s
      WHERE s.country = '' OR c.country = s.country;
  `);
  const selectCountry = await connection.prepare('UPDATE selection SET country = ?');

  addProtocol('duckdb', createDuckDBProtocol(connection));
  setWorkerUrl(mapWorkerUrl);
  const map = new Map({
    container: 'map',
    center: [7, 45.4],
    zoom: 4,
    style: {
      version: 8,
      sources: {
        osm: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          maxzoom: 19,
          attribution:
            '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
        },
        cities: { type: 'vector', tiles: [duckdbTiles('cities')] },
      },
      layers: [
        { id: 'background', type: 'background', paint: { 'background-color': '#ecf3f5' } },
        { id: 'basemap', type: 'raster', source: 'osm' },
        {
          id: 'dots',
          type: 'circle',
          source: 'cities',
          'source-layer': 'cities',
          paint: {
            'circle-radius': 8,
            'circle-color': '#125e86',
            'circle-stroke-color': '#fff',
            'circle-stroke-width': 2,
          },
        },
      ],
    },
  });
  map.once('load', () => enableGeoParquetLoader(map, connection));
  map.on('error', (event) => {
    status.value = event.error.message;
  });
  map.on('idle', () => {
    const names = map.queryRenderedFeatures({ layers: ['dots'] }).map((f) => f.properties.name);
    status.value = [...new Set(names)].sort().join(', ') || 'No cities in view';
    country.disabled = false;
  });
  country.onchange = async () => {
    try {
      await selectCountry.query(country.value);
      map.refreshTiles('cities');
    } catch (error) {
      status.value = String(error);
    }
  };
}

main().catch((error) => {
  status.value = String(error);
});
