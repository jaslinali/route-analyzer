const state = {
  points: [], markers: new Map(), corrections: new Map(), vehicleChoices: [],
  start: null, end: null, routeLayer: null, map: null, config: null,
  scheduledRouteLayers: null, schedulePickupMarkers: [], selectedNameLabel: null,
  selectedPointIcon: null, selectedPointId: null,
  draggingMarker: null, draggingPoint: null,
};

const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const normalizeDistrict = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
const selectedDistricts = () => new Set([...document.querySelectorAll('#district-options input:checked')].map(input => input.value));

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.style.display = 'none', 4500);
}

function markerColor(point) {
  if (point.suspicious) return '#cf7b22';
  if (point.kind === 'facility') return '#2878a9';
  if (point.kind === 'request') return '#7954a1';
  return '#196b4a';
}

function currentCoordinate(point) {
  return state.corrections.get(point.id) || {latitude: point.latitude, longitude: point.longitude};
}

function scheduledTripsForPoint(point) {
  if (!state.config?.scheduledRoutes || point.kind === 'facility') return [];
  return state.config.scheduledRoutes.filter(route => route.waypoints.some(waypoint =>
    waypoint.role === 'pickup' && (waypoint.pointId === point.id || waypoint.name.trim().toLocaleLowerCase() === point.name.trim().toLocaleLowerCase())
  ));
}

function popupHtml(point) {
  const coordinate = currentCoordinate(point);
  const flags = point.flags.length ? `<p class="warning">${escapeHtml(point.flags.join(' · '))}</p>` : '<p>No automatic warnings</p>';
  const trips = scheduledTripsForPoint(point);
  const schedule = trips.length ? trips.map(route => {
    const waypoint = route.waypoints.find(item => item.role === 'pickup' && (item.pointId === point.id || item.name.trim().toLocaleLowerCase() === point.name.trim().toLocaleLowerCase()));
    return `<p><strong>Trip ${escapeHtml(route.id)}</strong> · ${escapeHtml(route.vehicle)} · ${escapeHtml(waypoint?.arrival || route.departure || 'No time')}</p>`;
  }).join('') : '<p class="hint">Not present in the loaded schedule</p>';
  return `<div class="marker-label">
    <h3>${escapeHtml(point.name)}</h3>
    <p>${escapeHtml(point.kind)} · ${escapeHtml(point.district || 'No district')} · Excel row ${point.row}</p>
    <p>${coordinate.latitude.toFixed(5)}, ${coordinate.longitude.toFixed(5)}</p>
    ${flags}
    ${schedule}
    <p class="hint">Hold Shift and drag this marker to correct its coordinate.</p>
    <div class="popup-actions"><button onclick="setRoutePoint('start','${point.id}')">Set start</button><button onclick="setRoutePoint('end','${point.id}')">Set end</button></div>
  </div>`;
}

function showSelectedPoint(point) {
  const coordinate = currentCoordinate(point);
  const trips = scheduledTripsForPoint(point);
  const tripText = trips.length
    ? trips.map(route => `Trip ${escapeHtml(route.id)} · ${escapeHtml(route.vehicle)}`).join('<br>')
    : 'Not present in the loaded schedule';
  $('#selected-point').innerHTML = `<h3>${escapeHtml(point.name)}</h3>
    <p>${escapeHtml(point.district || 'No district')} · ${escapeHtml(point.pointType || point.kind)}</p>
    <p>${coordinate.latitude.toFixed(5)}, ${coordinate.longitude.toFixed(5)}</p>
    <p>${tripText}</p>`;
}

function showMarkerName(marker, name) {
  if (state.selectedNameLabel) state.selectedNameLabel.remove();
  state.selectedNameLabel = L.tooltip({
    permanent: true,
    direction: 'top',
    offset: [0, -7],
    className: 'selected-marker-name',
  })
    .setLatLng(marker.getLatLng())
    .setContent(`<strong>${escapeHtml(name)}</strong>`)
    .addTo(state.map);
}

function showSelectedPointIcon(point, marker) {
  if (state.selectedPointIcon) state.selectedPointIcon.remove();
  state.selectedPointIcon = null;
  state.selectedPointId = null;
  if (!point || !['collection', 'facility'].includes(point.kind)) return;
  state.selectedPointId = point.id;
  state.selectedPointIcon = L.marker(marker.getLatLng(), {
    icon: point.kind === 'facility' ? state.facilityIcon : state.collectionPointIcon,
    interactive: false, keyboard: false, zIndexOffset: 1000,
  }).addTo(state.map);
}

function finishMarkerDrag() {
  if (!state.draggingMarker || !state.draggingPoint) return;
  const marker = state.draggingMarker;
  const point = state.draggingPoint;
  state.draggingMarker = null;
  state.draggingPoint = null;
  state.map.dragging.enable();
  const position = marker.getLatLng();
  state.corrections.set(point.id, {latitude: position.lat, longitude: position.lng});
  marker.bindPopup(popupHtml(point));
  if (state.selectedPointId === point.id) showSelectedPointIcon(point, marker);
  showMarkerName(marker, point.name);
  updateChanges();
  toast(`Corrected ${point.name}. Export when finished.`);
}

