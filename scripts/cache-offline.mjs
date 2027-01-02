import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';

const root = new URL('../dist/', import.meta.url);
async function files(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) {
      result.push(...await files(new URL(relative + '/', root), relative + '/'));
    } else if (/\.(html|css|js|wasm|svg|ttf|hdr|webp|mircad|gz|txt)$/.test(entry.name) && relative !== 'sw.js') {
      result.push(relative);
    }
  }
  return result.sort();
}

const assets = await files(root);
const hash = createHash('sha256');
for (const name of assets) {
  hash.update(name).update(await readFile(new URL(name, root)));
}
const version = hash.digest('hex').slice(0, 16);

const script = `const prefix = 'mircad:' + self.registration.scope + ':';
const cacheName = prefix + ${JSON.stringify(version)};
const scope = new URL(self.registration.scope);
const resources = new Set(${JSON.stringify(assets)}.map(path => new URL(path, scope).href));
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(async cache => {
    const requests = [...resources].map(url => new Request(url, { cache: 'reload' }));
    const packed = request => new URL(request.url).pathname.endsWith('.gz');
    await cache.addAll(requests.filter(request => !packed(request)));
    for (const request of requests.filter(packed)) {
      // Large packed kernels can fail in Cache.addAll's streaming write path.
      const response = await fetch(request);
      if (!response.ok) throw new Error('Could not cache ' + request.url + ' (' + response.status + ')');
      await cache.put(request, new Response(await response.arrayBuffer(), {
        headers: { 'Content-Type': 'application/gzip' },
      }));
    }
    await self.skipWaiting();
  }));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(prefix) && key !== cacheName)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const path = new URL(event.request.url);
  if (path.origin !== scope.origin || !path.pathname.startsWith(scope.pathname)) return;
  if (path.pathname.endsWith('/')) path.pathname += 'index.html';
  path.search = '';
  if (!resources.has(path.href)) return;
  const isHtml = event.request.mode === 'navigate' || path.pathname.endsWith('.html');
  event.respondWith(caches.open(cacheName).then(async cache => {
    if (isHtml) {
      try {
        const fresh = await fetch(event.request, { cache: 'no-cache' });
        if (fresh.ok) cache.put(path.href, fresh.clone());
        return fresh;
      } catch {
        const cached = await cache.match(path.href);
        if (cached) return cached;
        throw new Error('Offline and not cached: ' + path.href);
      }
    }
    return (await cache.match(path.href)) ?? fetch(event.request);
  }));
});
`;
await writeFile(new URL('sw.js', root), script);
