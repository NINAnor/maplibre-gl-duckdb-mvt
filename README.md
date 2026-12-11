# maplibre-gl-duckdb-mvt

A TypeScript `duckdb://` protocol for MapLibre GL JS. Each XYZ request queries a table or view on your DuckDB-Wasm connection. DuckDB's `spatial` extension clips features with `ST_AsMVTGeom` and encodes them with `ST_AsMVT` in the browser worker. No tile server required.

## Install from GitHub Packages

Add this line to the consuming project's `.npmrc` so only `@ninanor` packages use GitHub Packages:

```ini
@ninanor:registry=https://npm.pkg.github.com
```

Sign in with your GitHub username and a personal access token (classic) with `read:packages` and access to the package. Then install:

```sh
npm login --scope=@ninanor --auth-type=legacy --registry=https://npm.pkg.github.com
npm install @ninanor/maplibre-gl-duckdb-mvt
```

## Run the example

```sh
npm ci
npm run demo
```

The [example](example/main.ts) loads three city points. Switching the country updates a DuckDB view's input and refreshes the map. The first run downloads the spatial extension; the example serves the DuckDB worker and Wasm module locally. Run `npm test` for the build and protocol tests, or `npm run build` for ESM and TypeScript declarations in `dist/`.

To overlay your own data, paste a direct HTTP(S) GeoParquet URL and click **Load on map**, or try the prefilled sample. The file host must allow browser downloads (CORS). The example downloads the whole file into browser memory, reads its primary geometry and CRS, and fits the map to the data. Loading another file replaces the imported layer; the country selector only affects the demo cities.

### Deploy the example to GitHub Pages

Set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. The [website workflow](.github/workflows/deploy-example.yml) builds and publishes the example on pushes to `main` or when run manually from the Actions tab. The deployment summary links to the live example.

The separate [library workflow](.github/workflows/build-and-test.yml) checks formatting, lints, builds the library, and runs the protocol tests on pull requests and pushes to `main`.

To build the same static site locally, run `npm ci` and `npm run build:example`. The site, including both workers and the DuckDB Wasm module, is written to `example/dist/`.

## Development checks

Use Node.js 24 and run `npm ci` to install dependencies and Git hooks. `npm run format` applies Oxfmt; `npm run format:check` and `npm run lint` check formatting and lint without modifying files. Before each commit, Husky runs lint-staged to apply Oxlint fixes and format staged files, then runs `npm test` to compile the library and run the tests.

## Publish a version

Publish a GitHub Release from a commit whose `package.json` version matches the tag: for version `0.1.0`, use `v0.1.0`. The [publishing workflow](.github/workflows/publish-package.yml) checks the tag, builds and tests the library, then publishes to GitHub Packages using the repository's `GITHUB_TOKEN`. Each release needs an unpublished package version. Mark a release as a prerelease to use the `next` dist-tag instead of `latest`.

## Use with an existing map and DuckDB-Wasm connection

```ts
import { addProtocol } from 'maplibre-gl';
import { createDuckDBProtocol, duckdbTiles } from '@ninanor/maplibre-gl-duckdb-mvt';

await connection.query('INSTALL spatial; LOAD spatial');

// cities is an existing table with a country column and one GEOMETRY column.
await connection.query(`
  CREATE TEMP TABLE selection AS SELECT '' AS country;
  CREATE TEMP VIEW visible_cities AS
    SELECT c.* FROM cities AS c CROSS JOIN selection AS s
    WHERE s.country = '' OR c.country = s.country;
`);
addProtocol('duckdb', createDuckDBProtocol(connection));

// After the map style loads:
map.addSource('city-tiles', { type: 'vector', tiles: [duckdbTiles('visible_cities')] });
map.addLayer({
  id: 'city-dots',
  type: 'circle',
  source: 'city-tiles',
  'source-layer': 'visible_cities',
  paint: { 'circle-radius': 6, 'circle-color': '#125e86' },
});
```

### Change what the map shows

Put filters, joins, decoding, and aggregation in your SQL. Provide one row per feature, with one geometry and the properties the map needs. For example, to show sample counts for a selected year, apply the year predicate **before** `GROUP BY`. A view computes the result on demand; for expensive aggregates, you can also materialize the result once per selection.

After the update finishes (or the transaction commits), refresh the **MapLibre source ID**. MapLibre requests the same XYZ URLs again; the protocol reads the current rows on the supplied connection.

```ts
const selectCountry = await connection.prepare('UPDATE selection SET country = ?');
try {
  await selectCountry.query('Italy'); // Use '' to show all countries again.
  map.refreshTiles('city-tiles');
} finally {
  await selectCountry.close();
}
```

On older MapLibre versions without `refreshTiles`, call the vector source's `setTiles([duckdbTiles('visible_cities')])` after updating DuckDB. Tile templates take only the layer name. When migrating from `duckdbTiles(layer, filters)`, move those predicates into SQL and refresh the source instead of encoding filters or a revision in the URL.

### Layer requirements

- **Layer mapping:** `duckdbTiles('cities')` returns `duckdb://cities/{z}/{x}/{y}.mvt`. The URL layer is both a table or view name on the connection's search path and the MapLibre `source-layer`. Use lowercase names starting with a letter, followed by letters, digits, `_`, or `-`.
- **Discovery:** The first request describes the relation on that connection, including temporary tables and views. It must have exactly one `GEOMETRY` column, with any name. The handler caches the discovered columns per layer; recreate it after changing a relation's schema. Changes to row data are visible to new tile queries.
- **Coordinates:** DuckDB spatial transforms tagged geometry from its declared CRS to Web Mercator. Bare `GEOMETRY` is assumed to contain longitude/latitude in `EPSG:4326`. For untagged projected data, expose a view with `ST_SetCRS(geom, 'EPSG:32632')` (substitute the actual CRS), or set `crs` in an explicit layer map. `crs` accepts any source CRS understood by DuckDB's `ST_Transform`; coordinates use x/y order. `EPSG:3857` skips reprojection.
- **Properties:** Discovery includes every `VARCHAR`, `INTEGER`, `BIGINT`, `FLOAT`, `DOUBLE`, and `BOOLEAN` column as a tile attribute. Other types are skipped; cast them in a view to include them.
- **Lifecycle:** Keep the connection open while the source is active. The handler skips aborted queued requests and discards results from canceled in-flight queries. After removing maps/sources using the protocol, call MapLibre's `removeProtocol('duckdb')`, then close the connection when your app is done with it.

For aliases, a specific geometry column, or a restricted set of tables and properties, pass a layer map instead. Only listed layers will resolve:

```ts
addProtocol(
  'duckdb',
  createDuckDBProtocol(connection, {
    cities: {
      schema: 'public',
      table: 'city_points',
      geometry: 'geom',
      crs: 'EPSG:3857',
      properties: ['name'],
    },
  }),
);
```