function configurePointCanvasIcons() {
  L.Canvas.include({
    _updateCollectionPoint(layer) {
      if (!this._drawing || layer._empty()) return;
      const context = this._ctx;
      const point = layer._point;
      const radius = Math.max(Math.round(layer._radius), 6);
      context.beginPath();
      context.arc(point.x, point.y, radius, 0, Math.PI * 2);
      this._fillStroke(context, layer);

      const half = Math.max(2.5, radius * .43);
      context.save();
      context.strokeStyle = '#fff';
      context.lineWidth = Math.max(1, radius * .18);
      context.lineJoin = 'round';
      context.strokeRect(point.x - half, point.y - half, half * 2, half * 2);
      context.beginPath();
      context.moveTo(point.x - half, point.y - half);
      context.lineTo(point.x, point.y);
      context.lineTo(point.x + half, point.y - half);
      context.moveTo(point.x, point.y);
      context.lineTo(point.x, point.y + half);
      context.stroke();
      context.restore();
    },
    _updateFacilityPoint(layer) {
      if (!this._drawing || layer._empty()) return;
      const context = this._ctx;
      const point = layer._point;
      const radius = Math.max(Math.round(layer._radius), 8);
      context.beginPath();
      context.arc(point.x, point.y, radius, 0, Math.PI * 2);
      this._fillStroke(context, layer);

      const half = radius * .46;
      context.save();
      context.strokeStyle = '#fff';
      context.fillStyle = '#fff';
      context.lineWidth = Math.max(1.2, radius * .16);
      context.lineJoin = 'round';
      context.strokeRect(point.x - half, point.y - half * .55, half * 2, half * 1.45);
      context.beginPath();
      context.moveTo(point.x - half * 1.15, point.y - half * .55);
      context.lineTo(point.x, point.y - half * 1.2);
      context.lineTo(point.x + half * 1.15, point.y - half * .55);
      context.stroke();
      context.fillRect(point.x - half * .18, point.y + half * .28, half * .36, half * .62);
      context.fillRect(point.x - half * .62, point.y - half * .18, half * .28, half * .28);
      context.fillRect(point.x + half * .34, point.y - half * .18, half * .28, half * .28);
      context.restore();
    },
  });
  state.CollectionPointCanvasMarker = L.CircleMarker.extend({
    _updatePath() { this._renderer._updateCollectionPoint(this); },
  });
  state.FacilityPointCanvasMarker = L.CircleMarker.extend({
    _updatePath() { this._renderer._updateFacilityPoint(this); },
  });
}

function addMarker(point) {
  if (point.latitude === null || point.longitude === null || Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) return;
  const coordinate = [point.latitude, point.longitude];
  const marker = point.kind === 'facility'
    ? new state.FacilityPointCanvasMarker(coordinate, {
      renderer: state.canvas, radius: 9, color: '#fff', weight: 1.5,
      fillColor: markerColor(point), fillOpacity: .96,
    }).addTo(state.map)
    : point.kind === 'collection'
      ? new state.CollectionPointCanvasMarker(coordinate, {
        renderer: state.canvas, radius: 7, color: '#fff', weight: 1.5,
        fillColor: markerColor(point), fillOpacity: .95,
      }).addTo(state.map)
    : L.circleMarker(coordinate, {
      renderer: state.canvas, radius: 5, color: '#fff', weight: 1.5,
      fillColor: markerColor(point), fillOpacity: .9,
    }).addTo(state.map);
  // Shift-dragging is coordinated by one shared map handler for performance.
  marker.on('mousedown', (event) => {
    if (!event.originalEvent.shiftKey) return;
    state.draggingMarker = marker;
    state.draggingPoint = point;
    state.map.dragging.disable();
  });
  marker.bindTooltip(point.name, {direction: 'top', opacity: .9});
  marker.bindPopup(() => popupHtml(point), {maxWidth: 340});
  marker.on('click', () => {
    showSelectedPoint(point);
    selectTripForCollectionPoint(point);
    marker.openPopup();
    showSelectedPointIcon(point, marker);
    showMarkerName(marker, point.name);
  });
  state.markers.set(point.id, marker);
}

window.setRoutePoint = function(which, id) {
  state[which] = state.points.find(point => point.id === id);
  $(`#route-${which}`).textContent = state[which].name;
  $('#check-route').disabled = !(state.start && state.end);
  state.markers.get(id)?.closePopup();
};

function filteredPoints() {
  const districts = selectedDistricts();
  return state.points.filter(point => !districts.size || districts.has(normalizeDistrict(point.district)));
}

