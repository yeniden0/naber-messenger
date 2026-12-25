import { getRandomValues } from 'expo-crypto';

if (typeof globalThis.crypto?.getRandomValues !== 'function') {
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: Object.assign(globalThis.crypto ?? {}, { getRandomValues }),
  });
}
