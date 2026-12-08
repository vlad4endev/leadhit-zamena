# Публичные location'ы для standalone nginx (docker-compose profile standalone).
# Подключается из nginx.docker.conf: include /etc/nginx/grosterhit_public.inc;

# --- Публичные роуты ---
location = /cart-ping   { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /order       { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /track.js    { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /trigger.js  { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /unsubscribe { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
# Фото товаров в письмах: /img/<имя> → 302 на static.
location /img/          { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
# Логотипы/иконки из конструктора (Telegram/Max и т.п.). Не под /admin.
location /uploads/      { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }

# --- Виджет «Колесо фортуны» ---
location = /wheel.js     { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /wheel-config { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /wheel        { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /wheel-banner { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /wheel-lead   { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /wheel-prize  { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }

location = /esp/webhook { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }

# Вход и админка: как в edge (nginx.npm.conf). Гейт сессии — в app.
location = /login  { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location = /logout { proxy_pass http://$api_upstream$request_uri; include /etc/nginx/grosterhit_proxy.inc; }
location /admin {
    client_max_body_size 100m;   # /admin/import-xml
    proxy_pass http://$api_upstream$request_uri;
    include /etc/nginx/grosterhit_proxy.inc;
}

# feeds/kpi/health/demo — наружу не отдаём (туннель на 127.0.0.1:8000).
location / { return 404; }
