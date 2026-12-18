import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { logInfo, logWarn, logError } from '../logger';
import { STATUS } from '../status';
import { K } from '../storageKeys';

// Маркер мережевої помилки в тексті логу — ЄДИНЕ джерело (#50): телеметрія рахує
// «Таймаути» саме за ним (telemetry.isNetError). Міняється тут → міняється і там.
export const NET_ERROR_MARK = 'помилка мережі';

// Адреса бекенду береться з QR-коду (зберігається в localStorage під час логіну).
// Пріоритет: QR (localStorage) → VITE_API_URL (.env, dev-дефолт) → хардкод-фолбек.
// Підказки для емулятора (10.0.2.2) і реального пристрою (LAN IP) — у README.
const DEFAULT_API = import.meta.env.VITE_API_URL || 'http://10.0.2.2:3000/api';

const apiUrl = () => localStorage.getItem(K.apiUrl) || DEFAULT_API;
const deviceId = () => localStorage.getItem(K.deviceId) || '';
const token = () => localStorage.getItem(K.token) || '';

// Заголовки: X-Device-Id — ідентифікатор пристрою (за ним 1С фільтрує дані),
// Authorization: Bearer — секретний токен (видається в /auth в обмін на код прив'язки).
const h = (extra = {}) => {
    const headers = { ...extra };
    const d = deviceId();
    if (d) headers['X-Device-Id'] = d;
    // Токен носимо в X-Auth-Token, а НЕ в Authorization: заголовок Authorization 1С
    // перехоплює для автентифікації до ІБ (Bearer там → 401 ще до обробника сервісу).
    const tk = token();
    if (tk) headers['X-Auth-Token'] = tk;
    // #26: мова інтерфейсу → бекенд локалізує message-рядки (uk/ru/en).
    const lang = localStorage.getItem(K.lang);
    if (lang) headers['Accept-Language'] = lang;
    // #42: пасивна телеметрія — 1С тротльовано оновлює активність/версію пристрою.
    if (typeof __APP_VERSION__ !== 'undefined') headers['X-App-Version'] = __APP_VERSION__;
    return headers;
};

// #40: 401 на запит, надісланий із ПОТОЧНИМ токеном, означає що токен відкликано на
// сервері (перегенерація коду прив'язки) — детермінований сигнал «пристрій відв'язано».
// 401 від запиту зі старим токеном (гонка при перелогіні) ігнорується. App реєструє
// обробник, який виводить на екран входу.
let onAuthReject = null;
export const setOnAuthReject = (fn) => { onAuthReject = fn; };
const maybeAuthReject = (sentToken) => {
    if (sentToken && sentToken === token() && onAuthReject) onAuthReject();
};

// #66 Хард-гейт: бекенд відхиляє застарілий додаток кодом 426 (X-App-Version < minAppVersion).
// Повідомляємо App (показати банер «оновіть додаток») і кидаємо типізовану помилку, щоб виклик
// не розпарсив тіло 426 як дані (інакше — загальна помилка завантаження). /health не гейтиться,
// тож каскад сумісності показує той самий банер і без цього шляху.
let onAppTooOld = null;
export const setOnAppTooOld = (fn) => { onAppTooOld = fn; };

// fetch із таймаутом — без нього недоступний бекенд висить до системного TCP-таймауту
// (~30 с) і офлайн виявляється надто пізно.
// Таймаут АДАПТИВНИЙ, per-ендпоінт: бойова 1С відповідає легітимно довго (велика
// історія замовлень — TTFB 20+ с), і фіксована стеля обривала такі запити назавжди.
// Запас = остання успішна TTFB × 3 (не менше базових 25 с, не більше 120 с); після
// таймауту оцінка піднімається до чинного таймауту — наступна спроба дістає більше
// часу (25 → 75 → 120 с), а успіх калібрує оцінку назад до реальної швидкості.
// Оцінки переживають перезапуск (localStorage; чистяться разом з даними пристрою).
const TIMEOUT = 25000;      // базовий (він же мінімум)
const TIMEOUT_MAX = 120000; // стеля — довше не чекаємо ніколи
const netTimes = (() => { try { return JSON.parse(localStorage.getItem(K.netTimes)) || {}; } catch { return {}; } })();
const saveNetTimes = () => { try { localStorage.setItem(K.netTimes, JSON.stringify(netTimes)); } catch { /* не критично */ } };
const timeoutFor = (path) => Math.min(Math.max(TIMEOUT, (netTimes[path] || 0) * 3), TIMEOUT_MAX);
// Шлях без хоста — для компактного логу (метод + ендпоінт, без секретів у query немає).
const shortPath = (url) => { try { return new URL(url).pathname; } catch { return url; } };

