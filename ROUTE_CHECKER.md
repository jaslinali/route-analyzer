# Route & Coordinate Checker

This local browser tool displays collection points and facilities on an
OpenStreetMap basemap. It can draw an OpenRouteService `driving-hgv` route,
flag likely coordinate problems, and export corrected copies of the input
workbooks. Facilities use a lightweight blue building icon and collection
points use a lightweight parcel icon, both drawn on the shared map canvas.
Selecting either type shows its larger image annotation.

## Start

From this project directory:

```bash
printf 'ORS_API_KEY=%s\n' 'your-openrouteservice-api-key' > .env
python route_checker.py
```

The browser opens at <http://127.0.0.1:8765>. Press `Ctrl+C` in the terminal
to stop the server. The server listens only on the local computer by default,
and the ignored `.env` file keeps the ORS key in Python rather than exposing it
to the browser or committing it to Git. An existing shell `ORS_API_KEY` takes
precedence over `.env`.

To review different files:

```bash
python route_checker.py \
  --collection-points using.xlsx \
  --facilities facility1.xlsx \
  --requests collection_requests_27.xlsx
```

Route display requires the ORS key. Coordinate viewing, filtering, correction,
and export work without it. The Leaflet library and OpenStreetMap tiles are
loaded from the internet.

Successful ORS road geometries are cached in `ors_route_cache.json`. Repeating
the same route reuses the cached geometry and distance, including after a server
restart. Changed coordinates or routing profiles automatically use a different
cache entry.

The current `collectionpoint2.xlsx` collection-point workbook and
`routes_output.xlsx` schedule are loaded automatically.
Use the district checkbox dropdown above the map controls and the vehicle
filter to review matching points and trips. Tick any number of districts; an
empty selection shows all districts. Districts are ordered by scheduled trip
count, highest first. Vehicles are ordered the same way, with trip counts shown
in the searchable dropdown. You can also narrow the trip filter to a single trip. Choose
**Show trips on ORS roads** to draw
each trip in a different color and list its ORS road distance. Straight
waypoint connector lines and scheduled distances are not displayed. Clicking a
scheduled collection-point marker selects its vehicle and trip. Older schedule
files do not contain stop coordinates, so the default uses `b2b.xlsx`, the
current request input, as an additional coordinate/name reference. Override
that reference when needed:

```bash
python route_checker.py --schedule-points your_schedule_input.xlsx
```

Maintained-fleet trips are drawn as round trips from the listed facility to the
scheduled pickups and back to that facility. External FTP pickup routing stays
one-way because it is outside the maintained fleet. Numbered, trip-colored map
annotations identify each pickup stop in route order. Solid lines show outbound
travel and dashed lines show return travel. The sidebar also provides a map
legend, clickable stop itinerary, and a reset button that preserves coordinate
corrections.

## Review workflow

1. Search or filter the point list. Orange points have an automatic warning.
2. Select a list entry to zoom to its marker.
3. In a marker popup, choose **Set start** or **Set end**, then choose
   **Check round trip** to display the ORS start-to-end-to-start road route and
   its round-trip distance.
4. To correct a point, hold **Shift** and drag its marker.
5. Choose **Export corrected workbooks** when finished.

Exports are written to `coordinate_exports/`. Source spreadsheets are never
overwritten. Each export has a timestamped workbook copy and a CSV audit log
containing the old and new coordinates.

## Automatic warnings

- Missing or globally invalid latitude/longitude
- Coordinates outside the expected Kerala-area review bounds
- Exact coordinates shared by multiple workbook rows
- Coordinates involved in `ORS_UNROUTABLE` pairs in the selected distance cache

Warnings are review aids, not automatic proof that a coordinate is wrong.

## Deploy on Render

This project requires a Python web service and cannot run as a Netlify static
site. Deployment settings are included in `render.yaml`.

1. Push this directory to a private GitHub repository.
2. In Render, choose **New > Blueprint** and connect the repository.
3. Enter `ORS_API_KEY` when Render requests the secret value.
4. Create the service and open the generated `onrender.com` URL.

Render runs this production command from the included Blueprint:

```bash
python route_checker.py --host 0.0.0.0 --port $PORT --no-browser
```

The free service filesystem is temporary, so generated exports and the ORS
route cache can be lost on redeploy. The Excel source workbooks remain available
because they are deployed from the repository. Use a paid persistent disk if
runtime exports and cache files must survive deployments.
