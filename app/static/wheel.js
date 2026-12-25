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
 * сектора i на угле (i+0.5)*seg. Стрелка неподвижна справа (90°): подписи идут
 * вдоль радиуса, поэтому выигравший сектор читается горизонтально. Чтобы центр
 * сектора i встал под стрелку, нужно R ≡ 90-(i+0.5)*seg (mod 360).
 * sectorAtPointer — обратная функция (для теста).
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
  // pointerDeg: 0 — стрелка сверху, 90 — справа. turns — полные обороты (>=0).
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

  // Админский рубильник: колесо выключено только при явном enabled:false.
  // Нет поля / нет конфига — считаем включённым, чтобы старый кэш не гасил виджет.
  function wheelOff(cfg) {
    return !!(cfg && cfg.enabled === false);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      pickWeighted: pickWeighted, targetRotation: targetRotation,
      sectorAtPointer: sectorAtPointer, wheelOff: wheelOff,
    };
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

  // Заголовок из админки может содержать акцент <span class="acc">…</span> и <br>; остальное — текст.
  function richText(s) {
    return esc(s)
      .replace(/&lt;span class=&quot;acc&quot;&gt;([\s\S]*?)&lt;\/span&gt;/g, '<span class="gw-acc">$1</span>')
      .replace(/&lt;br\s*\/?&gt;/g, '<br>');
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
  function asset(name) { return assetBase() + '/img/wheel/' + name; }

  // Композиция и цвета — от виджетов LeadHit Гростера (десктоп f409, мобильный f40c).
  function styleText() {
    return `
.gw-root, .gw-modal-card, .gw-poc { font-family:Montserrat,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; }
.gw-root *, .gw-modal-card, .gw-modal-card * { box-sizing:border-box; }
.gw-root{ display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr)); gap:28px; align-items:center; }
.gw-stage{ position:relative; width:min(100%,420px); aspect-ratio:1; margin:0 auto; border-radius:50%; box-shadow:0 0 0 9px rgba(188,57,229,.20), 0 0 0 20px rgba(188,57,229,.09), 0 22px 48px rgba(70,8,100,.34); }
.gw-svg{ width:100%; height:100%; display:block; overflow:visible; }
.gw-wheel{ transform-origin:250px 250px; transition:transform 5s cubic-bezier(.16,.84,.22,1); }
.gw-sector{ transition:opacity .45s ease; }
.gw-wheel.gw-lit .gw-sector:not(.gw-hit){ opacity:.32; }
.gw-label{ font-family:Montserrat,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; font-weight:700; letter-spacing:-.01em; }
.gw-pointer{ position:absolute; top:50%; right:-7%; width:14%; transform:translateY(-50%); transform-origin:82% 50%; z-index:3; filter:drop-shadow(0 4px 7px rgba(60,5,90,.42)); }
.gw-pointer svg{ display:block; width:100%; height:auto; }
.gw-stage.gw-spin .gw-pointer{ animation:gw-tick .13s ease-in-out infinite alternate; }
@keyframes gw-tick{ from{ transform:translateY(-50%) rotate(-5deg); } to{ transform:translateY(-50%) rotate(5deg); } }
.gw-hub{ position:absolute; inset:38.5%; border-radius:50%; background:#fff url("` + asset('win_2.png') + `") center/68% no-repeat; box-shadow:0 0 0 5px rgba(255,255,255,.45), 0 8px 20px rgba(60,5,90,.34); z-index:2; }
.gw-side{ min-width:0; }
.gw-lead{ margin:0; text-align:left; }
.gw-email{ display:block; width:100%; height:54px; margin:0; padding:0 22px; border-radius:27px; font:500 16px Montserrat,sans-serif; color:#2b1038; background:#f7f3f9; border:1.5px solid #e6dcec; outline:none; box-shadow:none; transition:border-color .18s, box-shadow .18s, background .18s; }
.gw-email::placeholder{ color:#85778d; opacity:1; }
.gw-email:focus{ background:#fff; border-color:#bc39e5; box-shadow:0 0 0 4px rgba(188,57,229,.16); }
.gw-email:disabled{ color:#6d5f75; }
.gw-consent{ display:flex; align-items:flex-start; gap:10px; margin:14px 0 0; color:#6d5f75; font-size:12.5px; line-height:1.45; cursor:pointer; }
.gw-consent input{ margin:0; accent-color:#a526cf; width:18px; height:18px; flex:none; cursor:pointer; }
.gw-consent a{ color:#9016b6; text-decoration:underline; text-underline-offset:2px; }
.gw-error{ min-height:18px; margin:6px 0; color:#c2185b; font:600 13px/18px Montserrat,sans-serif; }
.gw-btn{ display:block; width:100%; height:56px; margin:0; padding:0 20px; border:0; border-radius:28px; cursor:pointer; color:#fff; background:linear-gradient(135deg,#cf52f5,#9016b6); font:700 17px Montserrat,sans-serif; box-shadow:0 10px 24px rgba(144,22,182,.34); transition:transform .16s, box-shadow .16s, background .2s; }
.gw-btn:hover:not(:disabled){ transform:translateY(-2px); box-shadow:0 14px 30px rgba(144,22,182,.42); }
.gw-btn:active:not(:disabled){ transform:none; }
.gw-btn:focus-visible, .gw-close:focus-visible, .gw-code:focus-visible, .gw-poc:focus-visible{ outline:3px solid #fecc00; outline-offset:3px; }
.gw-btn:disabled{ cursor:default; background:#efe5f4; color:#7d6589; box-shadow:none; }
.gw-result{ text-align:center; }
.gw-result.gw-show{ margin-top:16px; animation:gw-rise .45s cubic-bezier(.2,.8,.2,1) both; }
@keyframes gw-rise{ from{ opacity:0; transform:translateY(14px); } }
.gw-side.gw-done .gw-lead, .gw-side.gw-done .gw-head{ display:none; }
.gw-side.gw-done{ display:flex; flex-direction:column; justify-content:center; }
.gw-side.gw-done .gw-result{ margin-top:0; }
.gw-won{ font-size:26px; font-weight:700; line-height:1.2; letter-spacing:-.02em; color:#2b1038; }
.gw-won-sub{ margin-top:6px; font-size:15px; color:#6d5f75; }
.gw-prize{ margin:18px 0; padding:22px 16px; border-radius:22px; border:2px dashed #cf7bea; background:linear-gradient(135deg,#fbf0ff,#fff7d6); color:#9016b6; font-size:26px; font-weight:700; line-height:1.2; letter-spacing:-.02em; overflow-wrap:anywhere; }
.gw-code{ display:inline-flex; align-items:center; gap:12px; margin-top:16px; cursor:pointer; padding:14px 18px; border-radius:18px; font:700 18px ui-monospace,Menlo,monospace; color:#9016b6; background:#fbf0ff; border:2px dashed #cf7bea; }
.gw-copy{ font:700 11px/1 Montserrat,sans-serif; color:#fff; background:#9016b6; padding:6px 10px; border-radius:50px; }
.gw-hint{ margin-top:10px; color:#6d5f75; font-size:14px; line-height:1.45; overflow-wrap:anywhere; }
.gw-modal-overlay{ position:fixed; inset:0; z-index:99999; display:flex; padding:28px 16px; overflow:auto; background:rgba(30,12,42,.62); -webkit-backdrop-filter:blur(7px); backdrop-filter:blur(7px); opacity:0; transition:opacity .25s ease; }
.gw-modal-overlay.gw-open{ opacity:1; }
.gw-modal-card{ position:relative; margin:auto; color:#2b1038; }
.gw-close{ position:absolute; top:-10px; right:0; width:40px; height:40px; padding:0; border:0; border-radius:50%; cursor:pointer; background:#fff url("` + asset('close-button.svg') + `") center/13px no-repeat; box-shadow:0 6px 18px rgba(60,5,90,.26); z-index:6; transition:transform .2s; }
.gw-close:hover{ transform:rotate(90deg); }
.gw-m-title{ margin:0 0 8px; padding:0; font:700 26px/1.18 Montserrat,sans-serif; letter-spacing:-.02em; color:#2b1038; text-align:center; text-wrap:balance; }
.gw-m-sub{ margin:0 0 20px; padding:0; font:400 16px/1.4 Montserrat,sans-serif; color:#6d5f75; text-align:center; text-wrap:balance; }
.gw-acc{ color:#a526cf; }
.gw-bits{ position:fixed; inset:0; overflow:hidden; pointer-events:none; z-index:100000; }
.gw-bit{ position:absolute; width:9px; height:14px; border-radius:2px; }
.gw-poc{ position:fixed; right:20px; bottom:100px; z-index:99998; width:64px; height:64px; border:0; padding:0; cursor:pointer; background:transparent center/64px no-repeat; filter:drop-shadow(0 6px 12px rgba(60,5,90,.32)); }
.gw-poc-tip{ position:absolute; right:74px; top:50%; transform:translateY(-50%); white-space:nowrap; background:linear-gradient(135deg,#cf52f5,#9016b6); color:#fff; font:600 13px Montserrat,sans-serif; padding:10px 14px; border-radius:14px; }
@media (min-width:701px){
  .gw-modal-card{ width:min(960px,94vw); }
  .gw-modal-card .gw-root{ --w:min(47vw,480px,84vh); position:relative; grid-template-columns:var(--w) minmax(0,1fr); gap:clamp(20px,4vw,52px); padding:0 clamp(16px,3vw,32px) 0 0; }
  .gw-modal-card .gw-root::before{ content:""; position:absolute; inset:38px 0 38px calc(var(--w) * .42); border-radius:40px; background:#ffd24a url("` + asset('wheel2.jpg') + `") right center/cover no-repeat; box-shadow:0 26px 60px rgba(40,5,60,.34); }
  .gw-modal-card .gw-stage{ width:100%; }
  .gw-modal-card .gw-side{ position:relative; margin:66px 0; padding:30px clamp(18px,2.6vw,30px); background:#fff; border-radius:28px; box-shadow:0 14px 36px rgba(110,60,0,.20); }
}
@media (max-width:700px){
  .gw-modal-overlay{ padding:0; }
  .gw-modal-card{ width:100%; height:max-content; min-height:100%; margin:0; display:flex; padding:48px 16px 24px; background:#ffd84a url("` + asset('mob_dacha.jpg') + `") top center/cover no-repeat; }
  .gw-modal-card .gw-popup-host{ width:100%; margin:auto; }
  .gw-modal-card .gw-root{ grid-template-columns:minmax(0,1fr); gap:36px; }
  .gw-modal-card .gw-stage{ width:min(80vw,42vh,350px); }
  .gw-modal-card .gw-side{ position:relative; width:100%; max-width:440px; margin:0 auto; background:#fff; border-radius:26px; padding:22px 18px; box-shadow:0 14px 36px rgba(110,60,0,.22); }
  .gw-close{ position:fixed; top:10px; right:10px; }
  .gw-m-title{ font-size:23px; }
  .gw-m-sub{ font-size:15px; margin-bottom:16px; }
}
@media (prefers-reduced-motion:reduce){
  .gw-stage.gw-spin .gw-pointer, .gw-result.gw-show{ animation:none; }
  .gw-btn, .gw-close, .gw-sector{ transition:none; }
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

  // Подпись сектора: до двух строк. Число в конце («Скидка 10%») выносим крупно второй
  // строкой, остальное делим поровну. Кегль считаем от длины строки и ширины сектора:
  // секторов из админки может быть до 12, а подписи — любые.
  function labelLines(label, seg) {
    var words = String(label || '').trim().split(/\s+/);
    var last = words[words.length - 1];
    var accent = words.length > 1 && /\d/.test(last);
    var lines = [words.join(' ')];
    if (accent) lines = [words.slice(0, -1).join(' '), last];
    else if (words.length > 1) {
      var best = Infinity;
      for (var i = 1; i < words.length; i++) {
        var a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
        if (Math.max(a.length, b.length) < best) { best = Math.max(a.length, b.length); lines = [a, b]; }
      }
    }
    var LEN = 132;                                                // место вдоль радиуса между втулкой и ободом
    var room = 2 * 105 * Math.tan(Math.min(seg, 90) * Math.PI / 360) * 0.86; // высота у внутреннего края подписи
    var weights = accent ? [1, 1.7] : lines.map(function () { return 1; });
    var sum = weights.reduce(function (x, y) { return x + y; }, 0);
    return lines.map(function (t, k) {
      var cap = (accent ? 21 : 22) * weights[k];
      return { text: t, size: Math.min(cap, LEN / (Math.max(t.length, 1) * 0.66), room / (sum * 1.08) * weights[k]) };
    });
  }

  var uid = 0; // id градиентов: на странице админки могут жить превью и попап одновременно

  function mount(target, opts) {
    opts = opts || {};
    injectStyles();
    var host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) throw new Error('grosterWheel: контейнер не найден');
    var prizes = (opts.prizes && opts.prizes.length) ? opts.prizes : DEFAULT_PRIZES;
    var n = prizes.length, seg = 360 / n;
    var R = 230, CX = 250, CY = 250; // радиус секторов и центр в системе viewBox 500x500
    var rnd = opts.random || Math.random;
    var onWin = opts.onWin || function () {};

    // --- SVG колеса ---
    var svg = el('svg', { viewBox: '0 0 500 500', class: 'gw-svg', 'aria-hidden': 'true' });
    var gid = 'gw' + (++uid);
    svg.innerHTML =
      '<defs><linearGradient id="' + gid + 'r" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#d768fa"/><stop offset="1" stop-color="#7a0f9e"/></linearGradient>' +
      '<radialGradient id="' + gid + 's"><stop offset=".22" stop-color="#3c055a" stop-opacity=".14"/>' +
        '<stop offset=".42" stop-color="#3c055a" stop-opacity="0"/><stop offset=".84" stop-color="#3c055a" stop-opacity="0"/>' +
        '<stop offset="1" stop-color="#3c055a" stop-opacity=".14"/></radialGradient></defs>' +
      '<circle cx="250" cy="250" r="250" fill="url(#' + gid + 'r)"/><circle cx="250" cy="250" r="230" fill="#fff"/>';
    var wheel = el('g', { class: 'gw-wheel' }); // вращаем этот слой
    var sectors = [];
    for (var i = 0; i < n; i++) {
      var a0 = i * seg, mid = a0 + seg / 2;
      var fill = prizes[i].color || (i % 2 ? '#fecc00' : '#bc39e5');
      var g = el('g', { class: 'gw-sector' });
      g.appendChild(el('path', { d: sectorPath(CX, CY, R, a0, a0 + seg), fill: fill, stroke: '#ffffff', 'stroke-width': 2.5 }));
      // Локальная система: ось X идёт от центра к ободу по середине сектора.
      var lab = el('g', { transform: 'rotate(' + (mid - 90).toFixed(2) + ' 250 250)' });
      var lines = labelLines(prizes[i].label, seg);
      var h = lines.reduce(function (sum, l) { return sum + l.size * 1.08; }, 0);
      var y = CY - h / 2;
      lines.forEach(function (l) {
        var t = el('text', {
          x: 388, y: (y + l.size * 0.9).toFixed(1), 'text-anchor': 'middle', class: 'gw-label',
          style: 'font-size:' + l.size.toFixed(1) + 'px', fill: prizes[i].text || textOn(fill),
        });
        t.textContent = l.text;
        lab.appendChild(t);
        y += l.size * 1.08;
      });
      g.appendChild(lab);
      wheel.appendChild(g);
      sectors.push(g);
    }
    for (var d = 0; d < n; d++) { // точки на ободе по границам секторов: видно скорость вращения
      var dot = polar(CX, CY, 240, d * seg);
      wheel.appendChild(el('circle', { cx: dot[0].toFixed(1), cy: dot[1].toFixed(1), r: 4.5, fill: '#ffe07a' }));
    }
    svg.appendChild(wheel);
    svg.appendChild(el('circle', { cx: CX, cy: CY, r: R, fill: 'url(#' + gid + 's)', 'pointer-events': 'none' }));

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
    pointer.innerHTML = '<svg viewBox="0 0 80 56" aria-hidden="true"><path d="M5 28 38 7.9A23 23 0 1 1 38 48.1Z" ' +
      'fill="#5f0c80" stroke="#fff" stroke-width="5" stroke-linejoin="round"/><circle cx="49" cy="28" r="7.5" fill="#fecc00"/></svg>';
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

    var calm = root.matchMedia && root.matchMedia('(prefers-reduced-motion:reduce)').matches;
    var DURATION_MS = opts.durationMs || (calm ? 1 : 5000);
    var POINTER = 90;
    var btnText = btn.textContent;
    // spent — накопленный угол, чтобы всегда крутить «вперёд». На старте под стрелкой центр сектора 0.
    var spinning = false, spent = targetRotation(0, n, 0, POINTER);
    wheel.style.transitionDuration = DURATION_MS + 'ms';
    wheel.style.transform = 'rotate(' + spent.toFixed(2) + 'deg)';
    var captured = false;            // лид уже отправлен → повторные спины без нового POST
    var done = false;                // попытка израсходована (реальный приз) → колесо заблокировано
    var bonus = false;               // выпал «Ещё разок» → разрешён один доп. прокрут

    function gateOk() { return validEmail(emailEl.value) && consentEl.checked; }
    function syncBtn() {
      if (spinning || done) return;
      var ok = captured || gateOk();
      btn.disabled = !ok;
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
      wheel.classList.remove('gw-lit');
      sectors.forEach(function (g) { g.classList.remove('gw-hit'); });
      stage.classList.add('gw-spin');
      side.style.minHeight = side.offsetHeight + 'px'; // результат короче формы — карточка не должна прыгать
      btn.textContent = 'Дождитесь результата';

      var idx = pickWeighted(prizes, rnd());
      var turns = 5 + Math.floor(rnd() * 3);           // 5–7 полных оборотов
      var jitter = (rnd() - 0.5) * seg * 0.7;           // не робот: ±0.35 сектора, стрелка остаётся внутри
      var base = targetRotation(idx, n, turns, POINTER) + jitter;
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
      var idx = sectorAtPointer(spent, n, POINTER);
      var prize = prizes[idx];
      stage.classList.remove('gw-spin');
      sectors[idx].classList.add('gw-hit');
      wheel.classList.add('gw-lit');
      btn.textContent = btnText;
      showResult(prize);
      onWin(prize, idx);
      // «Ещё разок» → бонус-прокрут (попытка не израсходована); иначе колесо заблокировано.
      if (prize.respin) { bonus = true; done = false; btn.disabled = false; }
      else { bonus = false; done = true; btn.disabled = true; side.classList.add('gw-done'); if (!calm) confetti(stage); sendPrize(prize); }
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
        result.querySelector('.gw-hint').textContent = 'Мы отправили вам на почту письмо с подробной информацией.';
      }).catch(fallback);
    }

    function showResult(prize) {
      result.className = 'gw-result gw-show';
      if (!prize.code) { // «пустой» сектор (напр. «Ещё разок»)
        result.innerHTML = '<div class="gw-won">' + esc(prize.label) + '</div>' +
          '<div class="gw-hint">Крутаните ещё раз 🎡</div>';
        return;
      }
      // Демо без бэка — показываем код (письма не будет). Прод — код прячем, уходит письмом.
      if (endpoint === false) { showCode(prize, 'Промокод скопируется по клику'); return; }
      result.innerHTML =
        '<div class="gw-won">Поздравляем!</div><div class="gw-won-sub">Ваш выигрыш</div>' +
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

  // Разлёт конфетти из центра колеса. Свой слой с overflow:hidden: иначе падающие кусочки
  // растягивают попап и мигает полоса прокрутки.
  function confetti(stage) {
    if (!stage.animate) return;
    var box = stage.getBoundingClientRect();
    var layer = document.createElement('div');
    layer.className = 'gw-bits';
    document.body.appendChild(layer);
    setTimeout(function () { layer.remove(); }, 2300);
    var colors = ['#fecc00', '#bc39e5', '#ffffff', '#ff7ac6', '#7b5cff'];
    for (var i = 0; i < 36; i++) {
      (function (bit) {
        var a = Math.random() * Math.PI * 2, r = 140 + Math.random() * 190;
        var x = Math.cos(a) * r, y = Math.sin(a) * r;
        bit.className = 'gw-bit';
        bit.style.background = colors[i % colors.length];
        bit.style.left = box.left + box.width / 2 + 'px';
        bit.style.top = box.top + box.height / 2 + 'px';
        layer.appendChild(bit);
        bit.animate([
          { transform: 'translate(-50%,-50%) scale(.4)', opacity: 1 },
          { transform: 'translate(' + x + 'px,' + y + 'px) rotate(' + r * 2 + 'deg)', opacity: 1, offset: .55, easing: 'ease-in' },
          { transform: 'translate(' + x * 1.1 + 'px,' + (y + 150) + 'px) rotate(' + r * 4 + 'deg)', opacity: 0 },
        ], { duration: 1500 + Math.random() * 700, easing: 'cubic-bezier(.1,.8,.3,1)', fill: 'forwards' });
      })(document.createElement('i'));
    }
  }

  // Колесо выключили в админке: прячем попап, мобильный ярлык и баннер на витрине.
  var wheelUiOff = false;
  function hideWheelUi() {
    wheelUiOff = true;
    var nodes = document.querySelectorAll('.grw-banner, #grwBanner, .gw-poc, .gw-modal-overlay');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n.classList.contains('gw-modal-overlay') || n.classList.contains('gw-poc')) {
        if (n.parentNode) n.parentNode.removeChild(n);
      } else {
        n.setAttribute('hidden', '');
        n.style.display = 'none';
        n.setAttribute('aria-hidden', 'true');
      }
    }
    if (!document.getElementById('gw-hide-wheel-ui')) {
      var st = document.createElement('style');
      st.id = 'gw-hide-wheel-ui';
      st.textContent = '.grw-banner,#grwBanner,.gw-poc,.gw-modal-overlay{display:none!important;visibility:hidden!important}';
      (document.head || document.documentElement).appendChild(st);
    }
    try { document.body.style.overflow = ''; } catch (e) { /* no-op */ }
  }

  function wheelConfigBase(opts) {
    opts = opts || {};
    if (opts.endpoint === false) return '';
    if (opts.endpoint) return String(opts.endpoint).replace(/\/+$/, '');
    if (root.grosterWheel && root.grosterWheel.endpoint) {
      return String(root.grosterWheel.endpoint).replace(/\/+$/, '');
    }
    try {
      var scripts = document.getElementsByTagName('script');
      for (var i = scripts.length - 1; i >= 0; i--) {
        if (/\/wheel\.js(\?|$)/.test(scripts[i].src || '')) {
          return new URL(scripts[i].src, document.baseURI).origin;
        }
      }
    } catch (e) { /* no-op */ }
    return '';
  }

  // Попап-оверлей: колесо всплывает поверх сайта (адаптивно), а не отдельной страницей.
  // opts те же, что у mount (endpoint/onWin/prizes/random) + title/subtitle/onceDays/force/onClose.
  function popup(opts) {
    opts = opts || {};
    if (wheelUiOff) return null;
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
    card.className = 'gw-modal-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', 'Колесо фортуны');
    var title = opts.title || 'Испытайте удачу и выиграйте приз!';
    var sub = opts.subtitle || 'Введите свой e-mail и вращайте колесо!';
    // Мобильный виджет LeadHit короче: конфиг один, тексты на узком экране свои.
    if (mobile && title === 'Испытайте удачу и выиграйте приз!') title = 'Испытайте удачу';
    if (mobile && sub === 'Введите свой e-mail и вращайте колесо!') sub = 'Введите почту и крутите колесо';
    card.innerHTML =
      '<button class="gw-close" type="button" aria-label="Закрыть"></button>' +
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

    var api = mount(card.querySelector('.gw-popup-host'), opts);
    if (api.side) {
      var head = document.createElement('div');
      head.className = 'gw-head';
      var subHtml = richText(sub);
      if (!mobile && sub === 'Введите свой e-mail и вращайте колесо!') {
        subHtml = 'Введите свой e-mail<br>и вращайте колесо!';
      }
      head.innerHTML = '<h2 class="gw-m-title">' + richText(title) + '</h2><p class="gw-m-sub">' + subHtml + '</p>';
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
      // force:true с баннера тоже не открывает колесо: выключено в админке — на сайте пусто.
      if (wheelOff(cfg)) {
        hideWheelUi();
        return null;
      }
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
    if (wheelUiOff) return null;
    if (!root.fetch) return show(null);
    root.fetch(base + '/wheel-config', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(show, function () { show(null); });
    return null; // попап откроется асинхронно, когда придёт конфиг
  }

  function showLauncher(opts) {
    if (wheelUiOff) return;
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

  // Даже без авто-открытия прячем баннер витрины, если колесо выключено в админке.
  (function syncEnabled() {
    var base = wheelConfigBase();
    if (!base || !root.fetch) return;
    root.fetch(base + '/wheel-config', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (cfg) { if (wheelOff(cfg)) hideWheelUi(); }, function () { /* сеть — не прячем */ });
  })();
})(typeof window !== 'undefined' ? window : this);