// Лічильник запитів (#69): усе, крім /health (пінг/компат — не показник активності).
// Персистентний (переживає перезапуск); їде в снапшоті телеметрії полем requests,
// після успішного відправлення зменшується на надіслане (consumeRequestCount).
const countRequest = (path) => {
    if (path === '/health') return;
    try { localStorage.setItem(K.reqCount, String(pendingRequestCount() + 1)); } catch { /* квота — лічильник не критичний */ }
};
export const pendingRequestCount = () => parseInt(localStorage.getItem(K.reqCount), 10) || 0;
export const consumeRequestCount = (n) => {
    try { localStorage.setItem(K.reqCount, String(Math.max(0, pendingRequestCount() - n))); } catch { /* не критично */ }
};
const tfetch = async (url, opts = {}, timeout) => {
    const method = (opts.method || 'GET').toUpperCase();
    const path = shortPath(url);
    countRequest(path); // #69: рахуємо спроби (і таймаути) — це теж навантаження на сервер
    const limit = timeout || timeoutFor(path); // явний аргумент (пінг) не адаптується
    const ctrl = new AbortController();
    const id = setTimeout(() => ctrl.abort(), limit);
    const started = Date.now();
    try {
        const res = await fetch(url, { ...opts, signal: ctrl.signal });
        const ms = Date.now() - started;
        if (!timeout) { netTimes[path] = ms; saveNetTimes(); }
        (res.ok ? logInfo : logWarn)(`${method} ${path} → ${res.status}`, `${ms}ms`);
        // #87: на пристрої res.url — адреса перехоплювача CapacitorHttp, тож журнал показував
        // /_capacitor_http_interceptor_ замість ендпоінта. Несемо справжній шлях на відповіді.
        res.vendoPath = path;
        // authReject:false — запит не бере участі в детекторі відв'язки (#40): 401 такого
        // запиту може означати не відкликаний токен, а відсутнє право на метод у 1С
        // (телеметрія на старішій конфігурації) — з сесії за це не викидаємо.
        if (res.status === 401 && opts.authReject !== false) maybeAuthReject(opts.headers && opts.headers['X-Auth-Token']);
        if (res.status === 426) { if (onAppTooOld) onAppTooOld(); const err = new Error('app_too_old'); err.appTooOld = true; throw err; }
        return res;
    } catch (e) {
        if (e && e.appTooOld) throw e; // #66 не мережева помилка — не логуємо як таймаут/ескалацію
        const aborted = e && e.name === 'AbortError';
        // Позначка «мережевий збій» для викликача (як appTooOld вище): doSync за нею
        // відрізняє офлайн від відмови сервера, щоб не рахувати його помилкою додатка.
        if (e && typeof e === 'object') e.net = true;
        if (aborted && !timeout) { netTimes[path] = limit; saveNetTimes(); } // ескалація на наступну спробу
        logError(`${method} ${path} → ${NET_ERROR_MARK}`, aborted ? `таймаут ${limit}ms` : String(e && e.message || e));
        throw e;
    } finally {
        clearTimeout(id);
    }
};

