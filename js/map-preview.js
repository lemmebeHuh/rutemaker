/**
 * Map Preview Module
 * Handles Leaflet map integration, route display, interactive waypoint drawing,
 * OSRM road-snapping routing, and Undo/Redo history.
 */

const MapPreview = (() => {
  'use strict';

  let map = null;
  let originalRouteLayer = null;
  let modifiedRouteLayer = null;
  let waypointMarkers = [];
  let routingRouteLayer = null;
  let drawMode = false;
  let freehandMode = false;
  let snapToRoads = true;
  let isDrawingFreehand = false;
  let freehandPoints = [];
  let freehandTempLayer = null;
  
  let waypoints = []; // current waypoints
  
  // History for Undo/Redo
  let history = [[]];
  let historyIndex = 0;

  let onRouteCalculated = null;

  // router.project-osrm.org only serves car routes (it ignores the profile), which sends
  // runners around one-way streets. FOSSGIS hosts real foot and bike profiles.
  const ROUTING_URL = 'https://routing.openstreetmap.de';

  let currentSport = 'Biking';
  let routeRequestId = 0;       // ignores responses of outdated routing requests
  let hasUploadedBase = false;  // history[0] is an uploaded track, not a routed one

  function init(containerId, routeCallback) {
    onRouteCalculated = routeCallback;

    map = L.map(containerId, {
      zoomControl: true,
      attributionControl: true,
    }).setView([-6.9, 107.64], 13);

    // The Carto basemaps now need an API key, so both styles use the standard OSM tiles
    const osmUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
    const attribution = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> | Routing: FOSSGIS';
    const light = L.tileLayer(osmUrl, { attribution, maxZoom: 19 });
    const dark = L.tileLayer(osmUrl, { attribution, maxZoom: 19, className: 'map-tiles-dark' });
    (document.documentElement.getAttribute('data-theme') === 'dark' ? dark : light).addTo(map);
    L.control.layers({ "Light": light, "Dark": dark }, null, { position: 'bottomleft' }).addTo(map);

    // Add Search Geocoder
    if (L.Control.Geocoder) {
      L.Control.geocoder({
        defaultMarkGeocode: false,
        position: 'topleft',
        placeholder: "Search for a place...",
      }).on('markgeocode', function(e) {
        map.fitBounds(e.geocode.bbox);
        
        // Add a temporary marker for the searched place
        const marker = L.marker(e.geocode.center).addTo(map);
        marker.bindPopup(e.geocode.name).openPopup();
        
        // Remove the temporary marker after 5 seconds
        setTimeout(() => {
          map.removeLayer(marker);
        }, 5000);
      }).addTo(map);
    }

    map.on('click', (e) => {
      if (drawMode && !freehandMode) {
        addWaypoint(e.latlng.lat, e.latlng.lng);
        saveHistory();
      }
    });

    // Freehand drawing events
    const startFreehand = (latlng) => {
      isDrawingFreehand = true;
      freehandPoints = [latlng];
      if (freehandTempLayer) map.removeLayer(freehandTempLayer);
      freehandTempLayer = L.polyline(freehandPoints, { color: '#fc4c02', weight: 4, dashArray: '5, 10' }).addTo(map);
    };

    const moveFreehand = (latlng) => {
      freehandPoints.push(latlng);
      freehandTempLayer.setLatLngs(freehandPoints);
    };

    const endFreehand = () => {
      if (!isDrawingFreehand || !freehandMode) return;
      isDrawingFreehand = false;

      if (freehandPoints.length > 5) {
        // Convert Leaflet LatLng objects to plain {lat, lng} for simplifier
        const rawPoints = freehandPoints.map(p => ({ lat: p.lat, lng: p.lng }));
        
        // Find an epsilon that yields between 20 and 70 points so OSRM maps it closely 
        // without exceeding the max waypoints limit (approx 100).
        let simplified = [];
        let epsilon = 0.0001;
        for (let i = 0; i < 20; i++) {
          simplified = RouteSimplifier.ramerDouglasPeucker(rawPoints, epsilon);
          if (simplified.length <= 70) break;
          epsilon += 0.0001;
        } 
        
        // Ensure closed loop
        if (simplified.length > 2) {
          simplified.push({...simplified[0]});
        }

        waypoints = simplified;
        saveHistory();
        renderWaypoints();
        calculateRoute();
      }
      
      if (freehandTempLayer) map.removeLayer(freehandTempLayer);
      freehandTempLayer = null;
      freehandPoints = [];
      setFreehandMode(false); // auto turn off after one shape
    };

    map.on('mousedown', (e) => { if (freehandMode) startFreehand(e.latlng); });
    map.on('mousemove', (e) => { if (isDrawingFreehand && freehandMode) moveFreehand(e.latlng); });
    document.addEventListener('mouseup', endFreehand);

    // Touch screens do not send mousemove while a finger is dragging
    const container = map.getContainer();
    const onTouch = (handler) => (e) => {
      if (!freehandMode || e.touches.length !== 1) return;
      e.preventDefault();
      handler(map.mouseEventToLatLng(e.touches[0]));
    };
    container.addEventListener('touchstart', onTouch(startFreehand), { passive: false });
    container.addEventListener('touchmove', onTouch((latlng) => { if (isDrawingFreehand) moveFreehand(latlng); }), { passive: false });
    container.addEventListener('touchend', endFreehand);
  }
  
  function saveHistory() {
    // Drop future history if we are in middle of undo stack
    if (historyIndex < history.length - 1) {
      history = history.slice(0, historyIndex + 1);
    }
    // Deep copy waypoints
    history.push(waypoints.map(wp => ({...wp})));
    historyIndex++;
    updateUndoRedoUI();
  }
  
  function undo() {
    if (historyIndex > 0) {
      historyIndex--;
      restoreHistoryState();
    }
  }
  
  function redo() {
    if (historyIndex < history.length - 1) {
      historyIndex++;
      restoreHistoryState();
    }
  }
  
  function restoreHistoryState() {
    waypoints = history[historyIndex].map(wp => ({...wp}));
    renderWaypoints();
    if (historyIndex === 0 && hasUploadedBase) {
      clearRoutingLayer();
      if (onRouteCalculated) onRouteCalculated({ restoreUploaded: true });
    } else if (waypoints.length >= 2) {
      calculateRoute();
    } else {
      clearRoutingLayer();
      if (onRouteCalculated) onRouteCalculated(null);
    }
    updateUndoRedoUI();
  }
  
  function updateUndoRedoUI() {
    const btnUndo = document.getElementById('btn-undo');
    const btnRedo = document.getElementById('btn-redo');
    if(btnUndo) btnUndo.disabled = (historyIndex <= 0);
    if(btnRedo) btnRedo.disabled = (historyIndex >= history.length - 1);
  }

  function displayRoute(trackpoints, type = 'original') {
    if (!map) return;

    const coords = trackpoints
      .filter(tp => tp.position)
      .map(tp => [tp.position.latitudeDegrees, tp.position.longitudeDegrees]);

    if (coords.length === 0) return;

    const style = type === 'original'
      ? { color: '#111827', weight: 3, opacity: 0.8, dashArray: null }
      : { color: '#10b981', weight: 3, opacity: 0.9, dashArray: '8 4' };

    if (type === 'original') {
      if (originalRouteLayer) map.removeLayer(originalRouteLayer);
      originalRouteLayer = L.polyline(coords, style).addTo(map);
      map.fitBounds(originalRouteLayer.getBounds(), { padding: [30, 30] });
    } else {
      if (modifiedRouteLayer) map.removeLayer(modifiedRouteLayer);
      modifiedRouteLayer = L.polyline(coords, style).addTo(map);
    }
  }

  function setDrawMode(enabled, sport = currentSport) {
    drawMode = enabled;
    currentSport = sport;
    if (!enabled) setFreehandMode(false);
    if (map) map.getContainer().classList.toggle('map-edit-mode', enabled);
    // Waypoints can only be moved in draw mode, so scrolling past an uploaded route cannot change it
    waypointMarkers.forEach(m => enabled ? m.dragging.enable() : m.dragging.disable());
  }

  function setSport(sport) {
    currentSport = sport;
    if (routingRouteLayer) calculateRoute();
  }

  function setSnapToRoads(enabled) {
    snapToRoads = enabled;
    // Recalculate route with new setting
    if (routingRouteLayer) calculateRoute();
  }

  function isSnapEnabled() {
    return snapToRoads;
  }

  function setFreehandMode(enabled) {
    if (enabled && !drawMode) return;
    freehandMode = enabled;
    if (map) {
      if (enabled) {
        map.dragging.disable();
        map.getContainer().classList.add('map-freehand-active');
      } else {
        map.dragging.enable();
        map.getContainer().classList.remove('map-freehand-active');
        isDrawingFreehand = false;
        if (freehandTempLayer) map.removeLayer(freehandTempLayer);
        freehandTempLayer = null;
      }
    }
    
    // Update UI button state if it exists
    const btnFreehand = document.getElementById('btn-freehand');
    if (btnFreehand) {
      if (enabled) btnFreehand.classList.add('active');
      else btnFreehand.classList.remove('active');
    }
  }

  function addWaypoint(lat, lng, doRender = true) {
    waypoints.push({ lat, lng });
    if(doRender) {
      renderWaypoints();
      if (waypoints.length >= 2) calculateRoute();
    }
  }
  
  /**
   * Show editable waypoints for an uploaded file. Does not calculate a route: that
   * would replace the uploaded track with a road-snapped detour through these few
   * waypoints. The route is only recalculated once the user edits a waypoint.
   */
  function loadWaypoints(newWaypoints) {
    waypoints = newWaypoints;
    history = [];
    historyIndex = -1;
    saveHistory();
    hasUploadedBase = true;
    renderWaypoints();
    clearRoutingLayer();
  }

  function clearRoutingLayer() {
    routeRequestId++;
    if (routingRouteLayer) map.removeLayer(routingRouteLayer);
    routingRouteLayer = null;
  }

  function renderWaypoints() {
    // Clear old markers
    for (const marker of waypointMarkers) map.removeLayer(marker);
    waypointMarkers = [];

    waypoints.forEach((wp, index) => {
      const icon = L.divIcon({
        className: 'waypoint-marker',
        html: `<div class="waypoint-dot">${index + 1}</div>`,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const marker = L.marker([wp.lat, wp.lng], {
        icon,
        draggable: true,
      }).addTo(map);
      if (!drawMode) marker.dragging.disable();

      // Context menu to delete point
      marker.on('contextmenu', () => {
        if (!drawMode) return;
        waypoints.splice(index, 1);
        saveHistory();
        renderWaypoints();
        if(waypoints.length >= 2) calculateRoute();
        else {
           clearRoutingLayer();
           if (onRouteCalculated) onRouteCalculated(null);
        }
      });

      marker.on('dragend', (e) => {
        const pos = e.target.getLatLng();
        waypoints[index] = { lat: pos.lat, lng: pos.lng };
        saveHistory();
        if (waypoints.length >= 2) calculateRoute();
      });

      waypointMarkers.push(marker);
    });
  }

  async function calculateRoute() {
    if (waypoints.length < 2) return;
    const requestId = ++routeRequestId;

    // If snap is disabled, use straight lines between waypoints
    if (!snapToRoads) {
      displayStraightRoute();
      return;
    }

    const profile = currentSport === 'Biking' ? 'bike' : 'foot';
    const coords = waypoints.map(wp => `${wp.lng},${wp.lat}`).join(';');
    const url = `${ROUTING_URL}/routed-${profile}/route/v1/${profile}/${coords}?overview=full&geometries=geojson`;

    try {
      const response = await fetch(url);
      const data = await response.json();
      if (requestId !== routeRequestId) return;

      if (data.code !== 'Ok' || !data.routes || data.routes.length === 0) {
        displayStraightRoute(true);
        return;
      }

      const route = data.routes[0];
      const routeCoords = route.geometry.coordinates.map(c => [c[1], c[0]]);

      if (routingRouteLayer) map.removeLayer(routingRouteLayer);
      routingRouteLayer = L.polyline(routeCoords, {
        color: '#fc4c02', weight: 4, opacity: 0.9,
      }).addTo(map);

      if (onRouteCalculated) {
        onRouteCalculated({
          coordinates: routeCoords,
          distanceMeters: route.distance,
          durationSeconds: route.duration,
        });
      }
    } catch (error) {
      if (requestId === routeRequestId) displayStraightRoute(true);
    }
  }

  function displayStraightRoute(snapFailed = false) {
    if (routingRouteLayer) map.removeLayer(routingRouteLayer);
    const coords = waypoints.map(wp => [wp.lat, wp.lng]);
    routingRouteLayer = L.polyline(coords, {
      color: '#fc4c02', weight: 4, opacity: 0.9, dashArray: '5 5',
    }).addTo(map);

    if (onRouteCalculated) {
      let total = 0;
      for (let i = 1; i < coords.length; i++) {
        total += RouteEngine.haversineDistance(
          coords[i-1][0], coords[i-1][1], coords[i][0], coords[i][1]
        );
      }
      onRouteCalculated({
        coordinates: coords, distanceMeters: total, durationSeconds: 0, snapFailed,
      });
    }
  }

  function clearWaypoints() {
    waypoints = [];
    history = [[]];
    historyIndex = 0;
    hasUploadedBase = false;
    renderWaypoints();
    clearRoutingLayer();
    updateUndoRedoUI();
  }

  function clearRoutes() {
    if (originalRouteLayer) { map.removeLayer(originalRouteLayer); originalRouteLayer = null; }
    if (modifiedRouteLayer) { map.removeLayer(modifiedRouteLayer); modifiedRouteLayer = null; }
  }

  function invalidateSize() {
    if (map) setTimeout(() => map.invalidateSize(), 100);
  }

  return {
    init, displayRoute, setDrawMode, setSport, setFreehandMode, setSnapToRoads, isSnapEnabled, addWaypoint, calculateRoute,
    clearWaypoints, clearRoutes, invalidateSize, loadWaypoints,
    undo, redo
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MapPreview;



