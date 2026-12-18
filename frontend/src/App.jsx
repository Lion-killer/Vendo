import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { LIGHT, DARK } from './theme';
import { BottomNav, TopActions, Lightbox, closeLightbox, ConfirmDialog } from './components/ui';
import { Snackbar } from './components/Shared';
import { LogPanel } from './components/LogPanel';
import { PriceSheet } from './components/PriceSheet';
import { LoginScreen } from './screens/LoginScreen';
import { DashboardScreen } from './screens/DashboardScreen';
import { CatalogScreen } from './screens/CatalogScreen';
import { CustomersScreen } from './screens/CustomersScreen';
import { OrderScreen } from './screens/OrderScreen';
import { OrdersListScreen } from './screens/OrdersListScreen';
import { fetchProducts, fetchCategories, fetchCustomers, fetchOrders, fetchPriceTypes, createOrder, deleteOrder, restoreOrder, fetchAuthedBlobRaw, setOnAuthReject, setOnAppTooOld, pingServer, fetchOrderedProducts, fetchCustomerGroups, fetchHealth, NET_ERROR_MARK } from './api/client';
import { checkCompat, parseIntervals, parseFeatures, FEATURE_KEYS } from './contract';
import { sendTelemetry, enableErrorTelemetry } from './api/telemetry';
import { prefetchImages, clearImageCache } from './api/imageCache';
import { dataGet, dataPut, clearDataCache } from './api/dataCache';
import { logInfo, logWarn, logError, setAppOnline } from './logger';
import { getSession, saveSession, clearSession } from './api/session';
import { saveLocalOrder, getLocalOrders, removeLocalOrder, setLocalOrderError, nextDraftNum, orderRecordFields } from './api/localOrders';
import { idSet, checkOrderRefs, mergeOrders, recentQtysForCustomer, orderedIdsFromOrders } from './api/refs';
import { addSyncRun } from './api/syncHistory';
import { SyncHistoryPanel } from './components/SyncHistoryPanel';
import { HelpScreen } from './screens/HelpScreen';
import { UpdatePrompt } from './components/UpdatePrompt';
import { checkForUpdate, isUpdatePromptShown, markUpdatePromptShown, downloadAndInstall, openInstallSettings } from './api/updates';
import { parseMoney, orderNum as orderLabel, fmtDate, todayISO, DEFAULT_CURRENCY } from './i18n';
import { STATUS, normalizeOrder } from './status';
import { runBack } from './backNav';
import { K, CLEAR_KEEP, LEGACY } from './storageKeys';

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

// Сигнатура замовлення (товари+контрагент+дата+коментар) — для порівняння «чи щось
// змінилось» (коментар у сигнатурі, #60, щоб правка лише коментаря теж зберігала чернетку).
const orderSig = (items, custId, date, comment) =>
  JSON.stringify({ i: (items || []).map(it => [it.product?.id, it.qty]), c: custId ?? null, d: date || null, m: comment || null });

// Коерсія будь-якого значення до масиву: API чи кеш можуть повернути {success:false}
// замість масиву — без цього .map/.filter на екранах валить додаток у білий екран.
const arr = (x) => Array.isArray(x) ? x : [];

// Тема: збережений вибір користувача (vendo_theme) має пріоритет; інакше — системна.
const getInitialDark = () => {
  const saved = localStorage.getItem(K.theme);
  if (saved === 'dark') return true;
  if (saved === 'light') return false;
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
};

