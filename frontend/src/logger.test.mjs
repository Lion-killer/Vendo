// Запуск: node --test (з frontend/)
import { test } from 'node:test';
import assert from 'node:assert';

const store = {};
globalThis.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
// У Node 21+ navigator — лише getter, тож підміняємо через defineProperty.
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, userAgent: 'test' }, configurable: true });

const { buildReport, setAppOnline } = await import('./logger.js');

test('заголовок логу: стан індикатора додатка окремо від navigator.onLine', () => {
    assert.match(buildReport(), /online: \? \(ОС: true\)/); // пінг ще не відповів
    setAppOnline(false);
    assert.match(buildReport(), /online: false \(ОС: true\)/); // ОС «в мережі», сервер недоступний
});
