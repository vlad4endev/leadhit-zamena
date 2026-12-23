#!/usr/bin/env bash
# Вернуть порт 8080 соседнему проекту на общем хосте и оставить GrosterHit работать.
#
# Старый compose слушал mailer на 0.0.0.0:8080 и предлагал
# `iptables -I INPUT -i eth0 -p tcp --dport 8080 -j DROP`. На сервере с NPM,
# n8n, Portainer и остальными проектами этот порт уже занят — DROP и bind
# глушат соседа. GrosterHit после скрипта слушает только IP моста :18080.
#
# Запуск на сервере из любой директории, после git pull этой ветки:
#   sudo bash deploy/restore-neighbor.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Нужен root (iptables и docker): sudo bash deploy/restore-neighbor.sh" >&2
  exit 1
fi

echo "=== GrosterHit: отдаём 8080 соседу ==="
echo "cwd=$ROOT"
echo "=== слушатели до правок ==="
ss -tlnp | grep -E ':8080|:8000|:8001|:18080' || true

removed=0
# Только DROP на dport 8080 (из старого DOCKER.md). ACCEPT/другие порты не трогаем.
mapfile -t drop_rules < <(iptables -S | grep -F -- '--dport 8080' | grep -F -- '-j DROP' || true)
for rule in "${drop_rules[@]}"; do
  [[ -z "$rule" ]] && continue
  # -A INPUT … → -D INPUT …
  # shellcheck disable=SC2086
  iptables ${rule/#-A /-D }
  removed=$((removed + 1))
  echo "снято: $rule"
done
echo "снято DROP-правил на 8080: $removed"

if [[ ! -f .env ]]; then
  echo "FAIL: нет .env в $ROOT" >&2
  exit 1
fi

port=$(grep '^MAILER_HOST_PORT=' .env | tail -1 | cut -d= -f2- || true)
port=${port:-}
if [[ -z "$port" || "$port" == "8080" ]]; then
  if grep -q '^MAILER_HOST_PORT=' .env; then
    sed -i 's/^MAILER_HOST_PORT=.*/MAILER_HOST_PORT=18080/' .env
  else
    printf '\nMAILER_HOST_PORT=18080\n' >> .env
  fi
  echo "MAILER_HOST_PORT=18080 записан в .env"
else
  echo "MAILER_HOST_PORT=$port (оставляем)"
fi

api_port=$(grep '^API_HOST_PORT=' .env | tail -1 | cut -d= -f2- || true)
api_port=${api_port:-8000}
if [[ "$api_port" == "8000" ]]; then
  echo "WARN: API_HOST_PORT=8000. На общем сервере 8000 обычно у соседа — в проде GrosterHit это 8001."
else
  echo "API_HOST_PORT=$api_port"
fi

echo "=== пересоздаём api, workers, mailer, затем edge ==="
docker compose up -d --force-recreate api workers mailer
if [[ -f docker-compose.edge.yml ]]; then
  # Тот же проект: без --remove-orphans, иначе compose снесёт api/db.
  docker compose -f docker-compose.edge.yml up -d --force-recreate edge || \
    echo "WARN: edge не пересоздан (сети grosterhit_edge нет — это нормально без NPM)"
fi

echo
echo "=== кто слушает 8080 и порт mailer ==="
mail_port=$(grep '^MAILER_HOST_PORT=' .env | tail -1 | cut -d= -f2-)
ss -tlnp | grep -E ":8080|:${mail_port}" || true
echo
echo "8080 должен принадлежать соседнему процессу, не grosterhit-mailer."
echo "Дальше: bash deploy/check-mail.sh"