function applyFilters() {
  const visible = filteredPoints();
  const ids = new Set(visible.map(point => point.id));
  if (state.selectedPointId && !ids.has(state.selectedPointId)) showSelectedPointIcon(null, null);
  for (const [id, marker] of state.markers) {
    if (ids.has(id) && !state.map.hasLayer(marker)) marker.addTo(state.map);
    if (!ids.has(id) && state.map.hasLayer(marker)) marker.remove();
  }
  $('#visible-count').textContent = visible.length.toLocaleString();
  $('#point-list').innerHTML = visible.slice(0, 300).map(point => `
    <button class="point-row" data-id="${point.id}">
      <span class="dot ${point.kind} ${point.suspicious ? 'flagged' : ''}"></span>
      <span><strong>${escapeHtml(point.name)}</strong><small>${escapeHtml(point.district || point.source)}${point.flags.length ? ' · ' + escapeHtml(point.flags.join(', ')) : ''}</small></span>
    </button>`).join('') + (visible.length > 300 ? `<p class="hint" style="padding:12px 20px">Showing the first 300 points. Choose a district to narrow the list.</p>` : '');
  document.querySelectorAll('.point-row').forEach(row => row.addEventListener('click', () => {
    const point = state.points.find(item => item.id === row.dataset.id);
    const marker = state.markers.get(point.id);
    if (!marker) return toast(`${point.name} has no valid coordinate to display.`);
    state.map.setView(marker.getLatLng(), 15);
    marker.openPopup();
    showSelectedPoint(point);
    showSelectedPointIcon(point, marker);
    showMarkerName(marker, point.name);
  }));
}

function updateChanges() {
  $('#change-count').textContent = state.corrections.size;
  $('#export').disabled = state.corrections.size === 0;
  if (state.config?.scheduledRoutes) selectScheduledRoute();
}

const TRIP_COLORS = ['#d73027', '#2878a9', '#1a9850', '#8e44ad', '#e67e22', '#00838f', '#c2185b', '#6d4c41', '#5e35b1', '#7a8f00'];

function routesForSelectedVehicle() {
  const vehicle = $('#vehicle-select').value;
  const districts = selectedDistricts();
  return (state.config?.scheduledRoutes || []).filter(route =>
    String(route.vehicle) === vehicle && (!districts.size || route.waypoints.some(waypoint =>
      waypoint.role === 'pickup' && districts.has(normalizeDistrict(waypoint.district))
    ))
  );
}

function selectedScheduledRoutes() {
  const routes = routesForSelectedVehicle();
  const tripId = $('#schedule-select').value;
  return tripId === '__all__' ? routes : routes.filter(route => String(route.id) === tripId);
}

function tripColor(route) {
  const routes = (state.config?.scheduledRoutes || []).filter(item => String(item.vehicle) === String(route.vehicle));
  const index = Math.max(0, routes.findIndex(item => String(item.id) === String(route.id)));
  return TRIP_COLORS[index] || `hsl(${Math.round(index * 137.508) % 360} 68% 42%)`;
}

function scheduleCoordinates(route) {
  return route.waypoints.map(waypoint => {
    const corrected = waypoint.pointId ? state.corrections.get(waypoint.pointId) : null;
    return corrected || {latitude: waypoint.latitude, longitude: waypoint.longitude};
  });
}

function isRoundTrip(route) {
  const coordinates = scheduleCoordinates(route);
  if (coordinates.length < 2) return false;
  const first = coordinates[0];
  const last = coordinates[coordinates.length - 1];
  return first.latitude === last.latitude && first.longitude === last.longitude;
}

