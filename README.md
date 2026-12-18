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
   do trajeto. Quando faltam 500 m, o app fala e vibra, uma vez por radar.
5. **Velocidade:** o número é grande e muda de cor conforme o limite da via:
   - verde: até o limite;
   - amarelo: acima de 90% do limite, até o limite;
   - vermelho: acima do limite.

   O limite vem do radar: perto de um radar com `maxspeed` no OSM (1 km antes até 300 m depois),
   usa-se o valor dele. Fora dessas áreas, vale o limite padrão de 110 km/h (`CONFIG.limitePadraoKmh`),
   e a tela indica a fonte ("radar" ou "padrão").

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
- **Limite padrão:** 110 km/h fora das áreas de radar não vale para trechos urbanos nem para
  muitas rodovias com limite menor. Quando o trecho não for uma rodovia de 110, ajuste
  `CONFIG.limitePadraoKmh` ou confira a placa. Os limites dos radares vêm do OSM, então podem estar
  ausentes ou desatualizados.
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
