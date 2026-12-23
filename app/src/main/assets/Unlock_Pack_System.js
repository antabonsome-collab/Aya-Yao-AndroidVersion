/**
 * ============================================================================
 * zāmse — SYSTÈME CENTRAL DE DÉBLOCAGE DES PACKS PAR CLASSE
 * Version : 2.2.0
 *
 * Responsabilités :
 * 1. Centraliser l'état des sections débloquées de façon permanente :
 *    - Mémoire vive (instantanée, zéro latence)
 *    - localStorage (persistance rapide web / WebView)
 *    - IndexedDB (persistance robuste côté appareil)
 *    - Pont vers la facturation native Android (Google Play Billing)
 * 2. Fournir un point d'entrée unique pour l'achat via Google Play Billing
 *    (pont natif « AndroidBilling ») et la vérification de clé de licence Chariow.
 * 3. Notifier instantanément l'interface (menus de classe, badges, modales, toasts)
 *    dès qu'une classe est débloquée, sans rechargement de page.
 * ============================================================================
 */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------------------
  // Constantes
  // ---------------------------------------------------------------------------
  var STORAGE_KEY_UNLOCKS = 'zamse_permanent_unlocks_v1';
  var STORAGE_KEY_DEVICE_ID = 'zamse_device_id_v1';
  var DB_NAME = 'ZamseUnlockDB';
  var DB_VERSION = 1;
  var DB_STORE = 'unlocks';

  var MIN_LICENSE_KEY_LENGTH = 6;

  var DEFAULT_CONFIG = {
    verifyUrl: 'https://api.chariow.com/v1/licenses/activate',
    validateUrl: 'https://api.chariow.com/v1/licenses/validate',
    productId: 'prd_hlbn4vbl',
    timeoutMs: 15000,
    // Produits Google Play (achats uniques non consommables) : section -> ID produit.
    // Surchargeable via window.ZAMSE_UNLOCK_CONFIG.playProductIds
    playProductIds: {
      ps: 'pack_petite_section_',
      ms: 'pack_moyenne_section_',
      gs: 'pack_grande_section_'
    },
    // Produits Chariow (codes d'activation) : section -> ID produit.
    // Sans ID propre, l'ID par défaut (productId) est utilisé.
    chariowProductIds: {
      ps: 'prd_hlbn4vbl',
      ms: 'prd_2k0v4dsu',
      gs: 'prd_pvlv8ytv'
    }
  };

  var SECTION_META = {
    ps: { id: 'ps', label: 'Petite Section', shortLabel: 'PS' },
    ms: { id: 'ms', label: 'Moyenne Section', shortLabel: 'MS' },
    gs: { id: 'gs', label: 'Grande Section', shortLabel: 'GS' },
    cp: { id: 'cp', label: 'CP', shortLabel: 'CP' },
    ce1: { id: 'ce1', label: 'CE1', shortLabel: 'CE1' },
    ce2: { id: 'ce2', label: 'CE2', shortLabel: 'CE2' },
    cm1: { id: 'cm1', label: 'CM1', shortLabel: 'CM1' },
    cm2: { id: 'cm2', label: 'CM2', shortLabel: 'CM2' }
  };

  var userConfig = global.ZAMSE_UNLOCK_CONFIG || {};
  var config = Object.assign({}, DEFAULT_CONFIG, userConfig);

  // ---------------------------------------------------------------------------
  // État
  // ---------------------------------------------------------------------------
  var unlockedMap = Object.create(null);   // sectionId -> enregistrement de déblocage
  var listeners = [];
  var dbPromises = Object.create(null);    // nom de base -> Promise<IDBDatabase|null>
  var playPrices = Object.create(null);    // productId -> prix localisé (ex : "10 000 FCFA")

  // ---------------------------------------------------------------------------
  // Utilitaires généraux
  // ---------------------------------------------------------------------------
  function normalizeSectionId(sectionId) {
    if (!sectionId) return '';
    var id = String(sectionId).trim().toLowerCase();
    return id === 'maternelle' ? 'ps' : id;
  }

  function getSectionLabel(sectionId) {
    var id = normalizeSectionId(sectionId);
    return (SECTION_META[id] && SECTION_META[id].label) || String(sectionId || '').toUpperCase();
  }

  function getAllSectionIds() {
    return Object.keys(SECTION_META);
  }

  function lookupBySection(map, sectionId) {
    var id = normalizeSectionId(sectionId);
    return (id && map && map[id]) || '';
  }

  function getChariowProductId(sectionId) {
    return lookupBySection(config.chariowProductIds, sectionId) || config.productId;
  }

  function getPlayProductId(sectionId) {
    return lookupBySection(config.playProductIds, sectionId);
  }

  function safeStorage() {
    try {
      return global.localStorage || null;
    } catch (_) {
      return null;
    }
  }

  function hasNativeBilling() {
    return !!(global.AndroidBilling && typeof global.AndroidBilling.buy === 'function');
  }

  function failure(code, message, extra) {
    return Promise.resolve(Object.assign({ ok: false, code: code, message: message }, extra));
  }

  function success(message, extra) {
    return Promise.resolve(Object.assign({ ok: true, message: message }, extra));
  }

  // ---------------------------------------------------------------------------
  // Prix
  // ---------------------------------------------------------------------------
  /** Prix fourni par Google Play uniquement ; chaîne vide tant qu'il n'est pas connu. */
  function getPriceLabel(sectionId) {
    return playPrices[getPlayProductId(sectionId)] || '';
  }

  // ---------------------------------------------------------------------------
  // Identifiant d'appareil
  // ---------------------------------------------------------------------------
  function getDeviceId() {
    var storage = safeStorage();
    try {
      if (storage) {
        var existing = storage.getItem(STORAGE_KEY_DEVICE_ID);
        if (existing && existing.length >= 8) return existing;
      }
      var generated = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      if (storage) storage.setItem(STORAGE_KEY_DEVICE_ID, generated);
      return generated;
    } catch (_) {
      return 'dev_fallback_' + Math.random().toString(36).slice(2, 10);
    }
  }

  // ---------------------------------------------------------------------------
  // Persistance : localStorage
  // ---------------------------------------------------------------------------
  function parseStoredUnlocks(raw) {
    var result = Object.create(null);
    if (!raw) return result;

    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return result;
    }

    if (Array.isArray(parsed)) {
      parsed.forEach(function (item) {
        var isObject = item !== null && typeof item === 'object';
        var id = normalizeSectionId(isObject ? item.sectionId : item);
        if (id) result[id] = isObject ? item : { sectionId: id, unlocked: true };
      });
    } else if (parsed && typeof parsed === 'object') {
      Object.keys(parsed).forEach(function (key) {
        var id = normalizeSectionId(key);
        var entry = parsed[key];
        if (!id || !entry) return;
        result[id] = typeof entry === 'object'
          ? Object.assign({ sectionId: id }, entry)
          : { sectionId: id, unlocked: Boolean(entry) };
      });
    }
    return result;
  }

  function readLocalStorageUnlocks() {
    var storage = safeStorage();
    if (!storage) return Object.create(null);
    try {
      return parseStoredUnlocks(storage.getItem(STORAGE_KEY_UNLOCKS));
    } catch (_) {
      return Object.create(null);
    }
  }

  function writeLocalStorageUnlocks() {
    var storage = safeStorage();
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY_UNLOCKS, JSON.stringify(unlockedMap));
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Persistance : IndexedDB
  // ---------------------------------------------------------------------------
  function openDatabase(name) {
    if (dbPromises[name]) return dbPromises[name];

    dbPromises[name] = new Promise(function (resolve) {
      try {
        var idb = global.indexedDB || global.mozIndexedDB || global.webkitIndexedDB || global.msIndexedDB;
        if (!idb) return resolve(null);

        var request = idb.open(name, DB_VERSION);
        request.onupgradeneeded = function (event) {
          var db = event.target.result;
          if (!db.objectStoreNames.contains(DB_STORE)) {
            db.createObjectStore(DB_STORE, { keyPath: 'sectionId' });
          }
        };
        request.onsuccess = function (event) { resolve(event.target.result); };
        request.onerror = function () { resolve(null); };
      } catch (_) {
        resolve(null);
      }
    });
    return dbPromises[name];
  }

  function readDatabaseUnlocks(name) {
    return openDatabase(name).then(function (db) {
      if (!db) return Object.create(null);

      return new Promise(function (resolve) {
        var map = Object.create(null);
        try {
          var request = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).getAll();
          request.onsuccess = function () {
            (request.result || []).forEach(function (row) {
              var id = normalizeSectionId(row && row.sectionId);
              if (id && row.unlocked !== false) {
                map[id] = Object.assign({}, row, { sectionId: id, unlocked: true });
              }
            });
            resolve(map);
          };
          request.onerror = function () { resolve(Object.create(null)); };
        } catch (_) {
          resolve(Object.create(null));
        }
      });
    });
  }

  function writeIndexedDBUnlock(record) {
    return openDatabase(DB_NAME).then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var request = db.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).put(record);
          request.onsuccess = function () { resolve(true); };
          request.onerror = function () { resolve(false); };
        } catch (_) {
          resolve(false);
        }
      });
    });
  }

  function deleteIndexedDBUnlock(sectionId) {
    return openDatabase(DB_NAME).then(function (db) {
      if (!db) return;
      try {
        db.transaction(DB_STORE, 'readwrite').objectStore(DB_STORE).delete(sectionId);
      } catch (_) {}
    });
  }

  // ---------------------------------------------------------------------------
  // Notifications
  // ---------------------------------------------------------------------------
  function emitChange(detail) {
    detail = detail || {};
    if (!detail.unlocked) {
      var unlockedFlags = {};
      getUnlockedSections().forEach(function (id) { unlockedFlags[id] = true; });
      detail.unlocked = unlockedFlags;
    }

    listeners.slice().forEach(function (listener) {
      try { listener(detail); } catch (_) {}
    });

    try {
      if (typeof global.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent('zamse:unlock-changed', { detail: detail }));
      }
    } catch (_) {}
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return function () {};
    listeners.push(listener);
    return function unsubscribe() {
      var index = listeners.indexOf(listener);
      if (index !== -1) listeners.splice(index, 1);
    };
  }

  // ---------------------------------------------------------------------------
  // État des déblocages en mémoire
  // ---------------------------------------------------------------------------
  /** Fusionne un enregistrement en mémoire. Retourne true si la section vient d'être débloquée. */
  function mergeRecordIntoMemory(record) {
    if (!record) return false;
    var id = normalizeSectionId(record.sectionId);
    if (!id) return false;

    var wasUnlocked = Boolean(unlockedMap[id] && unlockedMap[id].unlocked);
    unlockedMap[id] = Object.assign(
      { sectionId: id, unlocked: true, source: 'unknown', code: '', unlockedAt: Date.now() },
      unlockedMap[id] || {},
      record,
      { sectionId: id, unlocked: true }
    );
    return !wasUnlocked;
  }

  function hydrateFromStorage() {
    var anyAdded = false;
    var localMap = readLocalStorageUnlocks();

    Object.keys(localMap).forEach(function (id) {
      if (localMap[id] && localMap[id].unlocked !== false && mergeRecordIntoMemory(localMap[id])) {
        anyAdded = true;
      }
    });
    writeLocalStorageUnlocks();

    return readDatabaseUnlocks(DB_NAME).then(function (dbMap) {
      Object.keys(dbMap).forEach(function (id) {
        if (mergeRecordIntoMemory(dbMap[id])) anyAdded = true;
        writeIndexedDBUnlock(unlockedMap[id]);
      });

      if (anyAdded) {
        writeLocalStorageUnlocks();
        emitChange({ type: 'hydrated', unlockedSections: getUnlockedSections() });
      }
      return getUnlockedSections();
    });
  }

  function isSectionUnlocked(sectionId) {
    var id = normalizeSectionId(sectionId);
    if (!id) return false;
    if (unlockedMap[id] && unlockedMap[id].unlocked === true) return true;

    // Filet de sécurité : relit le stockage si la mémoire n'est pas encore hydratée.
    var stored = readLocalStorageUnlocks()[id];
    if (stored && stored.unlocked === true) {
      mergeRecordIntoMemory(stored);
      return true;
    }
    return false;
  }

  function isSectionLocked(sectionId) {
    return !isSectionUnlocked(sectionId);
  }

  function getUnlockedSections() {
    return Object.keys(unlockedMap).filter(function (id) {
      return unlockedMap[id] && unlockedMap[id].unlocked === true;
    });
  }

  function getUnlockDetails(sectionId) {
    var id = normalizeSectionId(sectionId);
    return unlockedMap[id] ? Object.assign({}, unlockedMap[id]) : null;
  }

  function grantPermanentUnlock(sectionId, source, codeOrMeta) {
    var id = normalizeSectionId(sectionId);
    if (!id) return null;

    var meta = codeOrMeta !== null && typeof codeOrMeta === 'object'
      ? codeOrMeta
      : { code: codeOrMeta ? String(codeOrMeta).trim() : '' };
    var previous = unlockedMap[id] || {};

    var record = Object.assign({}, previous, {
      sectionId: id,
      unlocked: true,
      source: source || previous.source || 'manual',
      code: meta.code || previous.code || '',
      transactionId: meta.transactionId || previous.transactionId || '',
      deviceId: getDeviceId(),
      unlockedAt: previous.unlockedAt || Date.now()
    });

    unlockedMap[id] = record;
    writeLocalStorageUnlocks();
    writeIndexedDBUnlock(record);

    try {
      if (global.AndroidBilling && typeof global.AndroidBilling.markUnlocked === 'function') {
        global.AndroidBilling.markUnlocked(id, record.source, record.code || record.transactionId || '');
      }
    } catch (_) {}

    emitChange({
      type: 'unlocked',
      sectionId: id,
      label: getSectionLabel(id),
      record: Object.assign({}, record),
      unlockedSections: getUnlockedSections()
    });

    return Object.assign({}, record);
  }

  function revokeUnlock(sectionId) {
    var id = normalizeSectionId(sectionId);
    if (!id) return;

    delete unlockedMap[id];
    writeLocalStorageUnlocks();
    deleteIndexedDBUnlock(id);
    emitChange({ type: 'revoked', sectionId: id, unlockedSections: getUnlockedSections() });
  }

  // ---------------------------------------------------------------------------
  // Clé de licence Chariow
  // ---------------------------------------------------------------------------
  function isResponseValid(body) {
    if (!body || typeof body !== 'object') return false;

    var data = body.data && typeof body.data === 'object' ? body.data : {};
    if (body.is_expired === true || data.is_expired === true) return false;
    if (data.device_activated === false && data.can_activate === false) return false;

    var validFlag = [body, data].some(function (source) {
      return source.is_valid === true || source.valid === true || source.activated === true;
    }) || body.success === true;

    var status = String(body.status || data.status || '').toLowerCase();
    var statusOk = status === 'active' || status === 'valid' || status === 'activated';

    return validFlag || statusOk;
  }

  function postLicenseEndpoint(url, payload) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;

    if (controller && config.timeoutMs > 0) {
      timer = setTimeout(function () {
        try { controller.abort(); } catch (_) {}
      }, config.timeoutMs);
    }

    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    })
      .then(function (response) {
        return response.text().then(function (text) {
          var body;
          try {
            body = text ? JSON.parse(text) : {};
          } catch (_) {
            body = { raw: text };
          }
          return { ok: response.ok, status: response.status, body: body };
        });
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  function verifyChariowKey(keyInput, sectionId) {
    var cleanKey = String(keyInput || '').trim().toUpperCase();
    var id = normalizeSectionId(sectionId);

    if (id && isSectionUnlocked(id)) {
      return success(getSectionLabel(id) + ' déjà débloquée.', { alreadyUnlocked: true, sectionId: id });
    }
    if (cleanKey.length < MIN_LICENSE_KEY_LENGTH) {
      return failure('INVALID_FORMAT', 'Veuillez saisir une clé d’activation valide.');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return failure('OFFLINE', 'Connexion internet requise pour vérifier la clé d’activation.');
    }
    if (typeof fetch !== 'function') {
      return failure('NO_FETCH', 'La vérification réseau n’est pas disponible dans cet environnement.');
    }

    var payload = {
      product_id: getChariowProductId(id),
      license_key: cleanKey,
      device_identifier: getDeviceId()
    };

    return postLicenseEndpoint(config.verifyUrl, payload)
      .then(function (attempt) {
        var canFallback = !attempt.ok && attempt.status === 400 && config.validateUrl;
        if (!canFallback) return attempt;
        return postLicenseEndpoint(config.validateUrl, payload).then(function (fallback) {
          return fallback.ok ? fallback : attempt;
        });
      })
      .then(function (result) {
        var body = result.body || {};

        if (result.ok && isResponseValid(body)) {
          return {
            ok: true,
            sectionId: id,
            record: id ? grantPermanentUnlock(id, 'chariow', cleanKey) : null,
            message: body.message || 'Clé d’activation vérifiée. Déblocage permanent activé !'
          };
        }

        var data = body.data && typeof body.data === 'object' ? body.data : {};
        return {
          ok: false,
          code: 'REJECTED',
          status: result.status,
          message: body.message || body.error || data.message || 'Clé d’activation refusée par Chariow.'
        };
      })
      .catch(function (error) {
        console.error('Vérification Chariow impossible : ' + error);
        var isTimeout = error && error.name === 'AbortError';
        return {
          ok: false,
          code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          message: isTimeout
            ? 'La vérification a expiré. Vérifiez votre connexion et réessayez.'
            : 'Erreur réseau lors de la vérification de la clé.'
        };
      });
  }

  // ---------------------------------------------------------------------------
  // Google Play Billing
  // Le paiement est réalisé par le code natif Android (BillingClient) exposé via
  // window.AndroidBilling.buy(productId). Le résultat revient par window.onBillingState.
  // ---------------------------------------------------------------------------
  function payWithGooglePlay(sectionId) {
    var id = normalizeSectionId(sectionId);
    var label = getSectionLabel(id);

    if (id && isSectionUnlocked(id)) {
      return success(label + ' est déjà débloquée.', { alreadyUnlocked: true, sectionId: id });
    }
    if (!hasNativeBilling()) {
      return failure('NOT_SUPPORTED', 'Le paiement Google Play n’est disponible que dans l’application installée depuis le Play Store.');
    }

    var productId = getPlayProductId(id);
    if (!productId) {
      return failure('NO_PRODUCT', 'Aucun produit Google Play n’est associé à cette section.');
    }

    try {
      global.AndroidBilling.buy(productId);
      return success('Ouverture de Google Play…', { pending: true, sectionId: id });
    } catch (error) {
      console.error('Appel Google Play impossible : ' + error);
      return failure('BILLING_ERROR', 'Impossible d’ouvrir Google Play. Réessayez dans un instant.');
    }
  }

  function restorePurchases() {
    if (!hasNativeBilling() || typeof global.AndroidBilling.refresh !== 'function') {
      return Promise.resolve({
        ok: false,
        message: 'La restauration n’est disponible que dans l’application installée depuis le Play Store.'
      });
    }
    try {
      global.AndroidBilling.refresh();
      return success('Recherche de vos achats Google Play…', { pending: true });
    } catch (_) {
      return Promise.resolve({ ok: false, message: 'Impossible de contacter Google Play.' });
    }
  }

  /** Rappel appelé par le code natif : { owned: [productId], prices: {productId: "prix"}, message } */
  function handleBillingState(state) {
    state = state || {};

    if (state.prices && typeof state.prices === 'object') {
      // La liste reçue remplace l'ancienne : un produit retiré perd son prix.
      playPrices = Object.create(null);
      Object.keys(state.prices).forEach(function (productId) {
        if (state.prices[productId]) playPrices[productId] = String(state.prices[productId]);
      });
    }

    var owned = Array.isArray(state.owned) ? state.owned : [];
    var productIds = config.playProductIds || {};
    var granted = false;

    Object.keys(productIds).forEach(function (sectionId) {
      if (owned.indexOf(productIds[sectionId]) === -1) return;
      var wasUnlocked = isSectionUnlocked(sectionId);
      grantPermanentUnlock(sectionId, 'google_play', { transactionId: productIds[sectionId] });
      if (!wasUnlocked) granted = true;
    });

    // Les déblocages existants (ex. code Chariow) ne sont jamais révoqués ici.
    emitChange({
      type: 'billing',
      granted: granted,
      unlockedSections: getUnlockedSections(),
      message: state.message || ''
    });
  }

  global.onBillingState = handleBillingState;

  // ---------------------------------------------------------------------------
  // Initialisation
  // ---------------------------------------------------------------------------
  hydrateFromStorage();

  try {
    if (hasNativeBilling() && typeof global.AndroidBilling.refresh === 'function') {
      global.AndroidBilling.refresh();
    }
  } catch (_) {}

  global.Unlock_Pack_System = {
    version: '2.2.0',
    config: config,
    SECTION_META: SECTION_META,
    normalizeSectionId: normalizeSectionId,
    getSectionLabel: getSectionLabel,
    getPriceLabel: getPriceLabel,
    getAllSectionIds: getAllSectionIds,
    getDeviceId: getDeviceId,
    isSectionUnlocked: isSectionUnlocked,
    isSectionLocked: isSectionLocked,
    getUnlockedSections: getUnlockedSections,
    getUnlockDetails: getUnlockDetails,
    grantPermanentUnlock: grantPermanentUnlock,
    revokeUnlock: revokeUnlock,
    verifyChariowKey: verifyChariowKey,
    payWithGooglePlay: payWithGooglePlay,
    restorePurchases: restorePurchases,
    hasNativeBilling: hasNativeBilling,
    hydrateFromStorage: hydrateFromStorage,
    subscribe: subscribe
  };
})(typeof window !== 'undefined' ? window : this);