// #81: не-JSON відповідь (сторінка проксі, заглушка тунелю, портал автентифікації)
// падала як «Unexpected token '<'» — з такого тексту неможливо зрозуміти, що сервер
// узагалі не наш. Розбираємо тіло самі: логуємо початок відповіді (у журнал пристрою)
// і кидаємо зрозумілу помилку — вона ж потрапляє в історію синхронізацій.
// quiet — не писати в журнал (для телеметрії): її власний збій, залогований як помилка,
// смикає хук телеметрії, той шле новий снапшот, той знову падає — самопідтримний шторм.
export const NOT_JSON_MARK = 'сервер повернув не JSON';
// Помилка 1С приходить XML-винятком, де причина лежить у <descr> (напр. «Вичерпано час
// очікування сеансу»). Без цього в журнал ішли перші 120 символів XML — службовий
// xml-stylesheet, з якого причини не видно (#87).
const descrFromXml = (text) => (/<descr[^>]*>([^<]+)<\/descr>/.exec(text) || [])[1];

const asJson = async (res, quiet = false) => {
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch (e) {
        const descr = descrFromXml(text);
        const head = text.trim().slice(0, 120).replace(/\s+/g, ' ');
        // Порожнє тіло — окремий випадок: це не «чужа сторінка», а обрив або метод,
        // який нічого не повернув; плутати їх у журналі означає шукати не там.
        const what = descr ? `сервер відмовив: ${descr}` : (head ? NOT_JSON_MARK : 'сервер повернув порожню відповідь');
        const where = res.vendoPath || shortPath(res.url || '');
        if (!quiet) logError(`${where} → ${what}`, `HTTP ${res.status}${!descr && head ? `; початок: ${head}` : ''}`);
        throw new Error(descr ? what : (head ? `${NOT_JSON_MARK} (можливо, сторінка проксі або тунелю)` : what));
    }
};

