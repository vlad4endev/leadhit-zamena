/* groster.me — универсальный загрузчик-трекер (аналог track.leadhit.io/track.js).
 *
 * Идея LeadHIT: клиент вставляет ОДИН тонкий тег с идентификатором кабинета, а вся
 * логика живёт на сервере в track.js. Тег на сайте не меняется — трекер правится тут.
 *
 * Подключение (один тег, аналог lh_clid у LeadHIT):
 *   <script>
 *     window.grConfig = { clid: 'ВАШ_ID', wheel: true };
 *     (function(){ var s=document.createElement('script'); s.async=true;
 *       s.src='https://hit.groster.me/track.js?ver='+Math.floor(Date.now()/1e8);
 *       var f=document.getElementsByTagName('script')[0]; f.parentNode.insertBefore(s,f); })();
 *   </script>
 *
 * Что делает автоматически (в отличие от «намеренно тупого» trigger.js, который сайт
 * кормит руками):
 *   1. Грузит trigger.js и инициализирует groster (session-ping корзины).
 *   2. autoform (деф. вкл): ловит submit форм и вытаскивает email → groster.identify({email}).
 *      Согласие на письма шлём только если отмечена галочка рассылки (marketingAgreement).
 *      Галочки политики и обработки ПД согласием на письма не считаются (152-ФЗ).
 *   3. wheel (деф. выкл): грузит wheel.js и открывает попап колеса.
 *      Рубильник в админке («Колесо включено») главнее тега: enabled:false —
 *      не грузим виджет и прячем баннер .grw-banner на витрине.
 *   4. datalayer (деф. вкл): дренит window.grDataLayer → cart()/identify(). Состав корзины
 *      из вёрстки НЕ скрейпим (хрупко) — сайт пушит его сам (docs/site_integration.md).
 *   5. ga4 (деф. вкл): читает ecommerce-события GA4/GTM из window.dataLayer, если они на
 *      сайте уже есть → корзина без единой строки кода на витрине. Явный пуш в grDataLayer
 *      старше: как только сайт сказал состав сам, адаптер замолкает.
 *   6. заказы (ТЗ 2): событие purchase из той же GA4-разметки → groster.order() с номером
 *      заказа и суммой. Нет GA4 — витрина пушит { event:'order', ... } сама.
 *      Страница /thank?order=… дополнительно читает заказ магазина и шлёт номер как в 1С.
 *
 * clid: сейчас бэкенд однотенантный — clid принимается, но не влияет на маршрутизацию.
 * ponytail: мультитенант по clid добавим, когда появится второй клиент (YAGNI).
 */
