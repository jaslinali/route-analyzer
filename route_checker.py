"""Local web map for reviewing spreadsheet coordinates and ORS truck routes.

Run:
    python route_checker.py

Then open http://127.0.0.1:8765.  The ORS API key is read from
``ORS_API_KEY``, a local ``.env`` file, or ``--ors-api-key`` and is never sent
to the browser.
Corrected coordinates are exported to copies of the source workbooks.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import os
import threading
import webbrowser
from collections import Counter
from dataclasses import dataclass
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import openpyxl

from config import CFG

try:
    import requests
except ImportError:  # pragma: no cover
    requests = None


WEB_DIR = Path(__file__).with_name("route_checker_web")
ORS_DIRECTIONS_URL = "https://api.openrouteservice.org/v2/directions/{profile}/geojson"
MAX_REQUEST_BYTES = 2_000_000
# Loose review bounds, intentionally a little wider than Kerala.
EXPECTED_BOUNDS = (7.8, 13.1, 74.3, 77.8)


def load_local_env(path: Path = Path(".env")) -> None:
    """Load simple KEY=VALUE entries without overriding the shell environment."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if value[:1] == value[-1:] and value[:1] in {"'", '"'}:
            value = value[1:-1]
        if key:
            os.environ.setdefault(key, value)


@dataclass(frozen=True)
class Source:
    path: Path
    kind: str
    label: str


