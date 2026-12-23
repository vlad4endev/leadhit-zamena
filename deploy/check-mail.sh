#!/usr/bin/env bash
# Проверка почтового контура GrosterHit (host-network mailer).
# Запуск на сервере из корня проекта:  bash deploy/check-mail.sh
# Exit 0 = всё ОК, иначе код >0 и список FAIL.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

fail=0
ok()   { echo "OK   $*"; }
warn() { echo "WARN $*"; }
bad()  { echo "FAIL $*"; fail=$((fail + 1)); }

echo "=== grosterhit mail check ==="
echo "cwd=$ROOT"
echo "git=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?') $(git log -1 --oneline 2>/dev/null || true)"
echo

# 1) compose: mailer на host
if grep -q 'network_mode: host' docker-compose.yml; then
  ok "docker-compose.yml: mailer network_mode: host"
else
  bad "docker-compose.yml без network_mode: host — подтяните ветку sendmail / обновите код"
fi

if grep -q 'host.docker.internal:${MAILER_HOST_PORT:-18080}' docker-compose.yml; then
  ok "compose MAILER_SERVICE_URL → host.docker.internal:\${MAILER_HOST_PORT:-18080}"
else
  bad "compose всё ещё шлёт на фиксированный :8080 или http://mailer:8080"
fi
if grep -n '0.0.0.0' docker-compose.yml | grep -vE '^[0-9]+:[[:space:]]*#' | grep -q .; then
  bad "docker-compose.yml слушает 0.0.0.0 — на общем хосте это забирает порт у соседа"
else
  ok "compose не слушает 0.0.0.0"
fi

# 2) .env: MAILER_HOST_IP
dup=$(grep -c '^MAILER_HOST_IP=' .env 2>/dev/null || true)
dup=${dup:-0}
if [[ "$dup" -gt 1 ]]; then
  warn "MAILER_HOST_IP задан $dup раз — оставляем одну строку"
  # дедуп: последняя строка побеждает
  last=$(grep '^MAILER_HOST_IP=' .env | tail -1)
  grep -v '^MAILER_HOST_IP=' .env > .env.mailcheck.tmp
  echo "$last" >> .env.mailcheck.tmp
  mv .env.mailcheck.tmp .env
  ok "дедуп .env → $last"
fi
host_ip=$(grep '^MAILER_HOST_IP=' .env 2>/dev/null | tail -1 | cut -d= -f2- || true)
br_ip=$(ip -br a 2>/dev/null | awk '/^br-/{print $3}' | head -1 | cut -d/ -f1 || true)
if [[ -z "$host_ip" ]]; then
  bad "MAILER_HOST_IP не задан в .env (нужен IP br-*, обычно 172.18.0.1)"
elif [[ -n "$br_ip" && "$host_ip" != "$br_ip" ]]; then
  warn "MAILER_HOST_IP=$host_ip, а br-* сейчас $br_ip — проверьте extra_hosts"
else
  ok "MAILER_HOST_IP=$host_ip${br_ip:+ (br=$br_ip)}"
fi

