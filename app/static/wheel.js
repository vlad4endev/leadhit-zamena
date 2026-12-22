/* groster.me — «Колесо фортуны»: скидки/промокоды одним спином.
 *
 * Идиома как у trigger.js: чистые функции (выбор приза + угловая математика)
 * тестируются под node (scripts/test_wheel.js), браузерная обвязка ниже — рисует
 * SVG-колесо и крутит его CSS-трансформом.
 *
 * Подключение:
 *   <div id="wheel"></div>
 *   <script src="wheel.js"></script>
 *   <script>grosterWheel.mount('#wheel', { prizes: [...] });</script>
 *
 * Геометрия: сектор 0 начинается сверху (12 часов) и идёт по часовой. Центр
 * сектора i на угле (i+0.5)*seg. Стрелка неподвижна сверху (0°). Колесо крутим
 * по часовой на R градусов — чтобы центр сектора i встал под стрелку, нужно
 * R ≡ -(i+0.5)*seg (mod 360). sectorAtPointer — обратная функция (для теста).
 */
(function (root) {
  'use strict';

  // --- Чистые функции (node-тестируемые) ---

  // Взвешенный выбор индекса приза. rnd ∈ [0,1). Вес <=0 — сектор недостижим.
  function pickWeighted(prizes, rnd) {
    var total = prizes.reduce(function (s, p) { return s + Math.max(0, p.weight || 0); }, 0);
    if (total <= 0) return 0; // все веса нулевые — деградируем в первый сектор
    var x = rnd * total;
    for (var i = 0; i < prizes.length; i++) {
      x -= Math.max(0, prizes[i].weight || 0);
      if (x < 0) return i;
    }
    return prizes.length - 1; // страховка от накопленной погрешности float
  }

  // Угол поворота (град), чтобы центр сектора index встал под стрелку.
  // pointerDeg: 0 — стрелка сверху, 90 — справа (десктоп LeadHit). turns — полные обороты (>=0).
  function targetRotation(index, n, turns, pointerDeg) {
    var seg = 360 / n;
    return (turns || 0) * 360 + (pointerDeg || 0) - (index + 0.5) * seg;
  }

  // Какой сектор сейчас под стрелкой при повороте R. Обратна targetRotation.
  function sectorAtPointer(R, n, pointerDeg) {
    var seg = 360 / n;
    var a = (((pointerDeg || 0) - R) % 360 + 360) % 360; // исходный угол, попавший под стрелку
    var i = Math.round(a / seg - 0.5);      // (i+0.5)*seg = a  →  i
    return ((i % n) + n) % n;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { pickWeighted: pickWeighted, targetRotation: targetRotation, sectorAtPointer: sectorAtPointer };
    return; // под node дальше не идём — браузерной обвязке нужен document
  }

  // --- Браузерная обвязка ---

  var SVGNS = 'http://www.w3.org/2000/svg';
  var EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/; // тот же смысл, что valid_email на бэке

  function validEmail(v) { return !!v && EMAIL_RE.test(String(v).trim()) && v.length <= 254; }

  // Экранирование для вставки в innerHTML (email — пользовательский ввод → защита от XSS).
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Все стили виджета живут здесь (single source): на чужом сайте нет wheel.html,
  // Адрес картинок = origin wheel.js. На витрине скрипт грузится с hit.groster.me.
  function assetBase() {
    if (root.grosterWheel && root.grosterWheel.endpoint) {
      return String(root.grosterWheel.endpoint).replace(/\/+$/, '');
    }
    var scripts = document.getElementsByTagName('script');
    for (var i = 0; i < scripts.length; i++) {
      if (/\/wheel\.js(\?|$)/.test(scripts[i].src || '')) {
        try { return new URL(scripts[i].src, document.baseURI).origin; } catch (e) { return ''; }
      }
    }
    return '';
  }
  function asset(name) { return assetBase() + '/wheel-assets/' + name; }

  // Оформление снято с виджетов LeadHit Гростера: десктоп f409, мобильный f40c.
  function styleText() {
    return `
.gw-root, .gw-modal-card, .gw-poc {
  --purple:#bc39e5; --purple-d:#9016b6; --yellow:#fecc00; --btn:#ffdb48;
  font-family: Montserrat, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
}
.gw-root{ display:grid; grid-template-columns:minmax(240px,420px) minmax(240px,1fr); gap:18px 28px; align-items:center; }
.gw-stage { position:relative; width:min(100%,420px); aspect-ratio:1; margin:0 auto; }
.gw-svg { width:100%; height:100%; display:block; border-radius:50%; box-shadow:0 0 18px 0 #741ca94a; background:#9016b6; border:5px solid #9016b6; box-sizing:border-box; }
.gw-wheel { transform-origin:250px 250px; transition:transform 5s cubic-bezier(.41,.1,.1,1); }
.gw-label { font:700 16px Montserrat,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; }
.gw-pointer { position:absolute; top:-10px; left:50%; transform:translateX(-50%); width:0; height:0; border-left:14px solid transparent; border-right:14px solid transparent; border-top:28px solid #9016b6; z-index:3; }
.gw-hub{ position:absolute; top:50%; left:50%; width:92px; height:92px; margin:-46px 0 0 -46px; border-radius:50%; background:#f6d7ff url("` + asset('win_2.png') + `") center/78% no-repeat; border:3px solid #9016b6; z-index:2; }
.gw-side{ min-width:0; }
.gw-lead{ margin:0; text-align:left; }
.gw-email{ width:100%; box-sizing:border-box; padding:14px 18px; border-radius:40px; font-size:15px; font-family:inherit; color:#585858; background:#fff; border:1px solid #d9d9d9; outline:none; }
.gw-email::placeholder{ color:#9a9a9a; }
.gw-email:focus{ border-color:#9016b6; box-shadow:0 0 14px 5px rgb(237 30 121 / 28%); }
.gw-consent{ display:flex; align-items:flex-start; gap:9px; margin-top:12px; color:#585858; font-size:12.5px; line-height:1.4; cursor:pointer; }
.gw-consent input{ margin-top:2px; accent-color:#9016b6; width:17px; height:17px; flex:none; }
.gw-consent a{ color:#bc39e5; }
.gw-error{ min-height:16px; margin-top:8px; color:#9016b6; font:600 13px/1.3 Montserrat,sans-serif; }
.gw-btn{ display:block; width:100%; margin-top:14px; height:50px; border:0; border-radius:40px; cursor:pointer; background:#ffdb48; color:#fff; font:600 17px Montserrat,sans-serif; opacity:.6; }
.gw-btn.gw-ready, .gw-btn:not(:disabled){ background:#bc39e5; opacity:1; }
.gw-btn:hover:not(:disabled){ background:#9016b6; }
.gw-btn:disabled{ cursor:default; }
.gw-result { margin-top:16px; min-height:0; opacity:0; }
.gw-result.gw-show{ opacity:1; }
.gw-side.gw-done .gw-lead, .gw-side.gw-done > div:first-child{ display:none; }
.gw-side.gw-done .gw-result{ margin-top:0; text-align:center; }
.gw-won{ font-size:20px; font-weight:700; margin-bottom:8px; color:#000; }
.gw-prize{ color:#bc39e5; border:2px dashed #bc39e5; font-weight:600; text-align:center; margin:16px 0; padding:16px; border-radius:30px; }
.gw-code{ display:inline-flex; align-items:center; gap:12px; cursor:pointer; padding:12px 18px; border-radius:30px; font:700 18px ui-monospace,Menlo,monospace; color:#bc39e5; background:#fff; border:2px dashed #bc39e5; }
.gw-copy{ font:700 11px/1 Montserrat,sans-serif; color:#fff; background:#bc39e5; padding:5px 10px; border-radius:50px; }
.gw-hint{ margin-top:8px; color:#585858; font-size:14px; }
.gw-modal-overlay{ position:fixed; inset:0; z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(55,55,55,.72); opacity:0; transition:opacity .25s ease; }
.gw-modal-overlay.gw-open{ opacity:1; }
.gw-modal-card{ position:relative; width:min(920px,96vw); max-height:94vh; overflow:visible; border-radius:48px; padding:0; background:transparent; box-shadow:none; color:#000; }
.gw-close{ position:absolute; top:-18px; right:8px; width:36px; height:36px; border:0; border-radius:16px; cursor:pointer; background:#fff url("` + asset('close-button.svg') + `") center/18px no-repeat; box-shadow:0 0 12px #741ca94a; z-index:6; }
.gw-close:hover{ opacity:.8; }
.gw-m-title{ margin:0 0 8px; font-size:24px; font-weight:700; line-height:1.2; color:#000; text-align:center; }
.gw-m-sub{ margin:0 0 16px; font-size:16px; font-weight:400; color:#000; text-align:center; line-height:1.35; }
.gw-modal-card.gw-desk{ width:min(940px,96vw); height:460px; }
.gw-modal-card.gw-desk .gw-close{ top:-22px; right:0; }
.gw-modal-card.gw-desk .gw-popup-host,
.gw-modal-card.gw-desk .gw-root{ height:100%; }
.gw-modal-card.gw-desk .gw-root{
  position:relative; display:block; width:min(760px,82%); height:400px; margin:36px 0 0 auto;
  border-radius:48px; background:#ffd24a url("` + asset('wheel2.jpg') + `") 0 -48px/760px no-repeat;
  box-shadow:0 0 18px 0 #741ca94a;
}
.gw-modal-card.gw-desk .gw-stage{ position:absolute; left:-158px; top:-40px; width:470px; height:470px; margin:0; z-index:2; }
.gw-modal-card.gw-desk .gw-side{
  position:absolute; right:22px; top:30px; width:400px; height:340px; box-sizing:border-box; z-index:1;
  background:#fff; border-radius:20px; padding:26px 28px 18px; box-shadow:0 0 18px 0 #741ca94a;
  display:flex; flex-direction:column; justify-content:center; overflow:hidden;
}
.gw-modal-card.gw-desk .gw-side.gw-done .gw-won{ font-size:22px; }
.gw-modal-card.gw-desk .gw-side.gw-done .gw-prize{ margin:18px 0; }
.gw-modal-card.gw-desk .gw-pointer{
  top:50%; left:auto; right:-6px; transform:translateY(-50%);
  border-top:13px solid transparent; border-bottom:13px solid transparent;
  border-right:24px solid #9016b6; border-left:0;
}
.gw-modal-card.gw-desk .gw-label{ font-size:17px; }
.gw-party{ display:none; }
.gw-poc{ position:fixed; right:20px; bottom:100px; z-index:99998; width:64px; height:64px; border:0; padding:0; cursor:pointer; background:transparent center/64px no-repeat; }
.gw-poc-tip{ position:absolute; right:72px; top:50%; transform:translateY(-50%); white-space:nowrap; background:#bc39e5; color:#fff; font:600 13px Montserrat,sans-serif; padding:8px 12px; border-radius:10px; }
@media (max-width:700px){
  .gw-modal-overlay{ padding:0; align-items:stretch; }
  .gw-modal-card{ width:100%; max-width:none; min-height:100%; max-height:none; border-radius:0; padding:56px 16px 28px; background:#ffd84a url("` + asset('mob_dacha.jpg') + `") top center/cover no-repeat; }
  .gw-root{ grid-template-columns:1fr; gap:12px; }
  .gw-stage{ width:min(86vw,340px); }
  .gw-side{ background:#fff; border-radius:20px; padding:16px; box-shadow:0 0 18px 0 #741ca94a; }
  .gw-close{ top:6px; right:6px; width:40px; height:40px; }
  .gw-m-title, .gw-m-sub{ color:#585858; }
  .gw-m-title{ font-size:22px; }
  .gw-email{ border-radius:5px; }
  .gw-btn{ border-radius:8px; font-weight:400; }
  .gw-label{ font-size:12px; }
  .gw-party{ display:block; width:72px; margin:0 auto 4px; }
}
`;
  }

  function injectStyles() {
    if (!document.getElementById('gw-font')) {
      var f = document.createElement('link');
      f.id = 'gw-font';
      f.rel = 'stylesheet';
      f.href = 'https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;700&display=swap';
      document.head.appendChild(f);
    }
    var s = document.getElementById('gw-style');
    if (!s) {
      s = document.createElement('style');
      s.id = 'gw-style';
      document.head.appendChild(s);
    }
    s.textContent = styleText();
  }

  function el(tag, attrs) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs) if (attrs.hasOwnProperty(k)) e.setAttribute(k, attrs[k]);
    return e;
  }

  // Точка на окружности радиуса r под углом deg (0 = верх, по часовой).
  function polar(cx, cy, r, deg) {
    var rad = (deg - 90) * Math.PI / 180;
    return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
  }

  // SVG-путь одного сектора [a0, a1] (в градусах от верха).
  function sectorPath(cx, cy, r, a0, a1) {
    var p0 = polar(cx, cy, r, a0), p1 = polar(cx, cy, r, a1);
    var large = (a1 - a0) > 180 ? 1 : 0;
    return 'M' + cx + ',' + cy + ' L' + p0[0].toFixed(2) + ',' + p0[1].toFixed(2) +
      ' A' + r + ',' + r + ' 0 ' + large + ' 1 ' + p1[0].toFixed(2) + ',' + p1[1].toFixed(2) + ' Z';
  }

  // Фирменная палитра Гростера (совпадает с баннером): фиолетовый/жёлтый/зелёный/оранжевый.
  var DEFAULT_PRIZES = [
    { label: 'Секретный подарок',   code: 'GIFTBOX',    weight: 20, color: '#fecc00', text: '#2C3236' },
    { label: 'Скидка 500р',         code: 'GROSTER500', weight: 20, color: '#bc39e5', text: '#ffffff' },
    { label: 'Бесплатная доставка', code: 'FREESHIP',   weight: 20, color: '#fecc00', text: '#2C3236' },
    { label: 'Скидка 5%',           code: 'GROSTER5',   weight: 20, color: '#bc39e5', text: '#ffffff' },
    { label: 'Скидка 10%',          code: 'GROSTER10',  weight: 20, color: '#ffffff', text: '#9016b6' },
  ];

  // Цвет подписи под яркость сектора: тёмный на светлом (жёлтый), белый на насыщенном.
  function textOn(hex) {
    var c = String(hex).replace('#', '');
    if (c.length === 3) c = c.replace(/./g, '$&$&');
    var r = parseInt(c.substr(0, 2), 16), g = parseInt(c.substr(2, 2), 16), b = parseInt(c.substr(4, 2), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#3a1152' : '#ffffff';
  }

  function mount(target, opts) {
    opts = opts || {};
    injectStyles();
    var host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) throw new Error('grosterWheel: контейнер не найден');
    var prizes = (opts.prizes && opts.prizes.length) ? opts.prizes : DEFAULT_PRIZES;
    var n = prizes.length, seg = 360 / n;
    var R = 220, CX = 250, CY = 250; // радиус колеса и центр в системе viewBox 500x500
    var rnd = opts.random || Math.random;
    var onWin = opts.onWin || function () {};

    // --- SVG колеса ---
    var svg = el('svg', { viewBox: '0 0 500 500', class: 'gw-svg' });
    var wheel = el('g', { class: 'gw-wheel' }); // вращаем этот слой
    for (var i = 0; i < n; i++) {
      var a0 = i * seg, a1 = (i + 1) * seg, mid = a0 + seg / 2;
      var fill = prizes[i].color || (i % 2 ? '#fecc00' : '#bc39e5');
      wheel.appendChild(el('path', {
        d: sectorPath(CX, CY, R, a0, a1),
        fill: fill, stroke: '#ffffff', 'stroke-width': 3,
      }));
      var tp = polar(CX, CY, R * 0.62, mid);
      // Как на колесе LeadHit: подпись идёт вдоль радиуса, нижние сектора вверх ногами.
      var rot = mid;
      var txt = el('text', {
        x: tp[0].toFixed(1), y: tp[1].toFixed(1),
        transform: 'rotate(' + rot + ' ' + tp[0].toFixed(1) + ' ' + tp[1].toFixed(1) + ')',
        'text-anchor': 'middle', 'dominant-baseline': 'middle', class: 'gw-label',
        fill: prizes[i].text || textOn(fill),
      });
      txt.textContent = prizes[i].label;
      wheel.appendChild(txt);
    }
    svg.appendChild(wheel);
    svg.appendChild(el('circle', { cx: CX, cy: CY, r: R, fill: 'none', stroke: '#9016b6', 'stroke-width': 10 }));

    host.innerHTML = '';
    host.classList.add('gw-root');

    // endpoint === false → офлайн-демо без захвата; иначе POST /wheel-lead
    // (по умолчанию same-origin, если страницу отдаёт сам API).
    var endpoint = opts.endpoint === false ? false : String(opts.endpoint || '').replace(/\/+$/, '');

    // --- Email-gate: собираем почту ДО выдачи скидки (152-ФЗ: согласие обязательно) ---
    var mobile = root.matchMedia && root.matchMedia('(max-width:700px)').matches;
    var stage = document.createElement('div');
    stage.className = 'gw-stage';
    var pointer = document.createElement('div');
    pointer.className = 'gw-pointer';
    var hub = document.createElement('div');
    hub.className = 'gw-hub';
    stage.appendChild(svg);
    stage.appendChild(pointer);
    stage.appendChild(hub);
    host.appendChild(stage);

    var side = document.createElement('div');
    side.className = 'gw-side';
    var lead = document.createElement('form');
    lead.className = 'gw-lead';
    lead.innerHTML =
      '<input class="gw-email" type="email" name="email" autocomplete="email" ' +
        'placeholder="' + (mobile ? 'Ваш email' : 'Введите E-mail') + '" required>' +
      '<label class="gw-consent"><input type="checkbox" class="gw-consent-cb"> ' +
        '<span>Я даю своё согласие на обработку персональных данных и принимаю условия ' +
        '<a href="https://groster.me/agree/" target="_blank" rel="noopener">Пользовательского соглашения</a></span></label>' +
      '<div class="gw-error" role="alert"></div>' +
      '<button class="gw-btn" type="submit" disabled>' + (mobile ? 'Крутить колесо' : 'Испытать удачу') + '</button>';
    side.appendChild(lead);
    var result = document.createElement('div');
    result.className = 'gw-result';
    result.setAttribute('aria-live', 'polite');
    side.appendChild(result);
    host.appendChild(side);
    var emailEl = lead.querySelector('.gw-email');
    var consentEl = lead.querySelector('.gw-consent-cb');
    var errEl = lead.querySelector('.gw-error');
    var btn = lead.querySelector('.gw-btn');

    // Длительность анимации. Держать в синхроне с transition у .gw-wheel в wheel.html.
    // ponytail: жёстко заданная константа — если поменяете css-transition, поменяйте и тут.
    var DURATION_MS = opts.durationMs || 5000;
    var pointerDeg = opts.pointer === 'right' ? 90 : 0;
    var spinning = false, spent = 0; // spent — накопленный угол, чтобы всегда крутить «вперёд»
    var captured = false;            // лид уже отправлен → повторные спины без нового POST
    var done = false;                // попытка израсходована (реальный приз) → колесо заблокировано
    var bonus = false;               // выпал «Ещё разок» → разрешён один доп. прокрут

    function gateOk() { return validEmail(emailEl.value) && consentEl.checked; }
    function syncBtn() {
      if (spinning || done) return;
      var ok = captured || gateOk();
      btn.disabled = !ok;
      btn.classList.toggle('gw-ready', ok);
    }
    emailEl.addEventListener('input', function () { errEl.textContent = ''; syncBtn(); });
    consentEl.addEventListener('change', function () { errEl.textContent = ''; syncBtn(); });
    syncBtn();

    // Отправка лида на бэк. cb(ok, detail, status). status: HTTP-код или 0 при обрыве связи —
    // помогает отличить «сервер недоступен/не задеплоен» от валидационных отказов.
    function postLead(email, cb) {
      var base = endpoint === false ? null : endpoint; // '' → same-origin
      if (base === null) { cb(true); return; }          // офлайн-демо: пропускаем захват
      root.fetch(base + '/wheel-lead', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, consent: true }),
      }).then(function (r) {
        if (r.ok) { cb(true); return; }
        return r.json().catch(function () { return {}; }).then(function (j) { cb(false, j.detail, r.status); });
      }).catch(function () { cb(false, null, 0); }); // сеть легла / CORS / сервер недоступен
    }

    // Клик по «Крутить»: гейт → (первый раз) захват+проверка на бэке → физический спин.
    function onSpin() {
      if (spinning || done) return;
      if (bonus) { doSpin(); return; }          // бонус-прокрут за «Ещё разок» — без POST
      if (!gateOk()) { errEl.textContent = 'Введите email и отметьте согласие'; syncBtn(); return; }
      if (captured) { doSpin(); return; }
      btn.disabled = true; errEl.textContent = '';
      postLead(emailEl.value.trim(), function (ok, detail, status) {
        if (ok) {
          captured = true;
          emailEl.disabled = true; consentEl.disabled = true; // фиксируем личность
          doSpin();
          return;
        }
        if (detail === 'already_spun') {                       // сервер: этот email уже крутил
          done = true; btn.disabled = true;
          errEl.textContent = 'С этого email колесо уже крутили 🎡';
          return;
        }
        errEl.textContent =
            detail === 'invalid_email' ? 'Проверьте email'
          : detail === 'consent_required' ? 'Нужно отметить согласие'
          : status === 0 ? 'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз.'
          : status === 404 ? 'Сервис временно недоступен. Попробуйте позже.'
          : 'Не удалось отправить. Попробуйте ещё раз.';
        btn.disabled = false;
      });
    }

    function doSpin() {
      if (spinning) return;
      spinning = true;
      btn.disabled = true;
      result.className = 'gw-result';
      result.innerHTML = '';
      side.classList.remove('gw-done');

      var idx = pickWeighted(prizes, rnd());
      var turns = 5 + Math.floor(rnd() * 3);           // 5–7 полных оборотов
      var jitter = (rnd() - 0.5) * seg * 0.7;           // не робот: ±0.35 сектора, стрелка остаётся внутри
      var base = targetRotation(idx, n, turns, pointerDeg) + jitter;
      // Крутим всегда вперёд от текущего накопленного угла.
      var next = spent + ((base - (spent % 360)) % 360 + 360) % 360 + turns * 360;
      spent = next;
      wheel.style.transform = 'rotate(' + next.toFixed(2) + 'deg)';
      // transitionend на SVG <g> ненадёжен (не везде стреляет) — завершаем по таймеру.
      setTimeout(finish, DURATION_MS + 80);
    }

    function finish() {
      if (!spinning) return;
      spinning = false;
      var idx = sectorAtPointer(spent, n, pointerDeg);
      var prize = prizes[idx];
      showResult(prize);
      onWin(prize, idx);
      // «Ещё разок» → бонус-прокрут (попытка не израсходована); иначе колесо заблокировано.
      if (prize.respin) { bonus = true; done = false; btn.disabled = false; btn.classList.add('gw-ready'); }
      else { bonus = false; done = true; btn.disabled = true; btn.classList.remove('gw-ready'); side.classList.add('gw-done'); sendPrize(prize); }
    }

    // Письмо с промокодом на захваченный email. Best-effort: код и так на экране,
    // поэтому сбой почты не ломает выдачу — просто не покажем «отправлено».
    // Отправка приза письмом. Успех → «отправлено на почту». Сбой → показываем код на
    // экране (фолбэк), иначе при спрятанном коде человек остался бы ни с чем.
    function sendPrize(prize) {
      if (!prize.code || endpoint === false) return;
      var fallback = function () { showCode(prize, 'Не удалось отправить письмо — вот ваш промокод, скопируйте:'); };
      root.fetch((endpoint || '') + '/wheel-prize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: emailEl.value.trim(), code: prize.code, label: prize.label }),
      }).then(function (r) {
        if (!r.ok) { fallback(); return; }
        result.innerHTML =
          '<div class="gw-won">Поздравляем! Ваш выигрыш:</div>' +
          '<div class="gw-prize">' + esc(prize.label) + '</div>' +
          '<div class="gw-hint">Мы отправили вам на почту письмо с подробной информацией.</div>';
      }).catch(fallback);
    }

    function showResult(prize) {
      result.className = 'gw-result gw-show';
      if (!prize.respin) side.classList.add('gw-done');
      if (!prize.code) { // «пустой» сектор (напр. «Ещё разок»)
        result.innerHTML = '<div class="gw-won">' + esc(prize.label) + '</div>' +
          '<div class="gw-hint">Крутаните ещё раз 🎡</div>';
        return;
      }
      // Демо без бэка — показываем код (письма не будет). Прод — код прячем, уходит письмом.
      if (endpoint === false) { showCode(prize, 'Промокод скопируется по клику'); return; }
      result.innerHTML =
        '<div class="gw-won">Поздравляем! Ваш выигрыш:</div>' +
        '<div class="gw-prize">' + esc(prize.label) + '</div>' +
        '<div class="gw-hint">Отправляем письмо на ' + esc(emailEl.value.trim()) + '…</div>';
    }

    // Показать промокод на экране (демо или фолбэк, если письмо не дошло — чтобы не потерять приз).
    function showCode(prize, hint) {
      result.className = 'gw-result gw-show';
      result.innerHTML =
        '<div class="gw-won">🎉 Ваш приз: <b>' + esc(prize.label) + '</b></div>' +
        '<div class="gw-code" role="button" tabindex="0" title="Нажмите, чтобы скопировать">' +
          esc(prize.code) + '<span class="gw-copy">копировать</span></div>' +
        '<div class="gw-hint">' + hint + '</div>';
      var codeEl = result.querySelector('.gw-code');
      function copy() {
        var mark = function () {
          codeEl.classList.add('gw-copied');
          codeEl.querySelector('.gw-copy').textContent = 'скопировано ✓';
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(prize.code).then(mark, function () {});
        } else { mark(); } // нет Clipboard API — просто подсветим, код виден
      }
      codeEl.addEventListener('click', copy);
      codeEl.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copy(); } });
    }

    lead.addEventListener('submit', function (e) { e.preventDefault(); onSpin(); });
    return { spin: onSpin, prizes: prizes, side: side };
  }

  // Попап-оверлей: колесо всплывает поверх сайта (адаптивно), а не отдельной страницей.
  // opts те же, что у mount (endpoint/onWin/prizes/random) + title/subtitle/onceDays/force/onClose.
  function popup(opts) {
    opts = opts || {};
    injectStyles();
    var KEY = 'gw_popup_shown';
    // «Раз в N дней»: не открываем повторно в окне onceDays. force:true — игнорит лимит.
    if (!opts.force && opts.onceDays) {
      try {
        var last = +localStorage.getItem(KEY) || 0;
        if (Date.now() - last < opts.onceDays * 864e5) return null;
      } catch (e) { /* приватный режим — просто покажем */ }
    }
    if (document.querySelector('.gw-modal-overlay')) return null; // уже открыт

    var mobile = root.matchMedia && root.matchMedia('(max-width:700px)').matches;
    var overlay = document.createElement('div');
    overlay.className = 'gw-modal-overlay';
    var card = document.createElement('div');
    card.className = 'gw-modal-card' + (mobile ? '' : ' gw-desk');
    var title = opts.title || 'Испытайте удачу и выиграйте приз!';
    var sub = opts.subtitle || 'Введите свой e-mail и вращайте колесо!';
    // Мобильный виджет LeadHit короче: конфиг один, тексты на узком экране свои.
    if (mobile && title === 'Испытайте удачу и выиграйте приз!') title = 'Испытайте удачу';
    if (mobile && sub === 'Введите свой e-mail и вращайте колесо!') sub = 'Введите почту и крутите колесо';
    card.innerHTML =
      '<button class="gw-close" type="button" aria-label="Закрыть"></button>' +
      '<img class="gw-party" alt="" src="' + asset('win_2.png') + '">' +
      '<div class="gw-popup-host"></div>';
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    var prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden'; // фон не скроллится под модалкой

    function close() {
      overlay.classList.remove('gw-open');
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey);
      setTimeout(function () { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }, 280);
      if (opts.onClose) opts.onClose();
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    card.querySelector('.gw-close').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); }); // клик по фону
    document.addEventListener('keydown', onKey);

    if (!mobile) opts.pointer = 'right';
    var api = mount(card.querySelector('.gw-popup-host'), opts);
    if (api.side) {
      var head = document.createElement('div');
      var subHtml = esc(sub);
      if (!mobile && sub === 'Введите свой e-mail и вращайте колесо!') {
        subHtml = 'Введите свой e-mail<br>и вращайте колесо!';
      }
      head.innerHTML = '<h2 class="gw-m-title">' + esc(title) + '</h2><p class="gw-m-sub">' + subHtml + '</p>';
      api.side.insertBefore(head, api.side.firstChild);
    }
    api.close = close;

    try { localStorage.setItem(KEY, String(Date.now())); } catch (e) { /* no-op */ }
    requestAnimationFrame(function () { overlay.classList.add('gw-open'); }); // плавный вход
    return api;
  }

  // Подтягивает конфиг из админки (GET /wheel-config) и открывает попап с этими призами/текстами.
  // Явно переданные opts всегда важнее сервера. Сеть легла / нет fetch → попап на дефолтах (fallback).
  function open(opts) {
    opts = opts || {};
    // endpoint не передали (напр. open({force:true}) по клику на баннер) — берём запомненный
    // загрузчиком track.js. Иначе конфиг/лид ушли бы на домен витрины, где их никто не ждёт.
    if (opts.endpoint == null && root.grosterWheel && root.grosterWheel.endpoint) {
      opts.endpoint = root.grosterWheel.endpoint;
    }
    var base = opts.endpoint === false ? '' : String(opts.endpoint || '').replace(/\/+$/, '');
    function show(cfg) {
      var merged = {};
      for (var k in opts) if (opts.hasOwnProperty(k)) merged[k] = opts[k];
      if (cfg) {
        if (cfg.prizes && cfg.prizes.length && !opts.prizes) merged.prizes = cfg.prizes;
        if (cfg.title && opts.title == null) merged.title = cfg.title;
        if (cfg.subtitle && opts.subtitle == null) merged.subtitle = cfg.subtitle;
        if (cfg.once_days != null && opts.onceDays == null) merged.onceDays = cfg.once_days;
      }
      var mobile = root.matchMedia && root.matchMedia('(max-width:700px)').matches;
      // Мобильный LeadHit сначала показывает ярлык, попап открывается по нажатию.
      if (mobile && !merged.force && !merged.expanded) {
        if (!merged.force && merged.onceDays) {
          try {
            var last = +localStorage.getItem('gw_popup_shown') || 0;
            if (Date.now() - last < merged.onceDays * 864e5) return null;
          } catch (e) { /* приватный режим */ }
        }
        showLauncher(merged);
        return null;
      }
      return popup(merged);
    }
    if (!root.fetch) return show(null);
    root.fetch(base + '/wheel-config')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(show, function () { show(null); });
    return null; // попап откроется асинхронно, когда придёт конфиг
  }

  function showLauncher(opts) {
    if (document.querySelector('.gw-poc') || document.querySelector('.gw-modal-overlay')) return;
    injectStyles();
    var box = document.createElement('button');
    box.className = 'gw-poc';
    box.type = 'button';
    box.setAttribute('aria-label', 'Испытайте удачу!');
    box.style.backgroundImage = 'url("' + asset('mob_wheel.png') + '")';
    box.innerHTML = '<span class="gw-poc-tip">Испытайте удачу!</span>';
    box.addEventListener('click', function () {
      if (box.parentNode) box.parentNode.removeChild(box);
      popup(Object.assign({}, opts, { expanded: true, force: true }));
    });
    document.body.appendChild(box);
  }

  root.grosterWheel = {
    mount: mount, popup: popup, open: open,
    pickWeighted: pickWeighted, targetRotation: targetRotation, sectorAtPointer: sectorAtPointer,
  };

  // Авто-открытие из data-атрибутов тега <script> (как у trigger.js):
  //   <script src="wheel.js" data-auto="12" data-once-days="7"></script>
  // data-auto — задержка в секундах перед показом; data-once-days — не чаще раза в N дней.
  var self = document.currentScript;
  if (self && self.hasAttribute('data-auto')) {
    var delay = Math.max(0, parseInt(self.getAttribute('data-auto'), 10) || 0);
    var onceDays = parseInt(self.getAttribute('data-once-days'), 10);
    // Как и в trigger.js: адрес сервиса уже стоит в src тега, дублировать его в
    // data-endpoint не нужно — атрибут остаётся переопределением.
    var endpoint = self.getAttribute('data-endpoint');
    if (!endpoint) {
      try { endpoint = new URL(self.src, document.baseURI).origin; } catch (e) { endpoint = ''; }
    }
    var launch = function () {
      var o = { endpoint: endpoint || '' };
      if (!isNaN(onceDays)) o.onceDays = onceDays; // не задан в теге → возьмём once_days из конфига
      open(o);
    };
    var arm = function () { setTimeout(launch, delay * 1000); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arm);
    else arm();
  }
})(typeof window !== 'undefined' ? window : this);
