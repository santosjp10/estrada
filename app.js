/*
 * Alerta de Radares — PWA de apoio à direção.
 * Dados: OpenStreetMap (tags highway=speed_camera e enforcement=maxspeed), via Overpass API.
 * Ao iniciar, o app acompanha a posição (GPS), baixa radares da região e avisa por voz e vibração
 * quando o veículo se aproxima. A tela foi pensada para ser usada de relance: o aviso é por áudio.
 */
(() => {
  'use strict';

  const CONFIG = {
    overpass: 'https://overpass-api.de/api/interpreter',
    raioBuscaM: 10000,          // raio da área baixada a partir da posição
    rebuscaDistM: 5000,         // baixa de novo ao se afastar isso do centro da última busca
    cacheChave: 'alerta-radares:cache:v1',
    cacheValidadeDias: 30,
    // níveis de aviso, do mais próximo para o mais distante
    avisos: [
      { dist: 300, fala: 'Atenção, radar em cerca de trezentos metros' },
      { dist: 800, fala: 'Radar à frente, a cerca de oitocentos metros' }
    ],
    distanciaLimpaM: 1200,      // ao se afastar disso, o radar volta a poder ser anunciado
    filtrarSentido: true,       // usa a tag direction do OSM, quando existir
    toleranciaSentidoGraus: 60
  };

  // ---------- estado ----------
  let map, marcadorUsuario, camadaRadares;
  let radares = [];
  let centroBusca = null;
  let buscando = false;
  let posAnterior = null;
  let watchId = null;
  let wakeLock = null;
  const avisado = new Map();    // id do radar -> índice do último nível anunciado

  const el = {
    vel: document.getElementById('vel'),
    prox: document.getElementById('prox'),
    total: document.getElementById('total'),
    alerta: document.getElementById('alerta'),
    status: document.getElementById('status'),
    botao: document.getElementById('iniciar')
  };

  // ---------- geometria ----------
  const rad = g => g * Math.PI / 180;
  const deg = r => r * 180 / Math.PI;

  function distanciaM(a, b) {
    const R = 6371000;
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // rumo (graus, 0 = norte) de a para b
  function rumoEntre(a, b) {
    const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
              Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }

  // menor diferença angular entre dois rumos (0..180)
  function difAngulo(a, b) {
    return Math.abs(((a - b) % 360 + 540) % 360 - 180);
  }

  // ---------- mapa ----------
  function iniciarMapa() {
    map = L.map('mapa', { zoomControl: false, attributionControl: true }).setView([-15.79, -47.88], 14);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    camadaRadares = L.layerGroup().addTo(map);
    marcadorUsuario = L.circleMarker([0, 0], {
      radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1
    });
  }

  function desenharRadares() {
    camadaRadares.clearLayers();
    for (const r of radares) {
      L.circleMarker([r.lat, r.lon], {
        radius: 7, color: '#7c2d12', weight: 2, fillColor: '#fb923c', fillOpacity: .95
      }).bindPopup(`Radar${r.limite ? ' — limite ' + r.limite : ''}${r.sentido != null ? ' — sentido ' + r.sentido + '°' : ''}`)
        .addTo(camadaRadares);
    }
    el.total.textContent = radares.length;
  }

  // ---------- dados ----------
  async function baixarRadares(centro) {
    const dLat = CONFIG.raioBuscaM / 111320;
    const dLon = CONFIG.raioBuscaM / (111320 * Math.cos(rad(centro.lat)));
    const bbox = [centro.lat - dLat, centro.lon - dLon, centro.lat + dLat, centro.lon + dLon]
      .map(n => n.toFixed(5)).join(',');

    const consulta = `[out:json][timeout:25];
      (
        node["highway"="speed_camera"](${bbox});
        node["enforcement"="maxspeed"](${bbox});
      );
      out body;`;

    const resp = await fetch(CONFIG.overpass, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(consulta)
    });
    if (!resp.ok) throw new Error('Overpass HTTP ' + resp.status);
    const json = await resp.json();

    return json.elements.map(e => ({
      id: e.id,
      lat: e.lat,
      lon: e.lon,
      limite: e.tags?.maxspeed ?? null,
      sentido: Number.isFinite(parseFloat(e.tags?.direction)) ? parseFloat(e.tags.direction) : null
    }));
  }

  function lerCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CONFIG.cacheChave));
      if (!c) return null;
      const idadeDias = (Date.now() - c.t) / 86400000;
      return idadeDias <= CONFIG.cacheValidadeDias ? c : null;
    } catch { return null; }
  }

  function gravarCache(centro, lista) {
    try {
      localStorage.setItem(CONFIG.cacheChave,
        JSON.stringify({ centro, radares: lista, t: Date.now() }));
    } catch { /* armazenamento cheio ou bloqueado: segue sem cache */ }
  }

  async function carregarRadares(atual) {
    if (buscando) return;
    buscando = true;
    try {
      const cache = lerCache();
      if (cache && distanciaM(cache.centro, atual) < CONFIG.rebuscaDistM) {
        radares = cache.radares;
        centroBusca = cache.centro;
        desenharRadares();
        el.status.textContent = `Radares carregados do cache (${radares.length}).`;
        return;
      }
      el.status.textContent = 'Buscando radares na região…';
      radares = await baixarRadares(atual);
      centroBusca = atual;
      gravarCache(atual, radares);
      desenharRadares();
      el.status.textContent = radares.length
        ? `${radares.length} radar(es) na região.`
        : 'Nenhum radar mapeado nesta área (o OSM pode estar incompleto).';
    } catch (err) {
      el.status.textContent = 'Não foi possível baixar radares. Verifique a conexão.';
      console.error(err);
    } finally {
      buscando = false;
    }
  }

  // ---------- avisos ----------
  function anunciar(nivel, r, d) {
    const limiteTxt = r.limite && /^\d+$/.test(r.limite) ? `. Limite de ${r.limite} quilômetros por hora` : '';
    const texto = nivel.fala + limiteTxt;

    el.alerta.textContent = `Radar a ${Math.round(d)} m` + (r.limite && /^\d+$/.test(r.limite) ? ` · ${r.limite} km/h` : '');
    el.alerta.classList.remove('visivel');
    void el.alerta.offsetWidth; // reinicia a animação
    el.alerta.classList.add('visivel');

    if (navigator.vibrate) navigator.vibrate([250, 120, 250]);
    falar(texto);
  }

  function falar(texto) {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(texto);
    u.lang = 'pt-BR';
    u.rate = 1;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  // Convenção: a direction do radar é para onde a câmera aponta; quem se aproxima
  // dela de frente viaja no sentido oposto (direction + 180). Confirme com um radar conhecido.
  function vindoDeFrente(rumo, r) {
    if (!CONFIG.filtrarSentido || rumo == null || r.sentido == null) return true;
    return difAngulo(rumo, (r.sentido + 180) % 360) <= CONFIG.toleranciaSentidoGraus;
  }

  function avaliar(atual, rumo) {
    let maisProximo = null;

    for (const r of radares) {
      const d = distanciaM(atual, r);

      if (d > CONFIG.distanciaLimpaM) avisado.delete(r.id);
      if (!vindoDeFrente(rumo, r)) continue;

      if (maisProximo === null || d < maisProximo.d) maisProximo = { r, d };

      // níveis em ordem crescente: 0 = o mais perto
      const niveis = [...CONFIG.avisos].sort((a, b) => a.dist - b.dist);
      const idx = niveis.findIndex(n => d <= n.dist);
      if (idx === -1) continue;

      const ja = avisado.get(r.id);
      if (ja === undefined || idx < ja) {
        avisado.set(r.id, idx);
        anunciar(niveis[idx], r, d);
      }
    }

    el.prox.textContent = maisProximo
      ? (maisProximo.d >= 1000 ? (maisProximo.d / 1000).toFixed(1) + ' km' : Math.round(maisProximo.d) + ' m')
      : '--';
  }

  // ---------- GPS ----------
  function aoReceberPosicao(pos) {
    const { latitude: lat, longitude: lon, speed, heading } = pos.coords;
    const atual = { lat, lon };

    el.vel.textContent = speed != null && speed >= 0 ? Math.round(speed * 3.6) : '--';

    // rumo: usa o do GPS; se ausente, deduz do último deslocamento
    let rumo = Number.isFinite(heading) ? heading : null;
    if (rumo === null && posAnterior && distanciaM(posAnterior, atual) > 15) {
      rumo = rumoEntre(posAnterior, atual);
    }
    if (!posAnterior || distanciaM(posAnterior, atual) > 15) posAnterior = atual;

    marcadorUsuario.setLatLng([lat, lon]).addTo(map);
    map.setView([lat, lon], Math.max(map.getZoom(), 15), { animate: true });

    if (!centroBusca || distanciaM(centroBusca, atual) > CONFIG.rebuscaDistM) {
      carregarRadares(atual);
    }
    avaliar(atual, rumo);
  }

  function aoErrarPosicao(err) {
    el.status.textContent = 'Erro de GPS: ' + err.message;
  }

  async function manterTelaAcesa() {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* opcional */ }
  }

  function iniciar() {
    if (!navigator.geolocation) {
      el.status.textContent = 'Este navegador não oferece geolocalização.';
      return;
    }
    // falar() precisa de um gesto do usuário para liberar o áudio
    falar('Monitoramento de radares iniciado');
    watchId = navigator.geolocation.watchPosition(aoReceberPosicao, aoErrarPosicao, {
      enableHighAccuracy: true, maximumAge: 2000, timeout: 15000
    });
    manterTelaAcesa();
    el.botao.textContent = 'Parar viagem';
    el.botao.classList.add('parar');
  }

  function parar() {
    if (watchId !== null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    wakeLock?.release?.();
    wakeLock = null;
    speechSynthesis?.cancel();
    el.alerta.classList.remove('visivel');
    el.vel.textContent = '--';
    el.prox.textContent = '--';
    el.status.textContent = 'Monitoramento parado.';
    el.botao.textContent = 'Iniciar viagem';
    el.botao.classList.remove('parar');
  }

  // ---------- inicialização ----------
  document.addEventListener('DOMContentLoaded', () => {
    iniciarMapa();
    const cache = lerCache();
    if (cache) {
      radares = cache.radares;
      centroBusca = cache.centro;
      desenharRadares();
      map.setView([cache.centro.lat, cache.centro.lon], 14);
    }
    el.botao.addEventListener('click', () => (watchId === null ? iniciar() : parar()));
  });
})();
