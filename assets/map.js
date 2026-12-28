/* Redlands Wifi Project — map. Plain script, no build step. */
(function () {
  'use strict';

  // Every page shares this map: the fence, the canvas markers and the popup panning are
  // the same everywhere, only the dataset differs. A page sets window.RWPMapConfig before
  // loading this script to plot something other than the WiFi networks; the defaults below
  // are the main map, so index.html needs no configuration at all.
  var CONFIG = window.RWPMapConfig || {};
  var DB_URL = CONFIG.dbUrl || 'data/networks.json';
  // The JSON key holding the records: 'networks' for the WiFi map, 'devices' for the rest.
  var RECORDS_KEY = CONFIG.recordsKey || 'networks';
  var NOUN = CONFIG.noun || 'network';
  var BOUNDARY_URL = 'data/redlands-boundary.geojson';
  // Used only if the boundary file fails to load: bbox of ZCTA 92373 + 92374.
  var FALLBACK_BOUNDS = [[33.93438, -117.24996], [34.09923, -117.03414]];
  // R11: the map of everywhere else has no boundary to draw and no fence to stay inside.
  var FENCED = CONFIG.fenced !== false;
  var EMPTY_VIEW = { center: [34.0556, -117.1825], zoom: 9 };
  var CAMERA_COLOR = '#ff3355';
  var COLORS = CONFIG.colors || { encrypted: '#33ff66', open: '#ffb000', camera: CAMERA_COLOR };
  // Keep auto-panned popups clear of the zoom control (top left); Leaflet's default elsewhere.
  var POPUP_OPTIONS = { autoPanPaddingTopLeft: [50, 10], autoPanPaddingBottomRight: [5, 5] };
  // Extra room on every side of the popup when the fence is loosened for it. Must cover the largest
  // auto-pan padding above (50) plus the popup tip below the box (~20, outside offsetHeight).
  var POPUP_SLACK = 60;

  var statsEl = document.getElementById('stats');
  // stats.js may have failed to load; the breakdown must not say "loading" forever.
  if (!window.RWPStats) {
    var breakdownStatus = document.getElementById('security-status');
    if (breakdownStatus) breakdownStatus.textContent = '> security breakdown unavailable';
  }
  // A missing stats.js, or a cached one from before the list existed (#13), never fills the list.
  if (!window.RWPStats || !window.RWPStats.securityCategory) {
    var listStatus = document.getElementById('list-status');
    if (listStatus) listStatus.textContent = '> category list unavailable';
  }
  // Likewise for a stats.js cached from before the kind column existed (#65).
  if (!window.RWPStats || !window.RWPStats.kindOf) {
    var kindStatusEl = document.getElementById('kind-status');
    if (kindStatusEl) kindStatusEl.textContent = '> kind list unavailable';
  }
  var errorEl = document.getElementById('error');

  // Per-kind map filter (#65, R10.3). Only the main map has both the toggle container and a
  // classifier to drive it; the Bluetooth and Flock pages share this script but have neither, so
  // they keep the single unfiltered layer they have always had. A stats.js cached from before R10
  // has no kindOf either, and degrades the same way.
  var filtersEl = document.getElementById('kind-filters');
  var KINDS = window.RWPStats && window.RWPStats.KINDS;
  var kindClassifier = window.RWPStats && window.RWPStats.kindOf;
  var kindFilterOn = !!(filtersEl && KINDS && kindClassifier);

  // The one-of-four filter in the panel above the map (R12): everything, encrypted, open, or Flock cameras.
  // Only the WiFi maps carry its container, and only they overlay the cameras.
  var typesEl = document.getElementById('type-filters');
  var CAMERAS_URL = typesEl ? (CONFIG.camerasUrl || 'data/flock.json') : null;

  function showError(message) {
    var line = document.createElement('p');
    line.style.margin = '0';
    line.textContent = '! ' + message;
    errorEl.appendChild(line);
    errorEl.hidden = false;
  }

  function isEncrypted(auth) {
    return /WEP|WPA|RSN/i.test(String(auth || ''));
  }

  function fetchJson(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (res) {
      if (!res.ok) throw new Error(url + ' returned HTTP ' + res.status);
      return res.json();
    });
  }

  // [label, value, optional CSS class] per row, in display order.
  function defaultPopupRows(net) {
    var ssid = typeof net.ssid === 'string' && net.ssid.trim() !== '' ? net.ssid : 'hidden';
    return [
      ['SSID', ssid, 'ssid'],
      ['BSSID', net.bssid],
      ['Auth', net.auth || 'unknown'],
      ['Channel', net.channel],
      ['First seen', net.first_seen]
    ];
  }

  function cameraPopupRows(camera) {
    // A camera keeps the shape of the row it was heard on (R9.3): a WiFi camera has an
    // ssid, a Bluetooth one has only an advertised name and no auth or channel.
    var ble = !('ssid' in camera) && typeof camera.name === 'string';
    var label = ble ? camera.name : camera.ssid;
    label = typeof label === 'string' && label.trim() !== '' ? label : (ble ? 'unnamed' : 'hidden');
    return [
      [ble ? 'Name' : 'SSID', label, 'ssid'],
      [ble ? 'Address' : 'BSSID', camera.bssid],
      // Which rule in data/flock-rules.json put this marker here, so the claim is auditable.
      ['Matched by', camera.matched_by],
      ['First seen', camera.first_seen]
    ];
  }
  var popupRows = CONFIG.popupRows === 'camera' ? cameraPopupRows : (CONFIG.popupRows || defaultPopupRows);

  // One colour per record. The WiFi map splits on encryption; other maps are single-colour.
  function defaultKindOf(net) {
    return isEncrypted(net.auth) ? 'encrypted' : 'open';
  }
  var kindOf = CONFIG.kindOf || defaultKindOf;

  function popupFor(net, rowsFor) {
    var dl = document.createElement('dl');
    dl.className = 'net-popup';
    rowsFor(net).forEach(function (row) {
      var dt = document.createElement('dt');
      dt.textContent = row[0];
      var dd = document.createElement('dd');
      dd.textContent = row[1] === undefined || row[1] === null || row[1] === '' ? '—' : String(row[1]);
      if (row[2]) dd.className = row[2];
      dl.appendChild(dt);
      dl.appendChild(dd);
    });
    return dl;
  }

  // Coordinates must be real numbers; null, blank, and 0,0 are bad data, not a location.
  function toCoord(value) {
    if (value === null || value === undefined || String(value).trim() === '') return NaN;
    return Number(value);
  }

  // A network's identity is its BSSID, whatever its spelling (case, ':' '-' '.' separators).
  // Returns '' when there is no usable BSSID; such records are still shown.
  function bssidKey(value) {
    if (typeof value !== 'string') return '';
    var hex = value.toLowerCase().replace(/[^0-9a-f]/g, '');
    return hex.length === 12 ? hex : '';
  }

  function formatUpdated(value) {
    if (!value) return 'never';
    var text = String(value);
    // The database stores UTC; treat a zone-less timestamp as UTC rather than viewer-local time.
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text = text.replace(' ', 'T') + 'Z';
    var d = new Date(text);
    if (isNaN(d.getTime())) return String(value);
    return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z').replace(/:\d\dZ$/, ' UTC');
  }

  if (typeof window.L === 'undefined') {
    statsEl.textContent = '> map unavailable';
    if (window.RWPStats) window.RWPStats.fail();
    showError('The map library failed to load. Check your connection and reload.');
    return;
  }

  var map = L.map('map', {
    zoomControl: true,
    maxBoundsViscosity: 1.0,
    minZoom: FENCED ? undefined : 2,
    worldCopyJump: false
  });

  // Standard OpenStreetMap tiles: no key or account. Darkened with a CSS filter (.osm-tiles).
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    className: 'osm-tiles',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);

  // ~18k networks: one canvas for every marker instead of one SVG element each (#11). The boundary
  // stays SVG. Padding keeps nearby markers drawn while dragging; more would risk mobile canvas limits.
  var markerRenderer = L.canvas({ padding: 0.3 });
  var MARKER_RADIUS = 5;
  var CAMERA_RADIUS = 7;
  // How far from a marker's centre a click still picks it, in CSS pixels: the drawn circle, plus
  // some slop for fingers.
  var COARSE_POINTER = !!(window.matchMedia && window.matchMedia('(any-pointer: coarse)').matches);
  var HIT_RADIUS = MARKER_RADIUS + 1 + (COARSE_POINTER ? 6 : 0);

  var fenceBounds = null;

  // Lowest zoom at which the whole fenced area still fits the current map size.
  // getBoundsZoom clamps to the current minZoom, so clear it before measuring.
  function updateMinZoom() {
    map.options.minZoom = 0;
    map.setMinZoom(map.getBoundsZoom(fenceBounds, false));
  }

  function fence(bounds) {
    fenceBounds = bounds.pad(0.1);
    map.setMaxBounds(fenceBounds);
    map.fitBounds(bounds);
    updateMinZoom();
  }

  // Keep the zoom-out limit right after a resize or rotation.
  map.on('resize', function () {
    if (fenceBounds) updateMinZoom();
  });

  // Leaflet auto-pans an opening popup into view, but the fence's moveend handler snaps the view
  // straight back, leaving the popup clipped by the map edge (on a tall phone screen the fence is
  // shorter than the map, so there is no room at all). While a popup is open, loosen the fence by
  // that popup's size at the current zoom; the exact fence returns, and pans back, when it closes.
  map.on('autopanstart', function () {
    var popup = map.getPane('popupPane').lastElementChild;
    if (!fenceBounds || !popup) return;
    var zoom = map.getZoom();
    var slack = L.point(popup.offsetWidth + POPUP_SLACK, popup.offsetHeight + POPUP_SLACK);
    map.setMaxBounds(L.latLngBounds(
      map.unproject(map.project(fenceBounds.getNorthWest(), zoom).subtract(slack), zoom),
      map.unproject(map.project(fenceBounds.getSouthEast(), zoom).add(slack), zoom)));
  });

  // Anything that measures the map while it is moving measures a position the map is about to
  // leave (#29). A drag counts: Leaflet stops the running pan at the top of its own dragstart
  // handler, so "no pan animation" alone would read a finger-driven map as settled. Both flags are
  // private; if a future Leaflet drops them the map reads as still and the behaviour is what it
  // was before this guard, not something worse.
  function moving() {
    if (map._panAnim && map._panAnim._inProgress) return true;
    return !!(map.dragging && map.dragging.moving && map.dragging.moving());
  }

  // Run fn once the map has stopped moving. Polled rather than hung off moveend, because Leaflet
  // fires moveend from inside the dragstart that is about to move the map again: work resumed there
  // would start a pan that fights the finger for a quarter of a second. Give up after a couple of
  // seconds and run fn anyway — the fence restore below must happen even if the map somehow never
  // settles (a backgrounded tab freezes an animation mid-flight).
  function whenStill(fn) {
    var deadline = Date.now() + 2000;
    (function check() {
      if (!moving() || Date.now() > deadline) return fn();
      setTimeout(check, 30);
    })();
  }

  // Deferred work is about the view the map was heading for. Once the reader takes the wheel, that
  // view is no longer the one they want, so anything still pending is dropped.
  var takeovers = 0;
  map.on('dragstart zoomstart', function () { takeovers += 1; });

  // Switching markers closes one popup and opens the next in the same tick. Restore the fence only
  // once no popup is open, or its snap-back would pan the new popup out of view again. If a popup
  // reopened before the check, the fence stays loose until that popup closes, which restores it.
  var openPopups = 0;
  // Which marker the open popup belongs to, so hiding that marker's kind can close it (R10.3).
  var openPopupSource = null;
  map.on('popupopen', function (e) {
    openPopups += 1;
    openPopupSource = e.popup && e.popup._source;
    // Leaflet decides whether this popup needs auto-panning into view before it fires popupopen,
    // and it measures against wherever the map is sitting at that instant. Open a popup while the
    // fence's restore pan is still running — a tap on one marker moments after closing another —
    // and it measures a position the map is leaving, so the pan it asks for (or skips) is wrong and
    // the rest of that pan carries the popup off the map edge (#29). Measuring again on a still map
    // fixes it. This runs after most opens, because a popup's own auto-pan is itself a pan in
    // flight here; that case re-measures a popup that already fits, and _adjustPan does nothing.
    if (!moving()) return;
    var popup = e.popup;
    var seen = takeovers;
    whenStill(function () {
      if (takeovers !== seen) return;
      if (map.hasLayer(popup) && popup._adjustPan) popup._adjustPan();
    });
  });
  map.on('popupclose', function () {
    openPopups -= 1;
    openPopupSource = null;
    setTimeout(function () {
      if (!fenceBounds || openPopups !== 0) return;
      // Restoring the fence pans the map back inside it. Doing that while the popup's own auto-pan
      // is still running cuts that animation off and starts a second one from wherever it had got
      // to: one close, two visible pans (#29). Let the first one land. Unlike the re-measure above
      // this is not dropped when the reader takes over — the fence is not a nicety.
      whenStill(function () {
        if (fenceBounds && openPopups === 0) map.setMaxBounds(fenceBounds);
      });
    }, 0);
  });

  // Expose read-only hooks for the smoke test.
  window.__rwp = { map: map, markers: [], fence: function () { return fenceBounds; } };

  // Canvas hit-testing gives a click to the last-drawn marker in range, not the one aimed at, and
  // opens the popup at the click point. So markers are not interactive themselves: a click on the
  // map opens the marker whose centre is nearest, anchored on that centre.
  var projected = { zoom: null, points: [] };

  // Every marker in plot order, and the kinds currently switched off. window.__rwp.markers holds
  // only the visible ones: a hidden marker must not win a click, and the smoke test reads the same
  // list. With every kind on — the default — the two are identical, order included.
  var allMarkers = [];
  var hiddenKinds = {};
  // One layer per combination the two filters can tell apart ("vehicle|open"), so applying a
  // filter is a handful of layer adds and removes rather than a pass over every marker.
  var layers = {};
  var shownType = 'all';

  // Both filters apply at once: a network shows when its type is selected AND its kind is on.
  // Kinds describe networks, so they never hide a camera.
  function isShown(options) {
    if (shownType !== 'all' && options.kind !== shownType) return false;
    return options.isCamera || !hiddenKinds[options.networkKind];
  }

  function layerFor(options) {
    var key = (options.isCamera ? 'camera' : options.networkKind) + '|' + options.kind;
    if (!layers[key]) layers[key] = { options: options, group: L.layerGroup() };
    return layers[key].group;
  }

  function refreshVisibleMarkers() {
    window.__rwp.markers = allMarkers.filter(function (m) { return isShown(m.options); });
    // The projection cache is keyed on that list; a toggle can change it without changing its
    // length (one kind off, another on), so drop the cache outright rather than letting it guess.
    projected = { zoom: null, points: [] };
  }

  function applyFilters() {
    // Removing a marker's layer does not close a popup already open on it.
    if (openPopupSource && !isShown(openPopupSource.options)) map.closePopup();
    var cameraLayers = [];
    Object.keys(layers).forEach(function (key) {
      var layer = layers[key];
      var on = map.hasLayer(layer.group);
      if (isShown(layer.options)) {
        if (!on) layer.group.addTo(map);
        if (layer.options.isCamera) cameraLayers.push(layer.group);
      } else if (on) {
        map.removeLayer(layer.group);
      }
    });
    // The canvas draws in the order layers were added, so a layer switched back on would cover
    // the cameras: they are few and red, and must stay on top.
    cameraLayers.forEach(function (group) {
      group.eachLayer(function (marker) { marker.bringToFront(); });
    });
    refreshVisibleMarkers();
  }

  function setKindVisible(id, visible) {
    hiddenKinds[id] = !visible;
    applyFilters();
  }

  // The type filter (R12): one radio per choice, with how many markers each kind has.
  function buildTypeFilters(counts) {
    [
      { id: 'all', label: 'All' }, // no count: the stats line above already gives the totals
      { id: 'encrypted', label: 'Encrypted', count: counts.encrypted },
      { id: 'open', label: 'Open', count: counts.open },
      { id: 'camera', label: 'Flock cameras', count: counts.camera }
    ].forEach(function (type) {
      var item = document.createElement('label');
      item.className = 'filter-item';
      var radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'marker-type';
      radio.value = type.id;
      radio.id = 'type-' + type.id;
      radio.checked = type.id === 'all';
      // A reload may restore an earlier choice in the control but not on the map.
      radio.autocomplete = 'off';
      radio.addEventListener('change', function () {
        if (!radio.checked) return;
        shownType = type.id;
        applyFilters();
      });
      item.appendChild(radio);
      if (type.id !== 'all') {
        var swatch = document.createElement('span');
        swatch.className = 'swatch swatch-' + (type.id === 'camera' ? 'flock' : type.id);
        swatch.setAttribute('aria-hidden', 'true');
        item.appendChild(swatch);
      }
      var text = document.createElement('span');
      text.className = 'filter-label';
      text.textContent = type.label + (type.id === 'all' ? '' : ' (' + type.count.toLocaleString('en-US') + ')');
      item.appendChild(text);
      typesEl.appendChild(item);
    });
    typesEl.hidden = false;
    var legendEl = document.getElementById('legend');
    if (legendEl) legendEl.hidden = true;
  }

  // One checkbox per kind, all checked (R10.3). Built here rather than in index.html so the
  // controls only ever exist when there are markers behind them.
  function buildKindFilters() {
    KINDS.forEach(function (k) {
      var item = document.createElement('label');
      item.className = 'filter-item';
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = true;
      box.id = 'kind-toggle-' + k.id;
      box.setAttribute('data-kind', k.id);
      box.addEventListener('change', function () { setKindVisible(k.id, box.checked); });
      var swatch = document.createElement('span');
      swatch.className = 'pie-swatch kind-' + k.id;
      swatch.setAttribute('aria-hidden', 'true');
      var text = document.createElement('span');
      text.className = 'filter-label';
      text.textContent = k.label;
      item.appendChild(box);
      item.appendChild(swatch);
      item.appendChild(text);
      filtersEl.appendChild(item);
    });
    filtersEl.hidden = false;
  }

  function nearestMarker(latlng) {
    var markers = window.__rwp.markers;
    var zoom = map.getZoom();
    if (projected.zoom !== zoom || projected.points.length !== markers.length) {
      projected = { zoom: zoom, points: markers.map(function (m) { return map.project(m.getLatLng(), zoom); }) };
    }
    var at = map.project(latlng, zoom);
    var best = -1;
    var bestDistance = HIT_RADIUS * HIT_RADIUS;
    for (var i = 0; i < projected.points.length; i++) {
      var dx = projected.points[i].x - at.x;
      var dy = projected.points[i].y - at.y;
      var distance = dx * dx + dy * dy;
      // On a tie the later marker wins: it is drawn on top.
      if (distance <= bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    return best < 0 ? null : markers[best];
  }

  map.on('click', function (e) {
    var marker = nearestMarker(e.latlng);
    if (marker) marker.openPopup();
  });

  // A pointer cursor over markers, checked at most once per frame. This listens to the DOM, because
  // the canvas renderer drops map mousemove events that come within 32 ms of the last one.
  var hoverFrame = 0;
  var hoverAt = null;
  L.DomEvent.on(map.getContainer(), 'mousemove', function (e) {
    hoverAt = map.mouseEventToLatLng(e);
    if (hoverFrame) return;
    hoverFrame = window.requestAnimationFrame(function () {
      hoverFrame = 0;
      L.DomUtil[nearestMarker(hoverAt) ? 'addClass' : 'removeClass'](map.getContainer(), 'over-marker');
    });
  });
  map.on('mouseout', function () {
    window.cancelAnimationFrame(hoverFrame);
    hoverFrame = 0;
    L.DomUtil.removeClass(map.getContainer(), 'over-marker');
  });

  // Without a fence the view waits for the data, but the map needs one before markers are added.
  if (!FENCED) map.setView(EMPTY_VIEW.center, EMPTY_VIEW.zoom);

  var boundaryReady = !FENCED ? Promise.resolve() : fetchJson(BOUNDARY_URL).then(function (geo) {
    var layer = L.geoJSON(geo, {
      interactive: false,
      style: { color: '#33ff66', weight: 2, opacity: 0.8, fill: false, dashArray: '6 4', className: 'boundary' }
    }).addTo(map);
    fence(layer.getBounds());
  }).catch(function (err) {
    fence(L.latLngBounds(FALLBACK_BOUNDS));
    showError('Could not load the Redlands boundary (' + err.message + ').');
  });

  // The cameras are an overlay: failing to load them must not take the network map down too.
  var camerasReady = !CAMERAS_URL ? Promise.resolve([]) : fetchJson(CAMERAS_URL).then(function (db) {
    if (!db || !Array.isArray(db.devices)) throw new Error('database is not in the expected format');
    return db.devices;
  }).catch(function (err) {
    showError('Could not load the Flock cameras (' + err.message + ').');
    return [];
  });

  boundaryReady.then(function () {
    return Promise.all([fetchJson(DB_URL), camerasReady]);
  }).then(function (loaded) {
    var db = loaded[0];
    var cameras = loaded[1];
    var records = db && db[RECORDS_KEY];
    if (!records || !Array.isArray(records)) throw new Error('database is not in the expected format');
    var plotted = 0;
    var skipped = 0;
    var duplicates = 0;
    var seen = Object.create(null);
    var counts = { encrypted: 0, open: 0, camera: 0 };
    var plottedNets = [];

    // Plot one record, or return false when it has no usable place on the map.
    function plot(net, isCamera) {
      var lat = toCoord(net && net.lat);
      var lon = toCoord(net && net.lon);
      if (!isFinite(lat) || !isFinite(lon) || (lat === 0 && lon === 0)) {
        skipped += 1;
        return false;
      }
      // Defense in depth: the pipeline never stores a BSSID twice, but one marker per network regardless.
      // A camera heard over WiFi is in both databases on purpose, so the two are checked apart.
      var key = bssidKey(net.bssid);
      if (key) {
        if (isCamera) key = 'camera ' + key;
        if (seen[key]) {
          duplicates += 1;
          return false;
        }
        seen[key] = true;
      }
      var kind = isCamera ? 'camera' : kindOf(net);
      var netKind = kindFilterOn && !isCamera ? kindClassifier(net) : null;
      // The popup is built only when it opens; 18k detached popup trees would cost memory at load.
      var marker = L.circleMarker([lat, lon], {
        renderer: markerRenderer,
        interactive: false,
        kind: kind,
        networkKind: netKind,
        isCamera: isCamera,
        radius: isCamera ? CAMERA_RADIUS : MARKER_RADIUS,
        weight: 1,
        color: '#000',
        fillColor: COLORS[kind],
        fillOpacity: 0.9
      }).bindPopup(function () { return popupFor(net, isCamera ? cameraPopupRows : popupRows); }, POPUP_OPTIONS);
      marker.addTo(layerFor(marker.options));
      allMarkers.push(marker);
      counts[kind] += 1;
      return true;
    }

    records.forEach(function (net) {
      if (!plot(net, false)) return;
      plottedNets.push(net);
      plotted += 1;
    });
    // After the networks, so a camera is drawn over them and wins a click on a shared spot.
    cameras.forEach(function (camera) { plot(camera, true); });

    if (kindFilterOn && plotted > 0) buildKindFilters();
    if (typesEl && allMarkers.length > 0) buildTypeFilters(counts);
    applyFilters();
    if (!FENCED && allMarkers.length > 0) {
      map.fitBounds(L.latLngBounds(allMarkers.map(function (m) { return m.getLatLng(); })).pad(0.05),
        { maxZoom: 16, animate: false });
    }
    statsEl.textContent = '> ' + plotted.toLocaleString('en-US') + ' ' + NOUN + (plotted === 1 ? '' : 's') +
      ' mapped' + (counts.camera > 0 && typesEl
        ? ' · ' + counts.camera.toLocaleString('en-US') + ' Flock camera' + (counts.camera === 1 ? '' : 's') : '') +
      ' · last updated ' + formatUpdated(db.updated_at);
    // The breakdown counts exactly the networks on the map (#12). A bug there must not blank the map.
    try {
      if (window.RWPStats) window.RWPStats.render(plottedNets);
    } catch (statsErr) {
      console.error(statsErr);
      window.RWPStats.fail();
    }
    if (skipped > 0) {
      console.warn('Skipped ' + skipped + ' ' + NOUN + ' record(s) with invalid coordinates.');
    }
    if (duplicates > 0) {
      console.warn('Skipped ' + duplicates + ' duplicate ' + NOUN + ' record(s) (same BSSID).');
    }
  }).catch(function (err) {
    statsEl.textContent = '> database unavailable';
    if (window.RWPStats) window.RWPStats.fail();
    showError('Could not load the ' + NOUN + ' database (' + err.message + '). Please try again later.');
  });
})();