def _json_value(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _number(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _cache_unroutable_counts(cache_path: Path) -> Counter[tuple[float, float]]:
    counts: Counter[tuple[float, float]] = Counter()
    if not cache_path.exists():
        return counts
    try:
        raw = json.loads(cache_path.read_text())
        for key, item in raw.get("distances", {}).items():
            if item.get("source") != "ORS_UNROUTABLE":
                continue
            lat1, lon1, lat2, lon2 = map(float, key.split("|"))
            counts[(round(lat1, 5), round(lon1, 5))] += 1
            counts[(round(lat2, 5), round(lon2, 5))] += 1
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return Counter()
    return counts


def load_points(sources: list[Source], cache_path: Path) -> list[dict[str, Any]]:
    """Load map records while retaining exact workbook and Excel row identity."""
    records: list[dict[str, Any]] = []
    coordinate_counts: Counter[tuple[float, float]] = Counter()
    unroutable_counts = _cache_unroutable_counts(cache_path)

    for source_index, source in enumerate(sources):
        workbook = openpyxl.load_workbook(source.path, read_only=True, data_only=True)
        sheet = workbook.active
        rows = sheet.iter_rows(values_only=True)
        try:
            headers = [str(value).strip() if value is not None else "" for value in next(rows)]
        except StopIteration:
            workbook.close()
            continue
        lookup = {header.casefold(): index for index, header in enumerate(headers)}
        if "latitude" not in lookup or "longitude" not in lookup:
            workbook.close()
            raise ValueError(f"{source.path} has no latitude/longitude columns")

        lat_index, lon_index = lookup["latitude"], lookup["longitude"]
        name_index = lookup.get("name")
        district_index = lookup.get("district")
        type_index = lookup.get("type")
        for excel_row, row in enumerate(rows, start=2):
            if not any(value is not None for value in row):
                continue
            latitude = _number(row[lat_index] if lat_index < len(row) else None)
            longitude = _number(row[lon_index] if lon_index < len(row) else None)
            name_value = row[name_index] if name_index is not None and name_index < len(row) else None
            name = str(name_value).strip() if name_value is not None else f"Row {excel_row}"
            coordinate = None if latitude is None or longitude is None else (round(latitude, 5), round(longitude, 5))
            if coordinate:
                coordinate_counts[coordinate] += 1
            fields = {
                header: _json_value(row[index] if index < len(row) else None)
                for index, header in enumerate(headers)
                if header
            }
            records.append({
                "id": f"{source_index}:{excel_row}",
                "sourceIndex": source_index,
                "source": source.label,
                "kind": source.kind,
                "row": excel_row,
                "name": name,
                "district": _json_value(row[district_index]) if district_index is not None and district_index < len(row) else "",
                "pointType": _json_value(row[type_index]) if type_index is not None and type_index < len(row) else "",
                "latitude": latitude,
                "longitude": longitude,
                "fields": fields,
                "_coordinate": coordinate,
            })
        workbook.close()

    south, north, west, east = EXPECTED_BOUNDS
    for record in records:
        flags: list[str] = []
        coordinate = record.pop("_coordinate")
        latitude, longitude = record["latitude"], record["longitude"]
        if coordinate is None:
            flags.append("missing coordinate")
        elif not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
            flags.append("invalid coordinate")
        else:
            if not (south <= latitude <= north and west <= longitude <= east):
                flags.append("outside expected area")
            if coordinate_counts[coordinate] > 1:
                flags.append(f"shared coordinate ({coordinate_counts[coordinate]})")
            if unroutable_counts[coordinate]:
                flags.append(f"ORS unroutable ({unroutable_counts[coordinate]} pairs)")
        record["flags"] = flags
        record["suspicious"] = bool(flags)
    return records


def _normalized(value: Any) -> str:
    return " ".join(str(value or "").strip().casefold().split())


def _collection_point_lookup_keys(value: Any) -> list[str]:
    """Return scheduler-compatible keys for aliases and location templates."""
    key = _normalized(value)
    keys = [key]
    for candidate in (
        CFG.COLLECTION_POINT_NAME_ALIASES.get(key),
        CFG.COLLECTION_POINT_LOCATION_TEMPLATES.get(key),
    ):
        normalized = _normalized(candidate)
        if normalized and normalized not in keys:
            keys.append(normalized)
    return keys


def _sheet_records(workbook: openpyxl.Workbook, sheet_name: str) -> list[dict[str, Any]]:
    if sheet_name not in workbook.sheetnames:
        return []
    rows = workbook[sheet_name].iter_rows(values_only=True)
    try:
        headers = [str(value).strip() if value is not None else "" for value in next(rows)]
    except StopIteration:
        return []
    return [
        {header: row[index] if index < len(row) else None for index, header in enumerate(headers) if header}
        for row in rows
        if any(value is not None for value in row)
    ]


def load_scheduled_routes(
    schedule_path: Path,
    vehicles_path: Path,
    points: list[dict[str, Any]],
    schedule_points_path: Path | None = None,
) -> list[dict[str, Any]]:
    """Resolve scheduler stop names into map coordinates and ordered trip paths."""
    if not schedule_path.is_file():
        return []
    workbook = openpyxl.load_workbook(schedule_path, read_only=True, data_only=True)
    trips = _sheet_records(workbook, "Trips")
    stops = _sheet_records(workbook, "Stop Map") or _sheet_records(workbook, "Stops")
    workbook.close()
    if not trips:
        return []

    point_lookup: dict[str, list[dict[str, Any]]] = {}
    facility_lookup: dict[str, dict[str, Any]] = {}
    for point in points:
        if point["latitude"] is None or point["longitude"] is None:
            continue
        key = _normalized(point["name"])
        if point["kind"] == "facility":
            facility_lookup.setdefault(key, point)
        else:
            point_lookup.setdefault(key, []).append(point)

    # Older/current schedule exports intentionally omit coordinates from the
    # Stops sheet. ``using.xlsx`` is the input behind the checked-in schedule,
    # so it is an optional fallback when the large master uses different names.
    if schedule_points_path and schedule_points_path.is_file():
        reference_book = openpyxl.load_workbook(schedule_points_path, read_only=True, data_only=True)
        reference_rows = reference_book.active.iter_rows(values_only=True)
        try:
            headers = [_normalized(value) for value in next(reference_rows)]
            lookup = {header: index for index, header in enumerate(headers)}
            for excel_row, row in enumerate(reference_rows, start=2):
                name_index, lat_index, lon_index = lookup.get("name"), lookup.get("latitude"), lookup.get("longitude")
                if name_index is None or lat_index is None or lon_index is None:
                    break
                latitude = _number(row[lat_index] if lat_index < len(row) else None)
                longitude = _number(row[lon_index] if lon_index < len(row) else None)
                if latitude is None or longitude is None:
                    continue
                district_index = lookup.get("district")
                candidate = {
                    "id": None,
                    "name": str(row[name_index]).strip(),
                    "district": row[district_index] if district_index is not None and district_index < len(row) else "",
                    "latitude": latitude,
                    "longitude": longitude,
                }
                point_lookup.setdefault(_normalized(candidate["name"]), []).append(candidate)
        except StopIteration:
            pass
        reference_book.close()

    home_by_vehicle: dict[str, str] = {}
    if vehicles_path.is_file():
        vehicle_book = openpyxl.load_workbook(vehicles_path, read_only=True, data_only=True)
        vehicle_rows = vehicle_book.active.iter_rows(values_only=True)
        try:
            headers = [_normalized(value) for value in next(vehicle_rows)]
            lookup = {header: index for index, header in enumerate(headers)}
            number_index, facility_index = lookup.get("vehicle_number"), lookup.get("facility_name")
            if number_index is not None and facility_index is not None:
                for row in vehicle_rows:
                    if number_index < len(row) and facility_index < len(row):
                        home_by_vehicle[_normalized(row[number_index])] = _normalized(row[facility_index])
        except StopIteration:
            pass
        vehicle_book.close()

    stops_by_trip: dict[str, list[dict[str, Any]]] = {}
    for stop in stops:
        stops_by_trip.setdefault(str(stop.get("trip_id")), []).append(stop)
    for group in stops_by_trip.values():
        group.sort(key=lambda row: _number(row.get("stop_sequence")) or 0)

    current_facility_by_vehicle = dict(home_by_vehicle)
    result: list[dict[str, Any]] = []
    for trip in trips:
        trip_id = str(trip.get("trip_id"))
        vehicle_key = _normalized(trip.get("vehicle_number"))
        disposal_key = _normalized(trip.get("facility"))
        home_key = home_by_vehicle.get(vehicle_key)
        # Current schedule summaries include maintained-fleet round trips, but
        # the separate vehicle/home workbook is optional. In its absence, the
        # trip's listed facility is both the origin and destination. External
        # FTP pickup routing is explicitly outside the maintained fleet.
        inferred_round_trip = vehicle_key and not vehicle_key.startswith("external")
        if home_key is None and inferred_round_trip:
            home_key = disposal_key
        origin_key = current_facility_by_vehicle.get(vehicle_key, home_key) if vehicle_key in home_by_vehicle else home_key
        waypoints: list[dict[str, Any]] = []

        def add_facility(key: str | None, role: str) -> None:
            point = facility_lookup.get(key or "")
            if point is not None:
                waypoints.append({
                    "name": point["name"], "role": role, "pointId": point["id"],
                    "latitude": point["latitude"], "longitude": point["longitude"],
                })

        add_facility(origin_key, "start")
        unresolved: list[str] = []
        for stop in stops_by_trip.get(trip_id, []):
            name = str(stop.get("collection_point") or "").strip()
            candidates = []
            for lookup_key in _collection_point_lookup_keys(name):
                candidates.extend(point_lookup.get(lookup_key, []))
            district = _normalized(stop.get("pickup_district"))
            match = next((point for point in candidates if _normalized(point.get("district")) == district), None)
            match = match or (candidates[0] if candidates else None)
            stop_latitude, stop_longitude = _number(stop.get("latitude")), _number(stop.get("longitude"))
            if match is None and (stop_latitude is None or stop_longitude is None):
                unresolved.append(name)
                continue
            waypoints.append({
                "name": name,
                "role": "pickup",
                "pointId": match["id"] if match else None,
                "district": match.get("district", "") if match else _json_value(stop.get("pickup_district")),
                "latitude": match["latitude"] if match else stop_latitude,
                "longitude": match["longitude"] if match else stop_longitude,
                "arrival": _json_value(stop.get("collection_arrival_time")),
            })
        add_facility(disposal_key, "disposal")
        current_facility_by_vehicle[vehicle_key] = disposal_key
        if trip.get("return_home_arrival_time") and home_key and home_key != disposal_key:
            add_facility(home_key, "return")
            current_facility_by_vehicle[vehicle_key] = home_key
        result.append({
            "id": trip_id,
            "vehicle": _json_value(trip.get("vehicle_number")),
            "tripType": _json_value(trip.get("trip_type")),
            "departure": _json_value(trip.get("departure_time")),
            "distanceKm": _number(trip.get("trip_distance_km")),
            "loadKg": _number(trip.get("trip_total_kg")),
            "facility": _json_value(trip.get("facility")),
            "warnings": _json_value(trip.get("warnings")),
            "waypoints": waypoints,
            "unresolvedStops": unresolved,
        })
    return result


class RouteCheckerApp:
    def __init__(
        self,
        sources: list[Source],
        cache_path: Path,
        export_dir: Path,
        api_key: str | None,
        profile: str,
        schedule_path: Path | None = None,
        vehicles_path: Path | None = None,
        schedule_points_path: Path | None = None,
        route_cache_path: Path | None = None,
    ) -> None:
        self.sources = sources
        self.cache_path = cache_path
        self.export_dir = export_dir
        self.api_key = api_key
        self.profile = profile
        self.route_cache_path = route_cache_path or Path("ors_route_cache.json")
        self.route_cache_lock = threading.Lock()
        self.route_cache: dict[str, dict[str, Any]] = {}
        if self.route_cache_path.is_file():
            try:
                cached = json.loads(self.route_cache_path.read_text(encoding="utf-8"))
                if isinstance(cached, dict) and isinstance(cached.get("routes"), dict):
                    self.route_cache = cached["routes"]
            except (OSError, TypeError, json.JSONDecodeError):
                self.route_cache = {}
        self.points = load_points(sources, cache_path)
        self.points_by_id = {point["id"]: point for point in self.points}
        self.schedule_path = schedule_path
        self.scheduled_routes = load_scheduled_routes(
            schedule_path,
            vehicles_path or Path("vehicle1.xlsx"),
            self.points,
            schedule_points_path,
        ) if schedule_path else []

    def configuration(self) -> dict[str, Any]:
        return {
            "points": self.points,
            "profile": self.profile,
            "routingAvailable": bool((self.api_key and requests) or self.route_cache),
            "sources": [source.label for source in self.sources],
            "scheduledRoutes": self.scheduled_routes,
            "scheduleFile": self.schedule_path.name if self.schedule_path and self.schedule_path.is_file() else None,
        }

    def route(self, payload: dict[str, Any]) -> dict[str, Any]:
        coordinates = payload.get("coordinates")
        if not isinstance(coordinates, list) or not 2 <= len(coordinates) <= 25:
            raise ValueError("Select between 2 and 25 route points")
        clean: list[list[float]] = []
        for pair in coordinates:
            if not isinstance(pair, list) or len(pair) != 2:
                raise ValueError("Each route point must be [longitude, latitude]")
            longitude, latitude = _number(pair[0]), _number(pair[1])
            if longitude is None or latitude is None or not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
                raise ValueError("Route contains an invalid coordinate")
            clean.append([longitude, latitude])
        cache_key = json.dumps([self.profile, clean], separators=(",", ":"))
        with self.route_cache_lock:
            cached_result = self.route_cache.get(cache_key)
        if cached_result is not None:
            return {**cached_result, "cached": True}
        if not self.api_key:
            raise ValueError("Set ORS_API_KEY or pass --ors-api-key to display uncached routes")
        if requests is None:
            raise RuntimeError("The requests package is required for ORS routing")
        response = requests.post(
            ORS_DIRECTIONS_URL.format(profile=self.profile),
            headers={"Authorization": self.api_key, "Content-Type": "application/json"},
            # ORS directions summaries use metres and seconds. Keep the
            # default units so the conversion below is explicit.
            json={"coordinates": clean, "instructions": False},
            timeout=45,
        )
        if not response.ok:
            try:
                detail = response.json().get("error", {}).get("message")
            except (ValueError, AttributeError):
                detail = None
            raise RuntimeError(f"ORS returned HTTP {response.status_code}: {detail or response.text[:300]}")
        data = response.json()
        feature = data["features"][0]
        summary = feature.get("properties", {}).get("summary", {})
        result = {
            "geometry": feature["geometry"],
            "distanceKm": round(float(summary.get("distance", 0)) / 1000.0, 2),
            "durationMin": round(float(summary.get("duration", 0)) / 60.0, 1),
            "profile": self.profile,
        }
        with self.route_cache_lock:
            self.route_cache[cache_key] = result
            self.route_cache_path.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.route_cache_path.with_suffix(self.route_cache_path.suffix + ".tmp")
            temporary.write_text(json.dumps({"routes": self.route_cache}, separators=(",", ":")), encoding="utf-8")
            temporary.replace(self.route_cache_path)
        return {**result, "cached": False}

    def export(self, payload: dict[str, Any]) -> dict[str, Any]:
        corrections = payload.get("corrections")
        if not isinstance(corrections, list) or not corrections:
            raise ValueError("Move at least one marker before exporting")
        grouped: dict[int, list[tuple[dict[str, Any], float, float]]] = {}
        for correction in corrections:
            if not isinstance(correction, dict) or correction.get("id") not in self.points_by_id:
                raise ValueError("Correction contains an unknown point")
            point = self.points_by_id[correction["id"]]
            latitude, longitude = _number(correction.get("latitude")), _number(correction.get("longitude"))
            if latitude is None or longitude is None or not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
                raise ValueError(f"Invalid corrected coordinate for {point['name']}")
            grouped.setdefault(point["sourceIndex"], []).append((point, latitude, longitude))

        self.export_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        exported: list[str] = []
        audit_rows: list[dict[str, Any]] = []
        for source_index, changes in grouped.items():
            source = self.sources[source_index]
            workbook = openpyxl.load_workbook(source.path)
            sheet = workbook.active
            headers = {str(cell.value).strip().casefold(): cell.column for cell in sheet[1] if cell.value is not None}
            lat_column, lon_column = headers.get("latitude"), headers.get("longitude")
            if lat_column is None or lon_column is None:
                workbook.close()
                raise ValueError(f"{source.path} has no latitude/longitude columns")
            for point, latitude, longitude in changes:
                old_latitude = sheet.cell(point["row"], lat_column).value
                old_longitude = sheet.cell(point["row"], lon_column).value
                sheet.cell(point["row"], lat_column).value = latitude
                sheet.cell(point["row"], lon_column).value = longitude
                audit_rows.append({
                    "source": source.label,
                    "excel_row": point["row"],
                    "name": point["name"],
                    "old_latitude": old_latitude,
                    "old_longitude": old_longitude,
                    "new_latitude": latitude,
                    "new_longitude": longitude,
                })
            output_path = self.export_dir / f"{source.path.stem}_corrected_{stamp}{source.path.suffix}"
            workbook.save(output_path)
            workbook.close()
            exported.append(str(output_path.resolve()))

        audit_path = self.export_dir / f"coordinate_corrections_{stamp}.csv"
        with audit_path.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=list(audit_rows[0]))
            writer.writeheader()
            writer.writerows(audit_rows)
        return {"files": exported, "audit": str(audit_path.resolve()), "count": len(corrections)}


def make_handler(app: RouteCheckerApp):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            print(f"[route_checker] {self.address_string()} - {format % args}")

        def _send_json(self, value: Any, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(value, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_file(self, path: Path, content_type: str) -> None:
            if not path.is_file():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            body = path.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            routes = {
                "/": (WEB_DIR / "index.html", "text/html; charset=utf-8"),
                "/app.js": (WEB_DIR / "app.js", "text/javascript; charset=utf-8"),
                "/styles.css": (WEB_DIR / "styles.css", "text/css; charset=utf-8"),
                "/assets/facility-marker.png": (WEB_DIR / "assets" / "facility-marker.png", "image/png"),
                "/assets/collection-point-marker.png": (WEB_DIR / "assets" / "collection-point-marker.png", "image/png"),
            }
            if self.path == "/api/config":
                self._send_json(app.configuration())
            elif self.path in routes:
                self._send_file(*routes[self.path])
            else:
                self.send_error(HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:  # noqa: N802
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > MAX_REQUEST_BYTES:
                    raise ValueError("Invalid request size")
                payload = json.loads(self.rfile.read(length))
                if self.path == "/api/route":
                    result = app.route(payload)
                elif self.path == "/api/export":
                    result = app.export(payload)
                else:
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                self._send_json(result)
            except (ValueError, KeyError, TypeError, RuntimeError, OSError) as error:
                self._send_json({"error": str(error)}, HTTPStatus.BAD_REQUEST)

    return Handler


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Review coordinates and ORS routes on a local web map")
    parser.add_argument("--collection-points", default="collectionpoint2.xlsx")
    parser.add_argument("--facilities", default="facility1.xlsx")
    parser.add_argument("--requests", default=None, help="Optional request workbook to show")
    parser.add_argument("--distance-cache", default="ors_distance_cache.json")
    parser.add_argument("--route-cache", default="ors_route_cache.json", help="Persistent ORS route geometry cache")
    parser.add_argument("--schedule", default="routes_output.xlsx", help="Scheduled routes workbook")
    parser.add_argument("--vehicles", default="vehicle1.xlsx", help="Vehicle workbook used to resolve trip origins")
    parser.add_argument("--schedule-points", default="b2b.xlsx", help="Fallback coordinate workbook for older schedule outputs")
    parser.add_argument("--export-dir", default="coordinate_exports")
    parser.add_argument("--ors-api-key", default=None, help="Defaults to ORS_API_KEY")
    parser.add_argument("--ors-profile", default="driving-hgv")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    return parser.parse_args()


def main() -> int:
    load_local_env()
    args = parse_args()
    sources = [
        Source(Path(args.collection_points), "collection", Path(args.collection_points).name),
        Source(Path(args.facilities), "facility", Path(args.facilities).name),
    ]
    if args.requests:
        sources.append(Source(Path(args.requests), "request", Path(args.requests).name))
    missing = [str(source.path) for source in sources if not source.path.is_file()]
    if missing:
        raise SystemExit(f"Input workbook(s) not found: {', '.join(missing)}")
    app = RouteCheckerApp(
        sources=sources,
        cache_path=Path(args.distance_cache),
        export_dir=Path(args.export_dir),
        api_key=args.ors_api_key or os.environ.get("ORS_API_KEY"),
        profile=args.ors_profile,
        schedule_path=Path(args.schedule) if args.schedule else None,
        vehicles_path=Path(args.vehicles),
        schedule_points_path=Path(args.schedule_points) if args.schedule_points else None,
        route_cache_path=Path(args.route_cache),
    )
    server = ThreadingHTTPServer((args.host, args.port), make_handler(app))
    url = f"http://{args.host}:{args.port}"
    suspicious = sum(point["suspicious"] for point in app.points)
    print(f"Loaded {len(app.points):,} points ({suspicious:,} flagged for review).")
    print(f"Route checker: {url}")
    print("Press Ctrl+C to stop.")
    if not args.no_browser:
        threading.Timer(0.5, webbrowser.open, args=(url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping route checker.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
