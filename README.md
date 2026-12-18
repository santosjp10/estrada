# Alerta de Radares (PWA)

Aplicativo web instalável no celular que traça o trajeto entre origem e destino, mostra os radares
ao longo da rota e avisa, por voz e vibração, 500 m antes de cada radar. A velocidade aparece em
destaque e muda de cor conforme o limite da via.

## Como funciona

1. **Trajeto:** os endereços são convertidos em coordenadas pelo Nominatim (OpenStreetMap). O OSRM
   calcula as rotas alternativas, com distância e tempo.
2. **Radares:** o app usa a base `data/radares-br.json`, com os radares do Brasil extraídos do OSM.
   Se o arquivo não existir, ele consulta a Overpass API para a caixa do trajeto.
3. **Escolha:** as alternativas são ordenadas por tempo estimado, com +30 s por radar no trajeto.
   A recomendada aparece com ★. A penalidade é um critério simples e pode ser ajustada em `CONFIG`.
4. **Aviso:** a posição é projetada sobre a rota, o que dá a distância até o próximo radar ao longo
   do trajeto. O aviso por voz e vibração vem a 500 m ou com 25 s de antecedência, o que for maior
   (a 110 km/h, cerca de 760 m). Se, a menos de 300 m do radar, a velocidade estiver acima do limite,
   o app pede para reduzir. Radares em par (um por sentido, a poucos metros) geram um aviso só.
5. **Velocidade:** em km/h (o GPS entrega m/s; o app converte). O número muda de cor conforme o limite:
   verde até 90% do limite, amarelo entre 90% e o limite, vermelho acima.

   Perto de um radar com `maxspeed` no OSM (1 km antes até 300 m depois), vale o limite dele.
   Fora dessas áreas o app não inventa limite: toque na caixa de velocidade para escolher o limite
   da via (40, 60, 80, 100, 110 ou desconhecido). A escolha fica salva no aparelho.
6. **Navegação:** instruções de manobra na tela e por voz (um aviso antes, outro na hora), hora de
   chegada estimada e recálculo automático ao sair da rota (com internet). Fora da rota, os avisos de
   radar continuam pelo entorno. O botão ⌖ usa a posição atual como origem; ◎ volta a seguir o carro
   depois de arrastar o mapa.

   Ao iniciar a viagem, o mapa vira uma câmera de navegação: o carro desliza sobre a rota entre as
   leituras do GPS, fica na parte de baixo da tela (para mostrar mais do caminho à frente), o mapa gira
   suavemente no sentido da viagem e o zoom se afasta com a velocidade e se aproxima nas manobras.
   O botão 2D/3D alterna entre a vista inclinada e a vista plana (a escolha fica salva). Os ajustes
   estão em `CONFIG.nav`.
7. **Sem internet:** depois do primeiro acesso, o app abre sem rede. A casca, o Leaflet (em `vendor/`)
   e a base de radares ficam no cache do service worker; o último trajeto fica salvo no aparelho por
   3 dias, e os tiles já vistos ficam guardados (até 1.500). Trace o trajeto antes de sair, com sinal.
   Sem rede não há recálculo nem tiles novos, mas os avisos de radar seguem.

## Base de radares (`data/radares-br.json`)

- **Atualização automática:** o workflow `.github/workflows/atualizar-radares.yml` roda todo dia 1
  do mês e grava o arquivo no repositório. Também pode ser disparado manualmente na aba **Actions**.
- **Atualização local:** `python3 scripts/gerar_radares.py` (só biblioteca padrão do Python).
- O script não sobrescreve o arquivo se receber menos de 50 radares, para evitar uma base vazia por falha.
- Os dados são do OpenStreetMap (© colaboradores do OSM, licença ODbL). O app deve manter essa atribuição.

## Executar

O GPS exige HTTPS ou `localhost`.

```bash
python3 -m http.server 8080      # abra http://localhost:8080 no computador
```

Use o botão **Simular** para testar o trajeto sem sair do lugar: ele anda pela rota a cerca de 79 km/h.

Para usar no celular, publique a pasta em hospedagem estática com HTTPS (GitHub Pages, Netlify,
Cloudflare Pages) e escolha "Adicionar à tela inicial".

## Pontos de atenção

- **Cobertura:** a qualidade depende do OSM na sua região. Radares móveis e recém-instalados
  geralmente não estão mapeados. Lombadas eletrônicas costumam estar sob outras tags.
- **Limite fora dos radares:** é o que o motorista escolhe; o app não lê o limite da via. Os limites
  dos radares vêm do OSM, então podem estar ausentes ou desatualizados. Confira a placa.
- **Tela ligada:** um PWA não avisa com a tela bloqueada nem em segundo plano (sobretudo no iPhone).
  O app pede para manter a tela acesa; deixe-o aberto e o celular no carregador.
- **Convenção de `direction`:** o filtro de sentido assume que o radar aponta para o tráfego que se
  aproxima. Valide com radares conhecidos (`filtrarSentido: false` desliga o filtro).
- **Uso de serviços públicos:** Nominatim, OSRM e Overpass são serviços compartilhados, com limites
  de uso. Para uso intenso, hospede instâncias próprias e ajuste as URLs em `CONFIG`.
- **Uso:** o aviso é por voz para reduzir a necessidade de olhar a tela. Não substitui atenção ao trânsito.
- **Legalidade:** verifique a legislação sobre alertas de radar no Brasil antes de uso ou distribuição pública.

## Próximos passos sugeridos

- Exportar os radares e as vias do trajeto em GeoJSON para análise no QGIS.
- Importar a base oficial de equipamentos de fiscalização, quando disponível em dados abertos.
- Empacotar como app Android com Capacitor, se precisar de aviso com a tela bloqueada.