(function (root) {
  'use strict';

  // --- Чистые функции (node-тестируемые, см. scripts/test_track.js) ---

  var EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/; // тот же смысл, что valid_email на бэке

  function isEmail(v) {
    return !!v && EMAIL_RE.test(String(v).trim()) && String(v).length <= 254;
  }

  // Колесо выключено в админке только при явном enabled:false (см. wheel.js).
  function wheelOff(cfg) {
    return !!(cfg && cfg.enabled === false);
  }

  // Достаём email из полей формы. fields: [{type,name,id,placeholder,autocomplete,value}].
  // Приоритет: type=email → autocomplete=email → «почтовое» имя/id/placeholder → любое
  // поле со значением-email. Возвращает нормализованный email или null.
  function findEmail(fields) {
    fields = fields || [];
    var hinted = null, anyValid = null;
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i] || {};
      var v = String(f.value == null ? '' : f.value).trim();
      if (!isEmail(v)) continue;
      anyValid = anyValid || v;
      var type = String(f.type || '').toLowerCase();
      var ac = String(f.autocomplete || '').toLowerCase();
      var tag = (String(f.name || '') + ' ' + String(f.id || '') + ' ' +
                 String(f.placeholder || '')).toLowerCase();
      if (type === 'email' || ac === 'email') return v;               // самый надёжный сигнал
      if (!hinted && /mail|почт|e-?mail/.test(tag)) hinted = v;        // намёк по имени поля
    }
    return hinted || anyValid || null; // hinted важнее «случайного» валидного значения
  }

  // Маппер события dataLayer → вызов groster. Возвращает {call,...} или null (мусор).
  // Контракт для кастомной витрины (пуш в window.grDataLayer):
  //   { event:'cart', items:[{product_id,category_id,price,qty}] }  → groster.cart(items)
  //   { event:'clear' }                                             → groster.cart([])
  //   { event:'identify', user_id, email, consent }                 → groster.identify(...)
  //   { event:'order', order_id, total, items }                     → groster.order(...)
  function normEvent(e) {
    if (!e || typeof e !== 'object') return null;
    if (e.event === 'cart') return { call: 'cart', items: Array.isArray(e.items) ? e.items : [] };
    if (e.event === 'clear') return { call: 'cart', items: [] };
    if (e.event === 'order') return { call: 'order', order: e };
    if (e.event === 'identify') {
      var ids = {};
      if (e.user_id != null) ids.user_id = e.user_id;
      if (e.email != null) ids.email = e.email;
      if (e.consent != null) ids.consent = e.consent;
      return { call: 'identify', ids: ids };
    }
    return null;
  }

  // --- Адаптер GA4/GTM: используем разметку, которая на витрине уже есть ---
  // Битрикс, Woo, Shopify, любая GTM-разметка электронной торговли пушат ecommerce-события
  // GA4 в window.dataLayer. Читаем их — тогда витрине не нужно писать ни строки под нас.
  // Состав корзины GA4 не отдаёт целиком, поэтому копим его сами: add/remove — дельты,
  // view_cart/begin_checkout — полный снапшот (перезаписывает состояние), purchase — очистка.
  var GA4_KIND = {
    add_to_cart: 'add', remove_from_cart: 'remove',
    view_cart: 'set', begin_checkout: 'set', purchase: 'clear',
  };

  // Событие бывает объектом ({event, ecommerce:{items}}) и gtag-массивом
  // (['event','add_to_cart',{items}]). Возвращает {kind, items} или null (не про корзину).
  function ga4Event(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var name, payload;
    if (typeof raw.length === 'number' && raw[0] === 'event') {
      name = raw[1]; payload = raw[2] || {};            // gtag('event', 'add_to_cart', {...})
    } else {
      name = raw.event; payload = raw.ecommerce || raw; // GTM dataLayer.push({...})
    }
    var kind = GA4_KIND[name];
    if (!kind) return null;
    var src = payload.items || (payload.ecommerce && payload.ecommerce.items) || [];
    var items = [];
    for (var i = 0; i < src.length; i++) {
      var it = src[i] || {};
      // GA4 зовёт id товара item_id; UA-разметка и часть тем — id/item_sku.
      var id = it.item_id != null ? it.item_id : (it.id != null ? it.id : it.item_sku);
      if (id == null || id === '') continue;
      var qty = Number(it.quantity != null ? it.quantity : it.qty) || 1;
      var out = { product_id: String(id), qty: qty };
      if (it.item_category) out.category_id = String(it.item_category);
      var price = Number(it.price);
      if (it.price != null && it.price !== '' && !isNaN(price)) out.price = price;
      items.push(out);
    }
    var out2 = { kind: kind, items: items };
    // purchase несёт саму транзакцию — номер заказа и сумму. Это и есть «код заказа» из
    // ТЗ 2, полученный из готовой разметки: на thank-you page витрине дописывать нечего.
    if (kind === 'clear') {
      var oid = payload.transaction_id != null ? payload.transaction_id : payload.order_id;
      if (oid != null && String(oid).trim() !== '') {
        out2.order = { order_id: String(oid), items: items };
        var val = Number(payload.value);
        if (payload.value != null && payload.value !== '' && !isNaN(val)) out2.order.total = val;
      }
    }
    return out2;
  }

  function copyItem(i) {
    var o = { product_id: i.product_id, qty: i.qty };
    if (i.category_id != null) o.category_id = i.category_id;
    if (i.price != null) o.price = i.price;
    return o;
  }

  // Чистый редьюсер по УЖЕ разобранному событию. Отдельно от applyGa4, потому что
  // installGa4 разбирает событие один раз: ему нужен ещё и заказ из purchase.
  function reduceGa4(state, e) {
    if (e.kind === 'clear') return [];
    if (e.kind === 'set') return e.items;
    var out = (state || []).map(copyItem);
    for (var i = 0; i < e.items.length; i++) {
      var it = e.items[i], hit = null;
      for (var j = 0; j < out.length; j++) {
        if (out[j].product_id === it.product_id) { hit = out[j]; break; }
      }
      if (e.kind === 'add') {
        if (hit) hit.qty += it.qty;
        else out.push(copyItem(it));
      } else if (hit) {
        hit.qty -= it.qty;
        if (hit.qty <= 0) out.splice(out.indexOf(hit), 1);
      }
    }
    return out;
  }

  // Чистый редьюсер: (состояние, сырое событие) → новое состояние или null (не наше).
  function applyGa4(state, raw) {
    var e = ga4Event(raw);
    return e ? reduceGa4(state, e) : null;
  }

  // Галочка рассылки groster.me. Политика и обработка ПД — другие поля, их не считаем.
  function mailingConsent(boxes) {
    boxes = boxes || [];
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i] || {};
      var name = String(b.name || '') + ' ' + String(b.id || '');
      if (/marketingAgreement/i.test(name) && b.checked) return true;
    }
    return false;
  }

  // /thank?order=<uid магазина>. Сам uid в заказ не кладём: в 1С номер другой (поле number).
  function thankOrderUid(href) {
    try {
      var u = new URL(String(href || ''), 'https://groster.me');
      if (!/\/thank\/?$/.test(u.pathname)) return null;
      var id = String(u.searchParams.get('order') || '').trim();
      return id || null;
    } catch (e) {
      return null;
    }
  }

  function rubFromKopecks(v) {
    var n = Number(v);
    if (v == null || v === '' || isNaN(n)) return null;
    return Math.round(n) / 100;
  }

  // Ответ GET /php_api/v1/account/orders/{uid} → тело groster.order(). null — заказа нет.
  function shopOrder(data) {
    if (!data || typeof data !== 'object') return null;
    var src = data.order && typeof data.order === 'object' ? data.order : data;
    var id = src.number != null ? src.number : src.order_id;
    id = String(id == null ? '' : id).trim();
    if (!id) return null;
    var rows = src.products || src.items || [];
    var items = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i] || {};
      if (row.parent) continue;
      var pid = String(row.uuid || row.product_id || '').trim();
      if (!pid) continue;
      var qty = Number(row.quantity != null ? row.quantity : row.qty) || 0;
      var sample = Number(row.sample) || 0;
      var total = Number(row.total_cost);
      var price = null;
      if (row.price != null && row.price !== '' && !isNaN(Number(row.price))) {
        price = rubFromKopecks(row.price);
      } else if (!isNaN(total) && (qty + sample) > 0) {
        price = rubFromKopecks(total / (qty + sample));
      }
      if (qty > 0) items.push({ product_id: pid, qty: qty, price: price == null ? 0 : price });
      if (sample > 0) items.push({ product_id: pid, qty: sample, price: price == null ? 0 : price });
    }
    var out = { order_id: id, items: items };
    var sum = src.total_cost != null ? src.total_cost : src.total;
    var totalRub = rubFromKopecks(sum);
    if (totalRub != null) out.total = totalRub;
    return out;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      isEmail: isEmail, findEmail: findEmail, normEvent: normEvent,
      ga4Event: ga4Event, applyGa4: applyGa4,
      mailingConsent: mailingConsent, thankOrderUid: thankOrderUid, shopOrder: shopOrder,
      wheelOff: wheelOff,
    };
    return; // под node дальше не идём — браузерной обвязке нужен document
  }

  // --- Браузерная обвязка ---

  var doc = root.document;
  var cfg = root.grConfig || {};

  // Свой тег <script>: нужен и для origin, и для версии (см. VER ниже).
  function selfScript() {
    // currentScript у динамически вставленного тега бывает null → фолбэк: ищем свой src.
    var s = doc.currentScript;
    if (!s) {
      var all = doc.getElementsByTagName('script');
      for (var i = 0; i < all.length; i++) {
        if (/\/track\.js(\?|$)/.test(all[i].src)) { s = all[i]; break; }
      }
    }
    return s || null;
  }
  var SELF = selfScript();

  // Endpoint = origin самого track.js (как LeadHIT берёт track.leadhit.io). Явный
  // grConfig.endpoint важнее — на случай, если тег и API на разных доменах.
  // Старый хост в уже вставленном теге не используем: wheel-config и пинги идут на текущий.
  var CANONICAL = 'https://hit.groster.me';
  function selfEndpoint() {
    var endpoint = '';
    if (cfg.endpoint) endpoint = String(cfg.endpoint).replace(/\/+$/, '');
    else {
      try { endpoint = SELF ? new URL(SELF.src).origin : ''; } catch (e) { endpoint = ''; }
    }
    try {
      if (endpoint && new URL(endpoint).hostname === 'groster.skypath.fun') return CANONICAL;
    } catch (e) { /* кривой endpoint — отдаём как есть */ }
    return endpoint;
  }
  var ENDPOINT = selfEndpoint();

  // Версия из своего же src (?ver=... в теге витрины) пробрасывается на trigger.js/wheel.js:
  // иначе после деплоя тег обновится, а под-скрипты браузер ещё час отдаст из кэша.
  var VER = (function () {
    try { return SELF ? (new URL(SELF.src).searchParams.get('ver') || '') : ''; } catch (e) { return ''; }
  })();

  function loadScript(path, cb) {
    var s = doc.createElement('script');
    s.async = true;
    s.src = ENDPOINT + path + (VER ? '?ver=' + encodeURIComponent(VER) : '');
    s.onload = function () { if (cb) cb(); };
    s.onerror = function () { /* сеть легла — трекер деградирует молча, сайт не ломаем */ };
    var f = doc.getElementsByTagName('script')[0];
    f.parentNode.insertBefore(s, f);
  }

  // --- Авто-захват email из форм (деанонимизация, 152-ФЗ-safe: без consent) ---

  function fieldsOf(scope) {
    var out = [], nodes = scope.querySelectorAll('input, textarea');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      out.push({
        type: n.type, name: n.name, id: n.id,
        placeholder: n.placeholder, autocomplete: n.autocomplete, value: n.value,
      });
    }
    return out;
  }

  function boxesOf(scope) {
    var out = [], nodes = (scope || doc).querySelectorAll('input[type=checkbox]');
    for (var i = 0; i < nodes.length; i++) {
      out.push({ name: nodes[i].name, id: nodes[i].id, checked: !!nodes[i].checked });
    }
    return out;
  }

  function identifyEmail(email, consent) {
    if (!email || !root.groster) return;
    if (consent) root.groster.identify({ email: email, consent: true });
    else root.groster.identify({ email: email }); // без consent → только идентификация
  }

  function installAutoForm() {
    var lastSent = null;
    var lastConsent = false;
    function capture(scope) {
      var email = findEmail(fieldsOf(scope || doc));
      var consent = mailingConsent(boxesOf(scope || doc));
      if (!email || !root.groster) return;
      if (email === lastSent && consent === lastConsent) return;
      lastSent = email;
      lastConsent = consent;
      identifyEmail(email, consent);
    }
    // Основной сигнал — submit формы (пользователь осознанно отдал данные).
    doc.addEventListener('submit', function (e) {
      if (e.target && e.target.tagName === 'FORM') capture(e.target);
    }, true);
    // Плюс blur email-поля: ловим и до сабмита (частый кейс — уход со страницы оформления).
    doc.addEventListener('blur', function (e) {
      var t = e.target;
      if (t && (t.type === 'email' || String(t.autocomplete).toLowerCase() === 'email')) {
        capture(t.form || doc);
      }
    }, true);
    // Галочка рассылки в форме подписки: согласие приходит отдельно от email.
    doc.addEventListener('change', function (e) {
      var t = e.target;
      if (!t || t.type !== 'checkbox') return;
      if (!/marketingAgreement/i.test(String(t.name || '') + ' ' + String(t.id || ''))) return;
      capture(t.form || doc);
    }, true);
  }

  // --- dataLayer: единый контракт для кастомной витрины ---
  // Сайт пушит события в массив (деф. window.grDataLayer), даже ДО загрузки track.js —
  // очередь дренится на старте. Классический паттерн: переопределяем push().
  // Явный пуш корзины сайтом старше вывода из GA4: если витрина сама говорит состав,
  // адаптер замолкает, чтобы дельты GA4 не боролись со снапшотами сайта.
  var siteOwnsCart = false;

  function installDataLayer(name) {
    var q = root[name] = root[name] || [];
    function process(e) {
      var m = normEvent(e);
      if (!m || !root.groster) return;
      if (m.call === 'cart') { siteOwnsCart = true; root.groster.cart(m.items); }
      else if (m.call === 'order') root.groster.order(m.order);
      else root.groster.identify(m.ids);
    }
    var buffered = q.slice(); // то, что сайт напушил до нас
    q.length = 0;
    q.push = function () {
      for (var i = 0; i < arguments.length; i++) {
        Array.prototype.push.call(q, arguments[i]);
        process(arguments[i]);
      }
      return q.length;
    };
    for (var j = 0; j < buffered.length; j++) process(buffered[j]);
  }

  // Подписка на чужой (GA4/GTM) dataLayer. Массив НЕ трогаем и не чистим — он принадлежит
  // GTM: только оборачиваем push, сохраняя исходное поведение, и разбираем уже накопленное.
  function installGa4(name) {
    var dl = root[name] = root[name] || [];
    var state = [];
    function process(raw) {
      if (!root.groster) return;
      var e = ga4Event(raw);
      if (!e) return;
      // Транзакцию отдаём всегда, даже когда состав корзины ведёт сайт: заказ на сервере
      // идемпотентен по order_id, а потерять покупку дороже, чем прислать её дважды.
      if (e.order) root.groster.order(e.order);
      if (siteOwnsCart) return;
      state = reduceGa4(state, e);
      root.groster.cart(state);
    }
    var origPush = dl.push;
    dl.push = function () {
      var r = origPush.apply(dl, arguments);
      for (var i = 0; i < arguments.length; i++) process(arguments[i]);
      return r;
    };
    for (var j = 0; j < dl.length; j++) process(dl[j]);
  }

  function cookieValue(name) {
    var m = doc.cookie.match(new RegExp('(?:^|; )' + name.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&') + '=([^;]*)'));
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  }

  function shopToken() {
    try {
      var parsed = JSON.parse(cookieValue('auth_tokens') || '');
      return parsed && parsed.accessToken ? String(parsed.accessToken) : '';
    } catch (e) {
      return '';
    }
  }

  // Страница «спасибо»: витрина сама пушит order в grDataLayer, но пуш бывает позже тега.
  // Читаем тот же заказ, что и страница, и шлём номер number — он совпадает с 1С.
  function installThankOrder() {
    var sent = '';
    var tries = 0;
    function pull(uid) {
      if (!root.groster || !root.fetch) return;
      var headers = { Accept: 'application/json' };
      var token = shopToken();
      if (token) headers.Authorization = token;
      root.fetch('/php_api/v1/account/orders/' + encodeURIComponent(uid), {
        credentials: 'include', headers: headers,
      }).then(function (r) {
        if (r.status === 404) return null;
        if (!r.ok) throw new Error('order ' + r.status);
        return r.json();
      }).then(function (data) {
        var order = shopOrder(data);
        if (!order || order.order_id === sent) return;
        sent = order.order_id;
        root.groster.order(order);
      }).catch(function () {
        if (tries < 4) {
          tries += 1;
          root.setTimeout(function () { pull(uid); }, tries * 1500);
        }
      });
    }
    function check() {
      var uid = thankOrderUid(root.location.href);
      if (!uid) return;
      tries = 0;
      pull(uid);
    }
    var last = root.location.href;
    function onNav() {
      if (root.location.href === last) return;
      last = root.location.href;
      check();
    }
    root.addEventListener('popstate', onNav);
    var push = root.history && root.history.pushState;
    var replace = root.history && root.history.replaceState;
    if (push) {
      root.history.pushState = function () {
        var r = push.apply(this, arguments);
        onNav();
        return r;
      };
    }
    if (replace) {
      root.history.replaceState = function () {
        var r = replace.apply(this, arguments);
        onNav();
        return r;
      };
    }
    check();
  }

  // --- Bootstrap ---

  // Метка «сниппет грузит загрузчик»: trigger.js увидит её и не станет авто-инициализироваться
  // сам — параметры (endpoint, интервал, debug) задаём мы строкой ниже.
  root.grLoader = true;

  loadScript('/trigger.js', function () {
    if (root.groster) {
      root.groster.init({ endpoint: ENDPOINT, intervalSec: cfg.interval, debug: cfg.debug });
    }
    if (cfg.autoform !== false) installAutoForm();
    if (cfg.datalayer !== false) installDataLayer(cfg.datalayer || 'grDataLayer');
    // Адаптер GA4 включён по умолчанию (решение владельца): интеграция «из коробки» важнее,
    // чем независимость от чужой разметки. Принятый риск — правка item_id в GTM ломает
    // корзину; ловится диагностикой «товары не из каталога» в админке. Выкл: grConfig.ga4=false.
    var ga4 = cfg.ga4 === undefined ? 'dataLayer' : cfg.ga4;
    if (ga4) installGa4(typeof ga4 === 'string' ? ga4 : 'dataLayer');
    installThankOrder();
  });

  // Колесо и баннер на витрине слушаются рубильника из админки, а не только grConfig.wheel.
  // Тег на groster.me уже стоит с wheel:{delay:15} — без этой проверки выключенная галка
  // ничего не меняла: track.js всё равно грузил wheel.js и открывал попап.
  var wheelUiOff = false;
  function hideWheelUi() {
    wheelUiOff = true;
    var nodes = doc.querySelectorAll('.grw-banner, #grwBanner, .gw-poc, .gw-modal-overlay');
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
    if (!doc.getElementById('gw-hide-wheel-ui')) {
      var st = doc.createElement('style');
      st.id = 'gw-hide-wheel-ui';
      st.textContent = '.grw-banner,#grwBanner,.gw-poc,.gw-modal-overlay{display:none!important;visibility:hidden!important}';
      (doc.head || doc.documentElement).appendChild(st);
    }
    if (root.MutationObserver && !hideWheelUi._obs) {
      hideWheelUi._obs = new MutationObserver(function () {
        if (!wheelUiOff) return;
        var late = doc.querySelectorAll('.grw-banner, #grwBanner, .gw-poc, .gw-modal-overlay');
        for (var j = 0; j < late.length; j++) {
          late[j].setAttribute('hidden', '');
          late[j].style.display = 'none';
        }
      });
      hideWheelUi._obs.observe(doc.documentElement, { childList: true, subtree: true });
    }
  }

  function startWheel() {
    if (wheelUiOff || !cfg.wheel) return;
    loadScript('/wheel.js', function () {
      if (wheelUiOff || !root.grosterWheel) return;
      var w = (cfg.wheel === true) ? {} : cfg.wheel; // wheel:true → дефолты; объект → opts
      // Запоминаем endpoint на виджете: ручной вызов open() (клик по баннеру/кнопке) без
      // аргументов иначе стучался бы за конфигом на домен витрины и брал дефолтные призы.
      root.grosterWheel.endpoint = ENDPOINT;
      var launch = function () {
        if (wheelUiOff) return;
        root.grosterWheel.open({ endpoint: ENDPOINT, onceDays: w.onceDays, force: w.force });
      };
      // delay — секунды до показа. Попап в лицо на первой миллисекунде хуже конверсии
      // и раздражает; дефолт 0 сохранён для обратной совместимости.
      var delay = Number(w.delay) || 0;
      if (delay > 0) root.setTimeout(launch, delay * 1000);
      else launch();
    });
  }

  function bootWheel() {
    var apply = function (wc) {
      if (wheelOff(wc)) {
        hideWheelUi();
        return;
      }
      startWheel();
    };
    if (!root.fetch || !ENDPOINT) {
      apply(null);
      return;
    }
    root.fetch(ENDPOINT + '/wheel-config', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(apply, function () { apply(null); });
  }
  bootWheel();
})(typeof window !== 'undefined' ? window : this);