// Обмін одноразового коду прив'язки на bearer-токен. Токен зберігаємо локально —
// далі ним підписуються всі запити (див. h()). На цьому етапі токена ще немає,
// тому Authorization не шлемо.
export const auth = async (devId, pairingCode) => {
    const res = await tfetch(`${apiUrl()}/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(devId ? { 'X-Device-Id': devId } : {}) },
        body: JSON.stringify({ deviceId: devId || deviceId(), pairingCode }),
    });
    const data = await asJson(res);
    if (data.success && data.token) localStorage.setItem(K.token, data.token);
    return data;
};

// ids (#56) — необов'язковий масив GUID: лише вказані товари (точкове оновлення
// після синхронізації). Без ids — весь каталог пристрою.
export const fetchProducts = async (ids) =>
    asJson(await tfetch(`${apiUrl()}/products${Array.isArray(ids) && ids.length ? `?ids=${ids.map(encodeURIComponent).join(',')}` : ''}`, { headers: h() }));

export const fetchCustomers = async () =>
    asJson(await tfetch(`${apiUrl()}/customers`, { headers: h() }));

export const fetchCategories = async () =>
    asJson(await tfetch(`${apiUrl()}/categories`, { headers: h() }));

// Папки контрагентів (#64) — [{ id, name, parentId }], для дерева на екрані «Клієнти»
// й у вибірнику замовлення. Плоский список, як /categories.
export const fetchCustomerGroups = async () =>
    asJson(await tfetch(`${apiUrl()}/customer-groups`, { headers: h() }));

// Товари, які контрагент уже замовляв за всю історію (#62) — масив GUID. У 1С джерело —
// обороти регістра ЗаказыПокупателей (не обмежені глибиною історії, як /orders). Викликач
// має толерувати не-масив (404 для невідомого контрагента → { success:false }).
export const fetchOrderedProducts = async (customerId) =>
    asJson(await tfetch(`${apiUrl()}/customers/${encodeURIComponent(customerId)}/ordered-products`, { headers: h() }));

// Доступні типи цін пристрою (для селектора в каталозі): [{ id, name, default }].
export const fetchPriceTypes = async () =>
    asJson(await tfetch(`${apiUrl()}/price-types`, { headers: h() }));

// Завантажити захищене бінарне зображення за відносним шляхом API (напр. поле Product.img
// = "/products/{id}/image") і повернути blob-URL для <img src>. Заголовки (X-Device-Id +
// bearer) додаються, бо ендпоінт захищений і голий <img src> не пройшов би. null — якщо
// немає (404). Викликач має зробити URL.revokeObjectURL(url) при розмонтуванні.
export const fetchAuthedBlob = async (relPath) => {
    const blob = await fetchAuthedBlobRaw(relPath);
    return blob ? URL.createObjectURL(blob) : null;
};

// base64 → Blob (для бінарних відповідей CapacitorHttp на нативі).
const base64ToBlob = (b64, type) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: type || 'application/octet-stream' });
};

// Сирий Blob (для кешу в IndexedDB — imageCache). null при помилці/404.
// На нативі (CapacitorHttp) патчений fetch НЕ повертає коректний blob для бінарних
// відповідей, тому беремо нативний CapacitorHttp.get з responseType:'blob' (base64) і
// конвертуємо. У вебі/dev — звичайний fetch.
export const fetchAuthedBlobRaw = async (relPath) => {
    try {
        const url = `${apiUrl()}${relPath}`;
        if (Capacitor.isNativePlatform()) {
            // CapacitorHttp іде повз tfetch, тож логуємо тут у тому ж форматі («GET шлях →
            // статус», ms) — інакше завантаження картинок невидиме в журналі пристрою.
            // Обсяг не страшний: штатно докачуються лише змінені картинки (кеш-перш),
            // повний прохід — один раз після прив'язки.
            const path = shortPath(url);
            countRequest(path); // #69: нативна гілка йде повз tfetch
            const headers = h();
            const started = Date.now();
            const res = await CapacitorHttp.get({ url, headers, responseType: 'blob' });
            const ok = res.status >= 200 && res.status < 300 && !!res.data;
            (ok ? logInfo : logWarn)(`GET ${path} → ${res.status}`, `${Date.now() - started}ms`);
            if (res.status === 401) maybeAuthReject(headers['X-Auth-Token']);
            if (!ok) return null;
            const ct = res.headers && (res.headers['Content-Type'] || res.headers['content-type']);
            return base64ToBlob(res.data, ct);
        }
        const res = await tfetch(url, { headers: h() });
        if (!res.ok) return null;
        return await res.blob();
    } catch (e) {
        // Веб-гілка помилку вже залогувала в tfetch; нативні винятки CapacitorHttp — тут.
        if (Capacitor.isNativePlatform()) logWarn(`GET ${shortPath(`${apiUrl()}${relPath}`)} → мережа`, String(e && e.message || e));
        return null;
    }
};

// Прайс (#88, #89): двокрокова схема. POST будує файл на сервері й повертає JSON з
// ідентифікатором, GET /price/{id} віддає байти. Файл НЕ проходить через JS: на нативі
// його тягне Filesystem.downloadFile одразу в кеш застосунку. Через міст Capacitor
// бінарна відповідь їде base64-рядком, і прайс із фото (десятки МБ) кладе WebView
// разом із промисом, який ніколи не завершується.
// Формування триває довго (обробка 1С по всьому каталогу), тож таймаут явний і великий.
const PRICE_TIMEOUT = 180000;

// Крок 1: побудувати. Повертає { id, format, size }; кидає помилку з текстом від
// бекенда (JSON {message}) або мережеву.
export const buildPriceFile = async (params) => {
    const url = `${apiUrl()}/price`;
    const headers = h({ 'Content-Type': 'application/json' });
    const data = { ...params, deferred: true };
    const path = shortPath(url);
    const started = Date.now();
    if (Capacitor.isNativePlatform()) {
        countRequest(path);
        const res = await CapacitorHttp.post({ url, headers, data, connectTimeout: PRICE_TIMEOUT, readTimeout: PRICE_TIMEOUT });
        const ok = res.status >= 200 && res.status < 300 && res.data && res.data.id;
        (ok ? logInfo : logWarn)(`POST ${path} → ${res.status}`, `${Date.now() - started}ms`);
        if (res.status === 401) maybeAuthReject(headers['X-Auth-Token']);
        if (!ok) throw new Error(priceError(res.data, res.status));
        return res.data;
    }
    const res = await tfetch(url, { method: 'POST', headers, body: JSON.stringify(data) }, PRICE_TIMEOUT);
    if (!res.ok) throw new Error(priceError(await res.text(), res.status));
    return await res.json();
};

// Крок 2: забрати. На нативі пише файл прямо в кеш і повертає його шлях — у JS не
// потрапляє жодного байта; onProgress(отримано, усього) приходить із нативного шару
// (усього = 0, якщо бекенд не дав Content-Length). У вебі файлу на диску немає, тож
// повертаємо Blob — там десятки МБ проблем не створюють.
// Повертає { path } на нативі або { blob } у вебі.
export const fetchBuiltPrice = async (id, fileName, onProgress) => {
    const url = `${apiUrl()}/price/${encodeURIComponent(id)}`;
    const headers = h();
    const path = shortPath(url);
    const started = Date.now();
    if (!Capacitor.isNativePlatform()) {
        const res = await tfetch(url, { headers }, PRICE_TIMEOUT);
        if (!res.ok) throw new Error(priceError(await res.text(), res.status));
        return { blob: await res.blob() };
    }
    countRequest(path);
    const { Filesystem, Directory } = await import('@capacitor/filesystem');
    let listener;
    if (onProgress) listener = await Filesystem.addListener('progress', (e) => onProgress(e.bytes || 0, e.contentLength || 0));
    try {
        const res = await Filesystem.downloadFile({ url, method: 'GET', headers, path: fileName, directory: Directory.Cache, progress: !!onProgress, connectTimeout: PRICE_TIMEOUT, readTimeout: PRICE_TIMEOUT });
        logInfo(`GET ${path} → файл`, `${Date.now() - started}ms`);
        return { path: res.path };
    } catch (e) {
        // downloadFile кидає і на 4xx/5xx, і на мережі — тексту тіла в ньому немає, а
        // повідомлення Java містить повну URL. У лог — як є, користувачу — лише код.
        // HttpURLConnection на 404 кидає FileNotFoundException, чиє повідомлення — сама
        // URL; на решті кодів — «Server returned HTTP response code: N for URL: …».
        const raw = String(e && e.message || e);
        logWarn(`GET ${path} → помилка`, raw);
        const code = /response code: (\d{3})/.exec(raw);
        const bareUrl = /^Error downloading file:\s*https?:\/\/\S+$/.test(raw.trim());
        throw new Error(code ? `HTTP ${code[1]}` : (bareUrl || /FileNotFound/.test(raw) ? 'HTTP 404' : raw.replace(/https?:\/\/\S+/g, '').trim()));
    } finally {
        if (listener) await listener.remove();
    }
};

// Текст помилки прайса: бекенд відповідає JSON {success,message} — показуємо message,
// інакше (HTML від IIS без PassThrough, порожнє тіло) — код статусу.
const priceError = (payload, status) => {
    try {
        const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
        if (data && data.message) return String(data.message);
    } catch { /* не JSON — нижче */ }
    return `HTTP ${status}`;
};

// Основне зображення товару за id (зручний шорткат над fetchAuthedBlob).
export const fetchProductImage = (id) => fetchAuthedBlob(`/products/${id}/image`);

export const fetchOrders = async (startDate, endDate) => {
    let url = `${apiUrl()}/orders`;
    const params = new URLSearchParams();
    if (startDate) params.append('startDate', startDate);
    if (endDate) params.append('endDate', endDate);
    if (params.toString()) url += `?${params.toString()}`;
    return asJson(await tfetch(url, { headers: h() }));
};

// Позиції на дріт у нормалізованому вигляді { productId, qty, price } (ціна-snapshot):
// бекенду не потрібен повний обʼєкт товару (name/img/stock), а 1С читає плоскі ключі.
// Толерує старий формат черги ({ product: {...}, qty }) — чернетки, збережені до оновлення.
const wireItems = (orderItems) => (orderItems || []).map(it => ({
    productId: it.productId ?? it.product?.id,
    qty: it.qty,
    price: it.price ?? it.product?.price ?? 0,
}));

// id — клієнтський GUID замовлення; сервер робить upsert за ним (ідемпотентно).
// baseVersion — токен версії (як ВерсияДанных у 1С), від якої редагували: сервер виявляє
// конфлікт (409), якщо запис відтоді змінився. Відсутній baseVersion = перезаписати.
// deletionMark=false — зняти помітку видалення при upsert (для «перезаписати моє» над
// видаленим на сервері). Якщо не передано — помітку не чіпаємо.
export const createOrder = async (id, orderItems, customerId, total, status = STATUS.NEW, date, baseVersion, deletionMark, priceType, comment) =>
    asJson(await tfetch(`${apiUrl()}/orders`, {
        method: 'POST',
        headers: h({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ id, orderItems: wireItems(orderItems), customerId, total, status, date, baseVersion, ...(deletionMark === false ? { deletionMark: false } : {}), ...(priceType ? { priceType } : {}), ...(comment != null ? { comment } : {}) }),
    }));

// baseVersion — токен версії на момент, коли додаток бачив замовлення: 1С виявляє
// конфлікт (409), якщо помітку/вміст відтоді змінили (видалення/відновлення теж міняють
// ВерсияДанных). Відсутній baseVersion = беззастережно (force).
export const deleteOrder = async (id, baseVersion) =>
    asJson(await tfetch(`${apiUrl()}/orders/${id}`, {
        method: 'DELETE',
        headers: h({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ baseVersion }),
    }));

// Зняти помітку на видалення (PUT із deletionMark:false; інші поля не чіпаємо).
export const restoreOrder = async (id, baseVersion) =>
    asJson(await tfetch(`${apiUrl()}/orders/${id}`, {
        method: 'PUT',
        headers: h({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ deletionMark: false, baseVersion }),
    }));

// #42: снапшот телеметрії (стан пристрою; опційно лог). Відповідь: { ok, requestLog }.
// authReject:false — телеметрія допоміжна: її 401 (немає права на метод у старішій 1С)
// не повинен викидати користувача з сесії, як це робить 401 основних даних (#40).
export const postTelemetry = async (payload) =>
    asJson(await tfetch(`${apiUrl()}/telemetry`, {
        method: 'POST',
        headers: h({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        authReject: false,
    }), true); // quiet: див. asJson — логування тут замикає телеметрію саму на себе

// Найдешевший пінг доступності: HEAD /health (без авторизації, без БД, без тіла) —
// 1С-шаблон /health має окремий HEAD-метод (HealthHead → порожній 200), Node теж.
// Таймаут 12 с: на живій базі через Keenetic-тунель здоровий HEAD займає 4–5 с
// (бойовий лог 06.07.2026) — з 5 с індикатор постійно фальшиво падав в офлайн.
export const pingServer = async () => {
    try {
        const res = await tfetch(`${apiUrl()}/health`, { method: 'HEAD' }, 12000);
        return res.ok;
    } catch (e) {
        return false;
    }
};

// Версії бекенду (#66): GET /health → { status, time, version, minAppVersion }.
// Для каскаду сумісності та гейта оновлення. Помилка/офлайн → null (не знаємо → без банера).
export const fetchHealth = async () => {
    try {
        const res = await tfetch(`${apiUrl()}/health`, { headers: h() }, 12000);
        // Не-JSON тут — типовий симптом чужої сторінки на адресі бекенда (заглушка
        // тунелю, портал): asJson це залогує, а каскад сумісності просто лишиться без
        // даних (null), як і при офлайні.
        return res.ok ? await asJson(res) : null;
    } catch (e) {
        return null;
    }
};
