# Map text to ground control points

A single-page browser app that drafts Allmaps Georeference Annotations from IIIF maps:

1. Loads each IIIF manifest (v2 or v3), collection or image service, and each canvas's image service.
2. Sends a reduced image to Gemini (`gemini-4-hydrogen` by default) for the map's title, date and area.
3. Splits the full-resolution image into overlapping tiles (default about 3000 source pixels square) and asks Gemini to transcribe every label with a pixel anchor on the feature it names, plus crossings of named streets.
4. Geocodes settlements, buildings, landmarks and natural features with Nominatim inside the map's search box (GeoNames optional), and street crossings with OpenStreetMap Overpass.
5. Fits an affine transformation with RANSAC, drops points that disagree, and keeps up to 20 well-spread points.
6. Outputs one draft Georeference Annotation per canvas (polynomial order 1, full-image mask), a preview link in Allmaps Viewer, a QGIS `.points` file and a CSV of all candidates. Nothing is written to Allmaps.

## Running it

The hosted copy is served by GitHub Pages from `docs/index.html`. The same file also works when opened directly from disk in Chrome, Edge, Firefox or Safari.

The page never publishes to Allmaps. Every output is a draft for review.

## The API key

Enter the Gemini API key in the page. By default it is kept in the tab's `sessionStorage` and deleted when the tab closes; tick "Remember in this browser" to keep it in `localStorage` instead. "Forget key" deletes it. The key is sent only to `generativelanguage.googleapis.com` in the `x-goog-api-key` header. Use a key restricted to the Generative Language API.

## Network calls the page makes

| Host | Purpose |
| --- | --- |
| The IIIF servers in your input | Manifests, `info.json`, image regions |
| generativelanguage.googleapis.com | Gemini transcription |
| nominatim.openstreetmap.org | Place geocoding, at most one request per second |
| overpass-api.de | Street-crossing lookups (can be turned off) |
| secure.geonames.org | Optional fallback, only if a GeoNames username is set |

Geocoding results are cached in `localStorage` to avoid repeat requests ("Clear geocoding cache" empties it).

## Development

```
node build.mjs                 # writes docs/index.html (served by Pages) and dist/index.html from src/
node --test test/core.test.mjs # unit tests (set ALLMAPS_ANNOTATION to validate with @allmaps/annotation)
node test/smoke.mjs            # headless end-to-end run with all network calls mocked (needs Playwright)
```