api_port=$(grep '^API_HOST_PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2- || true)
api_port=${api_port:-8000}
ok "API_HOST_PORT=$api_port"
if [[ "$api_port" == "8000" ]]; then
  warn "API_HOST_PORT=8000 — на общем сервере этот порт у соседа (GrosterHit там на 8001)"
fi

mail_port=$(grep '^MAILER_HOST_PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2- || true)
mail_port=${mail_port:-18080}
if [[ "$mail_port" == "8080" ]]; then
  bad "MAILER_HOST_PORT=8080 пересекается с соседним проектом. sudo bash deploy/restore-neighbor.sh"
else
  ok "MAILER_HOST_PORT=$mail_port"
fi

# 3) контейнеры
mailer_id=$(docker compose ps -q mailer 2>/dev/null || true)
api_id=$(docker compose ps -q api 2>/dev/null || true)
if [[ -z "$mailer_id" ]]; then
  bad "контейнер mailer не запущен"
else
  net=$(docker inspect "$mailer_id" --format '{{.HostConfig.NetworkMode}}' 2>/dev/null || echo '?')
  if [[ "$net" == "host" ]]; then
    ok "mailer NetworkMode=host"
  else
    bad "mailer NetworkMode=$net (нужен host) — docker compose up -d --force-recreate mailer"
  fi
fi

# 4) env внутри контейнеров
if [[ -n "$api_id" ]]; then
  url=$(docker compose exec -T api sh -c 'echo -n "$MAILER_SERVICE_URL"' 2>/dev/null || true)
  expect_url="http://host.docker.internal:${mail_port}"
  if [[ "$url" == "$expect_url" ]]; then
    ok "api MAILER_SERVICE_URL=$url"
  elif [[ "$url" == *"mailer"* || "$url" == *":8080" ]]; then
    bad "api MAILER_SERVICE_URL=$url — нужен $expect_url (--force-recreate api workers mailer)"
  else
    bad "api MAILER_SERVICE_URL='$url' (ожидали $expect_url)"
  fi
  hdi=$(docker compose exec -T api getent hosts host.docker.internal 2>/dev/null | awk '{print $1}' || true)
  if [[ -n "$hdi" ]]; then
    ok "api host.docker.internal → $hdi"
  else
    bad "api не резолвит host.docker.internal (MAILER_HOST_IP / extra_hosts)"
  fi
else
  bad "контейнер api не запущен"
fi

if [[ -n "$mailer_id" ]]; then
  cb=$(docker compose exec -T mailer sh -c 'echo -n "$CALLBACK_URL"' 2>/dev/null || true)
  expect_cb="http://127.0.0.1:${api_port}/esp/webhook"
  if [[ "$cb" == "$expect_cb" ]]; then
    ok "mailer CALLBACK_URL=$cb"
  else
    warn "mailer CALLBACK_URL='$cb' (ожидали $expect_cb)"
  fi
fi

# 5) порты на хосте (mailer: ждём до ~45с — lifespan/рестарт)
wait_curl() {
  local url=$1 max=${2:-45} i=0
  while (( i < max )); do
    if curl -sf -m 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

if curl -sf -m 3 "http://127.0.0.1:${api_port}/health" >/dev/null 2>&1; then
  ok "api health на 127.0.0.1:$api_port"
else
  bad "api не отвечает на 127.0.0.1:$api_port — callback из mailer получит Connection refused"
fi

mail_url="http://${host_ip:-127.0.0.1}:${mail_port}"
echo "… ждём mailer ${mail_url} (до 45с)"
if [[ -z "${host_ip:-}" ]]; then
  bad "нет MAILER_HOST_IP — mailer некуда биндить, кроме loopback"
elif wait_curl "${mail_url}/health" 45; then
  ok "mailer health на ${host_ip}:${mail_port}"
else
  bad "mailer не отвечает на ${host_ip}:${mail_port}"
  echo "----- docker compose ps mailer -----"
  docker compose ps mailer 2>/dev/null || true
  echo "----- ss :${mail_port} -----"
  ss -tlnp 2>/dev/null | grep "${mail_port}" || echo "(ничего не слушает ${mail_port})"
  echo "----- mailer logs (tail 40) -----"
  docker compose logs --tail=40 mailer 2>/dev/null || true
fi

# 6) api → mailer
if [[ -n "$api_id" ]]; then
  if docker compose exec -T api python -c \
    'import os,urllib.request; u=os.environ["MAILER_SERVICE_URL"].rstrip("/"); urllib.request.urlopen(u+"/health", timeout=5).read()' \
    >/dev/null 2>&1; then
    ok "api → ${expect_url}/health"
  else
    sleep 2
    if docker compose exec -T api python -c \
      'import os,urllib.request; u=os.environ["MAILER_SERVICE_URL"].rstrip("/"); urllib.request.urlopen(u+"/health", timeout=5).read()' \
      >/dev/null 2>&1; then
      ok "api → ${expect_url}/health (после ожидания)"
    else
      bad "api не достучался до mailer (MAILER_HOST_IP=IP br-*, MAILER_HOST_PORT=${mail_port})"
    fi
  fi
fi

# 7) SMTP из mailer
if [[ -n "$mailer_id" ]]; then
  if docker compose exec -T mailer python -c \
    "import socket; socket.create_connection(('smtp.yandex.ru',465),5).close(); print('ok')" \
    >/dev/null 2>&1; then
    ok "mailer → smtp.yandex.ru:465"
  else
    bad "mailer не достучался до smtp.yandex.ru:465 (нужен host-network; bridge = ENETUNREACH)"
  fi
fi

# 8) deep diagnostics (если токен не обязателен / пуст)
if curl -sf -m 8 "${mail_url}/v1/diagnostics" >/tmp/gh-mail-diag.json 2>/dev/null; then
  ok "GET /v1/diagnostics"
  python3 -c "
import json
d=json.load(open('/tmp/gh-mail-diag.json'))
print('     provider=', d.get('provider'), 'ok=', d.get('ok'))
print('     smtp=', d.get('smtp'))
print('     callback=', d.get('callback'))
print('     outbox=', d.get('outbox'))
" 2>/dev/null || cat /tmp/gh-mail-diag.json
else
  warn "/v1/diagnostics недоступен без токена или mailer старый — после деплоя появится"
fi

# 9) чужой порт 8080 не должен быть закрыт нашим DROP
if command -v iptables >/dev/null 2>&1; then
  if iptables -S INPUT >/tmp/gh-ipt-input.txt 2>/dev/null; then
    if grep -E -- '--dport 8080 .*-j DROP' /tmp/gh-ipt-input.txt >/dev/null; then
      bad "iptables DROP на 8080 глушит соседний проект. sudo bash deploy/restore-neighbor.sh"
    else
      ok "iptables: DROP на 8080 нет"
    fi
  else
    warn "iptables -S INPUT недоступен без root — DROP на 8080 не проверен"
  fi
fi
if command -v ufw >/dev/null 2>&1; then
  if ufw status 2>/dev/null | grep -E '8080' | grep -qi 'DENY\|REJECT'; then
    bad "ufw закрывает 8080 — это порт соседа, не mailer"
  fi
fi

echo
if [[ "$fail" -eq 0 ]]; then
  echo "=== ALL OK ==="
  exit 0
fi
echo "=== FAILURES: $fail ==="
echo "Типовой ремонт:"
echo "  sudo bash deploy/restore-neighbor.sh"
echo "  bash deploy/check-mail.sh"
exit 1
