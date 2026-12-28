// The type filter and camera overlay on the WiFi maps (R12), and the map of everywhere outside
// Redlands (R11).
const { test, expect } = require('@playwright/test');
const path = require('path');
const {
  installHooks, FIXTURE_KINDS, FIXTURE_3, FIXTURE_EMPTY, useFixture, expectMarkers, markerKinds, clickMarker,
} = require('./helpers');

const FIXTURE_FLOCK = path.join(__dirname, '..', 'fixtures', 'flock-3.json');

installHooks();

async function open(page, networks = FIXTURE_KINDS) {
  await useFixture(page, networks);
  await page.route('**/data/flock.json', (route) =>
    route.fulfill({ path: FIXTURE_FLOCK, contentType: 'application/json' }));
  await page.goto('/index.html');
}

const count = (kinds, kind) => kinds.filter((k) => k === kind).length;

test('the home map shows cameras over the networks, and All is the default', async ({ page }) => {
  await open(page);
  await expectMarkers(page, 15);
  const kinds = await markerKinds(page);
  expect(kinds.slice(-3)).toEqual(['camera', 'camera', 'camera']);
  await expect(page.locator('#type-all')).toBeChecked();
  await expect(page.locator('#legend')).toBeHidden(); // the filter carries the same colours
  // Cameras are not networks: the headline and the breakdown must not count them.
  await expect(page.locator('#stats')).toContainText('12 networks mapped · 3 Flock cameras');
  await expect(page.locator('#kind-table tr[data-kind="total"] .cat-count')).toHaveText('12');
});

test('each choice shows only its own markers, and its count is right', async ({ page }) => {
  await open(page);
  await expectMarkers(page, 15);
  const all = await markerKinds(page);
  for (const kind of ['encrypted', 'open', 'camera']) {
    const n = count(all, kind);
    expect(n, kind).toBeGreaterThan(0);
    await page.locator(`#type-${kind}`).check();
    await expectMarkers(page, n);
    expect(await markerKinds(page)).toEqual(new Array(n).fill(kind));
    await expect(page.locator('#type-filters label', { has: page.locator(`#type-${kind}`) }))
      .toContainText(`(${n})`);
  }
  await page.locator('#type-all').check();
  await expectMarkers(page, 15);
  expect(await markerKinds(page)).toEqual(all);
});

test('the type filter and the kind toggles apply together, and kinds never hide a camera', async ({ page }) => {
  await open(page);
  await expectMarkers(page, 15);
  for (const box of await page.locator('#kind-filters input').all()) await box.uncheck();
  await expect.poll(() => markerKinds(page)).toEqual(['camera', 'camera', 'camera']);
  await page.locator('#type-encrypted').check();
  await expectMarkers(page, 0);
  await page.locator('#kind-toggle-vehicle').check();
  await expect.poll(async () => (await markerKinds(page)).length).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.__rwp.markers.every((m) =>
    m.options.networkKind === 'vehicle' && m.options.kind === 'encrypted'))).toBe(true);
});

test('filtering a marker out closes its popup', async ({ page }) => {
  await open(page);
  await expectMarkers(page, 15);
  await page.evaluate(() => window.__rwp.markers[14].openPopup());
  await expect(page.locator('.net-popup')).toContainText('Matched by');
  await page.locator('#type-open').check();
  await expect(page.locator('.leaflet-popup')).toHaveCount(0);
});

test('a camera sharing a spot with a network wins the click', async ({ page }) => {
  // Fixture camera 0 and network 0 have the same coordinates.
  await open(page, FIXTURE_3);
  await expectMarkers(page, 6);
  await clickMarker(page, 0);
  await expect(page.locator('.net-popup')).toContainText('oui:a4:da:22');
});

test('unreadable camera data reports an error and leaves the networks up', async ({ page }) => {
  await useFixture(page, FIXTURE_3);
  await page.route('**/data/flock.json', (route) => route.fulfill({ status: 500, body: 'nope' }));
  await page.goto('/index.html');
  await expectMarkers(page, 3);
  await expect(page.locator('#error')).toContainText('Could not load the Flock cameras');
  await expect(page.locator('#stats')).toContainText('3 networks mapped');
});

test('the filter stays hidden when there is nothing to filter', async ({ page }) => {
  await useFixture(page, FIXTURE_EMPTY);
  await page.goto('/index.html');
  await expect(page.locator('#stats')).toContainText('0 networks mapped');
  await expect(page.locator('#type-filters')).toBeHidden();
  await expect(page.locator('#legend')).toBeVisible();
});

const AWAY = { updated_at: '2026-12-28T00:00:00Z', count: 2, networks: [
  { bssid: 'a2:00:00:00:00:01', ssid: 'LA Cafe', auth: '[OPEN]', channel: 6, first_seen: '2026-12-01 10:00:00', lat: 34.0522, lon: -118.2437 },
  { bssid: 'a2:00:00:00:00:02', ssid: 'Vegas', auth: '[WPA2_PSK]', channel: 6, first_seen: '2026-12-02 10:00:00', lat: 36.1716, lon: -115.1391 }] };
const AWAY_CAMERAS = { updated_at: '2026-12-28T00:00:00Z', count: 1, devices: [
  { bssid: 'c1:00:00:00:00:01', name: '', first_seen: '2026-12-01 10:00:00', lat: 34.1, lon: -117.9, matched_by: 'oui:c1:00:00:00:00:01' }] };

async function openElsewhere(page, networks = AWAY, cameras = AWAY_CAMERAS) {
  const requested = [];
  page.on('request', (r) => requested.push(new URL(r.url()).pathname));
  await page.route('**/data/elsewhere.json', (route) => route.fulfill({ json: networks }));
  await page.route('**/data/flock-elsewhere.json', (route) => route.fulfill({ json: cameras }));
  await page.goto('/elsewhere.html');
  return requested;
}

test('the outside map plots its own data, all in view, with no Redlands fence', async ({ page }) => {
  const requested = await openElsewhere(page);
  await expectMarkers(page, 3);
  expect(await page.evaluate(() => {
    const view = window.__rwp.map.getBounds();
    return { all: window.__rwp.markers.every((m) => view.contains(m.getLatLng())), fence: window.__rwp.fence() };
  })).toEqual({ all: true, fence: null });
  expect(requested).not.toContain('/data/networks.json');
  expect(requested).not.toContain('/data/flock.json');
  await expect(page.locator('#error')).toBeHidden();
  await page.locator('#type-camera').check();
  await expectMarkers(page, 1);
  await page.evaluate(() => window.__rwp.markers[0].openPopup());
  await expect(page.locator('.net-popup')).toContainText('Matched by');
});

test('the outside map is an empty map, not an error, before anything is heard', async ({ page }) => {
  await openElsewhere(page, { updated_at: null, count: 0, networks: [] }, { updated_at: null, count: 0, devices: [] });
  await expect(page.locator('#stats')).toHaveText('> 0 networks mapped · last updated never');
  await expect(page.locator('#error')).toBeHidden();
  expect(await page.evaluate(() => window.__rwp.map.getZoom())).toBe(9);
});

test('the home page never reads the outside data, and links to its map', async ({ page }) => {
  const requested = [];
  page.on('request', (r) => requested.push(r.url()));
  await open(page);
  await expectMarkers(page, 15);
  expect(requested.filter((u) => /elsewhere/.test(u))).toEqual([]);
  await expect(page.locator('footer').getByRole('link', { name: 'Outside Redlands' })).toHaveAttribute('href', 'elsewhere.html');
});
