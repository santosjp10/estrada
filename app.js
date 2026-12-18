/*
 * Alerta de Radares: PWA de apoio à direção.
 * Dados: OpenStreetMap (Nominatim/Photon para endereços, OSRM para rotas, base local ou Overpass para radares).
 *
 * Fluxo: informar origem e destino -> traçar alternativas -> escolher trajeto -> iniciar viagem.
 * Durante a viagem: velocidade colorida conforme o limite; aviso por voz antes de cada radar; manobras faladas;
 * recálculo automático ao sair da rota. Sem trajeto (ou fora dele), avisa radares próximos (modo livre).
 * Funciona sem internet depois do primeiro uso: a casca, a base de radares e o último trajeto ficam no aparelho.
 */
(() => {
  'use strict';

  const CONFIG = {
    nominatim: 'https://nominatim.openstreetmap.org/search',
    autocomplete: { url: 'https://photon.komoot.io/api/', minChars: 3, limite: 6, atrasoMs: 350 },
    osrm: 'https://router.project-osrm.org/route/v1/driving',
    tiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    baseLocal: 'data/radares-br.json',
    overpassServidores: [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
    ],

    alertaM: 500,                 // distância mínima do aviso de radar
    alertaSegundos: 25,           // em velocidade alta, avisa com esta antecedência (ex.: 110 km/h -> ~760 m)
    reduzirM: 300,                // abaixo desta distância, acima do limite, pede para reduzir
    distRadarRotaM: 60,           // radar a até isso da rota conta como radar do trajeto
    foraRotaM: 120,               // acima disso (ou da precisão do GPS, se maior), saiu da rota
    foraRotaLeituras: 3,          // leituras seguidas fora da rota antes de recalcular
    recalcular: true,             // recalcula sozinho ao sair da rota (precisa de internet)
    intervaloRecalculoMs: 20000,
    falarManobras: true,          // instruções de manobra por voz
    manobraAntecedenciaS: 20,     // primeiro aviso da manobra (mín. 300 m)
    manobraAgoraM: 80,            // segundo aviso, "agora"
    limiteAmareloProp: 0.9,       // amarelo a partir de 90% do limite; vermelho acima do limite
    penalidadeRadarS: 30,         // ordenação das alternativas: +30 s por radar no trajeto (0 = só tempo)
    pedacoRadaresGraus: 4,
    timeoutOverpassMs: 60000,
    pausaConsultaMs: 600,
    toleranciaSentidoGraus: 60,
    filtrarSentido: true,
    girarMapa: true,
    // Câmera de navegação (estilo Waze/Google Maps)
    nav: {
      inclinacao: 38,             // graus de inclinação na vista 3D
      perspectiva: 1100,          // px; menor = efeito 3D mais forte
      posicaoCarro: 0.26,         // carro abaixo do centro, em fração da altura da tela (mostra mais à frente)
      zooms: [[0, 17], [50, 16], [95, 15]],   // [a partir de km/h, zoom]: mais longe quanto mais rápido
      zoomManobra: 17,            // aproxima perto de uma manobra...
      manobraZoomM: 300,          // ...a menos desta distância
      suavRumo: 0.12,             // quanto a câmera acompanha o rumo a cada quadro (0–1)
      maxInterpMs: 1500           // maior tempo de deslize entre duas leituras do GPS
    },
    chave3d: 'radares.vista3d.v1',
    // Limite fora das áreas de radar: o OSM não traz o limite da via neste app, então ele não é inventado.
    // O motorista escolhe tocando na caixa de velocidade (fica salvo). null = desconhecido.
    opcoesLimite: [null, 40, 60, 80, 100, 110],
    janelaRadarAntesM: 1000,
    janelaRadarDepoisM: 300,
    celulaGraus: 0.01,            // índice espacial da rota (~1,1 km)
    janelaBuscaAtrasM: 2000,      // busca local na rota a partir da última posição
    janelaBuscaFrenteM: 8000,
    redesenharMs: 3000,           // redesenho do trecho percorrido (economiza bateria)
    blocoLivreRecargaM: 5000,     // modo livre sem base local: nova consulta após andar isso
    simPassoM: 5.5,               // simulação: metros por tique de 250 ms (~79 km/h)
    simTiqueMs: 250,
    chaveTrajeto: 'radares.trajeto.v1',
    chaveLimite: 'radares.limitePadrao.v1'
  };

  const $ = id => document.getElementById(id);
  const el = {
    vel: $('vel'), limite: $('limite'), caixaVel: $('caixa-vel'), prox: $('prox'), faltam: $('faltam'),
    alerta: $('alerta'), status: $('status'), origem: $('origem'), destino: $('destino'),
    tracar: $('tracar'), alternativas: $('alternativas'), simular: $('simular'), iniciar: $('iniciar'),
    alternar: $('alternar'), corpo: $('corpo'), mapa: $('mapa'), instrucao: $('instrucao'), rede: $('rede')
  };

  // ---------- estado ----------
  const S = {
    alternativas: [],
    escolhida: -1,
    radares: new Map(),
    blocos: new Set(),
    baseLocal: false,
    baseInfo: null,
    escolhas: { origem: null, destino: null },
    destino: null,                // {lat, lon, texto} do trajeto atual, para recalcular
    blocoLivreCentro: null,
    avisados: new Set(),
    reduzir: new Set(),
    manobrasFaladas: new Set(),
    viagem: false,
    modo: null,
    watch: null,
    simTimer: null,
    wake: null,
    ultimoFix: null,
    velSuave: null,
    limiteAtual: null,
    limitePadrao: null,
    seguir: true,
    sRota: null,                  // posição ao longo da rota na última leitura (m)
    foraContador: 0,
    recalculando: false,
    ultimoRecalculo: 0,
    ultimoDesenho: 0,
    // animação do carro e da câmera
    carro: null,                  // posição desenhada agora {lat, lon, rumo}
    anim: null,                   // deslize em curso {de, para, t0, dur}
    ultimoAlvoT: 0,
    camRumo: 0,                   // rumo da câmera (graus, sem dar a volta em 360)
    zoomNav: null,
    zoomAteT: 0,
    raf: null,
    vista3d: true,
    velKmhAtual: null,
    proxManobraM: Infinity
  };

  let map, camRotas, camRadares, marcUsuario, marcCarro, camPontos, linhaFeita, linhaRestante;

  // ---------- utilidades ----------
  const rad = g => g * Math.PI / 180;
  const deg = r => r * 180 / Math.PI;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const pair = p => Array.isArray(p) ? { lat: p[0], lon: p[1] } : p;
  const kmh = ms => ms == null ? null : ms * 3.6;

  function distanciaM(a, b) {
    const A = pair(a), B = pair(b);
    const R = 6371000;
    const dLat = rad(B.lat - A.lat), dLon = rad(B.lon - A.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(A.lat)) * Math.cos(rad(B.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function rumoEntre(a, b) {
    const A = pair(a), B = pair(b);
    const y = Math.sin(rad(B.lon - A.lon)) * Math.cos(rad(B.lat));
    const x = Math.cos(rad(A.lat)) * Math.sin(rad(B.lat)) -
              Math.sin(rad(A.lat)) * Math.cos(rad(B.lat)) * Math.cos(rad(B.lon - A.lon));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }

  function difAngulo(a, b) {
    return Math.abs(((a - b) % 360 + 540) % 360 - 180);
  }

  function projetar(p, a, b) {
    const k = Math.cos(rad(p.lat));
    const ax = (a[1] - p.lon) * k, ay = a[0] - p.lat;
    const bx = (b[1] - p.lon) * k, by = b[0] - p.lat;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx, py = ay + t * dy;
    return { t, dist: Math.hypot(px, py) * 111320 };
  }

  const numLimite = v => { const s = String(v ?? '').trim(); return /^\d+$/.test(s) ? Number(s) : null; };
  const numDir = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

  function fmtDist(m) {
    return m >= 1000 ? (m / 1000).toFixed(1).replace('.', ',') + ' km' : Math.round(m) + ' m';
  }
  function fmtTempo(s) {
    const h = Math.floor(s / 3600), min = Math.round((s % 3600) / 60);
    return h ? `${h} h ${min} min` : `${min} min`;
  }
  function fmtHora(d) {
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }
  // Distância falada, arredondada como um navegador faria
  function distFalada(m) {
    if (m >= 1000) return `${(Math.round(m / 100) / 10).toString().replace('.', ',')} quilômetros`;
    return `${Math.max(50, Math.round(m / 50) * 50)} metros`;
  }

  function setStatus(t) { el.status.textContent = t; }

  function lerLocal(chave) { try { return JSON.parse(localStorage.getItem(chave)); } catch { return null; } }
  function gravarLocal(chave, v) { try { localStorage.setItem(chave, JSON.stringify(v)); return true; } catch { return false; } }

  function vindoDeFrente(rumo, r) {
    if (!CONFIG.filtrarSentido || rumo == null || r.sentido == null) return true;
    return difAngulo(rumo, (r.sentido + 180) % 360) <= CONFIG.toleranciaSentidoGraus;
  }

  // ---------- mapa ----------
  function iniciarMapa() {
    if (!window.L) { setStatus('Mapa indisponível. Os avisos de radar continuam funcionando.'); return false; }
    map = L.map('mapa', { zoomControl: false, attributionControl: false }).setView([-15.79, -47.88], 5);
    L.tileLayer(CONFIG.tiles, { maxZoom: 19, crossOrigin: '' }).addTo(map);
    camRotas = L.layerGroup().addTo(map);
    camRadares = L.layerGroup().addTo(map);
    camPontos = L.layerGroup().addTo(map);
    marcUsuario = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 });
    marcCarro = L.marker([0, 0], {
      interactive: false, keyboard: false, zIndexOffset: 1000,
      icon: L.divIcon({ className: 'carro', iconSize: [46, 46], iconAnchor: [23, 23], html: SVG_CARRO })
    });
    map.on('dragstart', () => { if (S.viagem) S.seguir = false; });
    return true;
  }

  // Carro visto de cima, apontando para o norte (a animação gira o elemento .carro-gira)
  const SVG_CARRO = `<div class="carro-gira"><svg viewBox="0 0 46 46" width="46" height="46" aria-hidden="true">
    <ellipse cx="23" cy="25" rx="13" ry="18" fill="rgba(0,0,0,.28)"/>
    <rect x="12" y="5" width="22" height="36" rx="9" fill="#2563eb" stroke="#fff" stroke-width="2.5"/>
    <path d="M15.5 14 Q23 9.5 30.5 14 L29 19 Q23 17 17 19 Z" fill="#bfdbfe"/>
    <path d="M17 32 Q23 34 29 32 L30 36 Q23 38.5 16 36 Z" fill="#93c5fd"/>
    <rect x="17" y="20" width="12" height="10" rx="2" fill="#1d4ed8"/>
    <circle cx="16" cy="7.5" r="1.6" fill="#fef9c3"/><circle cx="30" cy="7.5" r="1.6" fill="#fef9c3"/>
  </svg></div>`;

  // ---------- câmera de navegação ----------
  const difCurta = (para, de) => ((para - de) % 360 + 540) % 360 - 180;

  // Inclinação em uso (0 na vista 2D)
  const inclinacao = () => (S.vista3d ? CONFIG.nav.inclinacao : 0);

  // Linha da tela (px a partir do centro, + para baixo) -> distância no plano do mapa inclinado
  function telaParaPlano(yTela) {
    const th = rad(inclinacao()), p = CONFIG.nav.perspectiva;
    if (!th) return yTela;
    return yTela * p / (p * Math.cos(th) + yTela * Math.sin(th));
  }

  // O mapa gira e inclina em torno do centro: ele precisa ser um quadrado grande o bastante para
  // cobrir a tela em qualquer rumo, sem faixas vazias nos cantos.
  function dimensionarMapa() {
    const W = window.innerWidth, H = window.innerHeight;
    if (!S.viagem) {
      Object.assign(el.mapa.style, { left: '0', top: '0', width: '100%', height: '100%', transform: '' });
      map?.invalidateSize({ pan: false });
      return;
    }
    const th = rad(inclinacao()), p = CONFIG.nav.perspectiva;
    let raio;
    if (!th) {
      raio = Math.hypot(W, H) / 2;
    } else {
      const yTopo = telaParaPlano(-H / 2), yBase = telaParaPlano(H / 2);   // yTopo < 0
      const meiaTopo = (W / 2) * (p - yTopo * Math.sin(th)) / p;          // longe: mais largo no plano
      const meiaBase = (W / 2) * (p - yBase * Math.sin(th)) / p;
      raio = Math.max(Math.hypot(yTopo, meiaTopo), Math.hypot(yBase, meiaBase));
    }
    const lado = Math.ceil(raio * 2 * 1.06);
    Object.assign(el.mapa.style, {
      width: lado + 'px', height: lado + 'px', left: (W - lado) / 2 + 'px', top: (H - lado) / 2 + 'px'
    });
    map?.invalidateSize({ pan: false });
  }

  function zoomDesejado() {
    const n = CONFIG.nav, v = S.velKmhAtual ?? 0;
    if (S.proxManobraM <= n.manobraZoomM) return n.zoomManobra;
    let z = n.zooms[0][1];
    for (const [aPartir, zz] of n.zooms) if (v >= aPartir) z = zz;
    // folga para não ficar trocando de zoom perto de um limiar
    if (S.zoomNav != null && z !== S.zoomNav) {
      const lim = n.zooms.find(([, zz]) => zz === Math.min(z, S.zoomNav))?.[0] ?? 0;
      if (Math.abs(v - lim) < 6) return S.zoomNav;
    }
    return z;
  }

  // Nova posição vinda do GPS (ou da simulação): o carro desliza até ela até a próxima leitura
  function novoAlvo(alvo) {
    const agora = performance.now();
    const dur = Math.min(CONFIG.nav.maxInterpMs, Math.max(150, agora - (S.ultimoAlvoT || agora - 1000)));
    S.ultimoAlvoT = agora;
    if (!S.carro) { S.carro = { ...alvo }; S.camRumo = alvo.rumo; }
    // salto grande (GPS voltou, rota recalculada longe): não desliza, vai direto
    const de = distanciaM(S.carro, alvo) > 400 ? { ...alvo } : { ...S.carro };
    S.anim = { de, para: alvo, t0: agora, dur };
    if (!S.raf) S.raf = requestAnimationFrame(quadro);
  }

  function quadro(agora) {
    S.raf = null;
    if (!S.viagem || !map) return;
    const a = S.anim;
    if (a) {
      const t = Math.min(1, (agora - a.t0) / a.dur);
      S.carro = {
        lat: a.de.lat + (a.para.lat - a.de.lat) * t,
        lon: a.de.lon + (a.para.lon - a.de.lon) * t,
        rumo: (a.de.rumo + difCurta(a.para.rumo, a.de.rumo) * t + 360) % 360
      };
    }
    const c = S.carro;
    if (c) {
      marcCarro.setLatLng([c.lat, c.lon]);
      if (!map.hasLayer(marcCarro)) marcCarro.addTo(map);
      if (S.seguir) aplicarCamera(c);
      const gira = marcCarro.getElement()?.firstChild;
      if (gira) gira.style.transform = `rotate(${c.rumo}deg)`;
    }
    S.raf = requestAnimationFrame(quadro);
  }

  function aplicarCamera(c) {
    // a câmera vira junto com o carro, mas com suavidade (curvas e ruído do GPS não "chacoalham" a tela)
    if (CONFIG.girarMapa) S.camRumo += difCurta(c.rumo, S.camRumo) * CONFIG.nav.suavRumo;
    const z = zoomDesejado();
    const agora = performance.now();
    if (S.zoomNav == null) S.zoomNav = z;
    let animarZoom = false;
    if (z !== S.zoomNav && agora > S.zoomAteT) { S.zoomNav = z; animarZoom = true; S.zoomAteT = agora + 700; }

    // centro do mapa um pouco à frente do carro, para o carro aparecer na parte de baixo da tela
    const ladoPlano = telaParaPlano(window.innerHeight * CONFIG.nav.posicaoCarro);
    const h = rad(CONFIG.girarMapa ? S.camRumo : 0);
    const pc = map.project([c.lat, c.lon], S.zoomNav);
    const centro = map.unproject(L.point(pc.x + Math.sin(h) * ladoPlano, pc.y - Math.cos(h) * ladoPlano), S.zoomNav);
    if (animarZoom) map.setView(centro, S.zoomNav, { animate: true, duration: 0.6 });
    else if (agora > S.zoomAteT) map.setView(centro, S.zoomNav, { animate: false });

    const p = CONFIG.nav.perspectiva;
    el.mapa.style.transform =
      `perspective(${p}px) rotateX(${inclinacao()}deg) rotate(${CONFIG.girarMapa ? -S.camRumo : 0}deg)`;
  }

  function alternarVista() {
    S.vista3d = !S.vista3d;
    gravarLocal(CONFIG.chave3d, S.vista3d);
    const b = $('vista');
    if (b) b.textContent = S.vista3d ? '2D' : '3D';
    dimensionarMapa();
  }

  // ---------- endereços e rotas ----------
  async function geocodificar(texto) {
    const url = `${CONFIG.nominatim}?format=json&limit=1&countrycodes=br&q=${encodeURIComponent(texto)}`;
    const r = await fetch(url, { headers: { 'Accept-Language': 'pt-BR' } });
    if (!r.ok) throw new Error('Geocodificação HTTP ' + r.status);
    const j = await r.json();
    if (!j.length) throw new Error(`Endereço não encontrado: "${texto}"`);
    return { lat: +j[0].lat, lon: +j[0].lon, texto };
  }

  async function buscarRotas(o, d, alternativas = true) {
    const url = `${CONFIG.osrm}/${o.lon},${o.lat};${d.lon},${d.lat}?overview=full&geometries=geojson` +
                `&alternatives=${alternativas}&steps=true`;
    const r = await fetch(url);
    if (!r.ok) throw new Error('Roteamento HTTP ' + r.status);
    const j = await r.json();
    if (j.code !== 'Ok' || !j.routes?.length) throw new Error('Nenhuma rota encontrada entre os pontos.');
    return j.routes.map(rt => ({
      coords: rt.geometry.coordinates.map(([lon, lat]) => [+lat.toFixed(6), +lon.toFixed(6)]),
      distanciaM: rt.distance,
      duracaoS: rt.duration,
      passos: (rt.legs?.[0]?.steps ?? []).map(st => ({
        tipo: st.maneuver.type,
        mod: st.maneuver.modifier,
        saida: st.maneuver.exit,
        nome: st.name || st.ref || '',
        loc: [st.maneuver.location[1], st.maneuver.location[0]]
      }))
    }));
  }

  function textoManobra(ps) {
    const lados = {
      left: 'à esquerda', right: 'à direita', 'slight left': 'levemente à esquerda',
      'slight right': 'levemente à direita', 'sharp left': 'bem à esquerda', 'sharp right': 'bem à direita',
      straight: 'em frente'
    };
    const via = ps.nome ? ` na ${ps.nome}` : '';
    if (ps.mod === 'uturn') return `Faça o retorno${via}`;
    switch (ps.tipo) {
      case 'depart': return `Siga${via}`;
      case 'arrive': return 'Você chegou ao destino';
      case 'roundabout':
      case 'rotary':
      case 'exit roundabout':
      case 'exit rotary':
        return ps.saida ? `Na rotatória, pegue a ${ps.saida}ª saída${via}` : `Entre na rotatória${via}`;
      case 'fork': return `Mantenha-se ${lados[ps.mod] ?? ''}${via}`.replace(/\s+/g, ' ').trim();
      case 'merge': return `Entre${via}`;
      case 'on ramp': return `Pegue o acesso ${lados[ps.mod] ?? ''}${via}`.replace(/\s+/g, ' ').trim();
      case 'off ramp': return `Pegue a saída ${lados[ps.mod] ?? ''}${via}`.replace(/\s+/g, ' ').trim();
      default:
        if (ps.mod === 'straight' || ps.tipo === 'continue' || ps.tipo === 'new name') return `Siga em frente${via}`;
        return `Vire ${lados[ps.mod] ?? ''}${via}`.replace(/\s+/g, ' ').trim();
    }
  }

  // Manobras que valem um aviso falado (sem "siga em frente" a cada troca de nome de rua)
  function manobraRelevante(ps) {
    if (ps.tipo === 'depart' || ps.tipo === 'new name') return false;
    if (ps.tipo === 'continue' && (!ps.mod || ps.mod === 'straight')) return false;
    if (ps.tipo === 'exit roundabout' || ps.tipo === 'exit rotary') return false;
    return true;
  }

  // ---------- índice espacial da rota ----------
  const chaveCel = (lat, lon) => `${Math.floor(lat / CONFIG.celulaGraus)}:${Math.floor(lon / CONFIG.celulaGraus)}`;

  function indexarRota(rota) {
    const g = CONFIG.celulaGraus, idx = new Map(), c = rota.coords;
    const add = (k, i) => { let l = idx.get(k); if (!l) idx.set(k, l = []); if (l[l.length - 1] !== i) l.push(i); };
    for (let i = 0; i < c.length - 1; i++) {
      const [la1, lo1] = c[i], [la2, lo2] = c[i + 1];
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(la2 - la1), Math.abs(lo2 - lo1)) / (g / 2)));
      for (let k = 0; k <= n; k++) add(chaveCel(la1 + (la2 - la1) * k / n, lo1 + (lo2 - lo1) * k / n), i);
    }
    rota.indice = idx;
  }

  function segmentosPerto(rota, p) {
    const g = CONFIG.celulaGraus, cy = Math.floor(p.lat / g), cx = Math.floor(p.lon / g), out = new Set();
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const l = rota.indice.get(`${cy + dy}:${cx + dx}`);
      if (l) for (const i of l) out.add(i);
    }
    return out;
  }

  function melhorEntre(rota, p, indices, melhor = { dist: Infinity, s: 0, rumo: 0, idx: -1 }) {
    const c = rota.coords;
    for (const i of indices) {
      const pr = projetar(p, c[i], c[i + 1]);
      if (pr.dist < melhor.dist) {
        melhor = { dist: pr.dist, s: rota.cum[i] + pr.t * (rota.cum[i + 1] - rota.cum[i]), rumo: rumoEntre(c[i], c[i + 1]), idx: i };
      }
    }
    return melhor;
  }

  // Projeta p na rota. Com `sDica` (posição anterior), procura primeiro perto dela: evita "pular" para o outro
  // sentido de uma rota que passa duas vezes pelo mesmo lugar e economiza processamento em rotas longas.
  function encontrarNaRota(rota, p, sDica = null) {
    if (sDica != null) {
      const i0 = indiceEm(rota, sDica - CONFIG.janelaBuscaAtrasM);
      const i1 = Math.min(rota.coords.length - 2, indiceEm(rota, sDica + CONFIG.janelaBuscaFrenteM) + 1);
      const faixa = { *[Symbol.iterator]() { for (let i = i0; i <= i1; i++) yield i; } };
      const m = melhorEntre(rota, p, faixa);
      if (m.dist <= CONFIG.foraRotaM) return m;
    }
    return melhorEntre(rota, p, segmentosPerto(rota, p));
  }

  function indiceEm(rota, s) {
    const cum = rota.cum;
    let lo = 0, hi = cum.length - 1;
    if (s <= 0) return 0;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid; else hi = mid;
    }
    return lo;
  }

  function pontoEm(rota, s) {
    const lo = indiceEm(rota, s), hi = Math.min(lo + 1, rota.coords.length - 1);
    const seg = rota.cum[hi] - rota.cum[lo] || 1;
    const t = Math.max(0, Math.min(1, (s - rota.cum[lo]) / seg));
    const a = rota.coords[lo], b = rota.coords[hi];
    return { lat: a[0] + t * (b[0] - a[0]), lon: a[1] + t * (b[1] - a[1]), rumo: rumoEntre(a, b) };
  }

  function montarRota(alt) {
    const c = alt.coords, cum = [0];
    const bb = { s: Infinity, n: -Infinity, w: Infinity, e: -Infinity };
    for (let i = 0; i < c.length; i++) {
      if (i > 0) cum.push(cum[i - 1] + distanciaM(c[i - 1], c[i]));
      bb.s = Math.min(bb.s, c[i][0]); bb.n = Math.max(bb.n, c[i][0]);
      bb.w = Math.min(bb.w, c[i][1]); bb.e = Math.max(bb.e, c[i][1]);
    }
    const r = { coords: c, cum, distanciaM: alt.distanciaM, duracaoS: alt.duracaoS, bb, radares: [], custo: 0,
                recomendada: false, passos: [], brutos: alt.passos || [] };
    indexarRota(r);
    r.passos = r.brutos
      .map((ps, i) => ({ i, texto: textoManobra(ps), falar: manobraRelevante(ps),
                         s: encontrarNaRota(r, { lat: ps.loc[0], lon: ps.loc[1] }).s }))
      .sort((a, b) => a.s - b.s);
    return r;
  }

  function radaresNaRota(rota) {
    const out = [];
    const b = rota.bb;
    for (const rd of S.radares.values()) {
      if (rd.lat < b.s || rd.lat > b.n || rd.lon < b.w || rd.lon > b.e) continue;
      const perto = segmentosPerto(rota, rd);
      if (!perto.size) continue;
      const f = melhorEntre(rota, rd, perto);
      if (f.dist > CONFIG.distRadarRotaM) continue;
      if (!vindoDeFrente(f.rumo, rd)) continue;
      out.push({ ...rd, s: f.s });
    }
    return out.sort((x, y) => x.s - y.s);
  }

  // ---------- dados: Overpass (só se a base local não carregar) ----------
  function caixasDe(coords, max) {
    let s = Infinity, n = -Infinity, w = Infinity, e = -Infinity;
    for (const [la, lo] of coords) {
      s = Math.min(s, la); n = Math.max(n, la); w = Math.min(w, lo); e = Math.max(e, lo);
    }
    const nLat = Math.max(1, Math.ceil((n - s) / max));
    const nLon = Math.max(1, Math.ceil((e - w) / max));
    const caixas = [];
    for (let i = 0; i < nLat; i++) {
      for (let j = 0; j < nLon; j++) {
        caixas.push({
          s: s + (n - s) * i / nLat - 0.01, n: s + (n - s) * (i + 1) / nLat + 0.01,
          w: w + (e - w) * j / nLon - 0.01, e: w + (e - w) * (j + 1) / nLon + 0.01
        });
      }
    }
    return caixas;
  }

  function blocoAoRedor(p, g = 0.07) {
    return { s: p.lat - g, n: p.lat + g, w: p.lon - g, e: p.lon + g };
  }

  async function consultarBloco(b) {
    const bb = [b.s, b.w, b.n, b.e].map(v => v.toFixed(5)).join(',');
    const consulta = `[out:json][timeout:60];
      (
        node["highway"="speed_camera"](${bb});
        node["enforcement"="maxspeed"](${bb});
      );
      out body;`;
    const j = await consultarOverpass(consulta);
    for (const e of j.elements) {
      if (e.type === 'node' && !S.radares.has(e.id)) {
        S.radares.set(e.id, {
          id: e.id, lat: e.lat, lon: e.lon,
          limite: numLimite(e.tags?.maxspeed),
          sentido: numDir(e.tags?.direction)
        });
      }
    }
  }

  async function consultarOverpass(consulta) {
    let ultimoErro = null;
    for (const url of CONFIG.overpassServidores) {
      const ctrl = new AbortController();
      const limite = setTimeout(() => ctrl.abort(), CONFIG.timeoutOverpassMs);
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(consulta),
          signal: ctrl.signal
        });
        if (r.ok) return await r.json();
        ultimoErro = new Error('HTTP ' + r.status);
      } catch (err) {
        ultimoErro = err.name === 'AbortError' ? new Error('tempo esgotado') : err;
      } finally {
        clearTimeout(limite);
      }
      await sleep(800);
    }
    throw new Error('Overpass indisponível (' + (ultimoErro?.message || 'sem resposta') + ')');
  }

  async function carregarBlocos(blocos) {
    let feitos = 0, falhas = 0;
    for (const b of blocos) {
      const chave = [b.s, b.w, b.n, b.e].map(v => v.toFixed(3)).join('|');
      if (S.blocos.has(chave)) continue;
      feitos++;
      if (!S.viagem) setStatus(`Consultando radares da região (${feitos}/${blocos.length})…`);
      try {
        await consultarBloco(b);
        S.blocos.add(chave);
      } catch (err) {
        falhas++;
        console.warn('Bloco não carregado:', err.message);
      }
      await sleep(CONFIG.pausaConsultaMs);
    }
    return falhas;
  }

  // ---------- limite de velocidade ----------
  // Perto de um radar com maxspeed (1 km antes até 300 m depois), vale o limite dele.
  // Fora disso, vale o limite que o motorista escolheu (ou "desconhecido": sem cor).
  function limiteParaPosicao(p, f) {
    const padrao = S.limitePadrao ? { valor: S.limitePadrao, fonte: 'você' } : null;
    const r = rotaAtiva();
    if (r && f && f.dist <= CONFIG.foraRotaM) {
      let melhor = null;
      for (const rd of r.radares) {
        if (rd.limite == null) continue;
        const d = rd.s - f.s;
        if (d < -CONFIG.janelaRadarDepoisM || d > CONFIG.janelaRadarAntesM) continue;
        if (!melhor || Math.abs(d) < Math.abs(melhor.d)) melhor = { rd, d };
      }
      return melhor ? { valor: melhor.rd.limite, fonte: 'radar' } : padrao;
    }
    let melhor = null;
    for (const rd of radaresPerto(p, CONFIG.janelaRadarAntesM)) {
      if (rd.limite == null) continue;
      const d = distanciaM(p, rd);
      if (!melhor || d < melhor.d) melhor = { rd, d };
    }
    return melhor ? { valor: melhor.rd.limite, fonte: 'radar' } : padrao;
  }

  // Grade simples dos radares para o modo livre (10 mil radares a cada leitura de GPS pesaria)
  let gradeRadares = null;
  function indexarRadares() {
    gradeRadares = new Map();
    for (const rd of S.radares.values()) {
      const k = chaveCel(rd.lat, rd.lon);
      let l = gradeRadares.get(k); if (!l) gradeRadares.set(k, l = []); l.push(rd);
    }
  }
  function radaresPerto(p, raioM) {
    if (!gradeRadares) indexarRadares();
    const g = CONFIG.celulaGraus, n = Math.ceil(raioM / 1000) + 1;
    const cy = Math.floor(p.lat / g), cx = Math.floor(p.lon / g), out = [];
    for (let dy = -n; dy <= n; dy++) for (let dx = -n; dx <= n; dx++) {
      const l = gradeRadares.get(`${cy + dy}:${cx + dx}`);
      if (l) for (const rd of l) if (distanciaM(p, rd) <= raioM) out.push(rd);
    }
    return out;
  }

  function trocarLimitePadrao() {
    const ops = CONFIG.opcoesLimite;
    const i = ops.indexOf(S.limitePadrao);
    S.limitePadrao = ops[(i + 1) % ops.length];
    gravarLocal(CONFIG.chaveLimite, S.limitePadrao);
    setStatus(S.limitePadrao
      ? `Limite da via fora dos radares: ${S.limitePadrao} km/h (toque de novo para mudar).`
      : 'Limite da via fora dos radares: desconhecido (velocidade sem cor).');
    if (!S.viagem) atualizarVelocidade(null, S.limitePadrao ? { valor: S.limitePadrao, fonte: 'você' } : null);
  }

  // ---------- base local ----------
  async function carregarBaseLocal() {
    try {
      const r = await fetch(CONFIG.baseLocal, { cache: 'no-cache' });
      if (!r.ok) return false;
      const j = await r.json();
      for (const rd of j.radares) S.radares.set(rd.id, rd);
      gradeRadares = null;
      S.baseLocal = true;
      S.baseInfo = { total: j.total ?? j.radares.length, gerado: j.gerado_em };
      const data = j.gerado_em ? new Date(j.gerado_em).toLocaleDateString('pt-BR') : '?';
      setStatus(`Base de radares: ${S.baseInfo.total.toLocaleString('pt-BR')} radares (atualizada em ${data}).`);
      return true;
    } catch {
      return false;
    }
  }

  // ---------- autocompletar ----------
  function rotuloLocal(p) {
    const partes = [p.name, p.city || p.town || p.village || p.district, p.state];
    return [...new Set(partes.filter(Boolean))].join(', ');
  }

  async function buscarLocais(texto) {
    const c = CONFIG.autocomplete;
    const url = `${c.url}?q=${encodeURIComponent(texto)}&limit=8&lang=pt&lat=-14.2&lon=-51.9`;
    const r = await fetch(url);
    if (!r.ok) return [];
    const j = await r.json();
    return j.features
      .filter(f => (f.properties.countrycode || '').toUpperCase() === 'BR')
      .slice(0, c.limite)
      .map(f => ({ texto: rotuloLocal(f.properties), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }))
      .filter(x => x.texto);
  }

  function ligarAutocomplete(campo, lista, chave) {
    let timer = null, itens = [], ativo = -1;

    function esconder() { lista.hidden = true; lista.innerHTML = ''; itens = []; ativo = -1; }
    function escolher(item) {
      campo.value = item.texto;
      S.escolhas[chave] = { texto: item.texto, lat: item.lat, lon: item.lon };
      esconder();
    }
    function marcar(i) {
      ativo = i;
      [...lista.children].forEach((li, k) => li.classList.toggle('ativa', k === i));
    }
    async function atualizar() {
      const texto = campo.value.trim();
      if (texto.length < CONFIG.autocomplete.minChars) { esconder(); return; }
      try { itens = await buscarLocais(texto); } catch { itens = []; }
      if (campo.value.trim() !== texto) return;
      lista.innerHTML = '';
      itens.forEach(it => {
        const li = document.createElement('li');
        li.textContent = it.texto;
        li.addEventListener('mousedown', ev => { ev.preventDefault(); escolher(it); });
        lista.appendChild(li);
      });
      lista.hidden = itens.length === 0;
      ativo = -1;
    }

    campo.addEventListener('input', () => {
      S.escolhas[chave] = null;
      clearTimeout(timer);
      timer = setTimeout(atualizar, CONFIG.autocomplete.atrasoMs);
    });
    campo.addEventListener('keydown', ev => {
      if (lista.hidden || !itens.length) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); marcar((ativo + 1) % itens.length); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); marcar((ativo - 1 + itens.length) % itens.length); }
      else if (ev.key === 'Enter' && ativo >= 0) { ev.preventDefault(); escolher(itens[ativo]); }
      else if (ev.key === 'Escape') esconder();
    });
    campo.addEventListener('blur', () => setTimeout(esconder, 150));
  }

  // Usa a posição atual como origem
  function usarMinhaPosicao() {
    if (!navigator.geolocation) { setStatus('Este navegador não oferece geolocalização.'); return; }
    setStatus('Obtendo sua posição…');
    navigator.geolocation.getCurrentPosition(pos => {
      const { latitude: lat, longitude: lon } = pos.coords;
      el.origem.value = 'Minha posição';
      S.escolhas.origem = { texto: 'Minha posição', lat, lon };
      setStatus('Origem: sua posição atual.');
    }, err => setStatus('Erro de GPS: ' + err.message), { enableHighAccuracy: true, timeout: 15000 });
  }

  // ---------- traçar e escolher trajeto ----------
  async function tracar() {
    const oTxt = el.origem.value.trim(), dTxt = el.destino.value.trim();
    if (!oTxt || !dTxt) { setStatus('Informe origem e destino.'); return; }
    if (!navigator.onLine) { setStatus('Sem internet: não dá para traçar agora. Os avisos de radar funcionam no modo livre.'); return; }
    el.tracar.disabled = true;
    try {
      setStatus('Localizando endereços…');
      const escO = S.escolhas.origem, escD = S.escolhas.destino;
      const [o, d] = await Promise.all([
        escO && escO.texto === oTxt ? escO : geocodificar(oTxt),
        escD && escD.texto === dTxt ? escD : geocodificar(dTxt)
      ]);

      setStatus('Calculando alternativas de rota…');
      const alts = await buscarRotas(o, d);
      S.destino = { lat: d.lat, lon: d.lon, texto: dTxt };

      S.alternativas = alts.map(a => montarRota(a));
      S.escolhida = 0;
      renderAlternativas();
      desenharTrajeto();
      mudarBotoes();

      const falhas = S.baseLocal
        ? 0
        : await carregarBlocos(caixasDe(alts.flatMap(a => a.coords), CONFIG.pedacoRadaresGraus));
      if (!S.baseLocal) gradeRadares = null;

      const rotas = S.alternativas.map(r => {
        r.radares = radaresNaRota(r);
        r.custo = r.duracaoS + r.radares.length * CONFIG.penalidadeRadarS;
        return r;
      });
      rotas.sort((x, y) => x.custo - y.custo);
      rotas[0].recomendada = true;

      S.alternativas = rotas;
      S.escolhida = 0;
      renderAlternativas();
      desenharTrajeto();
      mudarBotoes();
      salvarTrajeto();

      const resumo = `Recomendada: ${fmtDist(rotas[0].distanciaM)}, ${fmtTempo(rotas[0].duracaoS)}, ${rotas[0].radares.length} radar(es).`;
      setStatus(falhas
        ? `${resumo} Atenção: ${falhas} bloco(s) de radares não carregaram; toque em Traçar de novo.`
        : `${rotas.length} alternativa(s). ${resumo} Trajeto salvo para uso sem internet.`);
    } catch (err) {
      setStatus(err.message || 'Falha ao traçar o trajeto.');
    } finally {
      el.tracar.disabled = false;
    }
  }

  function escolher(i) {
    S.escolhida = i;
    renderAlternativas();
    desenharTrajeto();
    salvarTrajeto();
  }

  function rotaAtiva() { return S.alternativas[S.escolhida] || null; }

  // Guarda o trajeto escolhido: se o celular recarregar a página na estrada, sem sinal, ele volta.
  function salvarTrajeto() {
    const r = rotaAtiva();
    if (!r) return;
    gravarLocal(CONFIG.chaveTrajeto, {
      salvoEm: Date.now(),
      origem: el.origem.value, destino: S.destino,
      coords: r.coords, distanciaM: r.distanciaM, duracaoS: r.duracaoS, passos: r.brutos
    });
  }

  function restaurarTrajeto() {
    const t = lerLocal(CONFIG.chaveTrajeto);
    if (!t?.coords?.length || Date.now() - t.salvoEm > 3 * 24 * 3600e3) return false;
    const r = montarRota({ coords: t.coords, distanciaM: t.distanciaM, duracaoS: t.duracaoS, passos: t.passos });
    r.radares = radaresNaRota(r);
    r.recomendada = true;
    S.alternativas = [r];
    S.escolhida = 0;
    S.destino = t.destino;
    el.origem.value = t.origem || '';
    el.destino.value = t.destino?.texto || '';
    renderAlternativas();
    desenharTrajeto();
    mudarBotoes();
    setStatus(`Último trajeto restaurado: ${fmtDist(r.distanciaM)}, ${r.radares.length} radar(es). Toque em Iniciar viagem.`);
    return true;
  }

  function renderAlternativas() {
    el.alternativas.innerHTML = '';
    S.alternativas.forEach((r, i) => {
      const card = document.createElement('div');
      card.className = 'alt' + (i === S.escolhida ? ' sel' : '');
      const titulo = r.recomendada ? '★ Recomendada' : `Alternativa ${i + 1}`;
      card.innerHTML = `<div><strong>${titulo}</strong><br>` +
        `<small>${fmtDist(r.distanciaM)} · ${fmtTempo(r.duracaoS)} · ${r.radares.length} radar(es)</small></div>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = i === S.escolhida ? 'Escolhida' : 'Usar';
      btn.addEventListener('click', () => escolher(i));
      card.appendChild(btn);
      el.alternativas.appendChild(card);
    });
  }

  function desenharTrajeto() {
    if (!map) return;
    camRotas.clearLayers();
    camRadares.clearLayers();
    camPontos.clearLayers();
    linhaFeita = linhaRestante = null;

    S.alternativas.forEach((r, i) => {
      const ativa = i === S.escolhida;
      L.polyline(r.coords, { color: ativa ? '#2563eb' : '#94a3b8', weight: ativa ? 6 : 4, opacity: .85 })
        .on('click', () => escolher(i)).addTo(camRotas);
    });

    const r = rotaAtiva();
    if (!r) return;
    const inicio = r.coords[0], fim = r.coords[r.coords.length - 1];
    L.circleMarker(inicio, { radius: 9, color: '#fff', weight: 2, fillColor: '#16a34a', fillOpacity: 1 }).bindPopup('Início').addTo(camPontos);
    L.circleMarker(fim, { radius: 9, color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1 }).bindPopup('Destino').addTo(camPontos);

    for (const rd of r.radares) {
      L.circleMarker([rd.lat, rd.lon], { radius: 7, color: '#7c2d12', weight: 2, fillColor: '#fb923c', fillOpacity: .95 })
        .bindPopup(`Radar${rd.limite ? ' · limite ' + rd.limite + ' km/h' : ''}`).addTo(camRadares);
    }
    map.fitBounds(L.latLngBounds(r.coords), { padding: [40, 40] });
  }

  // ---------- velocidade ----------
  function corPara(vel, limite) {
    if (vel == null || !limite) return 'neutra';
    if (vel > limite.valor) return 'vermelho';
    if (vel > limite.valor * CONFIG.limiteAmareloProp) return 'amarelo';
    return 'verde';
  }

  function atualizarVelocidade(velKmh, limite) {
    el.vel.textContent = velKmh == null ? '--' : Math.round(velKmh);
    el.caixaVel.className = corPara(velKmh, limite);
    el.limite.textContent = limite ? `limite ${limite.valor} · ${limite.fonte}` : 'limite ? · toque';
  }

  // ---------- voz ----------
  // Fala sem interromper a frase anterior; um aviso urgente (radar) passa à frente de uma manobra na fila.
  function falar(texto, urgente = false) {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(texto);
    u.lang = 'pt-BR';
    u.rate = 1.05;
    if (urgente && speechSynthesis.pending) speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  function alertarRadar(rd, d) {
    // Radares em par (um por sentido, a poucos metros) geram um aviso só
    const ult = S.ultimoAlerta;
    if (ult && Date.now() - ult.t < 30000 && distanciaM(ult, rd) < 80) return;
    S.ultimoAlerta = { lat: rd.lat, lon: rd.lon, t: Date.now() };
    const limite = rd.limite ?? S.limiteAtual?.valor ?? null;
    el.alerta.textContent = `Radar em ${fmtDist(Math.max(d, 0))}` + (limite ? ` · limite ${limite} km/h` : '');
    el.alerta.classList.remove('visivel');
    void el.alerta.offsetWidth;
    el.alerta.classList.add('visivel');
    if (navigator.vibrate) navigator.vibrate([250, 120, 250]);
    falar(`Atenção, radar em ${distFalada(d)}.` + (limite ? ` Limite de ${limite} quilômetros por hora.` : ''), true);
  }

  function talvezReduzir(rd, d, velKmh) {
    const limite = rd.limite ?? S.limiteAtual?.valor;
    if (!limite || velKmh == null || S.reduzir.has(rd.id)) return;
    if (d >= 0 && d <= CONFIG.reduzirM && velKmh > limite) {
      S.reduzir.add(rd.id);
      if (navigator.vibrate) navigator.vibrate([400, 100, 400]);
      falar(`Reduza. Limite de ${limite}.`, true);
    }
  }

  const distAlerta = velKmh => Math.max(CONFIG.alertaM, (velKmh ?? 0) / 3.6 * CONFIG.alertaSegundos);

  // ---------- desenho durante a viagem ----------
  function desenharPercurso(r, p, idx) {
    if (!map) return;
    const agora = Date.now();
    if (linhaFeita && agora - S.ultimoDesenho < CONFIG.redesenharMs) {
      // atualiza só a ponta das linhas, sem refazer milhares de pontos a cada segundo
      const lf = linhaFeita.getLatLngs(); lf[lf.length - 1] = L.latLng(p.lat, p.lon); linhaFeita.setLatLngs(lf);
      const lr = linhaRestante.getLatLngs(); lr[0] = L.latLng(p.lat, p.lon); linhaRestante.setLatLngs(lr);
      return;
    }
    S.ultimoDesenho = agora;
    camRotas.clearLayers();
    const feito = [...r.coords.slice(0, idx + 1), [p.lat, p.lon]];
    const restante = [[p.lat, p.lon], ...r.coords.slice(idx + 1)];
    linhaFeita = L.polyline(feito, { color: '#94a3b8', weight: 6, opacity: .8 }).addTo(camRotas);
    linhaRestante = L.polyline(restante, { color: '#2563eb', weight: 7, opacity: .95 }).addTo(camRotas);
  }

  // ---------- viagem com trajeto ----------
  function atualizarRota(p, f, velKmh, rumo, precisao) {
    const r = rotaAtiva();
    const limiteFora = Math.max(CONFIG.foraRotaM, precisao ?? 0);
    if (f.dist > limiteFora) {
      S.foraContador++;
      // fora da rota, os avisos continuam pelo modo livre
      atualizarLivre(p, rumo, velKmh);
      el.instrucao.textContent = 'Fora da rota';
      if (S.foraContador >= CONFIG.foraRotaLeituras) recalcular(p);
      return;
    }
    S.foraContador = 0;
    S.sRota = f.s;
    S.proxManobraM = Infinity;
    const s = f.s;

    const restanteM = Math.max(0, r.distanciaM - s);
    const restanteS = r.duracaoS * restanteM / (r.distanciaM || 1);
    el.faltam.textContent = `${fmtDist(restanteM)} · chega ${fmtHora(new Date(Date.now() + restanteS * 1000))}`;
    desenharPercurso(r, p, f.idx);

    const passo = r.passos.find(ps => ps.s >= s - 15 && ps.falar);
    if (restanteM < 30) {
      el.instrucao.textContent = 'Você chegou ao destino';
      if (!S.manobrasFaladas.has('fim')) { S.manobrasFaladas.add('fim'); falar('Você chegou ao destino.'); }
    } else if (passo) {
      const dp = Math.max(0, passo.s - s);
      el.instrucao.textContent = passo.texto === 'Você chegou ao destino'
        ? `Destino em ${fmtDist(dp)}` : `Em ${fmtDist(dp)}: ${passo.texto}`;
      S.proxManobraM = dp;
      falarManobra(passo, dp, velKmh);
    } else {
      el.instrucao.textContent = 'Siga pela rota';
    }

    const prox = r.radares.find(rd => rd.s >= s - 50);
    el.prox.textContent = prox ? fmtDist(Math.max(0, prox.s - s)) : '--';

    const dAlerta = distAlerta(velKmh);
    for (const rd of r.radares) {
      const d = rd.s - s;
      if (d < -50) continue;
      if (d > dAlerta) break;
      if (!S.avisados.has(rd.id)) { S.avisados.add(rd.id); alertarRadar(rd, d); }
      talvezReduzir(rd, d, velKmh);
    }
  }

  function falarManobra(passo, dp, velKmh) {
    if (!CONFIG.falarManobras || !passo.falar || passo.texto === 'Você chegou ao destino') return;
    const antecede = Math.max(300, (velKmh ?? 0) / 3.6 * CONFIG.manobraAntecedenciaS);
    const k1 = passo.i + ':longe', k2 = passo.i + ':agora';
    if (dp <= CONFIG.manobraAgoraM) {
      if (!S.manobrasFaladas.has(k2)) { S.manobrasFaladas.add(k2); S.manobrasFaladas.add(k1); falar(passo.texto + '.'); }
    } else if (dp <= antecede && !S.manobrasFaladas.has(k1)) {
      S.manobrasFaladas.add(k1);
      falar(`Em ${distFalada(dp)}, ${passo.texto.charAt(0).toLowerCase()}${passo.texto.slice(1)}.`);
    }
  }

  async function recalcular(p) {
    if (!CONFIG.recalcular || S.recalculando || !S.destino || S.modo !== 'gps') {
      setStatus(S.destino ? 'Fora da rota. Avisos de radar continuam.' : 'Fora da rota.');
      return;
    }
    if (Date.now() - S.ultimoRecalculo < CONFIG.intervaloRecalculoMs) return;
    if (!navigator.onLine) { setStatus('Fora da rota e sem internet. Avisos de radar continuam pelo entorno.'); return; }
    S.recalculando = true;
    S.ultimoRecalculo = Date.now();
    setStatus('Fora da rota. Recalculando…');
    try {
      const [alt] = await buscarRotas(p, S.destino, false);
      if (!S.baseLocal) await carregarBlocos(caixasDe(alt.coords, CONFIG.pedacoRadaresGraus));
      const r = montarRota(alt);
      r.radares = radaresNaRota(r);
      r.recomendada = true;
      S.alternativas = [r];
      S.escolhida = 0;
      S.sRota = null;
      S.foraContador = 0;
      S.manobrasFaladas.clear();
      linhaFeita = null;
      salvarTrajeto();
      renderAlternativas();
      falar('Rota recalculada.');
      setStatus(`Rota recalculada: ${fmtDist(r.distanciaM)}, ${r.radares.length} radar(es).`);
    } catch (err) {
      setStatus('Não foi possível recalcular (' + (err.message || 'erro') + '). Avisos de radar continuam.');
    } finally {
      S.recalculando = false;
    }
  }

  // ---------- modo livre ----------
  // Sem trajeto (ou fora dele): avisa radares à frente, em linha reta, dentro da distância de alerta
  function atualizarLivre(p, rumo, velKmh) {
    if (!S.baseLocal && navigator.onLine &&
        (!S.blocoLivreCentro || distanciaM(S.blocoLivreCentro, p) > CONFIG.blocoLivreRecargaM)) {
      S.blocoLivreCentro = p;
      carregarBlocos([blocoAoRedor(p)]).then(() => { gradeRadares = null; }).catch(() => { S.blocoLivreCentro = null; });
    }
    const dAlerta = distAlerta(velKmh);
    const perto = radaresPerto(p, dAlerta);
    const pertoIds = new Set(perto.map(r => r.id));
    for (const id of S.avisados) if (!pertoIds.has(id) && !rotaAtiva()?.radares.some(r => r.id === id)) S.avisados.delete(id);
    let maisPerto = null;
    for (const rd of perto) {
      // radar atrás do carro não conta
      if (rumo != null && difAngulo(rumo, rumoEntre(p, rd)) > 75) continue;
      if (!vindoDeFrente(rumo, rd)) continue;
      const d = distanciaM(p, rd);
      if (!maisPerto || d < maisPerto.d) maisPerto = { rd, d };
      if (!S.avisados.has(rd.id)) { S.avisados.add(rd.id); alertarRadar(rd, d); }
      talvezReduzir(rd, d, velKmh);
    }
    el.prox.textContent = maisPerto ? fmtDist(maisPerto.d) : '--';
  }

  // ---------- cada posição (GPS ou simulação) ----------
  function processar(p, velMs, rumo, precisao = null) {
    const velKmh = kmh(velMs);
    const r = rotaAtiva();
    const f = r ? encontrarNaRota(r, p, S.sRota) : null;
    const limite = limiteParaPosicao(p, f);
    S.limiteAtual = limite;
    S.velKmhAtual = velKmh;
    atualizarVelocidade(velKmh, limite);

    if (!S.viagem) {
      if (map) marcUsuario.setLatLng([p.lat, p.lon]).addTo(map);
      return;
    }
    if (r) atualizarRota(p, f, velKmh, rumo, precisao);
    else atualizarLivre(p, rumo, velKmh);

    if (map) {
      // na rota, o carro anda "encaixado" sobre a linha; fora dela, na posição do GPS
      const naRota = r && f && f.dist <= Math.max(CONFIG.foraRotaM, precisao ?? 0) && rotaAtiva() === r;
      const parado = velMs != null && velMs < 1;
      const rumoAnt = S.carro?.rumo ?? 0;
      let alvo;
      if (naRota) {
        const pt = pontoEm(r, f.s);
        alvo = { lat: pt.lat, lon: pt.lon, rumo: parado ? rumoAnt : pt.rumo };
      } else {
        alvo = { lat: p.lat, lon: p.lon, rumo: rumo != null && !parado ? rumo : rumoAnt };
      }
      novoAlvo(alvo);
    }
  }

  function estimarMovimento(p, t) {
    const ant = S.ultimoFix;
    S.ultimoFix = { p, t };
    if (!ant || t <= ant.t) return { vel: null, rumo: null };
    const dist = distanciaM(ant.p, p);
    return { vel: dist / ((t - ant.t) / 1000), rumo: dist > 5 ? rumoEntre(ant.p, p) : null };
  }

  function aoPosicaoGPS(pos) {
    const { latitude: lat, longitude: lon, speed, heading, accuracy } = pos.coords;
    const p = { lat, lon };
    const est = estimarMovimento(p, pos.timestamp || Date.now());
    let vel = speed != null && speed >= 0 ? speed : est.vel;
    // suaviza a velocidade estimada por posições (o GPS do aparelho já entrega a sua suavizada)
    if (vel != null && (speed == null || speed < 0)) {
      S.velSuave = S.velSuave == null ? vel : S.velSuave * 0.5 + vel * 0.5;
      vel = S.velSuave;
    }
    const rumo = Number.isFinite(heading) && (speed ?? 1) > 0.5 ? heading : est.rumo;
    processar(p, vel, rumo, accuracy);
  }

  function aoErroGPS(err) {
    const msg = err.code === 1 ? 'Permissão de localização negada. Ative-a nas configurações do navegador.'
      : 'Sinal de GPS fraco: ' + err.message;
    setStatus(msg);
  }

  async function manterTelaAcesa() {
    try {
      S.wake = await navigator.wakeLock?.request('screen');
      S.wake?.addEventListener?.('release', () => { S.wake = null; });
    } catch { /* opcional */ }
  }

  function mudarBotoes() {
    const ativo = S.viagem;
    el.iniciar.textContent = ativo && S.modo === 'gps' ? 'Parar viagem' : (rotaAtiva() ? 'Iniciar viagem' : 'Só avisos');
    el.iniciar.classList.toggle('parar', ativo && S.modo === 'gps');
    el.simular.textContent = ativo && S.modo === 'sim' ? 'Parar simulação' : 'Simular';
    el.simular.classList.toggle('parar', ativo && S.modo === 'sim');
    el.simular.disabled = !rotaAtiva() || (ativo && S.modo !== 'sim');
    el.iniciar.disabled = ativo && S.modo === 'sim';
  }

  function iniciarGPS() {
    if (!navigator.geolocation) { setStatus('Este navegador não oferece geolocalização.'); return; }
    iniciarEstado('gps');
    falar(rotaAtiva() ? 'Viagem iniciada' : 'Monitoramento de radares iniciado');
    setStatus(rotaAtiva() ? 'Viagem iniciada. Mantenha o app aberto e a tela ligada.' : 'Modo livre: avisos de radares à frente.');
    S.watch = navigator.geolocation.watchPosition(aoPosicaoGPS, aoErroGPS, {
      enableHighAccuracy: true, maximumAge: 1000, timeout: 20000
    });
    manterTelaAcesa();
  }

  function iniciarSimulacao() {
    const r = rotaAtiva();
    if (!r) return;
    iniciarEstado('sim');
    falar('Simulação iniciada');
    let s = 0;
    S.simTimer = setInterval(() => {
      s += CONFIG.simPassoM;
      const rota = rotaAtiva();
      if (s >= rota.distanciaM) { pararViagem(); setStatus('Simulação concluída.'); return; }
      const pt = pontoEm(rota, s);
      processar({ lat: pt.lat, lon: pt.lon }, CONFIG.simPassoM / (CONFIG.simTiqueMs / 1000), pt.rumo);
    }, CONFIG.simTiqueMs);
  }

  function iniciarEstado(modo) {
    S.viagem = true;
    S.modo = modo;
    S.avisados.clear();
    S.reduzir.clear();
    S.manobrasFaladas.clear();
    S.ultimoFix = null;
    S.velSuave = null;
    S.sRota = null;
    S.foraContador = 0;
    S.seguir = true;
    linhaFeita = null;
    S.carro = null;
    S.anim = null;
    S.zoomNav = null;
    S.proxManobraM = Infinity;
    el.corpo.hidden = true;
    el.alternar.textContent = 'Trajeto ▸';
    document.body.classList.add('navegando');
    map?.removeLayer(marcUsuario);
    dimensionarMapa();
    mudarBotoes();
  }

  function pararViagem() {
    if (S.watch !== null) navigator.geolocation.clearWatch(S.watch);
    S.watch = null;
    if (S.simTimer) clearInterval(S.simTimer);
    S.simTimer = null;
    S.wake?.release?.();
    S.wake = null;
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    S.viagem = false;
    S.modo = null;
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = null;
    S.anim = null;
    if (map && marcCarro) map.removeLayer(marcCarro);
    document.body.classList.remove('navegando');
    el.instrucao.textContent = '';
    dimensionarMapa();
    if (rotaAtiva()) desenharTrajeto();
    el.alerta.classList.remove('visivel');
    el.vel.textContent = '--';
    el.prox.textContent = '--';
    el.faltam.textContent = '';
    el.caixaVel.className = 'neutra';
    el.limite.textContent = 'limite ? · toque';
    setStatus('Viagem parada.');
    mudarBotoes();
  }

  function mostrarRede() {
    if (!el.rede) return;
    el.rede.hidden = navigator.onLine;
  }

  // ---------- inicialização ----------
  document.addEventListener('DOMContentLoaded', async () => {
    iniciarMapa();
    const lim = lerLocal(CONFIG.chaveLimite);
    S.limitePadrao = CONFIG.opcoesLimite.includes(lim) ? lim : null;

    ligarAutocomplete(el.origem, $('sugOrigem'), 'origem');
    ligarAutocomplete(el.destino, $('sugDestino'), 'destino');
    el.tracar.addEventListener('click', tracar);
    $('minhaPos')?.addEventListener('click', usarMinhaPosicao);
    el.origem.addEventListener('keydown', e => { if (e.key === 'Enter') el.destino.focus(); });
    el.destino.addEventListener('keydown', e => { if (e.key === 'Enter') tracar(); });
    el.alternar.addEventListener('click', () => {
      el.corpo.hidden = !el.corpo.hidden;
      el.alternar.textContent = el.corpo.hidden ? 'Trajeto ▸' : 'Trajeto ▾';
    });
    el.caixaVel.addEventListener('click', trocarLimitePadrao);
    $('centralizar')?.addEventListener('click', () => { S.seguir = true; S.zoomNav = null; });
    const v3 = lerLocal(CONFIG.chave3d);
    S.vista3d = v3 == null ? true : !!v3;
    if ($('vista')) $('vista').textContent = S.vista3d ? '2D' : '3D';
    $('vista')?.addEventListener('click', alternarVista);
    window.addEventListener('resize', dimensionarMapa);
    el.iniciar.addEventListener('click', () => {
      if (S.viagem && S.modo === 'gps') pararViagem();
      else if (!S.viagem) iniciarGPS();
    });
    el.simular.addEventListener('click', () => {
      if (S.viagem && S.modo === 'sim') pararViagem();
      else if (!S.viagem) iniciarSimulacao();
    });
    window.addEventListener('online', mostrarRede);
    window.addEventListener('offline', mostrarRede);
    mostrarRede();
    mudarBotoes();
    atualizarVelocidade(null, S.limitePadrao ? { valor: S.limitePadrao, fonte: 'você' } : null);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && S.viagem && S.modo === 'gps' && !S.wake) manterTelaAcesa();
    });

    await carregarBaseLocal();
    restaurarTrajeto();
  });

  // Acesso para testes automatizados (não usado pelo app)
  window.__radares = { S, CONFIG, processar, montarRota, radaresNaRota, encontrarNaRota };
})();