export default function App() {
  const { t: tr } = useTranslation();
  const [isDark, setIsDark] = useState(getInitialDark);
  // Відновлюємо збережену сесію (#24): якщо вона є, пропускаємо екран логіну.
  const [screen, setScreen] = useState(() => getSession() ? "dashboard" : "login");
  const [isOnline, setIsOnline] = useState(true);
  const onlineRef = useRef(true); // свіже значення для пінга (стан у замиканні ефекту застаріває)
  const [connecting, setConnecting] = useState(true); // true на старті: до першого завантаження показуємо спінер, а не «порожньо»
  // Єдина точка зміни онлайн-стану: ref (свіже значення для замикань пінга) + стан (ре-рендер).
  const setOnline = (next) => { onlineRef.current = next; setIsOnline(next); setAppOnline(next); };
  const [userName, setUserName] = useState(() => getSession()?.userName || "");
  const [orderItems, setOrderItems] = useState([]);
  const [editOrderId, setEditOrderId] = useState(null);
  const [editCustomer, setEditCustomer] = useState(null);
  const [editLocked, setEditLocked] = useState(false); // проведене в 1С замовлення — лише перегляд
  const [editDate, setEditDate] = useState(null); // дата редагованого замовлення (null = нове)
  const [editStatus, setEditStatus] = useState(STATUS.NEW); // статус замовлення на екрані (Нове/Відправлено/Проведено)
  const [editNum, setEditNum] = useState(null); // номер документа (null для невідправленого) — лише для показу
  const [editVersion, setEditVersion] = useState(null); // токен версії на момент відкриття (для виявлення конфліктів)
  const [editCurrency, setEditCurrency] = useState(DEFAULT_CURRENCY); // валюта замовлення (заморожена/пристрою)
  const [editPriceType, setEditPriceType] = useState(""); // тип цін замовлення (заморожений/вибраний)
  const [editComment, setEditComment] = useState(""); // коментар до замовлення (#60)
  const [products, setProducts] = useState([]);
  const [categories, setCategories] = useState([]);
  const [customerGroups, setCustomerGroups] = useState([]); // папки контрагентів (#64) — дерево клієнтів
  const [customers, setCustomers] = useState([]);
  const [orders, setOrders] = useState([]);
  // Раніше замовлені товари поточним контрагентом (#62) — множина GUID для підсвітки в
  // каталозі. Порожня, коли контрагента не обрано (без нього немає «замовляв раніше»).
  const [orderedProductIds, setOrderedProductIds] = useState(() => new Set());
  const orderedCacheRef = useRef(new Map()); // customerId → Set<productId> (сесійний кеш)
  // Джерело істини — 1С по всій історії (обхід глибини кешу замовлень), але одразу
  // показуємо дешевий сигнал із кешованих замовлень вікна, а відповідь бекенду доливаємо.
  // Кеш per-customer: сесійний (Map) + IndexedDB (офлайн-повтор). Каталог не блокуємо.
  useEffect(() => {
    const cid = editCustomer?.id;
    if (!cid) { setOrderedProductIds(new Set()); return; }
    let cancelled = false;
    const idbKey = `ordered_products:${cid}`;

    // 1) Дешевий сигнал із кешованих замовлень вікна (миттєво, працює офлайн).
    const windowSet = orderedIdsFromOrders(mergeOrders(orders, getLocalOrders()), cid);
    const emit = () => {
      if (cancelled) return;
      const s = new Set(windowSet);
      (orderedCacheRef.current.get(cid) || []).forEach(x => s.add(x));
      setOrderedProductIds(s);
    };
    emit();

    // Один похід у кеш/1С на контрагента за сесію — orders-зміни лише перераховують вікно.
    if (!orderedCacheRef.current.has(cid)) {
      dataGet(idbKey).then(list => {
        if (cancelled || !Array.isArray(list) || orderedCacheRef.current.has(cid)) return;
        orderedCacheRef.current.set(cid, new Set(list)); emit();
      });
      if (onlineRef.current) {
        fetchOrderedProducts(cid).then(list => {
          if (cancelled || !Array.isArray(list)) return; // 404/помилка → лишаємось на вікні
          const full = new Set(list); windowSet.forEach(x => full.add(x));
          orderedCacheRef.current.set(cid, full);
          dataPut(idbKey, [...full]);
          emit();
        }).catch(() => { });
      }
    }
    return () => { cancelled = true; };
  }, [editCustomer, orders]);
  // Останні кількості на товар для поточного контрагента (#63) — до 3 із вікна кешованих
  // замовлень (без бекенду). Виключаємо саме відкрите замовлення, щоб воно не пропонувало
  // власну кількість. Каталог показує їх чіпами по свайпу «замовляного» рядка.
  const recentQtysByProduct = useMemo(
    () => recentQtysForCustomer(mergeOrders(orders, getLocalOrders()).filter(o => o.id !== editOrderId), editCustomer?.id, 3),
    [editCustomer, orders, editOrderId]
  );
  const [priceTypes, setPriceTypes] = useState([]); // доступні типи цін пристрою (для селектора)
  const [selectedPriceType, setSelectedPriceType] = useState(() => localStorage.getItem(K.priceType) || ""); // вибраний тип у каталозі
  const [pendingPriceType, setPendingPriceType] = useState(""); // тип, на який чекаємо підтвердження перерахунку (є позиції)
  // Оновлення додатка (#37) — на рівні App, щоб промпт з'являвся НЕЗАЛЕЖНО від входу
  // (нова версія може виправляти саму авторизацію). Перевірка анонімна (токен не потрібен).
  const [update, setUpdate] = useState(null);
  const [showUpdatePrompt, setShowUpdatePrompt] = useState(false);
  // Сумісність бекенду (#66): результат каскаду з /health. null = невідомо (офлайн/помилка)
  // → без банера. Онови в loadData й при поверненні зв'язку.
  const [backendCompat, setBackendCompat] = useState(null);
  // Інтервали фонових циклів (#68) — ЛИШЕ з /health.intervals; null (старий бекенд/ще не
  // прочитано) → цикли не запускаються. Оновлюється разом із compat; офлайн-збій /health
  // чинних інтервалів не скидає (тимчасова відсутність мережі не мусить глушити цикли).
  const [appIntervals, setAppIntervals] = useState(null);
  // Функціональні блоки (#39) — теж із /health. Початкове значення з localStorage: офлайн
  // на старті діє останній відомий стан, інакше блок зникав би до першого вдалого пінгу.
  const [features, setFeatures] = useState(() => {
    try { return parseFeatures({ features: JSON.parse(localStorage.getItem(K.features) || 'null') }); } catch { return parseFeatures(null); }
  });
  // Порівнюємо через ref, а не через features: refreshCompat викликається і з інтервалів,
  // захоплених давнім рендером, — стале значення зі замикання давало б повторні записи в журнал.
  const featuresRef = useRef(features);
  const [showPrice, setShowPrice] = useState(false); // #88: діалог параметрів прайса
  const [updPhase, setUpdPhase] = useState(null); // null → downloading → installing/permission/error
  const [updProgress, setUpdProgress] = useState(0);
  const [toast, setToast] = useState(""); // плаваюче повідомлення (збереження/відправка)
  // #40: чому користувача викинуло на екран входу (i18n-ключ). Персистентний банер на
  // LoginScreen (переживає перезапуск, на відміну від снека) — стирається при вході.
  const [loginNotice, setLoginNotice] = useState(() => localStorage.getItem(K.loginNotice) || "");
  const [loadError, setLoadError] = useState(null); // {what, message} — постійна помилка завантаження (банер), null = немає
  const [showLog, setShowLog] = useState(false); // відкрита панель журналу помилок
  const [showSyncHistory, setShowSyncHistory] = useState(false); // відкрита панель історії синхронізацій
  const [showHelp, setShowHelp] = useState(false); // відкрита вбудована довідка
  const helpBackRef = useRef(null); // #84: обробник «назад» усередині довідки (кладе HelpScreen)
  const [syncing, setSyncing] = useState(false); // активна ручна синхронізація (для індикатора)
  const fetchingRef = useRef(false); // мережеве перечитування в процесі — не накладати цикли (повільний сервер)
  const collectionsFpRef = useRef({}); // JSON-відбитки колекцій: guard від зайвих setState/перезапису кешу, коли фоновий цикл приніс те саме
  const orderHandled = useRef(false); // OrderScreen уже зберіг/відправив — не дублювати на виході
  const orderBaseline = useRef(""); // знімок замовлення на момент відкриття (щоб зберігати лише за змінами)
  const navStack = useRef([]); // стек попередніх екранів для апаратного «назад»
  const screenRef = useRef(screen); // актуальний екран для колбеків поза React (обробник 401)
  screenRef.current = screen;

  const t = isDark ? DARK : LIGHT;

  // Плаваюче повідомлення, що переживає навігацію (на відміну від снека всередині екрана).
  // Тривалість — від довжини тексту (#46): короткі ~2.8 с, довгі (переліки товарів) — до 8 с.
  // Новий виклик скасовує попередній таймер, щоб повідомлення жило свій повний строк.
  const toastTimer = useRef(null);
  const notify = (msg) => {
    clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => setToast(""), Math.min(8000, 2800 + Math.max(0, msg.length - 40) * 45));
  };
  // Зберегти поточне (нове/редаговане) замовлення як чернетку при виході з екрана.
  // Викликається з handleNav; пропускається, якщо OrderScreen уже сам зберіг/відправив.
  const saveLeavingDraft = () => {
    if (orderHandled.current) { orderHandled.current = false; return; }
    if (editLocked || orderItems.length === 0) return;
    // Черга охоплює нові ("Нове") та правки вже відправлених ("Відправлено") замовлень.
    // Проведені/видалені редагувати не можна (editLocked) — у чергу не потраплять.
    if (editOrderId && ![STATUS.NEW, STATUS.SENT].includes(editStatus)) return;
    // Нічого не змінилось від моменту відкриття — не зберігаємо й не показуємо повідомлення.
    if (orderSig(orderItems, editCustomer?.id, editDate, editComment) === orderBaseline.current) return;
    // Зберігаємо реальний статус: правка відправленого лишається "Відправлено" (черга
    // на оновлення), нове — "Нове". Так doSync зробить upsert із правильним статусом.
    const queueStatus = editStatus === STATUS.SENT ? STATUS.SENT : STATUS.NEW;
    const id = saveLocalOrder({
      id: editOrderId || undefined,
      num: editNum || undefined,
      ...orderRecordFields({
        customer: editCustomer, items: orderItems, date: editDate,
        currency: editCurrency, priceType: editPriceType, comment: editComment,
        unknownClient: tr("common.unknownClient"),
      }),
      status: queueStatus,
      // База версії лише для правок серверного замовлення (виявлення конфлікту).
      baseVersion: queueStatus === STATUS.SENT ? editVersion : undefined,
    });
    notify(tr("toast.saved", { label: orderLabel({ id, num: editNum }), date: fmtDate(editDate) || tr("common.today") }));
  };

  // Єдина точка наповнення/скидання стану редагованого замовлення (11 слотів + baseline).
  // Нове поле замовлення додається ТУТ, а не в кожній гілці навігації.
  const openOrderEdit = (order, deviceCurrency) => {
    setEditOrderId(order.id);
    setEditCustomer(order.customer || null);
    setOrderItems(order.items || []);
    setEditLocked([STATUS.POSTED, STATUS.DELETED].includes(order.status)); // проведене/видалене — лише перегляд
    setEditDate(order.date || null);
    setEditStatus(order.status || STATUS.NEW);
    setEditNum(order.num || null);
    setEditVersion(order.version ?? null);
    setEditCurrency(order.currency || deviceCurrency); // заморожена валюта; старі → пристрою
    setEditPriceType(order.priceType || selectedPriceType);
    setEditComment(order.comment || "");
    orderBaseline.current = orderSig(order.items, order.customer?.id, order.date, order.comment);
  };
  const resetOrderEdit = (deviceCurrency) => {
    setEditOrderId(null);
    setEditCustomer(null);
    setOrderItems([]);
    setEditLocked(false);
    setEditDate(null);
    setEditStatus(STATUS.NEW);
    setEditNum(nextDraftNum());
    setEditVersion(null);
    setEditCurrency(deviceCurrency);
    setEditPriceType(selectedPriceType);
    setEditComment("");
    orderBaseline.current = orderSig([], null, null, null);
  };

  // Поки користувач не обрав тему вручну — слідуємо за системною.
  useEffect(() => {
    if (localStorage.getItem(K.theme)) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = e => setIsDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Вибраний тип цін переживає перезапуск (валідується проти списку в applyPriceTypes).
  useEffect(() => { if (selectedPriceType) localStorage.setItem(K.priceType, selectedPriceType); }, [selectedPriceType]);

  // Перевірка оновлень раз за сесію — на маунті App, НЕЗАЛЕЖНО від входу (анонімний GitHub
  // Releases). Знайдене — показуємо повноекранним промптом одразу (навіть на екрані логіну).
  useEffect(() => {
    checkForUpdate(APP_VERSION).then(u => {
      setUpdate(u);
      if (u && !isUpdatePromptShown()) { markUpdatePromptShown(); setShowUpdatePrompt(true); }
    }).catch(() => { });
  }, []);

  const startUpdate = async () => {
    setUpdPhase('downloading'); setUpdProgress(0);
    try {
      const r = await downloadAndInstall(update, setUpdProgress);
      if (r === 'permission') setUpdPhase('permission');
      else if (r === 'installing') setUpdPhase('installing');
      else { setUpdPhase(null); setShowUpdatePrompt(false); } // web-фолбек: URL відкрито
    } catch { setUpdPhase('error'); }
  };
  const closeUpdate = () => { setShowUpdatePrompt(false); setUpdPhase(null); };

  const toggleTheme = () => setIsDark(d => {
    const next = !d;
    localStorage.setItem(K.theme, next ? 'dark' : 'light');
    return next;
  });

  // 1) Показуємо кеш (offline-first), щоб UI не чекав мережі. Кеш — в IndexedDB
  // (vendo_data): localStorage має ліміт ~5 МБ і на великому знімку кидав QuotaExceeded,
  // а синхронна серіалізація фризила UI (див. api/dataCache.js).
  const loadFromCache = async () => {
    try {
      let data = await dataGet('collections');
      if (!data) {
        // Одноразова міграція зі старого localStorage-кешу (cached_data_v2).
        const legacy = localStorage.getItem(LEGACY.cachedData);
        if (!legacy) return false;
        data = JSON.parse(legacy);
        dataPut('collections', data); // у фоні; невдача не критична
      }
      localStorage.removeItem(LEGACY.cachedData); // легасі-ключ більше не потрібен (і не тисне на квоту)
      setProducts(arr(data.products));
      setCategories(arr(data.categories));
      setCustomers(arr(data.customers));
      setOrders(arr(data.orders).map(normalizeOrder)); // кеш міг бути записаний старою версією (#48)
      return true;
    } catch (e) {
      logError("Не вдалося відновити кеш даних", String(e && e.message || e)); // #81: офлайн-екрани лишаться порожні — причина має бути в журналі
      return false;
    }
  };

  // 2) Тягнемо мережу у фоні; на успіх — оновлюємо стан і кеш.
  // silent=true — тихе фонове перечитування (без анімації індикатора): дані й стан
  // онлайн оновлюються, але "connecting" не вмикаємо, щоб значок не миготів щоразу.
  const fetchFromNetwork = async (silent = false, force = false) => {
    // force=true — для оновлення після дій (видалення/відновлення): минаємо guard, бо
    // інакше на повільному сервері фоновий цикл майже завжди «зайнятий» і дія не оновиться.
    if (!force && fetchingRef.current) return false; // фоновий цикл ще йде — не накладаємо
    fetchingRef.current = true;
    if (!silent) setConnecting(true);
    try {
      // Замовлення — без клієнтського фільтра дат: глибиною історії керує ЛИШЕ бекенд
      // (картка пристрою, ГлубинаИсторииЗаказов; 0 = 30 днів). Так оператор може
      // свідомо збільшити глибину конкретному пристрою — додаток це поважає.
      // allSettled, а не all: один повільний/таймнутий запит НЕ валить усе в офлайн.
      const [prodR, catR, custR, ordR] = await Promise.allSettled([
        fetchProducts(), fetchCategories(), fetchCustomers(), fetchOrders()
      ]);
      const all = [prodR, catR, custR, ordR];
      const okCount = all.filter(r => r.status === 'fulfilled').length;
      // Офлайн вирішує ЛИШЕ дешевий пінг HEAD /health (ефект нижче): таймаут важких
      // запитів даних — це повільний сервер, не відсутність мережі. Успіх даних —
      // позитивний сигнал (прапорець можна підняти, але опускати звідси — ні).
      if (okCount === 0) { return false; } // лишаємось на кеші; офлайн визначить пінг
      setOnline(true);

      // Оновлюємо лише ті колекції, що прийшли; rejected (мережевий таймаут) не затирає дані.
      // arr() коерсить {success:false} до [], інакше .map на екрані валить у білий екран.
      // Guard незмінності: фоновий цикл (20 с) найчастіше приносить те саме — тоді ані
      // setState (повний ре-рендер), ані перезапис кешу не потрібні. Відбиток — JSON;
      // із серверним капом історії замовлень це десятки мс, а не секунди (#41).
      let changed = false;
      const applyIfChanged = (r, key, setter, map) => {
        if (r.status !== 'fulfilled') return;
        const val = map ? arr(r.value).map(map) : arr(r.value);
        const fp = JSON.stringify(val);
        if (collectionsFpRef.current[key] === fp) return;
        collectionsFpRef.current[key] = fp;
        changed = true;
        setter(val);
      };
      applyIfChanged(prodR, 'products', setProducts);
      applyIfChanged(catR, 'categories', setCategories);
      applyIfChanged(custR, 'customers', setCustomers);
      applyIfChanged(ordR, 'orders', setOrders, normalizeOrder); // стара 1С ще шле укр. статуси/sColor (#48)

      // Банер серверної помилки — лише коли колекція ПРИЙШЛА, але не масивом ({success:false}).
      // Мережевий таймаут (rejected) тут не вважаємо помилкою даних (це повільність сервера).
      const failed = [];
      let serverMsg = "";
      const checkRes = (r, key) => { if (r.status === 'fulfilled' && !Array.isArray(r.value)) { failed.push(tr(key)); if (r.value && r.value.message) serverMsg = r.value.message; } };
      checkRes(prodR, "nav.catalog"); checkRes(catR, "nav.catalog");
      checkRes(custR, "nav.customers"); checkRes(ordR, "nav.ordersList");
      if (failed.length) {
        const what = [...new Set(failed)].join(", ");
        logWarn("Сервер повернув помилку завантаження: " + what, serverMsg);
        setLoadError({ what, message: serverMsg });
      } else if (okCount === 4) {
        setLoadError(null); // повний свіжий знімок без помилок — прибираємо банер
      }

      // Прехеш фото каталогу — ЗАВЖДИ у фоні, щойно є товари (незалежно від решти колекцій),
      // щоб картинки були готові, а не вантажились поштучно при скролі.
      if (prodR.status === 'fulfilled') {
        const imgPaths = arr(prodR.value).filter(p => typeof p.img === 'string' && p.img.charAt(0) === '/').map(p => p.img);
        if (imgPaths.length) prefetchImages(imgPaths, fetchAuthedBlobRaw);
      }
      // Кеш даних — лише з повного знімка (усі 4), щоб не зберігати часткове; пишемо
      // в IndexedDB асинхронно і лише якщо щось змінилось. Час синхронізації — незалежно
      // від успіху запису кешу (це різні факти).
      if (okCount === 4) {
        if (changed) {
          dataPut('collections', {
            products: arr(prodR.value), categories: arr(catR.value), customers: arr(custR.value), orders: arr(ordR.value)
          });
        }
        localStorage.setItem(K.lastSync, String(Date.now())); // час останньої успішної синхронізації
      }
      return true;
    } catch (e) {
      // warn, не error (#81): невдалий цикл — рядова офлайн-ситуація польового додатка,
      // помилкою вона стає лише разом із іншими симптомами.
      logWarn("Цикл даних не вдався — лишаємось на кеші", String(e && e.message || e));
      return false;
    } finally {
      fetchingRef.current = false;
      if (!silent) setConnecting(false);
    }
  };

  // Типи цін пристрою (для селектора в каталозі): кеш одразу (offline-first), далі мережа.
  // Рідко змінюються — поза 20-с циклом даних. Вибраний тип валідуємо проти списку;
  // невалідний/порожній → тип за замовчуванням.
  const applyPriceTypes = (types) => {
    if (!Array.isArray(types) || !types.length) return;
    setPriceTypes(types);
    setSelectedPriceType(prev => (prev && types.some(t => t.id === prev)) ? prev : (types.find(t => t.default) || types[0]).id);
  };
  const loadPriceTypes = async () => {
    try { const cached = await dataGet('priceTypes'); if (cached) applyPriceTypes(cached); } catch { /* немає кешу */ }
    try {
      const fresh = await fetchPriceTypes();
      if (Array.isArray(fresh) && fresh.length) { dataPut('priceTypes', fresh); applyPriceTypes(fresh); }
    } catch { /* офлайн — лишаємось на кеші */ }
  };

  // Папки контрагентів (#64) — окремо від 4-колекційного знімка (рідко змінюються, як
  // priceTypes): кеш одразу (offline-first), далі мережа. Збій груп не блокує основні дані.
  const loadCustomerGroups = async () => {
    try { const cached = await dataGet('customerGroups'); if (Array.isArray(cached)) setCustomerGroups(cached); } catch { /* немає кешу */ }
    try {
      const fresh = await fetchCustomerGroups();
      if (Array.isArray(fresh)) { dataPut('customerGroups', fresh); setCustomerGroups(fresh); }
    } catch { /* офлайн — лишаємось на кеші */ }
  };

  // Сумісність бекенду (#66): читаємо /health і проганяємо версійний каскад. null health
  // (офлайн/помилка) → compat=null (не знаємо, банера немає). Викликається на завантаженні
  // й при поверненні зв'язку — старий 1С без поля version дасть банер, щойно зв'язок є.
  const refreshCompat = async () => {
    const hp = await fetchHealth();
    setBackendCompat(hp ? checkCompat(hp, APP_VERSION) : null);
    // #68: свіжі інтервали циклів; порівняння по вмісту — щоб не перезапускати таймери
    // на кожному рефетчі /health без реальних змін.
    if (hp) setAppIntervals((prev) => {
      const next = parseIntervals(hp);
      return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
    });
    // #39: прапорці блоків. Зберігаємо лише сире поле — розбір завжди через parseFeatures,
    // щоб умолчання «все вимкнено» жило в одному місці.
    if (hp) {
      const next = parseFeatures(hp);
      if (JSON.stringify(featuresRef.current) !== JSON.stringify(next)) {
        featuresRef.current = next;
        setFeatures(next);
        try { localStorage.setItem(K.features, JSON.stringify(hp.features || null)); } catch { /* квота/приватний режим */ }
        // У журнал пристрою: «чому торгпред не бачить блок» — найчастіше питання підтримки.
        logInfo('Функціональні блоки', FEATURE_KEYS.filter((k) => next[k]).join(', ') || 'усі вимкнені');
      }
    }
    return hp; // #87: циклу відновлення треба знати, чи бекенд узагалі відповів
  };

  // Запуск: спершу кеш (одразу), далі мережа у фоні (не блокує UI).
  const loadData = async () => {
    collectionsFpRef.current = {}; // нова сесія/перезавантаження — перший знімок застосовується завжди
    await loadFromCache();
    loadPriceTypes(); // паралельно, не блокує основні дані
    loadCustomerGroups(); // папки контрагентів (#64) — паралельно
    refreshCompat(); // сумісність бекенду (#66) — паралельно
    await fetchFromNetwork();
  };

  // Оновлення після дій (видалення/відновлення/збереження замовлення): форсований
  // мережевий рефетч БЕЗ скидання в кеш (інакше loadFromCache повернув би стару версію,
  // а guard заблокував би оновлення). Тихо, щоб не миготів індикатор.
  const refreshOrders = () => fetchFromNetwork(true, true);

  // Миттєвий upsert серверної копії замовлення у стан (відповіді POST/PUT/DELETE вже
  // гідратовані). Закриває розрив «локальну копію видалено → серверна ще не дотяглася»:
  // на повільній 1С щойно синхронізоване замовлення зникало зі списку й дашборду на
  // секунди-хвилини, поки не долетить повний рефетч.
  const upsertOrder = (raw) => {
    const o = normalizeOrder(raw); // стара 1С у відповіді теж шле укр. статус/sColor (#48)
    setOrders(prev => {
      const i = prev.findIndex(x => x.id === o.id);
      if (i < 0) return [o, ...prev];
      const next = [...prev]; next[i] = o; return next;
    });
  };

  // Точкове оновлення товарів (#56): тягне лише вказані id (GET /products?ids=) і вливає
  // у стан каталогу та кеш. Швидке навіть на повільній 1С — тому викликається ДО повного
  // рефетчу, щоб залишки відправлених замовлень оновились одразу.
  const refreshProducts = async (ids) => {
    try {
      const fresh = arr(await fetchProducts(ids));
      if (!fresh.length) return;
      const byId = new Map(fresh.map(p => [p.id, p]));
      setProducts(prev => prev.map(p => byId.get(p.id) || p));
      delete collectionsFpRef.current.products; // наступний повний знімок не заблокує guard
      const cached = await dataGet('collections');
      if (cached && Array.isArray(cached.products)) {
        dataPut('collections', { ...cached, products: cached.products.map(p => byId.get(p.id) || p) });
      }
    } catch { /* тихо: повний рефетч після синку все одно підтягне */ }
  };

  // Ручна синхронізація офлайн-черги на сервер (доступна з усіх екранів через TopActions).
  // Стійка: одна помилка не валить чергу; кожен запис — успіх/конфлікт/помилка/пропуск.
  const doSync = async () => {
    if (!isOnline) { notify(tr("toast.offline")); return; }
    setSyncing(true);
    const locals = getLocalOrders();
    const canCheck = products.length > 0 && customers.length > 0;
    const prodIds = idSet(products), custIds = idSet(customers);
    let sent = 0, failed = 0, skipped = 0, conflict = 0;
    const items = []; // per-record результат для історії синхронізацій (#20)
    const opCode = (o) => o.op === 'delete' ? 'delete' : o.op === 'restore' ? 'restore' : (o.num ? 'edit' : 'new');
    const rec = (o, result, message) => {
      items.push({ id: o.id, label: orderLabel(o), op: opCode(o), result, message: message || '' });
      // #56: товари успішно відправлених замовлень — кандидати на точкове оновлення
      // (проведення могло змінити залишки).
      if (result === 'sent') (o.items || []).forEach(it => { const pid = it.productId ?? it.product?.id; if (pid) touched.add(pid); });
    };
    const touched = new Set();
    // Клієнтські причини помилок зберігаємо КЛЮЧЕМ i18n ('syncErr.*') — переклад при
    // показі поточною мовою (#49); серверні message уже локалізовані (Accept-Language).
    for (const o of locals) {
      try {
        if (o.op === 'delete') {
          if (o.num) {
            const r = await deleteOrder(o.id, o.baseVersion);
            if (r && r.conflict) { setLocalOrderError(o.id, r.message || 'syncErr.conflict', true, r.serverState || null); conflict++; rec(o, 'conflict', r.message); continue; }
            if (!r || !r.success) throw new Error(r?.message || 'syncErr.deleteRejected');
            if (r.order) upsertOrder(r.order); // одразу показуємо серверний стан (з поміткою)
          }
          removeLocalOrder(o.id); sent++; rec(o, 'sent'); continue;
        }
        if (o.op === 'restore') {
          const r = await restoreOrder(o.id, o.baseVersion);
          if (r && r.conflict) { setLocalOrderError(o.id, r.message || 'syncErr.conflict', true, r.serverState || null); conflict++; rec(o, 'conflict', r.message); continue; }
          if (!r || !r.success) throw new Error(r?.message || 'syncErr.restoreRejected');
          if (r.order) upsertOrder(r.order);
          removeLocalOrder(o.id); sent++; rec(o, 'sent'); continue;
        }
        // Без контрагента не відправляємо: 1С не прийме ЗаказПокупателя без Контрагент.
        // Чернетка лишається в черзі з помилкою — користувач обирає клієнта й синкає знову.
        if (!o.customerId) { setLocalOrderError(o.id, 'syncErr.noCustomer'); skipped++; rec(o, 'skipped', 'syncErr.noCustomer'); continue; }
        // #57: НОВЕ замовлення без типу цін (легасі-чернетка до v0.12) не відправляємо —
        // жодних неявних підстановок типу; користувач відкриває і зберігає його явно.
        if (!o.num && !o.priceType) { setLocalOrderError(o.id, 'syncErr.noPriceType'); skipped++; rec(o, 'skipped', 'syncErr.noPriceType'); continue; }
        if (canCheck && !checkOrderRefs(o, prodIds, custIds).ok) { setLocalOrderError(o.id, 'syncErr.brokenRefs'); skipped++; rec(o, 'skipped', 'syncErr.brokenRefs'); continue; }
        const res = await createOrder(o.id, o.items, o.customerId, parseMoney(o.total), STATUS.SENT, o.date, o.baseVersion, o.deletionMark, o.priceType, o.comment);
        if (res && res.conflict) { setLocalOrderError(o.id, res.message || 'syncErr.conflict', true, res.serverState || null); conflict++; rec(o, 'conflict', res.message); continue; }
        if (!res || !res.success) throw new Error(res?.message || 'syncErr.rejected');
        if (res.order) upsertOrder(res.order); // серверна версія (з номером) видима одразу, без розриву
        removeLocalOrder(o.id); sent++; rec(o, 'sent');
      } catch (e) {
        // #81: у журнал — інакше збій синхронізації видно лише в її історії, а на
        // пристрої користувача консолі немає.
        // Мережевий збій (e.net із tfetch) мітимо NET_ERROR_MARK: телеметрія рахує його
        // в «Таймаути», а не в «Помилки», і не шле позачерговий лог за штатний офлайн.
        logError(`Синхронізація: ${orderLabel(o)} (${opCode(o)}) не пройшла${e && e.net ? ` — ${NET_ERROR_MARK}` : ''}`, String(e && e.message || e));
        setLocalOrderError(o.id, e.message || 'syncErr.generic'); failed++; rec(o, 'failed', e.message || 'syncErr.generic');
      }
    }
    // #56: спершу — швидке точкове оновлення товарів із відправлених замовлень (залишки
    // в каталозі свіжі одразу), потім повний рефетч ФОРСОВАНО: без force guard майже
    // завжди ковтав виклик на повільній 1С (фоновий цикл «в польоті») і дані не оновлювались.
    if (touched.size) await refreshProducts([...touched]);
    await fetchFromNetwork(true, true);
    if (items.length) addSyncRun({ sent, failed, conflict, skipped, items }); // запис прогону в історію
    const parts = [];
    if (sent) parts.push(tr("toast.syncSent", { count: sent }));
    if (conflict) parts.push(tr("toast.syncConflict", { count: conflict }));
    if (failed) parts.push(tr("toast.syncFailed", { count: failed }));
    if (skipped) parts.push(tr("toast.syncSkipped", { count: skipped }));
    // Порожня черга — кнопка все одно виконала позачергове оновлення даних (#56),
    // тож тост каже про це, а не «нічого не сталося» (#58).
    notify(parts.length ? tr("toast.syncResult", { parts: parts.join(", ") }) : tr("toast.syncRefreshed"));
    // #58: були проблеми відправлення — одразу відкриваємо історію синхронізацій
    // (останній прогін розгорнутий), щоб причина була перед очима, а не за тостом.
    if (failed + conflict + skipped > 0) setShowSyncHistory(true);
    setSyncing(false);
    sendTelemetry(); // #42: снапшот після синхронізації (fire-and-forget)
  };

  const isLoggedIn = screen !== "login";

  useEffect(() => {
    // #40: на екрані логіну не синкаємо — токена ще немає, кожен запит закінчився б 401
    // (шум у лозі, зайве навантаження на повільну 1С). Перший fetch — одразу після входу
    // (isLoggedIn стає true), вже з новим токеном.
    if (!isLoggedIn) return;

    // Повернення звʼязку/додатку на передній план — одразу тягнемо свіже.
    const handleOnline = () => { fetchFromNetwork(true); refreshCompat(); };
    const handleOffline = () => setOnline(false);
    const handleVisible = () => { if (document.visibilityState === 'visible') fetchFromNetwork(true); };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisible);

    loadData();
    enableErrorTelemetry(); // при помилці додатка — позачерговий снапшот із логом
    sendTelemetry(); // #42: снапшот при старті сесії

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisible);
    };
  }, [isLoggedIn]);

  // #68: фонові цикли. Інтервали — ЛИШЕ з /health.intervals (refreshCompat: логін,
  // повернення мережі, 426): фолбеків немає, старий бекенд без поля → цикли не працюють
  // (подієві фетчі вище і ручний синк — працюють як завжди); 0 вимикає конкретний цикл.
  // Зміна значень на бекенді підхоплюється наступним рефетчем /health і перезапускає таймери.
  useEffect(() => {
    if (!isLoggedIn) return;
    const timers = [];

    // #87: інтервалів ще немає — /health не відповів (бекенд лежить чи віддає помилку).
    // Без цього гілка виходила достроково й не запускався ЖОДЕН цикл: індикатор застигав
    // зеленим, а застосунок не оживав сам навіть після відновлення сервера. Фолбечних
    // значень для самих циклів не вводимо (#68) — цей таймер лише перепитує /health,
    // поки той не віддасть справжні інтервали; тоді ефект перезапуститься вже нормально.
    if (!appIntervals) {
      const retry = async () => {
        const hp = await refreshCompat();
        setOnline(!!hp);
        if (hp) fetchFromNetwork(true); // бекенд ожив — одразу свіжі дані, не чекаючи циклу
      };
      retry();
      const id = setInterval(retry, 60000);
      return () => clearInterval(id);
    }

    if (appIntervals.pingSec) {
      // Онлайн/офлайн визначає ТІЛЬКИ дешевий пінг HEAD /health (12 с таймаут, без БД):
      // важкі запити даних можуть хвилинами таймаутити на повільній 1С — це «синхронізація
      // повзе», а не офлайн. Гістерезис: в офлайн — лише після 2 невдач поспіль (одиночний
      // пропуск на повільному тунелі — шум, бойовий лог 06.07.2026 миготів саме так).
      // Повернення зв'язку після офлайну → одразу свіжий рефетч. Пінг вимкнено (0) →
      // індикатор живе лише подіями браузера й успіхами фетчів.
      let pingFails = 0;
      const ping = async () => {
        const ok = await pingServer();
        pingFails = ok ? 0 : pingFails + 1;
        const was = onlineRef.current;
        const next = ok ? true : (pingFails >= 2 ? false : was);
        setOnline(next);
        if (ok && !was) fetchFromNetwork(true); // зв'язок повернувся — тягнемо свіже
      };
      ping();
      timers.push(setInterval(ping, appIntervals.pingSec * 1000));
    }

    // Фонова синхронізація: тихо перечитуємо дані. Так нові товари/замовлення з сервера
    // підтягуються самі, поки додаток онлайн, — а не лише при переході офлайн→онлайн.
    if (appIntervals.syncSec) timers.push(setInterval(() => { fetchFromNetwork(true); }, appIntervals.syncSec * 1000));
    if (appIntervals.telemetrySec) timers.push(setInterval(() => { sendTelemetry(); }, appIntervals.telemetrySec * 1000)); // #42

    return () => timers.forEach(clearInterval);
  }, [isLoggedIn, appIntervals]);

  // Апаратна кнопка «Назад» (Android): без обробника Capacitor одразу виходить із додатку.
  // Перехоплюємо й навігуємо всередині: журнал → закрити; підекран → на головну; головна/
  // логін → вихід.
  //
  // #83: тіло обробника переприсвоюється щорендера в реф, а слухач реєструється ОДИН раз.
  // Раніше слухач перепідписувався на [screen, showLog, …] і тому замикав стан замовлення
  // на момент ВХОДУ на екран: saveLeavingDraft усередині navigateBack порівнював застарілий
  // підпис зі свіжим (це реф) базовим знімком, вони збігались — і вихід нічого не зберігав.
  // Додати стан замовлення в залежності не можна: слухач перепідписувався б на кожну зміну
  // кількості; реф дає свіже замикання без жодної перепідписки.
  const backHandler = useRef(() => { });
  backHandler.current = (exitApp) => {
    // #84: спершу питаємо саму довідку — всередині розділу «назад» має вертати до списку
    // (чи до розділу, з якого прийшли за посиланням), а не викидати з довідки зовсім.
    if (showHelp) { if (helpBackRef.current && helpBackRef.current()) return; setShowHelp(false); return; }
    if (showLog) { setShowLog(false); return; }
    if (showSyncHistory) { setShowSyncHistory(false); return; }
    if (closeLightbox()) return;      // відкритий лайтбокс фото — спершу закриваємо його
    if (runBack()) return;            // #71: заглиблене дерево (каталог/клієнти) — на рівень угору
    if (screen === 'dashboard') { exitApp(); return; } // головна — вихід із додатку
    if (navigateBack()) return;       // інакше — на попередній екран зі стека
    exitApp();                        // стек порожній — виходимо
  };
  useEffect(() => {
    let handle, cancelled = false;
    import('@capacitor/app').then(async ({ App: CapApp }) => {
      const h = await CapApp.addListener('backButton', () => backHandler.current(() => CapApp.exitApp()));
      if (cancelled) h.remove(); else handle = h;
    }).catch(() => {});
    return () => { cancelled = true; if (handle) handle.remove(); };
  }, []);

  // #80: колекції живуть у стані App, а не лише в сховищі. Якщо їх не скинути, дані
  // попередньої прив'язки лишаються на екрані після виходу — до першого вдалого
  // завантаження з нового бекенду, а якщо той недоступний, то й назавжди
  // (fetchFromNetwork свідомо не затирає наявні дані невдалими запитами).
  const resetCollections = () => {
    setProducts([]); setCategories([]); setCustomerGroups([]); setCustomers([]); setOrders([]); setLoadError(null);
    collectionsFpRef.current = {}; // інакше відбиток старих даних погасить перший знімок нових
  };

  // purged — LoginScreen повідомляє, що зісканували QR ІНШОГО пристрою (#80): сховище
  // він уже почистив, а стан у пам'яті може пережити вхід, якщо на екран входу потрапили
  // не через handleLogout.
  const handleLogin = (name, token, purged) => {
    const resolvedName = name || tr("common.user");
    localStorage.removeItem(K.loginNotice);
    setLoginNotice("");
    if (purged) resetCollections();
    saveSession({ userName: resolvedName, token: token || null, ts: Date.now() });
    setUserName(resolvedName);
    navStack.current = []; // нова сесія — чистий стек навігації
    setScreen("dashboard");
  };

  const handleLogout = () => {
    clearSession();
    localStorage.removeItem(K.token); // bearer-токен; повторний вхід видасть новий
    setUserName("");
    setOrderItems([]);
    setEditOrderId(null);
    setEditCustomer(null);
    resetCollections(); // #80: не лишати каталог/клієнтів/замовлення попередньої сесії в пам'яті
    navStack.current = [];
    setScreen("login");
  };

  // #40: сервер відхилив ПОТОЧНИЙ токен (401) — пристрій відв'язано (перегенерація коду
  // прив'язки в 1С). Виходимо на екран входу з поясненням; чернетки й офлайн-черга
  // лишаються (handleLogout їх не стирає, purgeOnDeviceSwitch для того ж пристрою — теж).
  // Пояснення — постійний банер на екрані входу (не снек: той зникає за 3 с, і причину
  // можна пропустити), звідти ж доступний журнал помилок для надсилання лога.
  const sessionRevoked = () => {
    if (screenRef.current === "login") return; // повторні 401 того самого циклу
    logWarn("Пристрій відв'язано сервером (401 із чинним токеном) — вихід на екран входу");
    localStorage.setItem(K.loginNotice, 'login.revoked'); // i18n-ключ, не текст (мова може змінитися)
    setLoginNotice('login.revoked');
    handleLogout();
  };
  const sessionRevokedRef = useRef(sessionRevoked);
  sessionRevokedRef.current = sessionRevoked;
  useEffect(() => {
    setOnAuthReject(() => sessionRevokedRef.current());
    setOnAppTooOld(() => refreshCompat()); // #66: 426 від бекенду → перечитати /health → банер «оновіть додаток»
    return () => { setOnAuthReject(null); setOnAppTooOld(null); };
  }, []);

  // #34: очистити всі локальні дані, ОКРІМ авторизації/налаштувань. Видаляємо все з
  // localStorage, крім keep-списку (підхід «все крім дозволеного» ловить і ключі через
  // константи: журнал, чернетки), + кеш зображень (IndexedDB), скидаємо стан і тягнемо заново.
  const clearData = () => {
    Object.keys(localStorage).forEach(k => { if (!CLEAR_KEEP.includes(k)) localStorage.removeItem(k); });
    clearImageCache();
    clearDataCache();
    resetCollections(); // стан + відбитки (#80): раніше те саме було розписано тут
    setOrderItems([]); setEditOrderId(null); setEditCustomer(null);
    notify(tr('toast.dataCleared'));
    // Перезавантаження з сервера — ФОРСОВАНЕ (минаємо guard): на повільній 1С фоновий
    // цикл майже завжди «в польоті», і звичайний виклик пропустився б — екран лишався б
    // порожнім до наступного вдалого циклу. Кеш читати нема сенсу (щойно стерли).
    fetchFromNetwork(false, true);
  };

  // Відкрити замовлення з історії синхронізацій (для вирішення конфлікту/помилки).
  const openOrderFromHistory = (id) => {
    const o = mergeOrders(orders, getLocalOrders()).find(x => x.id === id);
    if (o) { setShowSyncHistory(false); handleNav("orders", { order: o }); }
  };

  // Копіювати поточне замовлення в нове: лишаємо товари й контрагента, скидаємо
  // прив'язку до існуючого документа (стає "Нове", редаговане).
  const copyOrderToNew = () => {
    const num = nextDraftNum();
    const date = todayISO(); // копія — сьогоднішній документ, а не дата оригіналу
    // #82: зберігаємо копію ОДРАЗУ, а не чекаємо виходу з екрана. Інакше вона живе лише
    // в стані App і гине на виходах, які її не помічають (апаратний «назад» бачить стан
    // до копіювання — його замикання не оновлюється на зміни замовлення).
    const id = saveLocalOrder({
      num,
      ...orderRecordFields({
        customer: editCustomer, items: orderItems, date,
        currency: editCurrency, priceType: editPriceType, comment: editComment,
        unknownClient: tr("common.unknownClient"),
      }),
      status: STATUS.NEW,
    });
    setEditOrderId(id); // подальші правки оновлюють ЦЕЙ запис, а не плодять другий
    setEditStatus(STATUS.NEW);
    setEditLocked(false);
    setEditDate(date);
    setEditNum(num);
    setEditVersion(null);
    orderHandled.current = false;
    // Копія вже в черзі — новий базовий знімок, щоб вихід без правок не переписував її
    // вдруге (і не показував зайве «збережено»).
    orderBaseline.current = orderSig(orderItems, editCustomer?.id, date, editComment);
    notify(tr("toast.copied"));
  };

  // Апаратний «назад»: повертаємось на попередній екран зі стека (а не завжди на головну).
  // Порожній стек (ми на стартовому екрані) → false, тоді дозволяємо вихід із додатку.
  const navigateBack = () => {
    if (navStack.current.length === 0) return false;
    if (screen === "orders") saveLeavingDraft(); // зберегти чернетку при виході з замовлення
    setScreen(navStack.current.pop());
    return true;
  };

  const handleNav = (s, params = {}) => {
    // Корінь навігації — завжди «Головна». Тап по таб-бару (params.root) скидає історію:
    // для Головної — порожньо (з неї «назад» = вихід), для решти табів — база [dashboard],
    // тож «назад» веде на Головну, а вже звідти — вихід. Інші переходи штовхають поточний
    // екран у стек (не штовхаємо при переході на той самий екран).
    if (params.root) navStack.current = s === "dashboard" ? [] : ["dashboard"];
    else if (s !== screen) navStack.current.push(screen);
    // Вихід з екрана замовлення (окрім переходу в каталог за товарами) — зберігаємо чернетку.
    if (screen === "orders" && !(s === "catalog" && params.keepOrder)) {
      saveLeavingDraft();
    }

    const deviceCurrency = products?.[0]?.currency || DEFAULT_CURRENCY;
    if (s === "orders" && params.order) {
      // Редагування існуючого замовлення з дашборду (ідентичність — GUID id)
      openOrderEdit(params.order, deviceCurrency);
    } else if ((s === "orders" && params.newOrder) || (s === "catalog" && !params.keepOrder)) {
      // Нове замовлення: явна кнопка або просто перехід у Товари (скидаємо редаговане).
      resetOrderEdit(deviceCurrency);
    }
    // В іншому випадку (наприклад, при переході з Каталогу в Orders) стан кошика зберігається
    setScreen(s);
  };

  // Вибір типу цін у каталозі. Одне замовлення = один тип цін (без мішанини):
  // • порожній кошик → просто перемикаємо тип (і глобальний дефолт);
  // • є позиції й тип інший → питаємо, чи перерахувати ціни (ConfirmDialog нижче).
  //   «Так» — recalcPriceType; «Ні» — лишаємо поточний тип і ціни (перемикання скасовано).
  const handleSelectPriceType = (id) => {
    if (editLocked || id === editPriceType) return; // проведене — лише перегляд; той самий — нічого
    if (orderItems.length === 0) { setSelectedPriceType(id); setEditPriceType(id); return; }
    // Одне замовлення = один тип. Якщо хоч одна позиція не має ціни нового типу (нуль або
    // відсутність — #45) — перемикання блокуємо (без мішанини) і перелічуємо ВСІ проблемні
    // товари, щоб продавець їх прибрав або лишив поточний тип. Ціну беремо з живого
    // каталогу (працює і для серверного замовлення).
    const noPrice = itemsWithoutPrice(id, orderItems);
    if (noPrice.length) { notifySwitchBlocked(id, noPrice); return; }
    setPendingPriceType(id); // усі позиції мають ціну нового типу — питаємо про перерахунок
  };
  // Позиції замовлення, для яких немає ціни типу id у живому каталозі (нуль/відсутність).
  const itemsWithoutPrice = (id, items) => items.filter(it => {
    const v = products.find(p => p.id === it.product.id)?.prices?.[id];
    return v == null || Number(v) <= 0;
  });
  // Перелік — списком з нових рядків (#55): перші 3 позиції коротко (артикул + обрізана
  // назва), решта — одним рядком «…та ще N товарів», щоб тост лишався компактним.
  const notifySwitchBlocked = (id, items) => {
    const MAX_LISTED = 3, MAX_NAME = 40;
    const short = (p) => {
      const name = p.name.length > MAX_NAME ? p.name.slice(0, MAX_NAME - 1) + "…" : p.name;
      return "• " + (p.sku ? p.sku + " · " : "") + name;
    };
    const lines = items.slice(0, MAX_LISTED).map(it => short(it.product));
    if (items.length > MAX_LISTED) lines.push(tr("catalog.switchBlockedMore", { count: items.length - MAX_LISTED }));
    notify(tr("catalog.switchBlocked", {
      type: priceTypes.find(p => p.id === id)?.name || "",
      names: "\n" + lines.join("\n"),
    }));
  };
  // Перерахунок цін усіх позицій на новий тип — АТОМАРНО: спершу перевіряємо ВСІ позиції
  // ще раз (поки відкритий діалог, фоновий цикл міг оновити каталог і ціна могла зникнути),
  // і застосовуємо лише якщо кожна має ціну > 0. Часткова зміна цін недопустима (#45).
  const recalcPriceType = (id) => {
    setPendingPriceType("");
    const missing = itemsWithoutPrice(id, orderItems);
    if (missing.length) { notifySwitchBlocked(id, missing); return; } // тип і ціни без змін
    setOrderItems(orderItems.map(it => ({ ...it, product: { ...it.product, price: products.find(p => p.id === it.product.id).prices[id] } })));
    setSelectedPriceType(id);
    setEditPriceType(id);
  };

  // Зміна кількості позиції в кошику. Додатна/від'ємна дельта; при <=0 — видалення.
  const handleAddToOrder = (product, qty) => {
    setOrderItems(prev => {
      const i = prev.findIndex(it => it.product.id === product.id);
      if (i >= 0) {
        const nq = prev[i].qty + qty;
        if (nq <= 0) return prev.filter((_, j) => j !== i);
        const n = [...prev]; n[i] = { ...n[i], qty: nq }; return n;
      }
      if (qty <= 0) return prev;
      return [...prev, { product, qty }];
    });
  };

  // Зсув плаваючих верхніх кластерів (глобальний TopActions + власні дії каталогу) на
  // висоту банера помилки, щоб вони лишались вирівняними з посунутим донизу контентом.
  // Сумісність (#66): банер, коли бекенд старіший за BACKEND_FULL (обмеження) або додаток
  // старіший за minAppVersion бекенду (оновіть додаток — сильніший, має пріоритет).
  const compatWarn = !!(backendCompat && !backendCompat.ok);
  const topOffset = (loadError ? 42 : 0) + (isLoggedIn && compatWarn ? 42 : 0);

  return (
    <>
      <style>{`
        * { box-sizing: border-box; }
        ::-webkit-scrollbar { display: none; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
        @keyframes slideUp { from { transform: translateY(20px); opacity:0; } to { transform: translateY(0); opacity:1; } }
        button { -webkit-tap-highlight-color: transparent; color: inherit; }
        body { margin: 0; padding: 0; font-family: 'Inter', -apple-system, system-ui, sans-serif; background: ${t.bg}; color: ${t.ink}; }
        /* Інтерфейс не має розʼїжджатися по ширині ні від якого вмісту. Два рівні:
           overflow-wrap успадковується всім текстом — довгий токен без пробілів (URL, id,
           артикул) переноситься, а не розпирає контейнер; break-word, а не anywhere, щоб
           не міняти min-content і не ламати рядки чипів/кнопок, які мають лишатися цілими.
           overflow-x на корені — страховка для всього іншого (широкий елемент, помилка
           верстки): сторінку неможливо зсунути вбік. clip не робить body контейнером
           прокрутки; hidden — для старих WebView, де clip ще немає. */
        html { overflow-x: hidden; overflow-x: clip; }
        body { overflow-x: clip; overflow-wrap: break-word; }
      `}</style>

      {/* Головний контейнер (з повноцінною висотою і нативним прокручуванням для Capacitor) */}
      <div style={{ display: "flex", flexDirection: "column", height: "100vh", backgroundColor: t.bg }}>

        {/* Постійний банер помилки завантаження — не зникає, доки завантаження не пройде.
            Тап відкриває журнал помилок (деталі + надсилання розробнику). */}
        {isLoggedIn && loadError && (
          <button onClick={() => setShowLog(true)} style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", border: "none", cursor: "pointer", background: t.errSoft, color: t.err, padding: "10px 16px", fontFamily: "inherit", borderBottom: `1px solid ${t.err}33` }}>
            <span style={{ fontSize: 16, flexShrink: 0 }}>⚠️</span>
            <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tr("error.loadBanner", { what: loadError.what })}</span>
            <span style={{ fontSize: 12, fontWeight: 700, opacity: 0.85, whiteSpace: "nowrap", flexShrink: 0 }}>{tr("error.details")} ›</span>
          </button>
        )}

        {/* Банер сумісності (#66) — інформаційний (жовтий), не блокує роботу: бекенд
            старіший за додаток (обмеження) або додаток застарілий для бекенду (оновіть). */}
        {isLoggedIn && compatWarn && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", background: t.warnSoft, color: t.warn, padding: "10px 16px", borderBottom: `1px solid ${t.warn}33` }}>
            <span style={{ fontSize: 16, flexShrink: 0 }}>⚠️</span>
            <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700 }}>{tr(backendCompat.needsAppUpdate ? "compat.appOld" : "compat.banner")}</span>
          </div>
        )}

        {/* Контент екрану */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", position: "relative" }}>
          {screen === "login" && <LoginScreen t={t} onLogin={handleLogin} onOpenHelp={() => setShowHelp(true)} notice={loginNotice} onOpenLog={() => setShowLog(true)} />}
          {screen === "dashboard" && <DashboardScreen t={t} onNav={handleNav} userName={userName} orders={orders} products={products} customersCount={customers.length} onSync={doSync} onLogout={handleLogout} isDark={isDark} onToggleTheme={toggleTheme} onOpenLog={() => setShowLog(true)} hasErrors={!!loadError} onClearData={clearData} onOpenSyncHistory={() => setShowSyncHistory(true)} onOpenHelp={() => setShowHelp(true)} update={update} onShowUpdate={() => { setUpdPhase(null); setShowUpdatePrompt(true); }} />}
          {screen === "catalog" && <CatalogScreen t={t} onNav={handleNav} products={products} categories={categories} priceTypes={priceTypes} activePriceType={editPriceType || selectedPriceType} onSelectPriceType={handleSelectPriceType} onAddToOrder={handleAddToOrder} orderItems={orderItems} editOrderId={editOrderId} editNum={editNum} editDate={editDate} editCustomer={editCustomer} orderedProductIds={orderedProductIds} recentQtysByProduct={recentQtysByProduct} isOnline={isOnline} notify={notify} connecting={connecting} offsetTop={topOffset} canPrice={features.price} onPrice={() => { if (isOnline) setShowPrice(true); else notify(tr("price.offline")); }} />}
          {screen === "customers" && <CustomersScreen t={t} customers={customers} customerGroups={customerGroups} orders={orders} onNav={handleNav} isOnline={isOnline} connecting={connecting} />}
          {screen === "ordersList" && <OrdersListScreen t={t} onNav={handleNav} isOnline={isOnline} refreshOrders={refreshOrders} products={products} customers={customers} orders={orders} connecting={connecting} />}
          {screen === "orders" && <OrderScreen t={t} isOnline={isOnline} locked={editLocked} date={editDate} status={editStatus} num={editNum} baseVersion={editVersion} currency={editCurrency} priceType={editPriceType} comment={editComment} pushComment={setEditComment} pushDate={setEditDate} notify={notify} onCopy={copyOrderToNew} markHandled={() => { orderHandled.current = true; }} orderItems={orderItems} setOrderItems={setOrderItems} customers={customers} customerGroups={customerGroups} products={products} refreshOrders={refreshOrders} editOrderId={editOrderId} setEditOrderId={setEditOrderId} editCustomer={editCustomer} setEditCustomer={setEditCustomer} goToOrdersList={() => handleNav("ordersList")} goToCatalog={() => handleNav("catalog", { keepOrder: true })} />}
        </div>

        {showPrice && <PriceSheet t={t} categories={categories} priceTypes={priceTypes} activePriceType={editPriceType || selectedPriceType} onClose={() => setShowPrice(false)} notify={notify} />}

        {/* Нижня навігація (тільки після логіну) */}
        {isLoggedIn && screen !== "orders" && <BottomNav active={screen} onNav={(s) => handleNav(s, { root: true })} t={t} />}
      </div>

      {/* Індикатор онлайн/офлайн — завжди в правому верхньому куті, однакове положення на всіх екранах */}
      {!showLog && !showSyncHistory && !showHelp && ["dashboard", "catalog", "customers", "ordersList"].includes(screen) &&
        <TopActions t={t} online={isOnline} connecting={connecting} syncing={syncing} pending={getLocalOrders().length} onSync={doSync} offsetTop={topOffset} />}

      {/* Плаваюче повідомлення (збереження/відправка) — на рівні App, переживає навігацію */}
      <Snackbar msg={toast} t={t} />

      {/* Журнал помилок: деталі + надсилання логу розробнику */}
      {showLog && <LogPanel t={t} onClose={() => setShowLog(false)} />}

      {/* Історія синхронізацій: прогони + per-order результат, перехід у замовлення */}
      {showSyncHistory && <SyncHistoryPanel t={t} expandLatest onClose={() => setShowSyncHistory(false)} onOpenOrder={openOrderFromHistory} />}

      {/* Вбудована довідка (markdown із docs/user-guide) */}
      {showHelp && <HelpScreen t={t} onClose={() => setShowHelp(false)} backRef={helpBackRef} />}

      {/* Єдиний лайтбокс фото (каталог + замовлення); закривається апаратним «назад» */}
      <Lightbox />

      {/* Промпт оновлення — глобальний, поверх будь-якого екрана (зокрема логіну) */}
      {showUpdatePrompt && <UpdatePrompt t={t} appVersion={APP_VERSION} update={update} phase={updPhase} progress={updProgress} onStart={startUpdate} onLater={closeUpdate} onOpenSettings={openInstallSettings} />}

      {/* Підтвердження зміни типу цін для замовлення з позиціями (перерахувати / лишити поточний) */}
      {pendingPriceType && (
        <ConfirmDialog t={t} icon="info" danger={false}
          title={tr("catalog.recalcTitle")}
          body={tr("catalog.recalcBody", { type: priceTypes.find(p => p.id === pendingPriceType)?.name || "" })}
          confirmLabel={tr("catalog.recalcYes")} cancelLabel={tr("catalog.recalcNo")}
          onConfirm={() => recalcPriceType(pendingPriceType)}
          onCancel={() => setPendingPriceType("")} />
      )}
    </>
  );
}
