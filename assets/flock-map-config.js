/* Redlands Wifi Project — Flock camera map configuration. Read by assets/map.js. */
window.RWPMapConfig = {
  dbUrl: 'data/flock.json',
  recordsKey: 'devices',
  noun: 'camera',
  colors: { camera: '#ff3355' },
  kindOf: function () { return 'camera'; },
  // Shared with the camera overlay on the WiFi maps, so it lives in map.js.
  popupRows: 'camera'
};
