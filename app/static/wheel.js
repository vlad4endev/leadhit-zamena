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

  // Угол поворота (град), чтобы центр сектора index встал под стрелку сверху.
  // turns — сколько полных оборотов «накрутить» для эффекта (>=0).
  function targetRotation(index, n, turns) {
    var seg = 360 / n;
    return (turns || 0) * 360 - (index + 0.5) * seg;
  }

  // Какой сектор сейчас под стрелкой при повороте R. Обратна targetRotation.
  function sectorAtPointer(R, n) {
    var seg = 360 / n;
    var a = ((-R % 360) + 360) % 360;      // угол центра, попавшего наверх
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
  // поэтому CSS инжектится сам, один раз. Классы с префиксом gw- не конфликтуют с сайтом.
  // Макет Groster: жёлтый баннер 650×400, колесо 470 выглядывает слева, белая карточка справа.
  var STYLE = `
.gw-root, .gw-root * { box-sizing:border-box; }
.gw-root {
  --ink:#000000; --purple:#bc39e5; --purple-d:#9016b6;
  position:relative; display:flex; align-items:center; justify-content:flex-end;
  width:650px; height:400px; flex:none; border-radius:3rem; overflow:visible;
  background-color:#ffdb48;
  background-image:url(https://media.leadhit.ru/upload/groster/wheel2.png);
  background-repeat:no-repeat; background-size:700px; background-position:0px -58px;
  font-family:Montserrat, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
  color:var(--ink);
}
.gw-stage { position:absolute; top:0; left:-139px; width:470px; height:470px; z-index:1; }
.gw-svg {
  width:470px; height:470px; display:block; border-radius:50%; overflow:hidden;
  background:#9016b6; border:5px solid #9016b6;
  box-shadow:0 0 18px 0 #741ca94a;
}
.gw-wheel { transform-origin:250px 250px; transition:transform 5.2s cubic-bezier(.12,.67,.12,.99); }
.gw-label { font:800 16px Montserrat,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; }
.gw-pointer { position:absolute; top:-15px; left:50%; transform:translateX(-50%); width:34px; height:42px; z-index:4; filter:drop-shadow(0 2px 2px rgba(0,0,0,.18)); }
.gw-pointer path { fill:#9016b6; }
.gw-hub {
  position:absolute; top:50%; left:50%; transform:translate(-50%,-50%);
  width:112px; height:112px; border-radius:50%; z-index:3; pointer-events:none;
  border:2px solid #9016b6; background-color:#ffdaff;
  background-image:url(https://groster.me/images/logo/logo_dark.svg);
  background-repeat:no-repeat; background-position:center; background-size:90px;
}
.gw-info {
  position:relative; left:-45px; top:0; z-index:2;
  width:430px; height:340px; display:flex; flex-direction:column; align-items:center;
  background:#ffffff; border-radius:20px; box-shadow:0 0 18px 0 #741ca94a;
  padding:18px 24px 14px; text-align:center; overflow:hidden;
}
.gw-m-title, .gw-m-sub, .gw-agreement, .gw-success-title, .gw-success-note, .gw-prize {
  font-family:Montserrat, sans-serif; color:#000000;
}
.gw-m-title { margin:0 0 6px; font-weight:700; font-size:24px; line-height:1.2; color:#000000; }
.gw-m-title .acc { color:#bc39e5; }
.gw-m-sub { margin:0; max-width:360px; font-weight:400; font-size:16px; line-height:1.35; color:#000000; }
.gw-lead { position:relative; top:22px; width:300px; margin:0; display:flex; flex-direction:column; align-items:center; }
.gw-email {
  width:300px; height:46px; padding:0 18px; border-radius:40px; border:1px solid #e4e4e4;
  background:#fff; color:#585858; font:500 15px Montserrat,sans-serif; outline:none;
}
.gw-email::placeholder { color:#9a9a9a; }
.gw-email:focus { border:1px solid #9016b6; box-shadow:0 0 14px 5px rgb(237, 30, 121 / 58%); }
.gw-consent {
  display:flex; align-items:flex-start; gap:8px; width:300px; margin:10px 0 0;
  text-align:left; cursor:pointer; user-select:none;
}
.gw-agreement { font-weight:400; font-size:12px; line-height:1.35; color:#000000; }
.gw-agreement a { color:#bc39e5; font-family:Montserrat, sans-serif; }
.gw-radio {
  appearance:none; -webkit-appearance:none; width:18px; height:18px; margin:1px 0 0; flex:none;
  border:1px solid #9016b6; border-radius:50%; background:#fff; position:relative; cursor:pointer;
}
.gw-radio::before {
  content:""; position:absolute; width:10px; height:10px; border-radius:50%; background:#9016b6;
  top:50%; left:50%; transform:translate(-50%,-50%) scale(0);
}
.gw-radio:checked::before { transform:translate(-50%,-50%) scale(1); }
.gw-submit-wrap { position:relative; width:300px; margin-top:18px; }
.gw-error {
  color:#9016b6; font:normal 14px/16px Montserrat, sans-serif;
  position:absolute; top:-16px; left:16px; margin:0; width:300px; text-align:left;
}
.gw-btn {
  width:300px; height:50px; padding:0; border:none; border-radius:40px; cursor:pointer;
  background-color:#ffdb48; color:#ffffff; font-family:Montserrat, sans-serif;
  font-weight:600; font-size:17px; opacity:60%;
}
.gw-btn:disabled { opacity:60%; background-color:#ffdb48; color:#ffffff; cursor:default; }
.gw-submit-active {
  width:300px; background:#bc39e5; color:#fff; opacity:100%;
}
.gw-submit-active:hover { width:300px; background-color:#9016b6; color:#fff; }
.gw-result { display:none; }
.gw-result.gw-show { display:block; position:absolute; top:12px; left:18px; right:18px; }
.gw-success-wrap { position:relative; top:-8px; left:0; }
.gw-success-title { font-weight:700; font-size:24px; line-height:1.2; color:#000000; }
.gw-success-note { margin-top:8px; font-weight:400; font-size:16px; line-height:1.35; color:#000000; }
.gw-prize {
  color:#bc39e5; border:2px dashed #bc39e5; font-weight:600; text-align:center;
  margin:25px 0; padding:20px; border-radius:30px; font-size:18px; line-height:1.35;
  background:#fff;
}
.gw-prize.gw-code { cursor:pointer; }
.gw-prize.gw-copied { border-style:solid; }
.gw-close {
  position:absolute; top:-65px; right:0; z-index:6; margin-bottom:20px;
  width:36px; height:36px; padding:2px; border:0; border-radius:16px; cursor:pointer;
  background-color:#ffffff; background-repeat:no-repeat; background-position:center; background-size:18px;
  background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path fill='%23333333' d='M6.2 5.2 12 11l5.8-5.8 1 1L13 12l5.8 5.8-1 1L12 13l-5.8 5.8-1-1L11 12 5.2 6.2z'/></svg>");
}
.gw-close:hover { opacity:.8; }
.gw-modal-overlay {
  position:fixed; inset:0; z-index:99999; display:flex; align-items:center; justify-content:center;
  background:rgba(30,6,40,.55); opacity:0; transition:opacity .25s ease;
}
.gw-modal-overlay.gw-open { opacity:1; }
.gw-fit { position:relative; flex:none; }
.gw-scaler { position:absolute; left:0; top:0; width:840px; height:580px; transform-origin:0 0; }
.gw-scaler > .gw-modal-card { position:absolute; left:165px; top:84px; }
`;

  function injectStyles() {
    if (!document.getElementById('gw-font')) {
      var l = document.createElement('link');
      l.id = 'gw-font';
      l.rel = 'stylesheet';
      l.href = 'https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800&display=swap';
      document.head.appendChild(l);
    }
    if (document.getElementById('gw-style')) return;
    var s = document.createElement('style');
    s.id = 'gw-style';
    s.textContent = STYLE;
    document.head.appendChild(s);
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
    { label: 'Скидка 5%',   code: 'GROSTER5',   weight: 30, color: '#bc39e5' },
    { label: 'Скидка 10%',  code: 'GROSTER10',  weight: 22, color: '#fecc00' },
    { label: 'Промокод 7%', code: 'LUCKY7',     weight: 20, color: '#35cc00' },
    { label: 'Скидка 15%',  code: 'GROSTER15',  weight: 12, color: '#fc6631' },
    { label: 'Подарок 🎁',  code: 'GIFTBOX',    weight: 8,  color: '#bc39e5' },
    { label: 'Скидка 25%',  code: 'GROSTER25',  weight: 5,  color: '#fecc00' },
    { label: 'Ещё разок',   code: null,         weight: 2,  color: '#35cc00', respin: true },
    { label: 'Скидка 50%',  code: 'JACKPOT50',  weight: 1,  color: '#fc6631' },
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
      var txt = el('text', {
        x: tp[0].toFixed(1), y: tp[1].toFixed(1),
        transform: 'rotate(' + mid + ' ' + tp[0].toFixed(1) + ' ' + tp[1].toFixed(1) + ')',
        'text-anchor': 'middle', 'dominant-baseline': 'middle', class: 'gw-label',
        fill: prizes[i].text || textOn(fill),
      });
      txt.textContent = prizes[i].label;
      wheel.appendChild(txt);
    }
    svg.appendChild(wheel);

    host.innerHTML = '';
    host.classList.add('gw-root');

    // endpoint === false → офлайн-демо без захвата; иначе POST /wheel-lead
    // (по умолчанию same-origin, если страницу отдаёт сам API).
    var endpoint = opts.endpoint === false ? false : String(opts.endpoint || '').replace(/\/+$/, '');

    var titleEl = document.createElement('h2');
    titleEl.className = 'gw-m-title';
    titleEl.innerHTML = opts.title || 'Колесо фортуны — <span class="acc">скидка до 50%</span>';
    var subEl = document.createElement('p');
    subEl.className = 'gw-m-sub';
    subEl.innerHTML = opts.subtitle || 'Оставьте email, крутаните колесо и забирайте персональный промокод.';

    // --- Email-gate: собираем почту ДО выдачи скидки (152-ФЗ: согласие обязательно) ---
    var lead = document.createElement('form');
    lead.className = 'gw-lead';
    lead.innerHTML =
      '<input class="gw-email" type="email" name="email" autocomplete="email" ' +
        'placeholder="Ваш email">' +
      '<label class="gw-consent"><input type="checkbox" class="gw-radio gw-consent-cb"> ' +
        '<span class="gw-agreement" id="agreement_text">Согласен на ' +
        '<a href="https://groster.me/policy" target="_blank" rel="noopener noreferrer">обработку персональных данных</a> ' +
        'и получение писем</span></label>' +
      '<div class="gw-submit-wrap">' +
        '<div class="gw-error" role="alert"></div>' +
        '<button class="gw-btn" type="submit">Крутить</button>' +
      '</div>';
    var emailEl = lead.querySelector('.gw-email');
    var consentEl = lead.querySelector('.gw-consent-cb');
    var errEl = lead.querySelector('.gw-error');
    var btn = lead.querySelector('.gw-btn');
    btn.disabled = true; // жёлтая, пока email невалиден или нет согласия

    var stage = document.createElement('div');
    stage.className = 'gw-stage';
    var pointer = document.createElementNS(SVGNS, 'svg');
    pointer.setAttribute('class', 'gw-pointer');
    pointer.setAttribute('viewBox', '0 0 40 48');
    pointer.setAttribute('aria-hidden', 'true');
    var arrow = document.createElementNS(SVGNS, 'path');
    arrow.setAttribute('d', 'M20 46 L3 8 Q20 18 37 8 Z');
    pointer.appendChild(arrow);
    var hub = document.createElement('div');
    hub.className = 'gw-hub';
    hub.setAttribute('aria-hidden', 'true');
    stage.appendChild(svg);
    stage.appendChild(pointer);
    stage.appendChild(hub);

    var result = document.createElement('div');
    result.className = 'gw-result';
    result.setAttribute('aria-live', 'polite');

    var info = document.createElement('div');
    info.className = 'gw-info';
    info.appendChild(titleEl);
    info.appendChild(subEl);
    info.appendChild(lead);
    info.appendChild(result);
    host.appendChild(stage);
    host.appendChild(info);

    // Длительность анимации. Держать в синхроне с transition у .gw-wheel в STYLE выше.
    // ponytail: жёстко заданная константа — если поменяете css-transition, поменяйте и тут.
    var DURATION_MS = opts.durationMs || 5200;
    var spinning = false, spent = 0; // spent — накопленный угол, чтобы всегда крутить «вперёд»
    var captured = false;            // лид уже отправлен → повторные спины без нового POST
    var done = false;                // попытка израсходована (реальный приз) → колесо заблокировано
    var bonus = false;               // выпал «Ещё разок» → разрешён один доп. прокрут

    function gateOk() { return validEmail(emailEl.value) && consentEl.checked; }
    // Жёлтая кнопка (opacity 60%) пока гейт закрыт; фиолетовая — когда можно крутить.
    function syncBtn() {
      if (spinning || done || captured) return;
      var ready = gateOk();
      btn.disabled = !ready;
      btn.classList.toggle('gw-submit-active', ready);
    }
    emailEl.addEventListener('input', function () { errEl.textContent = ''; syncBtn(); });
    consentEl.addEventListener('change', function () { errEl.textContent = ''; syncBtn(); });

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
          done = true; btn.disabled = true; btn.classList.remove('gw-submit-active');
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
        syncBtn();
      });
    }

    function doSpin() {
      if (spinning) return;
      spinning = true;
      btn.disabled = true;
      btn.classList.remove('gw-submit-active');
      result.className = 'gw-result';
      result.innerHTML = '';

      var idx = pickWeighted(prizes, rnd());
      var turns = 5 + Math.floor(rnd() * 3);           // 5–7 полных оборотов
      var jitter = (rnd() - 0.5) * seg * 0.7;           // не робот: ±0.35 сектора, стрелка остаётся внутри
      var base = targetRotation(idx, n, turns) + jitter;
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
      var idx = sectorAtPointer(spent, n);
      var prize = prizes[idx];
      showResult(prize);
      onWin(prize, idx);
      // «Ещё разок» → бонус-прокрут (попытка не израсходована); иначе колесо заблокировано.
      if (prize.respin) { bonus = true; done = false; btn.disabled = false; btn.classList.add('gw-submit-active'); }
      else { bonus = false; done = true; btn.disabled = true; btn.classList.remove('gw-submit-active'); sendPrize(prize); }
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
          '<div class="gw-success-wrap">' +
            '<div class="gw-success-title">Приз отправлен на почту</div>' +
            '<div class="gw-success-note">Промокод уже летит на ' + esc(emailEl.value.trim()) + ' — проверьте входящие.</div>' +
            '<div class="gw-prize">' + esc(prize.label) + '</div>' +
          '</div>';
      }).catch(fallback);
    }

    function hideForm() {
      lead.hidden = true;
      titleEl.hidden = true;
      subEl.hidden = true;
    }

    function showResult(prize) {
      if (!prize.code) { // «пустой» сектор (напр. «Ещё разок») — форма остаётся, кнопку не прячем
        result.className = 'gw-result';
        result.innerHTML = '';
        subEl.textContent = prize.label + ' — крутаните снова';
        return;
      }
      hideForm();
      result.className = 'gw-result gw-show';
      // Демо без бэка — показываем код (письма не будет). Прод — код прячем, уходит письмом.
      if (endpoint === false) { showCode(prize, 'Промокод скопируется по клику'); return; }
      result.innerHTML =
        '<div class="gw-success-wrap">' +
          '<div class="gw-success-title">Поздравляем!</div>' +
          '<div class="gw-success-note">Отправляем ваш приз на ' + esc(emailEl.value.trim()) + '…</div>' +
          '<div class="gw-prize">' + esc(prize.label) + '</div>' +
        '</div>';
    }

    // Показать промокод на экране (демо или фолбэк, если письмо не дошло — чтобы не потерять приз).
    function showCode(prize, hint) {
      hideForm();
      result.className = 'gw-result gw-show';
      result.innerHTML =
        '<div class="gw-success-wrap">' +
          '<div class="gw-success-title">Ваш приз</div>' +
          '<div class="gw-success-note">' + esc(hint) + '</div>' +
          '<div class="gw-prize gw-code" role="button" tabindex="0" title="Нажмите, чтобы скопировать">' +
            esc(prize.label) + '<br>' + esc(prize.code) + '</div>' +
        '</div>';
      var codeEl = result.querySelector('.gw-code');
      var noteEl = result.querySelector('.gw-success-note');
      function copy() {
        var mark = function () {
          codeEl.classList.add('gw-copied');
          noteEl.textContent = 'Скопировано';
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(prize.code).then(mark, function () {});
        } else { mark(); } // нет Clipboard API — просто подсветим, код виден
      }
      codeEl.addEventListener('click', copy);
      codeEl.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copy(); } });
    }

    lead.addEventListener('submit', function (e) { e.preventDefault(); onSpin(); });
    return { spin: onSpin, prizes: prizes };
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

    var overlay = document.createElement('div');
    overlay.className = 'gw-modal-overlay';
    // Обёртка держит место под масштаб: колесо торчит влево, крестик — вверх.
    var wrap = document.createElement('div');
    wrap.className = 'gw-fit';
    // Масштаб на общей рамке 840×580, чтобы вместе с баннером сжимались
    // вылет колеса влево и крестик сверху — иначе на узком экране их срезает.
    var scaler = document.createElement('div');
    scaler.className = 'gw-scaler';
    var card = document.createElement('div');
    card.className = 'gw-modal-card';
    scaler.appendChild(card);
    wrap.appendChild(scaler);
    overlay.appendChild(wrap);
    document.body.appendChild(overlay);

    var prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden'; // фон не скроллится под модалкой

    // 840×580 — габарит композиции (крестик сверху, колесо слева от баннера 650×400).
    function fit() {
      var s = Math.min(1, (window.innerWidth - 16) / 840, (window.innerHeight - 16) / 580);
      if (s < 0.34) s = 0.34;
      wrap.style.width = Math.round(840 * s) + 'px';
      wrap.style.height = Math.round(580 * s) + 'px';
      scaler.style.transform = 'scale(' + s.toFixed(4) + ')';
    }
    fit();

    function close() {
      overlay.classList.remove('gw-open');
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', fit);
      setTimeout(function () { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }, 280);
      if (opts.onClose) opts.onClose();
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); }); // клик по фону
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', fit);

    var api = mount(card, opts);
    var closeBtn = document.createElement('button');
    closeBtn.className = 'gw-close';
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Закрыть');
    card.appendChild(closeBtn);
    closeBtn.addEventListener('click', close);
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
      return popup(merged);
    }
    if (!root.fetch) return show(null);
    root.fetch(base + '/wheel-config')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(show, function () { show(null); });
    return null; // попап откроется асинхронно, когда придёт конфиг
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
