#!/usr/bin/env python3
"""
Gera data/radares-br.json com os radares fixos do Brasil, a partir do OpenStreetMap (Overpass API).

Uso:  python3 scripts/gerar_radares.py
Usa só a biblioteca padrão do Python (não precisa de pip).

Dados © contribuidores do OpenStreetMap, licença ODbL: https://www.openstreetmap.org/copyright
"""
import datetime
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]

CONSULTA = """[out:json][timeout:300];
area["ISO3166-1"="BR"][admin_level=2]->.br;
(
  node["highway"="speed_camera"](area.br);
  node["enforcement"="maxspeed"](area.br);
);
out body;"""

MINIMO_RADARES = 50  # abaixo disso, não sobrescreve o arquivo: provavelmente a consulta falhou
SAIDA = pathlib.Path(__file__).resolve().parent.parent / "data" / "radares-br.json"
USER_AGENT = "alerta-radares-br/1.0 (github.com/santosjp10/estrada)"


def consultar():
    corpo = urllib.parse.urlencode({"data": CONSULTA}).encode()
    ultimo_erro = None
    for url in ENDPOINTS:
        for tentativa in range(3):
            try:
                req = urllib.request.Request(url, data=corpo, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=330) as resp:
                    return json.load(resp)
            except Exception as erro:  # rede, 5xx, JSON inválido
                ultimo_erro = erro
                print(f"  {url} tentativa {tentativa + 1}: {erro}", file=sys.stderr)
                time.sleep(15 * (tentativa + 1))
    sys.exit(f"Falha em todos os servidores Overpass: {ultimo_erro}")


def numero_limite(valor):
    texto = str(valor or "").strip()
    return int(texto) if texto.isdigit() else None


def numero_sentido(valor):
    try:
        return float(valor)
    except (TypeError, ValueError):
        return None


def main():
    print("Consultando o Overpass (Brasil)…")
    dados = consultar()

    radares = {}
    for el in dados.get("elements", []):
        if el.get("type") != "node":
            continue
        tags = el.get("tags", {})
        radares[el["id"]] = {
            "id": el["id"],
            "lat": round(el["lat"], 6),
            "lon": round(el["lon"], 6),
            "limite": numero_limite(tags.get("maxspeed")),
            "sentido": numero_sentido(tags.get("direction")),
        }

    lista = sorted(radares.values(), key=lambda r: r["id"])
    if len(lista) < MINIMO_RADARES:
        sys.exit(f"Só {len(lista)} radares recebidos (mínimo {MINIMO_RADARES}). Arquivo não foi alterado.")

    SAIDA.parent.mkdir(parents=True, exist_ok=True)
    agora = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    saida = {
        "gerado_em": agora,
        "fonte": "OpenStreetMap (© colaboradores do OSM, ODbL)",
        "total": len(lista),
        "radares": lista,
    }
    with open(SAIDA, "w", encoding="utf-8") as f:
        json.dump(saida, f, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(lista)} radares gravados em {SAIDA}")


if __name__ == "__main__":
    main()
