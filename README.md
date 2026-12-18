# Alerta de Radares (PWA)

Aplicativo web instalável no celular que avisa, por voz e vibração, a aproximação de radares fixos
mapeados no OpenStreetMap, durante a viagem.

## Como funciona

1. Usa o GPS do aparelho (`navigator.geolocation.watchPosition`).
2. Consulta a Overpass API para baixar os nós `highway=speed_camera` e `enforcement=maxspeed`
   num raio de 10 km; o resultado fica em cache no navegador por 30 dias.
3. Calcula a distância até cada radar (fórmula de Haversine) e anuncia em dois níveis: ~800 m e ~300 m.
4. Quando o rumo do veículo é conhecido, só avisa radares que estão à sua frente (tag `direction`).

## Executar

O GPS exige HTTPS ou `localhost`.

```bash
cd alerta-radares
python3 -m http.server 8080      # abra http://localhost:8080 no computador
```

Para usar no celular, publique a pasta em qualquer hospedagem estática com HTTPS
(GitHub Pages, Netlify, Cloudflare Pages) e, no Chrome/Safari, escolha "Adicionar à tela inicial".

## Pontos de atenção

- **Cobertura:** a qualidade depende do OSM na sua região. Radares móveis e recém-instalados
  geralmente não estão mapeados. Lombadas eletrônicas costumam estar sob outras tags.
- **Convenção de `direction`:** o filtro de sentido assume que o radar aponta para o tráfego que
  se aproxima. Valide com alguns radares conhecidos antes de confiar no filtro
  (`filtrarSentido: false` desliga o filtro).
- **Uso:** o aviso é por voz para reduzir a necessidade de olhar a tela. Não é um sistema de
  navegação completo e não substitui atenção ao trânsito.
- **Legalidade:** a legislação sobre alertas de radar no Brasil deve ser verificada antes de uso
  ou distribuição pública.

## Próximos passos sugeridos

- Exportar os radares da região em GeoJSON para análise no QGIS (útil para a disciplina de SIG).
- Calcular o trajeto com OSRM e avisar apenas radares ao longo da rota, não num raio circular.
- Importar a base oficial de equipamentos de fiscalização, quando disponível em dados abertos.
- Empacotar como app Android com Capacitor, se precisar de aviso em segundo plano.