function addTripStopMarkers(route, color) {
  const pickups = route.waypoints.filter(waypoint => waypoint.role === 'pickup');
  pickups.forEach((waypoint, index) => {
    const coordinate = waypoint.pointId ? state.corrections.get(waypoint.pointId) : null;
    const latitude = coordinate?.latitude ?? waypoint.latitude;
    const longitude = coordinate?.longitude ?? waypoint.longitude;
    if (latitude === null || longitude === null) return;
    const stopNumber = index + 1;
    const icon = L.divIcon({
      className: 'trip-stop-icon',
      html: `<span style="background:${color}">${stopNumber}</span>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12],
    });
    const marker = L.marker([latitude, longitude], {icon, zIndexOffset: 800});
    marker.bindTooltip(`Trip ${escapeHtml(route.id)} · Stop ${stopNumber} · ${escapeHtml(waypoint.name)}`, {direction: 'top'});
    marker.bindPopup(`<strong>Trip ${escapeHtml(route.id)} · Stop ${stopNumber}</strong><br>${escapeHtml(waypoint.name)}<br>${escapeHtml(waypoint.arrival || 'No arrival time')}`);
    state.scheduledRouteLayers.addLayer(marker);
  });
}

function renderTripStopList(routes) {
  if (!routes.length) {
    $('#trip-stop-list').innerHTML = '';
    return;
  }
  $('#trip-stop-list').innerHTML = routes.map(route => {
    let pickupNumber = 0;
    const closed = isRoundTrip(route);
    const rows = route.waypoints.map((waypoint, waypointIndex) => {
      let label = 'Waypoint';
      if (waypoint.role === 'start') label = 'Start';
      if (waypoint.role === 'pickup') label = `Stop ${++pickupNumber}`;
      if (waypoint.role === 'disposal') label = closed ? 'Return' : 'End';
      if (waypoint.role === 'return') label = 'Return';
      const time = waypoint.arrival || (waypoint.role === 'start' ? route.departure : '') || '';
      return `<button class="trip-stop-row" data-route-id="${escapeHtml(route.id)}" data-waypoint-index="${waypointIndex}"><span>${label}</span><strong>${escapeHtml(waypoint.name)}</strong><small>${escapeHtml(time)}</small></button>`;
    }).join('');
    const pickupCount = route.waypoints.filter(waypoint => waypoint.role === 'pickup').length;
    return `<details ${routes.length === 1 ? 'open' : ''}><summary>Trip ${escapeHtml(route.id)} · ${pickupCount} stop${pickupCount === 1 ? '' : 's'}</summary>${rows}</details>`;
  }).join('');

  document.querySelectorAll('.trip-stop-row').forEach(row => row.addEventListener('click', () => {
    const route = state.config.scheduledRoutes.find(item => String(item.id) === row.dataset.routeId);
    const waypoint = route?.waypoints[Number(row.dataset.waypointIndex)];
    if (!waypoint) return;
    const corrected = waypoint.pointId ? state.corrections.get(waypoint.pointId) : null;
    const latitude = corrected?.latitude ?? waypoint.latitude;
    const longitude = corrected?.longitude ?? waypoint.longitude;
    state.map.setView([latitude, longitude], 15);
    const point = waypoint.pointId ? state.points.find(item => item.id === waypoint.pointId) : null;
    const marker = point ? state.markers.get(point.id) : null;
    if (point && marker) {
      showSelectedPoint(point);
      showSelectedPointIcon(point, marker);
      marker.openPopup();
      showMarkerName(marker, point.name);
    } else {
      $('#selected-point').innerHTML = `<h3>${escapeHtml(waypoint.name)}</h3><p>${escapeHtml(waypoint.district || 'No district')} · Scheduled ${escapeHtml(waypoint.role)}</p><p>${latitude.toFixed(5)}, ${longitude.toFixed(5)}</p>`;
    }
  }));
}

function addMapLegend() {
  const legend = L.control({position: 'bottomright'});
  legend.onAdd = () => {
    const element = L.DomUtil.create('div', 'map-legend');
    element.innerHTML = `<strong>Map legend</strong>
      <div class="legend-row"><span class="legend-dot" style="background:#2878a9"></span>Facility</div>
      <div class="legend-row"><span class="legend-dot" style="background:#196b4a"></span>Collection point</div>
      <div class="legend-row"><span class="legend-dot" style="background:#cf7b22"></span>Flagged point</div>
      <div class="legend-row"><span class="legend-line"></span>Outbound road</div>
      <div class="legend-row"><span class="legend-line return"></span>Return road</div>
      <div class="legend-row"><span class="legend-stop">1</span>Pickup stop</div>`;
    L.DomEvent.disableClickPropagation(element);
    return element;
  };
  legend.addTo(state.map);
}

function clearScheduledRouteLayers() {
  if (state.scheduledRouteLayers) state.scheduledRouteLayers.remove();
  state.scheduledRouteLayers = null;
}

function updateScheduledMarkerVisibility() {
  const visibleRoutes = new Set(routesForSelectedVehicle());
  for (const marker of state.schedulePickupMarkers) {
    const visible = visibleRoutes.has(marker.scheduleRoute);
    if (visible && !state.map.hasLayer(marker)) marker.addTo(state.map);
    if (!visible && state.map.hasLayer(marker)) marker.remove();
  }
}

function populateDistrictSelect() {
  const selected = selectedDistricts();
  const pointDistricts = state.points.map(point => point.district);
  const scheduledRoutes = state.config?.scheduledRoutes || [];
  const tripDistricts = scheduledRoutes.flatMap(route =>
    route.waypoints.filter(waypoint => waypoint.role === 'pickup').map(waypoint => waypoint.district)
  );
  const districtLabels = new Map();
  for (const value of [...pointDistricts, ...tripDistricts]) {
    const key = normalizeDistrict(value);
    if (key && !districtLabels.has(key)) districtLabels.set(key, String(value).trim().replace(/\s+/g, ' '));
  }
  const tripIdsByDistrict = new Map([...districtLabels.keys()].map(key => [key, new Set()]));
  for (const route of scheduledRoutes) {
    for (const key of new Set(route.waypoints
      .filter(waypoint => waypoint.role === 'pickup')
      .map(waypoint => normalizeDistrict(waypoint.district))
      .filter(Boolean))) {
      if (!tripIdsByDistrict.has(key)) tripIdsByDistrict.set(key, new Set());
      tripIdsByDistrict.get(key).add(String(route.id));
    }
  }
  const districts = [...districtLabels]
    .sort((left, right) => {
      const countDifference = tripIdsByDistrict.get(right[0]).size - tripIdsByDistrict.get(left[0]).size;
      return countDifference || left[1].localeCompare(right[1]);
    });
  $('#district-options').innerHTML = districts
    .map(([key, label], index) => {
      const tripCount = tripIdsByDistrict.get(key).size;
      return `<label for="district-option-${index}"><input id="district-option-${index}" type="checkbox" value="${escapeHtml(key)}" ${selected.has(key) ? 'checked' : ''}><span>${escapeHtml(label)}</span><small>${tripCount} trip${tripCount === 1 ? '' : 's'}</small></label>`;
    }).join('');
  updateDistrictSummary();
}

function updateDistrictSummary() {
  const checked = [...document.querySelectorAll('#district-options input:checked')];
  $('#district-summary').textContent = checked.length === 0
    ? 'All districts'
    : checked.length === 1
      ? checked[0].parentElement.querySelector('span').textContent
      : `${checked.length} districts selected`;
}

function populateTripSelect(preferredTripId = '__all__') {
  const routes = routesForSelectedVehicle();
  $('#schedule-count').textContent = routes.length;
  $('#schedule-select').innerHTML = routes.length
    ? `<option value="__all__">All ${routes.length} trips</option>` + routes.map(route => `<option value="${escapeHtml(route.id)}">Trip ${escapeHtml(route.id)} · ${escapeHtml(route.departure || 'No time')}</option>`).join('')
    : '<option value="">No trips for this vehicle</option>';
  const preferredExists = [...$('#schedule-select').options].some(option => option.value === String(preferredTripId));
  $('#schedule-select').value = preferredExists ? String(preferredTripId) : '__all__';
  $('#schedule-select').disabled = !routes.length;
}

function selectScheduledRoute() {
  clearScheduledRouteLayers();
  const routes = selectedScheduledRoutes();
  renderTripStopList(routes);
  $('#check-scheduled-route').disabled = !routes.some(route => route.waypoints.length >= 2);
  if (!routes.length) {
    $('#schedule-detail').textContent = 'No trips available.';
    return;
  }
  const unresolved = routes.reduce((total, route) => total + route.unresolvedStops.length, 0);
  const missing = unresolved ? ` · ${unresolved} unresolved stop(s)` : '';
  $('#schedule-detail').textContent = `${routes.length} trip${routes.length === 1 ? '' : 's'} selected${missing}. Click below to calculate ORS road distance.`;
}

function selectVehicle(preferredTripId = '__all__') {
  clearScheduledRouteLayers();
  populateTripSelect(preferredTripId);
  updateScheduledMarkerVisibility();
  selectScheduledRoute();
}

function populateVehicleOptions(searchTerm = '', preferredVehicle = $('#vehicle-select').value) {
  const term = searchTerm.trim().toLocaleLowerCase();
  const matches = (state.vehicleChoices || []).filter(([vehicle]) =>
    !term || vehicle.toLocaleLowerCase().includes(term)
  );
  $('#vehicle-select').innerHTML = matches.length
    ? matches.map(([vehicle, tripCount]) => `<option value="${escapeHtml(vehicle)}">${escapeHtml(vehicle)} · ${tripCount} trip${tripCount === 1 ? '' : 's'}</option>`).join('')
    : '<option value="">No matching vehicle</option>';
  $('#vehicle-select').disabled = !matches.length;
  if (matches.some(([vehicle]) => vehicle === preferredVehicle)) $('#vehicle-select').value = preferredVehicle;
}

function selectVehicleAndTrip(vehicle, tripId) {
  $('#vehicle-search').value = '';
  populateVehicleOptions('', String(vehicle));
  $('#vehicle-select').value = String(vehicle);
  selectVehicle(tripId);
}

function selectTripForCollectionPoint(point) {
  if (!state.config?.scheduledRoutes || point.kind === 'facility') return;
  const matches = scheduledTripsForPoint(point);
  if (!matches.length) return;
  selectVehicleAndTrip(matches[0].vehicle, matches[0].id);
  if (matches.length > 1) toast(`${point.name} appears in ${matches.length} trips; showing Trip ${matches[0].id}.`);
}

function addSchedulePickupMarkers() {
  const seen = new Set();
  for (const route of state.config.scheduledRoutes) {
    for (const waypoint of route.waypoints) {
      if (waypoint.role !== 'pickup' || waypoint.pointId || waypoint.latitude === null || waypoint.longitude === null) continue;
      const key = `${route.id}|${waypoint.name}|${waypoint.latitude.toFixed(5)}|${waypoint.longitude.toFixed(5)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const marker = L.circleMarker([waypoint.latitude, waypoint.longitude], {
        renderer: state.canvas, radius: 6, color: '#fff', weight: 1.5,
        fillColor: tripColor(route), fillOpacity: .95,
      }).addTo(state.map);
      marker.bindTooltip(`${waypoint.name} · Trip ${route.id}`, {direction: 'top'});
      marker.bindPopup(`<div class="marker-label"><h3>${escapeHtml(waypoint.name)}</h3><p>Scheduled pickup · ${escapeHtml(waypoint.district || 'No district')}</p><p>${waypoint.latitude.toFixed(5)}, ${waypoint.longitude.toFixed(5)}</p><p><strong>Trip ${escapeHtml(route.id)}</strong> · ${escapeHtml(route.vehicle)} · ${escapeHtml(waypoint.arrival || 'No arrival time')}</p><p class="hint">Clicking this marker selects its scheduled trip.</p></div>`);
      marker.on('click', () => {
        showSelectedPointIcon(null, null);
        $('#selected-point').innerHTML = `<h3>${escapeHtml(waypoint.name)}</h3>
          <p>${escapeHtml(waypoint.district || 'No district')} · Scheduled pickup</p>
          <p>${waypoint.latitude.toFixed(5)}, ${waypoint.longitude.toFixed(5)}</p>
          <p>Trip ${escapeHtml(route.id)} · ${escapeHtml(route.vehicle)}</p>`;
        selectVehicleAndTrip(route.vehicle, route.id);
        marker.openPopup();
        showMarkerName(marker, waypoint.name);
      });
      marker.scheduleWaypoint = waypoint;
      marker.scheduleRoute = route;
      state.schedulePickupMarkers.push(marker);
    }
  }
}

function nearestVisibleMarker(latlng, radiusPixels) {
  const clicked = state.map.latLngToContainerPoint(latlng);
  let nearest = null;
  let nearestDistanceSquared = radiusPixels * radiusPixels;

  for (const point of state.points) {
    const marker = state.markers.get(point.id);
    if (!marker || !state.map.hasLayer(marker)) continue;
    const position = state.map.latLngToContainerPoint(marker.getLatLng());
    const distanceSquared = ((position.x - clicked.x) ** 2) + ((position.y - clicked.y) ** 2);
    if (distanceSquared <= nearestDistanceSquared) {
      nearestDistanceSquared = distanceSquared;
      nearest = {marker, point};
    }
  }

  for (const marker of state.schedulePickupMarkers) {
    if (!state.map.hasLayer(marker)) continue;
    const position = state.map.latLngToContainerPoint(marker.getLatLng());
    const distanceSquared = ((position.x - clicked.x) ** 2) + ((position.y - clicked.y) ** 2);
    if (distanceSquared <= nearestDistanceSquared) {
      nearestDistanceSquared = distanceSquared;
      nearest = {marker, waypoint: marker.scheduleWaypoint, route: marker.scheduleRoute};
    }
  }

  return nearest;
}

function selectNearestMarker(event) {
  const nearest = nearestVisibleMarker(event.latlng, 18);
  if (!nearest) return;
  if (nearest.point) {
    showSelectedPoint(nearest.point);
    selectTripForCollectionPoint(nearest.point);
    nearest.marker.openPopup();
    showSelectedPointIcon(nearest.point, nearest.marker);
    showMarkerName(nearest.marker, nearest.point.name);
    return;
  }

  const {marker, waypoint, route} = nearest;
  showSelectedPointIcon(null, null);
  $('#selected-point').innerHTML = `<h3>${escapeHtml(waypoint.name)}</h3>
    <p>${escapeHtml(waypoint.district || 'No district')} · Scheduled pickup</p>
    <p>${waypoint.latitude.toFixed(5)}, ${waypoint.longitude.toFixed(5)}</p>
    <p>Trip ${escapeHtml(route.id)} · ${escapeHtml(route.vehicle)}</p>`;
  selectVehicleAndTrip(route.vehicle, route.id);
  marker.openPopup();
  showMarkerName(marker, waypoint.name);
}

async function requestOrsRoute(coordinates, errorMessage = 'Route request failed') {
  const response = await fetch('/api/route', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({coordinates}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || errorMessage);
  return data;
}

async function checkScheduledRoute() {
  const routes = selectedScheduledRoutes().filter(route => route.waypoints.length >= 2);
  if (!routes.length) return;
  const button = $('#check-scheduled-route');
  button.disabled = true;
  clearScheduledRouteLayers();
  state.scheduledRouteLayers = L.featureGroup().addTo(state.map);
  const results = [];
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index];
    button.textContent = `Checking ORS ${index + 1}/${routes.length}…`;
    try {
      const coordinates = scheduleCoordinates(route).map(point => [point.longitude, point.latitude]);
      const color = tripColor(route);
      const roundTrip = isRoundTrip(route);
      let distanceKm = 0;
      let cached = true;
      if (roundTrip && coordinates.length >= 3) {
        const outbound = await requestOrsRoute(coordinates.slice(0, -1), 'Outbound route request failed');
        const returnRoute = await requestOrsRoute(coordinates.slice(-2), 'Return route request failed');
        distanceKm = Math.round((outbound.distanceKm + returnRoute.distanceKm) * 100) / 100;
        cached = Boolean(outbound.cached && returnRoute.cached);
        const outboundLayer = L.geoJSON(outbound.geometry, {style: {color, weight: 6, opacity: .88}});
        outboundLayer.bindPopup(`<strong>Trip ${escapeHtml(route.id)} · Outbound</strong><br>ORS distance: ${escapeHtml(outbound.distanceKm)} km`);
        const returnLayer = L.geoJSON(returnRoute.geometry, {style: {color, weight: 5, opacity: .88, dashArray: '10 8'}});
        returnLayer.bindPopup(`<strong>Trip ${escapeHtml(route.id)} · Return</strong><br>ORS distance: ${escapeHtml(returnRoute.distanceKm)} km`);
        state.scheduledRouteLayers.addLayer(outboundLayer);
        state.scheduledRouteLayers.addLayer(returnLayer);
      } else {
        const data = await requestOrsRoute(coordinates, 'Scheduled route request failed');
        distanceKm = data.distanceKm;
        cached = Boolean(data.cached);
        const layer = L.geoJSON(data.geometry, {style: {color, weight: 6, opacity: .86}});
        layer.bindPopup(`<strong>Trip ${escapeHtml(route.id)}</strong><br>ORS distance: ${escapeHtml(data.distanceKm)} km`);
        state.scheduledRouteLayers.addLayer(layer);
      }
      addTripStopMarkers(route, color);
      results.push({route, color, distanceKm, roundTrip, cached});
    } catch (error) {
      results.push({route, color: tripColor(route), error: error.message});
    }
  }
  if (state.scheduledRouteLayers.getLayers().length) {
    state.map.fitBounds(state.scheduledRouteLayers.getBounds(), {padding: [35, 35]});
  }
  $('#schedule-detail').innerHTML = results.map(result => `<div class="trip-result"><span class="trip-swatch" style="background:${result.color}"></span><span>Trip ${escapeHtml(result.route.id)}${result.cached ? ' · cached' : ''}</span><span class="trip-distance">${result.error ? escapeHtml(result.error) : `ORS ${result.roundTrip ? 'round trip ' : ''}${escapeHtml(result.distanceKm)} km`}</span></div>`).join('');
  const failures = results.filter(result => result.error).length;
  if (failures) toast(`${failures} trip${failures === 1 ? '' : 's'} could not be routed by ORS.`);
  button.textContent = 'Show trips on ORS roads';
  button.disabled = false;
}

async function checkRoute() {
  const button = $('#check-route');
  button.disabled = true;
  button.textContent = 'Checking ORS…';
  const points = [state.start, state.end, state.start].map(currentCoordinate);
  try {
    const coordinates = points.map(point => [point.longitude, point.latitude]);
    const outbound = await requestOrsRoute(coordinates.slice(0, 2), 'Outbound route request failed');
    const returnRoute = await requestOrsRoute(coordinates.slice(1), 'Return route request failed');
    if (state.routeLayer) state.routeLayer.remove();
    state.routeLayer = L.featureGroup([
      L.geoJSON(outbound.geometry, {style: {color: '#196b4a', weight: 6, opacity: .88}}),
      L.geoJSON(returnRoute.geometry, {style: {color: '#196b4a', weight: 5, opacity: .88, dashArray: '10 8'}}),
    ]).addTo(state.map);
    state.map.fitBounds(state.routeLayer.getBounds(), {padding: [35, 35]});
    const distanceKm = Math.round((outbound.distanceKm + returnRoute.distanceKm) * 100) / 100;
    const cached = outbound.cached && returnRoute.cached;
    const result = $('#route-result');
    result.hidden = false;
    result.innerHTML = `<strong>ORS round-trip distance: ${distanceKm.toLocaleString()} km</strong><br><span class="muted">Solid outbound · dashed return · ${escapeHtml(outbound.profile)}${cached ? ' · cached' : ''}</span>`;
  } catch (error) { toast(error.message); }
  finally { button.textContent = 'Check round trip'; button.disabled = false; }
}

function clearManualRoute() {
  state.start = state.end = null;
  $('#route-start').textContent = $('#route-end').textContent = 'Not selected';
  $('#check-route').disabled = true;
  $('#route-result').hidden = true;
  if (state.routeLayer) state.routeLayer.remove();
  state.routeLayer = null;
}

function resetFiltersAndRoutes() {
  document.querySelectorAll('#district-options input').forEach(input => { input.checked = false; });
  $('#district-dropdown').open = false;
  updateDistrictSummary();
  $('#vehicle-search').value = '';
  const firstVehicle = state.vehicleChoices[0]?.[0] || '';
  populateVehicleOptions('', firstVehicle);
  applyFilters();
  selectVehicle();
  clearManualRoute();
  showSelectedPointIcon(null, null);
  if (state.selectedNameLabel) state.selectedNameLabel.remove();
  state.selectedNameLabel = null;
  $('#selected-point').innerHTML = '<span class="hint">Click a collection-point marker to see its details.</span>';
  const visibleMarkers = [...state.markers.values()].filter(marker => state.map.hasLayer(marker));
  if (visibleMarkers.length) state.map.fitBounds(L.featureGroup(visibleMarkers).getBounds(), {padding: [25, 25]});
  toast('Filters and routes were reset. Coordinate corrections were kept.');
}

async function exportCorrections() {
  const button = $('#export');
  button.disabled = true;
  button.textContent = 'Exporting…';
  try {
    const corrections = [...state.corrections].map(([id, coordinate]) => ({id, ...coordinate}));
    const response = await fetch('/api/export', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({corrections})});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Export failed');
    $('#export-result').textContent = `Saved ${data.count} corrections in ${data.files.length} workbook(s). See coordinate_exports.`;
    toast('Corrected workbook copies and an audit CSV were exported.');
  } catch (error) { toast(error.message); }
  finally { button.textContent = 'Export corrected workbooks'; button.disabled = false; }
}

async function init() {
  if (!window.L) {
    $('#summary').textContent = 'Leaflet could not load. Check the internet connection and reload.';
    return;
  }
  const response = await fetch('/api/config');
  state.config = await response.json();
  state.points = state.config.points;
  state.map = L.map('map', {preferCanvas: true}).setView([10.55, 76.2], 8);
  state.map.on('click', selectNearestMarker);
  state.map.on('mousemove', event => {
    if (state.draggingMarker) state.draggingMarker.setLatLng(event.latlng);
  });
  state.map.on('mouseup', finishMarkerDrag);
  state.canvas = L.canvas({padding: .5});
  configurePointCanvasIcons();
  state.facilityIcon = L.icon({
    iconUrl: '/assets/facility-marker.png',
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    popupAnchor: [0, -18],
    tooltipAnchor: [0, -17],
    className: 'facility-map-marker',
  });
  state.collectionPointIcon = L.icon({
    iconUrl: '/assets/collection-point-marker.png',
    iconSize: [28, 28],
    iconAnchor: [14, 21],
    popupAnchor: [0, -22],
    tooltipAnchor: [0, -21],
    className: 'collection-point-map-marker',
  });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors'
  }).addTo(state.map);
  addMapLegend();
  state.points.forEach(addMarker);
  const validMarkers = [...state.markers.values()];
  if (validMarkers.length) state.map.fitBounds(L.featureGroup(validMarkers).getBounds(), {padding: [25, 25]});
  const flagged = state.points.filter(point => point.suspicious).length;
  $('#summary').textContent = `${state.points.length.toLocaleString()} points from ${state.config.sources.length} workbook(s) · ${flagged.toLocaleString()} flagged`;
  const schedules = state.config.scheduledRoutes || [];
  $('#schedule-count').textContent = schedules.length;
  const vehicleTripCounts = new Map();
  for (const route of schedules) {
    const vehicle = String(route.vehicle);
    vehicleTripCounts.set(vehicle, (vehicleTripCounts.get(vehicle) || 0) + 1);
  }
  const vehicles = [...vehicleTripCounts]
    .sort((left, right) => (right[1] - left[1]) || left[0].localeCompare(right[0]));
  state.vehicleChoices = vehicles;
  populateVehicleOptions();
  populateDistrictSelect();
  addSchedulePickupMarkers();
  if (schedules.length) selectVehicle();
  if (!state.config.routingAvailable) $('#route-result').textContent = 'Set ORS_API_KEY to enable route checks.';
  applyFilters();
}

$('#check-route').addEventListener('click', checkRoute);
$('#clear-route').addEventListener('click', clearManualRoute);
$('#reset-all').addEventListener('click', resetFiltersAndRoutes);
$('#export').addEventListener('click', exportCorrections);
$('#vehicle-search').addEventListener('input', event => {
  populateVehicleOptions(event.target.value);
  selectVehicle();
});
$('#vehicle-select').addEventListener('change', () => selectVehicle());
$('#district-options').addEventListener('change', () => {
  updateDistrictSummary();
  applyFilters();
  selectVehicle();
});
$('#schedule-select').addEventListener('change', selectScheduledRoute);
$('#check-scheduled-route').addEventListener('click', checkScheduledRoute);
init().catch(error => toast(error.message));
