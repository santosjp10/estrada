/*
 * Alerta de Radares: PWA de apoio à direção.
 * Dados: OpenStreetMap (Nominatim para endereços, OSRM para rotas, Overpass para radares e limites de via).
 *
 * Fluxo: informar origem e destino -> traçar alternativas -> escolher trajeto -> iniciar viagem.
 * Durante a viagem: velocidade colorida conforme o limite da via; aviso sonoro 500 m antes de cada radar do trajeto.
 * Sem trajeto escolhido, o app avisa radares próximos (modo livre).
 */
(() => {
  'use strict';

  const CONFIG = {
    nominatim: 'https://nominatim.openstreetmap.org/search',
    autocomplete: { url: 'https://photon.komoot.io/api/', minChars: 3, limite: 6, atrasoMs: 350 },
    osrm: 'https://router.project-osrm.org/route/v1/driving',
    baseLocal: 'data/radares-br.json',
    overpassServidores: [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
    ],

    alertaM: 500,                 // aviso sonoro a 500 m do radar
    distRadarRotaM: 60,           // radar a até isso da rota conta como radar do trajeto
    foraRotaM: 120,              // acima disso, o app considera que saiu da rota
    limiteAmareloProp: 0.9,       // amarelo a partir de 90% do limite; vermelho acima do limite
    penalidadeRadarS: 30,         // ordenação das alternativas: +30 s por radar no trajeto
    pedacoRadaresGraus: 4,        // caixas de radares no trajeto (só nós; poucas consultas para rotas longas)
    timeoutOverpassMs: 60000,
    pausaConsultaMs: 600,         // pausa entre consultas à Overpass
    toleranciaSentidoGraus: 60,
    filtrarSentido: true,         // usa a tag direction do OSM, quando existir
    girarMapa: true,              // modo navegação: o mapa gira no sentido do carro (como o Waze)
    limitePadraoKmh: 110,         // limite usado fora das áreas de radar
    janelaRadarAntesM: 1000,      // o limite do radar vale a partir de 1 km antes dele...
    janelaRadarDepoisM: 300,      // ...e até 300 m depois
    simPassoM: 5.5,               // simulação: metros por tique de 250 ms (~79 km/h)
    simTiqueMs: 250
  };

  const $ = id => document.getElementById(id);
  const el = {
    vel: $('vel'), limite: $('limite'), caixaVel: $('caixa-vel'), prox: $('prox'), faltam: $('faltam'),
    alerta: $('alerta'), status: $('status'), origem: $('origem'), destino: $('destino'),
    tracar: $('tracar'), alternativas: $('alternativas'), simular: $('simular'), iniciar: $('iniciar'),
    alternar: $('alternar'), corpo: $('corpo'), mapa: $('mapa'), instrucao: $('instrucao')
  };

  // ---------- estado ----------
  const S = {
    alternativas: [],
    escolhida: -1,
    radares: new Map(),           // id -> radar
    blocos: new Set(),
    baseLocal: false,             // base de radares do Brasil carregada do arquivo local
    baseInfo: null,
    escolhas: { origem: null, destino: null }, // localidade escolhida na lista de sugestões
    blocoLivreFeito: false,
    avisados: new Set(),
    viagem: false,
    modo: null,                   // 'gps' | 'sim'
    watch: null,
    simTimer: null,
    wake: null,
    ultimoFix: null,
    limiteAtual: null,
    seguir: true
  };

  let map, camRotas, camRadares, marcUsuario, camPontos;

  // ---------- utilidades ----------
  const rad = g => g * Math.PI / 180;
  const deg = r => r * 180 / Math.PI;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const pair = p => Array.isArray(p) ? { lat: p[0], lon: p[1] } : p;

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

  // Projeta p sobre o segmento a-b (arrays [lat, lon]); devolve distância em m e fração t ao longo do segmento
  function projetar(p, a, b) {
    const k = Math.cos(rad(p.lat));
    const ax = (a[1] - p.lon) * k, ay = a[0] - p.lat;
    const bx = (b[1] - p.lon) * k, by = b[0] - p.lat;
    const dx = bx - ax, dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let t = L2 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx, py = ay + t * dy;
    return {
      t,
      dist: Math.hypot(px, py) * 111320,
      lat: a[0] + t * (b[0] - a[0]),
      lon: a[1] + t * (b[1] - a[1])
    };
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

  function setStatus(t) { el.status.textContent = t; }

  // Convenção: direction do radar é para onde a câmera aponta; quem vem de frente viaja em direction + 180.
  // Confirme com radares conhecidos antes de confiar no filtro.
  function vindoDeFrente(rumo, r) {
    if (!CONFIG.filtrarSentido || rumo == null || r.sentido == null) return true;
    return difAngulo(rumo, (r.sentido + 180) % 360) <= CONFIG.toleranciaSentidoGraus;
  }

  // ---------- mapa ----------
  function iniciarMapa() {
    map = L.map('mapa', { zoomControl: false, attributionControl: false }).setView([-15.79, -47.88], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap'
    }).addTo(map);
    camRotas = L.layerGroup().addTo(map);
    camRadares = L.layerGroup().addTo(map);
    camPontos = L.layerGroup().addTo(map);
    marcUsuario = L.circleMarker([0, 0], { radius: 8, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 });
  }

  // ---------- endereços e rotas ----------
  async function geocodificar(texto) {
    const url = `${CONFIG.nominatim}?format=json&limit=1&countrycodes=br&q=${encodeURIComponent(texto)}`;
    const r = await fetch(url, { headers: { 'Accept-Language': 'pt-BR' } });
    if (!r.ok) throw new Error('Geocodificação HTTP ' + r.status);
    const j = await r.json();
    if (!j.length) throw new Error(`Endereço não encontrado: "${texto}"`);
    return { lat: +j[0].lat, lon: +j[0].lon, nome: j[0].display_name };
  }

  async function buscarRotas(o, d) {
    const url = `${CONFIG.osrm}/${o.lon},${o.lat};${d.lon},${d.lat}?overview=full&geometries=geojson&alternatives=true&steps=true`;
    const r = await fetch(url);
    if (!r.ok) throw new Error('Roteamento HTTP ' + r.status);
    const j = await r.json();
    if (j.code !== 'Ok' || !j.routes?.length) throw new Error('Nenhuma rota encontrada entre os pontos.');
    return j.routes.map(rt => ({
      coords: rt.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
      distanciaM: rt.distance,
      duracaoS: rt.duration,
      passos: (rt.legs?.[0]?.steps ?? []).map(st => ({
        tipo: st.maneuver.type,
        mod: st.maneuver.modifier,
        nome: st.name,
        loc: [st.maneuver.location[1], st.maneuver.location[0]]
      }))
    }));
  }

  // Texto de uma manobra do OSRM em português
  function textoManobra(ps) {
    const lados = {
      left: 'à esquerda', right: 'à direita', 'slight left': 'levemente à esquerda',
      'slight right': 'levemente à direita', 'sharp left': 'bem à esquerda', 'sharp right': 'bem à direita',
      straight: 'em frente', uturn: 'faça o retorno'
    };
    const via = ps.nome ? ` na ${ps.nome}` : '';
    switch (ps.tipo) {
      case 'depart': return `Siga${via}`;
      case 'arrive': return 'Você chegou ao destino';
      case 'roundabout':
      case 'rotary': return `Entre na rotatória${via}`;
      case 'fork': return `Mantenha-se ${lados[ps.mod] ?? ''}${via}`.trim();
      case 'merge': return `Entre${via}`;
      default:
        if (ps.mod === 'straight' || ps.tipo === 'continue' || ps.tipo === 'new name') return `Siga em frente${via}`;
        return `Vire ${lados[ps.mod] ?? ''}${via}`.trim();
    }
  }

  function montarRota(alt) {
    const c = alt.coords, cum = [0];
    const bb = { s: Infinity, n: -Infinity, w: Infinity, e: -Infinity };
    for (let i = 0; i < c.length; i++) {
      if (i > 0) cum.push(cum[i - 1] + distanciaM(c[i - 1], c[i]));
      bb.s = Math.min(bb.s, c[i][0]); bb.n = Math.max(bb.n, c[i][0]);
      bb.w = Math.min(bb.w, c[i][1]); bb.e = Math.max(bb.e, c[i][1]);
    }
    const r = { coords: c, cum, distanciaM: alt.distanciaM, duracaoS: alt.duracaoS, bb, radares: [], custo: 0, recomendada: false, passos: [] };
    r.passos = (alt.passos || [])
      .map(ps => ({ texto: textoManobra(ps), s: encontrarNaRota(r, { lat: ps.loc[0], lon: ps.loc[1] }).s }))
      .sort((a, b) => a.s - b.s);
    return r;
  }

  // Projeta p na rota: distância até ela, posição ao longo (s, em m), rumo do trecho
  function encontrarNaRota(rota, p) {
    let melhor = { dist: Infinity, s: 0, rumo: 0, idx: 0 };
    const c = rota.coords;
    for (let i = 0; i < c.length - 1; i++) {
      const pr = projetar(p, c[i], c[i + 1]);
      if (pr.dist < melhor.dist) {
        melhor = {
          dist: pr.dist,
          s: rota.cum[i] + pr.t * (rota.cum[i + 1] - rota.cum[i]),
          rumo: rumoEntre(c[i], c[i + 1]),
          idx: i
        };
      }
    }
    return melhor;
  }

  // Ponto e rumo a s metros do início da rota (busca binária no acumulado)
  function pontoEm(rota, s) {
    const cum = rota.cum;
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid; else hi = mid;
    }
    const seg = cum[hi] - cum[lo] || 1;
    const t = Math.max(0, Math.min(1, (s - cum[lo]) / seg));
    const a = rota.coords[lo], b = rota.coords[hi];
    return { lat: a[0] + t * (b[0] - a[0]), lon: a[1] + t * (b[1] - a[1]), rumo: rumoEntre(a, b) };
  }

  function radaresNaRota(rota) {
    const out = [];
    const b = rota.bb;
    for (const rd of S.radares.values()) {
      if (rd.lat < b.s || rd.lat > b.n || rd.lon < b.w || rd.lon > b.e) continue;
      const f = encontrarNaRota(rota, rd);
      if (f.dist > CONFIG.distRadarRotaM) continue;
      if (!vindoDeFrente(f.rumo, rd)) continue;
      out.push({ ...rd, s: f.s });
    }
    return out.sort((x, y) => x.s - y.s);
  }

  // ---------- dados: Overpass ----------
  function blocosDe(coords, maxGraus) {
    const blocos = [];
    let b = null;
    for (const [lat, lon] of coords) {
      if (!b) { b = { s: lat, n: lat, w: lon, e: lon }; blocos.push(b); continue; }
      const s = Math.min(b.s, lat), n = Math.max(b.n, lat), w = Math.min(b.w, lon), e = Math.max(b.e, lon);
      if (n - s > maxGraus || e - w > maxGraus) {
        b = { s: lat, n: lat, w: lon, e: lon };
        blocos.push(b);
      } else {
        Object.assign(b, { s, n, w, e });
      }
    }
    return blocos.map(x => ({ s: x.s - 0.003, w: x.w - 0.003, n: x.n + 0.003, e: x.e + 0.003 }));
  }

  // Caixa envolvente de todas as rotas, dividida em caixas de no máximo `max` graus por lado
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
          s: s + (n - s) * i / nLat - 0.01,
          n: s + (n - s) * (i + 1) / nLat + 0.01,
          w: w + (e - w) * j / nLon - 0.01,
          e: w + (e - w) * (j + 1) / nLon + 0.01
        });
      }
    }
    return caixas;
  }

  function blocoAoRedor(p, g = 0.07) {
    return { s: p.lat - g, n: p.lat + g, w: p.lon - g, e: p.lon + g };
  }

  // Consulta só os radares (nós) da área. Os limites vêm dos próprios radares.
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

  // Tenta cada servidor Overpass uma vez, com limite de tempo por tentativa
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

  // Consulta os blocos da região. Um bloco que falha não bloqueia os demais nem o traçado da rota.
  async function carregarBlocos(blocos) {
    let feitos = 0, falhas = 0;
    for (const b of blocos) {
      const chave = [b.s, b.w, b.n, b.e].map(v => v.toFixed(3)).join('|');
      if (S.blocos.has(chave)) continue;
      feitos++;
      setStatus(`Consultando radares da região (${feitos}/${blocos.length})…`);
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

  // Limite de velocidade da posição: o do radar mais próximo na janela dele (se tiver maxspeed);
  // fora dessa janela, o limite padrão.
  function limiteParaPosicao(p) {
    const padrao = { valor: CONFIG.limitePadraoKmh, fonte: 'padrão' };
    const r = rotaAtiva();
    if (r) {
      const f = encontrarNaRota(r, p);
      if (f.dist > CONFIG.foraRotaM) return padrao;
      let melhor = null;
      for (const rd of r.radares) {
        if (rd.limite == null) continue;
        const d = rd.s - f.s; // > 0: radar à frente
        if (d < -CONFIG.janelaRadarDepoisM || d > CONFIG.janelaRadarAntesM) continue;
        if (!melhor || Math.abs(d) < Math.abs(melhor.d)) melhor = { rd, d };
      }
      return melhor ? { valor: melhor.rd.limite, fonte: 'radar' } : padrao;
    }
    let melhor = null;
    for (const rd of S.radares.values()) {
      if (rd.limite == null) continue;
      const d = distanciaM(p, rd);
      if (d > CONFIG.janelaRadarAntesM) continue;
      if (!melhor || d < melhor.d) melhor = { rd, d };
    }
    return melhor ? { valor: melhor.rd.limite, fonte: 'radar' } : padrao;
  }

  // Base de radares do Brasil, gerada por scripts/gerar_radares.py e publicada junto com o app.
  // Se o arquivo existir, o Overpass não é consultado durante o traçado.
  async function carregarBaseLocal() {
    try {
      const r = await fetch(CONFIG.baseLocal, { cache: 'no-cache' });
      if (!r.ok) return false;
      const j = await r.json();
      for (const rd of j.radares) S.radares.set(rd.id, rd);
      S.baseLocal = true;
      S.baseInfo = { total: j.total ?? j.radares.length, gerado: j.gerado_em };
      setStatus(`Base de radares carregada: ${S.baseInfo.total} radares.`);
      return true;
    } catch {
      return false;
    }
  }

  // ---------- autocompletar de localidades (Photon, dados do OSM) ----------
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

    function esconder() {
      lista.hidden = true;
      lista.innerHTML = '';
      itens = [];
      ativo = -1;
    }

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
      try {
        itens = await buscarLocais(texto);
      } catch {
        itens = [];
      }
      if (campo.value.trim() !== texto) return; // o usuário digitou mais enquanto a busca rodava
      lista.innerHTML = '';
      itens.forEach(it => {
        const li = document.createElement('li');
        li.textContent = it.texto;
        // mousedown (e não click) para o campo não perder o foco antes da escolha
        li.addEventListener('mousedown', ev => { ev.preventDefault(); escolher(it); });
        lista.appendChild(li);
      });
      lista.hidden = itens.length === 0;
      ativo = -1;
    }

    campo.addEventListener('input', () => {
      S.escolhas[chave] = null; // texto mudou: a escolha anterior deixa de valer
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

  // ---------- traçar e escolher trajeto ----------
  async function tracar() {
    const oTxt = el.origem.value.trim(), dTxt = el.destino.value.trim();
    if (!oTxt || !dTxt) { setStatus('Informe origem e destino.'); return; }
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

      // 1) Mostra as rotas já: não depende do Overpass
      S.alternativas = alts.map(a => montarRota(a));
      S.escolhida = 0;
      renderAlternativas();
      desenharTrajeto();
      mudarBotoes();

      // 2) Radares e limites da região (pode falhar sem derrubar o trajeto)
      const falhas = S.baseLocal
        ? 0
        : await carregarBlocos(caixasDe(alts.flatMap(a => a.coords), CONFIG.pedacoRadaresGraus));

      // 3) Calcula radares por rota, ordena e atualiza a tela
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

      const resumo = `Recomendada: ${fmtDist(rotas[0].distanciaM)}, ${fmtTempo(rotas[0].duracaoS)}, ${rotas[0].radares.length} radar(es).`;
      setStatus(falhas
        ? `${resumo} Atenção: ${falhas} bloco(s) de radares não carregaram; toque em Traçar de novo.`
        : `${rotas.length} alternativa(s). ${resumo}`);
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
  }

  function rotaAtiva() { return S.alternativas[S.escolhida] || null; }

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
    camRotas.clearLayers();
    camRadares.clearLayers();
    camPontos.clearLayers();

    S.alternativas.forEach((r, i) => {
      const ativa = i === S.escolhida;
      L.polyline(r.coords, {
        color: ativa ? '#2563eb' : '#94a3b8', weight: ativa ? 6 : 4, opacity: .85
      }).on('click', () => escolher(i)).addTo(camRotas);
    });

    const r = rotaAtiva();
    if (!r) return;
    const inicio = r.coords[0], fim = r.coords[r.coords.length - 1];
    L.circleMarker(inicio, { radius: 9, color: '#fff', weight: 2, fillColor: '#16a34a', fillOpacity: 1 }).bindPopup('Início').addTo(camPontos);
    L.circleMarker(fim, { radius: 9, color: '#fff', weight: 2, fillColor: '#dc2626', fillOpacity: 1 }).bindPopup('Destino').addTo(camPontos);

    for (const rd of r.radares) {
      L.circleMarker([rd.lat, rd.lon], {
        radius: 7, color: '#7c2d12', weight: 2, fillColor: '#fb923c', fillOpacity: .95
      }).bindPopup(`Radar${rd.limite ? ' · limite ' + rd.limite + ' km/h' : ''}`).addTo(camRadares);
    }
    map.fitBounds(L.latLngBounds(r.coords), { padding: [40, 40] });
  }

  // ---------- cor da velocidade ----------
  function corPara(vel, limite) {
    if (vel == null || !limite) return 'neutra';
    if (vel > limite.valor) return 'vermelho';
    if (vel > limite.valor * CONFIG.limiteAmareloProp) return 'amarelo';
    return 'verde';
  }

  function atualizarVelocidade(vel, limite) {
    el.vel.textContent = vel == null ? '--' : Math.round(vel);
    el.caixaVel.className = corPara(vel, limite);
    el.limite.textContent = limite ? `limite ${limite.valor} km/h · ${limite.fonte}` : 'limite: desconhecido';
  }

  // ---------- avisos ----------
  function falar(texto) {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(texto);
    u.lang = 'pt-BR';
    u.rate = 1;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  function alertarRadar(rd, d) {
    const limite = rd.limite ?? S.limiteAtual?.valor ?? null;
    const textoVisual = `Radar em ${Math.round(Math.max(d, 0))} m` + (limite ? ` · limite ${limite} km/h` : '');
    el.alerta.textContent = textoVisual;
    el.alerta.classList.remove('visivel');
    void el.alerta.offsetWidth;
    el.alerta.classList.add('visivel');
    if (navigator.vibrate) navigator.vibrate([250, 120, 250]);
    falar('Atenção, radar em quinhentos metros.' +
      (limite ? ` Limite de ${limite} quilômetros por hora.` : ''));
  }

  // Trecho já percorrido em cinza e trecho restante em azul, a partir da posição atual
  function desenharPercurso(r, p, idx) {
    camRotas.clearLayers();
    const feito = [...r.coords.slice(0, idx + 1), [p.lat, p.lon]];
    const restante = [[p.lat, p.lon], ...r.coords.slice(idx + 1)];
    L.polyline(feito, { color: '#94a3b8', weight: 6, opacity: .8 }).addTo(camRotas);
    L.polyline(restante, { color: '#2563eb', weight: 7, opacity: .95 }).addTo(camRotas);
  }

  function girarMapa(rumo) {
    if (CONFIG.girarMapa) el.mapa.style.transform = `rotate(${-rumo}deg)`;
  }

  function atualizarRota(p) {
    const r = rotaAtiva();
    const f = encontrarNaRota(r, p);
    if (f.dist > CONFIG.foraRotaM) {
      setStatus('Você saiu da rota. Recalcule o trajeto.');
      el.prox.textContent = '--';
      el.faltam.textContent = '';
      return;
    }
    const s = f.s;
    el.faltam.textContent = `faltam ${fmtDist(r.distanciaM - s)}`;
    desenharPercurso(r, p, f.idx);
    const passo = r.passos.find(ps => ps.s >= s - 15);
    el.instrucao.textContent = r.distanciaM - s < 30 ? 'Você chegou ao destino'
      : passo ? `Em ${fmtDist(Math.max(0, passo.s - s))}: ${passo.texto}` : 'Siga pela rota';

    const prox = r.radares.find(rd => rd.s >= s - 50);
    el.prox.textContent = prox ? fmtDist(Math.max(0, prox.s - s)) : '--';

    for (const rd of r.radares) {
      const d = rd.s - s;
      if (d < -50 || d > CONFIG.alertaM || S.avisados.has(rd.id)) continue;
      S.avisados.add(rd.id);
      alertarRadar(rd, d);
    }
  }

  // Modo livre: sem trajeto, avisa radares em linha reta dentro de 500 m
  function atualizarLivre(p, rumo) {
    if (!S.blocoLivreFeito) {
      S.blocoLivreFeito = true;
      carregarBlocos([blocoAoRedor(p)]).catch(() => { S.blocoLivreFeito = false; });
    }
    for (const rd of S.radares.values()) {
      const d = distanciaM(p, rd);
      if (d > CONFIG.alertaM) { S.avisados.delete(rd.id); continue; }
      if (S.avisados.has(rd.id) || !vindoDeFrente(rumo, rd)) continue;
      S.avisados.add(rd.id);
      alertarRadar(rd, d);
    }
  }

  // ---------- processamento de cada posição (GPS ou simulação) ----------
  function processar(p, vel, rumo) {
    const limite = limiteParaPosicao(p);
    S.limiteAtual = limite;
    marcUsuario.setLatLng([p.lat, p.lon]).addTo(map);
    atualizarVelocidade(vel, limite);

    if (!S.viagem) return;
    if (rotaAtiva()) atualizarRota(p);
    else atualizarLivre(p, rumo);

    if (S.seguir) {
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), 17), { animate: true, duration: 0.5 });
      if (rumo != null && (vel == null || vel > 1)) girarMapa(rumo);
    }
  }

  // Velocidade e rumo a partir do fix anterior (usados quando o GPS não informa)
  function estimarMovimento(p, t) {
    const ant = S.ultimoFix;
    S.ultimoFix = { p, t };
    if (!ant || t <= ant.t) return { vel: null, rumo: null };
    const dist = distanciaM(ant.p, p);
    return {
      vel: dist / ((t - ant.t) / 1000),
      rumo: dist > 5 ? rumoEntre(ant.p, p) : null
    };
  }

  function aoPosicaoGPS(pos) {
    const { latitude: lat, longitude: lon, speed, heading } = pos.coords;
    const p = { lat, lon };
    const est = estimarMovimento(p, Date.now());
    const vel = speed != null && speed >= 0 ? speed : est.vel;
    const rumo = Number.isFinite(heading) ? heading : est.rumo;
    processar(p, vel, rumo);
  }

  function aoErroGPS(err) { setStatus('Erro de GPS: ' + err.message); }

  async function manterTelaAcesa() {
    try { S.wake = await navigator.wakeLock?.request('screen'); } catch { /* opcional */ }
  }

  function mudarBotoes() {
    const ativo = S.viagem;
    el.iniciar.textContent = ativo && S.modo === 'gps' ? 'Parar viagem' : 'Iniciar viagem';
    el.iniciar.classList.toggle('parar', ativo && S.modo === 'gps');
    el.simular.textContent = ativo && S.modo === 'sim' ? 'Parar simulação' : 'Simular';
    el.simular.classList.toggle('parar', ativo && S.modo === 'sim');
    el.simular.disabled = !rotaAtiva() || (ativo && S.modo !== 'sim');
    el.iniciar.disabled = ativo && S.modo === 'sim';
  }

  function iniciarGPS() {
    if (!navigator.geolocation) { setStatus('Este navegador não oferece geolocalização.'); return; }
    iniciarEstado('gps');
    falar('Monitoramento de radares iniciado');
    S.watch = navigator.geolocation.watchPosition(aoPosicaoGPS, aoErroGPS, {
      enableHighAccuracy: true, maximumAge: 2000, timeout: 15000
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
      if (s >= r.distanciaM) { pararViagem(); setStatus('Simulação concluída.'); return; }
      const pt = pontoEm(r, s);
      processar({ lat: pt.lat, lon: pt.lon }, CONFIG.simPassoM / (CONFIG.simTiqueMs / 1000), pt.rumo);
    }, CONFIG.simTiqueMs);
  }

  function iniciarEstado(modo) {
    S.viagem = true;
    S.modo = modo;
    S.avisados.clear();
    S.ultimoFix = null;
    S.seguir = true;
    el.corpo.hidden = true;
    el.alternar.textContent = 'Trajeto ▸';
    document.body.classList.add('navegando');
    map.invalidateSize();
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
    document.body.classList.remove('navegando');
    el.mapa.style.transform = '';
    el.instrucao.textContent = '';
    map.invalidateSize();
    if (rotaAtiva()) desenharTrajeto();
    el.alerta.classList.remove('visivel');
    el.vel.textContent = '--';
    el.prox.textContent = '--';
    el.faltam.textContent = '';
    el.caixaVel.className = 'neutra';
    el.limite.textContent = 'limite: --';
    setStatus('Viagem parada.');
    mudarBotoes();
  }

  // ---------- inicialização ----------
  document.addEventListener('DOMContentLoaded', () => {
    iniciarMapa();
    carregarBaseLocal();
    ligarAutocomplete(document.getElementById('origem'), document.getElementById('sugOrigem'), 'origem');
    ligarAutocomplete(document.getElementById('destino'), document.getElementById('sugDestino'), 'destino');
    el.tracar.addEventListener('click', tracar);
    el.origem.addEventListener('keydown', e => { if (e.key === 'Enter') el.destino.focus(); });
    el.destino.addEventListener('keydown', e => { if (e.key === 'Enter') tracar(); });
    el.alternar.addEventListener('click', () => {
      el.corpo.hidden = !el.corpo.hidden;
      el.alternar.textContent = el.corpo.hidden ? 'Trajeto ▸' : 'Trajeto ▾';
    });
    el.iniciar.addEventListener('click', () => {
      if (S.viagem && S.modo === 'gps') pararViagem();
      else if (!S.viagem) iniciarGPS();
    });
    el.simular.addEventListener('click', () => {
      if (S.viagem && S.modo === 'sim') pararViagem();
      else if (!S.viagem) iniciarSimulacao();
    });
    mudarBotoes();

    // O navegador solta o bloqueio de tela quando o app vai para segundo plano; pede de novo ao voltar
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && S.viagem && S.modo === 'gps' && !S.wake) {
        manterTelaAcesa();
      }
    });
  });
})();
