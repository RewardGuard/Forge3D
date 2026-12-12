// Download links skip a release with no installers yet: node download-test.mjs
import assert from 'node:assert/strict';
const { pickAssetUrl } = await import('./index.mjs');
const rels = [
  { tag_name: 'v0.2.4', draft: true, assets: [{ name: 'Forge3D-0.2.4-arm64.dmg', browser_download_url: 'draft-dmg' }] },
  { tag_name: 'v0.2.3', assets: [] },
  { tag_name: 'v0.2.2', assets: [{ name: 'Forge3D-0.2.2-arm64.dmg', browser_download_url: 'dmg-022' }, { name: 'Forge3D.Setup.0.2.2.exe', browser_download_url: 'exe-022' }] },
  { tag_name: 'v0.2.1', assets: [{ name: 'Forge3D-0.2.1-arm64.dmg', browser_download_url: 'dmg-021' }] },
];
assert.equal(pickAssetUrl(rels, /arm64\.dmg$/), 'dmg-022');
assert.equal(pickAssetUrl(rels, /\.exe$/i), 'exe-022');
assert.equal(pickAssetUrl([{ assets: [{ name: 'a.dmg' }] }], /\.exe$/i), null);
assert.equal(pickAssetUrl(undefined, /x/), null);
console.log('download fallback: 4/4 passed');
process.exit(0);
