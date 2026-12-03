const { requireAdmin, json } = require('./_lib/auth');
const { config, signedFetch, presignGet } = require('./_lib/r2');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (req.query?.desktop_manifest === '1') return desktopManifest(res);
  try {
    await requireAdmin(req);
    const c = config();
    if (!c.ready) return json(res, 503, { error: 'R2_NOT_CONFIGURED' });
    const response = await signedFetch('GET', '', { 'list-type': '2', 'max-keys': '1' });
    if (!response.ok) return json(res, 502, { error: `R2_CONNECTION_${response.status}` });
    return json(res, 200, { ok: true, bucket: c.bucket, publicBaseUrl: c.publicBaseUrl });
  } catch (e) {
    return json(res, e.statusCode || 500, { error: e.message || 'R2_STATUS_FAILED' });
  }
};

// Public, read-only, fixed object. No credentials or arbitrary object keys exposed.
async function desktopManifest(res) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    if (!config().ready) return json(res, 503, {error:'R2_NOT_CONFIGURED'});
    const upstream = await fetch(presignGet('desktop-update/manifest.json', 60), {signal:controller.signal, redirect:'error', cache:'no-store'});
    if (upstream.status === 404) return json(res, 404, {error:'UPDATE_NOT_PUBLISHED'});
    if (!upstream.ok || !upstream.body) return json(res, 502, {error:'UPDATE_UNAVAILABLE'});
    const reader = upstream.body.getReader();
    const chunks = []; let size = 0;
    for (;;) {
      const {done,value} = await reader.read(); if(done) break;
      size += value.byteLength;
      if(size > 256*1024) { await reader.cancel(); return json(res, 502, {error:'UPDATE_MANIFEST_TOO_LARGE'}); }
      chunks.push(Buffer.from(value));
    }
    const raw = Buffer.concat(chunks);
    const doc = JSON.parse(raw.toString('utf8'));
    if(doc?.format !== 'clinic-signage-update/v1' || typeof doc.signature !== 'string' || typeof doc.payload !== 'string') return json(res,502,{error:'INVALID_UPDATE_MANIFEST'});
    res.statusCode=200; res.setHeader('Content-Type','application/json; charset=utf-8');
    res.setHeader('Cache-Control','no-store, max-age=0'); res.end(raw);
  } catch (_) { return json(res,502,{error:'UPDATE_UNAVAILABLE'}); }
  finally { clearTimeout(timer); }
}
