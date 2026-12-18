// Service worker: deixa o app utilizável sem internet na estrada.
// - Casca, Leaflet e base de radares: guardados na instalação; servidos do cache e atualizados em segundo plano.
// - Tiles do mapa já vistos: guardados (até MAX_TILES) para o mapa não sumir quando o sinal cai.
//   Não há download em massa de tiles: a política de uso do OSM proíbe.
// - Rotas, endereços e Overpass: sempre pela rede.
const VERSAO = 'alerta-radares-v5';
const TILES = 'alerta-radares-tiles-v1';
const MAX_TILES = 1500;
const SHELL = [
  './', './index.html', './app.js', './manifest.webmanifest',
  './vendor/leaflet/leaflet.js', './vendor/leaflet/leaflet.css',
  './icons/icon-192.png', './icons/icon-512.png',
  './data/radares-br.json'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSAO).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(chaves =>
      Promise.all(chaves.filter(k => k !== VERSAO && k !== TILES).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Serve do cache na hora e atualiza a cópia quando houver rede
function cacheEDepoisRede(req, nomeCache) {
  return caches.open(nomeCache).then(cache =>
    cache.match(req, { ignoreSearch: true }).then(guardado => {
      const daRede = fetch(req).then(resp => {
        if (resp.ok) cache.put(req, resp.clone());
        return resp;
      }).catch(() => guardado || Response.error());
      return guardado || daRede;
    })
  );
}

async function aparar(nomeCache, max) {
  const cache = await caches.open(nomeCache);
  const chaves = await cache.keys();
  for (let i = 0; i < chaves.length - max; i++) await cache.delete(chaves[i]);
}

function tile(req) {
  return caches.open(TILES).then(cache =>
    cache.match(req).then(guardado => guardado || fetch(req).then(resp => {
      if (resp.ok) { cache.put(req, resp.clone()).then(() => aparar(TILES, MAX_TILES)); }
      return resp;
    }))
  );
}

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin === self.location.origin) {
    e.respondWith(cacheEDepoisRede(e.request, VERSAO));
  } else if (url.hostname === 'tile.openstreetmap.org') {
    e.respondWith(tile(e.request));
  }
});
