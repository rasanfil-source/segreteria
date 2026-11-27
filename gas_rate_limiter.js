/**
 * GeminiRateLimiter.gs - Gestione Quote API Gemini
 * 
 * SINCRONO - Compatibile con Google Apps Script
 * Configurazione modelli centralizzata in gas_config.js
 * Ripristino delle quote: ore 9:00 italiane (mezzanotte del Pacifico)
 * Cache ottimizzata per ridurre le letture di PropertiesService
 * 
 * FUNZIONALITÀ:
 * - Traccia utilizzo RPM (richieste/minuto), TPM (token/minuto), RPD (richieste/giorno)
 * - Seleziona automaticamente il modello disponibile
 * - Applica throttling quando ci si avvicina ai limiti
 * - Passa al modello di riserva se il principale è esaurito
 */
var GeminiRateLimiter = class GeminiRateLimiter {
  constructor(options = {}) {
    console.log('🚦 Inizializzazione GeminiRateLimiter...');

    // ================================================================
    // CONFIGURAZIONE MODELLI (Legge da CONFIG)
    // ================================================================

    // Legge modelli da CONFIG.GEMINI_MODELS (centralizzato)
    if (typeof CONFIG !== 'undefined' && CONFIG.GEMINI_MODELS) {
      this.models = CONFIG.GEMINI_MODELS;
      this.models = this._normalizeDeprecatedModelNames(this.models);
      console.log('   \u2713 Modelli caricati da CONFIG.GEMINI_MODELS');
    } else {
      // Fallback se CONFIG non disponibile
      console.warn('   \u26A0\uFE0F CONFIG.GEMINI_MODELS non trovato, uso default');
      // Valori prudenziali secondo la policy: 3.8 Flash per le generazioni,
      // 3.5 Flash-Lite per i compiti rapidi o ausiliari.
      this.models = {
        'flash-primary': {
          name: 'gemini-3.8-flash',
          rpm: 10, tpm: 250000, rpd: 1500,
          contextWindowTokens: 1048576,
          useCases: ['generation', 'all']
        },
        'flash-primary-backup': {
          name: 'gemini-3.8-flash',
          rpm: 10, tpm: 250000, rpd: 1500,
          contextWindowTokens: 1048576,
          useCases: ['generation', 'backup']
        },
        'flash-lite': {
          name: 'gemini-3.5-flash-lite',
          rpm: 15, tpm: 250000, rpd: 1000,
          contextWindowTokens: 1048576,
          useCases: ['fallback', 'classification', 'quick_check', 'language', 'semantic', 'newsletter_summary']
        },
        'flash-lite-backup': {
          name: 'gemini-3.5-flash-lite',
          rpm: 15, tpm: 250000, rpd: 1000,
          contextWindowTokens: 1048576,
          useCases: ['fallback', 'backup', 'classification', 'quick_check', 'language', 'semantic', 'newsletter_summary']
        }
      };
    }

    // Legge strategia da CONFIG.MODEL_STRATEGY (centralizzato)
    if (typeof CONFIG !== 'undefined' && CONFIG.MODEL_STRATEGY) {
      this.strategies = CONFIG.MODEL_STRATEGY;
      console.log('   \u2713 Strategia caricata da CONFIG.MODEL_STRATEGY');
    } else {
      // Impostazione predefinita di fallback
      this.strategies = {
        'quick_check': ['flash-lite'],
        'classification': ['flash-lite'],
        'language': ['flash-lite'],
        'newsletter_summary': ['flash-lite'],
        'generation': ['flash-primary', 'flash-primary-backup', 'flash-lite', 'flash-lite-backup'],
        'semantic': ['flash-lite', 'flash-lite-backup'],
        'fallback': ['flash-lite', 'flash-lite-backup']
      };
    }

    // Modello di default (primo nella lista generation)
    this.defaultModel = (this.strategies.generation && this.strategies.generation[0]) ||
      Object.keys(this.models)[0] ||
      'flash-primary';

    // ================================================================
      // Cache in memoria per ridurre le letture di PropertiesService.
    // ================================================================

    this.cache = {
      rpmWindow: [],
      tpmWindow: [],
      lastCacheUpdate: 0,
      lastPersistUpdate: 0,
      cacheTTL: 10000  // 10 secondi cache TTL
    };

    // ================================================================
    // PERSISTENZA (PropertiesService)
    // ================================================================

    this.props = options.props || PropertiesService.getScriptProperties();

    // Sincronizzazione dello stato con lo storage persistente.
    this._recoverFromWAL(options.alreadyLocked || false);

    // Inizializza contatori se non esistono
    this._initializeCounters(options.alreadyLocked === true);

    // ================================================================
    // CONFIGURAZIONE THROTTLING
    // ================================================================

    this.safetyMargin = {
      rpm: 0.8,   // 80% del limite RPM
      tpm: 0.8,
      rpd: (typeof CONFIG !== 'undefined' && Number.isFinite(CONFIG.SAFETY_VALVE_THRESHOLD))
        ? CONFIG.SAFETY_VALVE_THRESHOLD
        : 0.8
    };

    this.throttleDelays = {
      rpm: 250,    // Calibrato dinamicamente in _shouldThrottle
      tpm: 1000,
      rpd: 15000
    };

    // Exponential backoff
    const backoffConfig = (typeof CONFIG !== 'undefined' && CONFIG.GEMINI_BACKOFF) ? CONFIG.GEMINI_BACKOFF : {};
    this.backoffBase = Number(backoffConfig.retryDelayMs) > 0 ? Number(backoffConfig.retryDelayMs) : 4000;
    this.backoffMultiplier = Number(backoffConfig.factor) > 1 ? Number(backoffConfig.factor) : 2.5;
    this.maxBackoff = Number(backoffConfig.maxBackoffMs) > 0 ? Number(backoffConfig.maxBackoffMs) : 120000;
    this.defaultMaxRetries = Number(backoffConfig.rateLimiterMaxRetries) > 0 ? Number(backoffConfig.rateLimiterMaxRetries) : 2;

    console.log('✓ GeminiRateLimiter inizializzato');
    console.log(`   Modelli: ${Object.keys(this.models).join(', ')}`);
    console.log(`   Default: ${this.defaultModel}`);
  }

  /**
   * Sostituisce nomi modello deprecati/ritirati con equivalenti supportati.
   * Mantiene la stessa struttura dell'oggetto modelli.
   *
   * @param {Object<string, {name: string}>} models
   * @returns {Object<string, {name: string}>}
   */
  _normalizeDeprecatedModelNames(models) {
    const deprecatedMap = {
      // Associa gli alias Lite configurati al profilo operativo rapido.
      'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
      'gemini-2.5-flash-exp': 'gemini-3.5-flash-lite',
      'gemini-2.0-flash-exp': 'gemini-3.5-flash-lite',
      'gemini-2.0-flash': 'gemini-3.5-flash-lite',
      'gemini-2.0-flash-lite': 'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite': 'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite-preview': 'gemini-3.5-flash-lite',
      // Il catalogo usa il modello Gemini 3 Flash Preview come modello di fascia completa.
      'gemini-3.1-flash': 'gemini-3-flash-preview',
      'gemini-2.5-flash': 'gemini-3.8-flash',
      'gemini-3.5-flash': 'gemini-3.8-flash',
      'gemini-3.7-flash': 'gemini-3.8-flash'
    };

    const knownCurrentModels = [
      'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-3-flash-preview'
    ];

    const normalized = {};
    Object.keys(models || {}).forEach(modelKey => {
      const modelConfig = models[modelKey] || {};
      const currentName = modelConfig.name;
      const replacement = deprecatedMap[currentName];

      if (replacement) {
        console.warn(`⚠️ Modello deprecato rilevato per '${modelKey}': ${currentName} → ${replacement}`);
      } else if (currentName && !knownCurrentModels.includes(currentName)) {
        console.warn(`⚠️ Modello sconosciuto per '${modelKey}': '${currentName}' non è tra i modelli noti né deprecati. Verificare CONFIG.`);
      }

      const fallbackName = this._getFallbackModelNameForKey_(modelKey, modelConfig);

      normalized[modelKey] = Object.assign({}, modelConfig, {
        name: replacement || ((currentName === undefined || currentName === null || (typeof currentName === 'string' && currentName.trim() === '')) ? fallbackName : currentName)
      });

      const nameWasMissing = currentName === undefined || currentName === null;
      const nameWasEmpty = typeof currentName === 'string' && currentName.trim() === '';
      if (nameWasMissing || nameWasEmpty) {
        console.warn(`⚠️ Modello '${modelKey}' con name ${nameWasMissing ? 'assente' : 'vuoto'} in CONFIG: uso fallback '${normalized[modelKey].name}'.`);
      }
    });

    // Restituisce sempre una nuova copia normalizzata: il chiamante decide se riassegnarla.
    return normalized;
  }

  _getFallbackModelNameForKey_(modelKey, modelConfig) {
    const key = String(modelKey || '').toLowerCase();
    const useCases = Array.isArray(modelConfig && modelConfig.useCases)
      ? modelConfig.useCases.map(value => String(value || '').toLowerCase())
      : [];
    const isLiteTask = key.includes('lite') || useCases.some(value =>
      ['quick_check', 'classification', 'language', 'semantic', 'newsletter_summary'].includes(value)
    );
    return isLiteTask ? 'gemini-3.5-flash-lite' : 'gemini-3.8-flash';
  }

  _initializeCounters(alreadyLocked = false) {
    const lock = alreadyLocked ? null : LockService.getScriptLock();
    let lockAcquired = alreadyLocked;
    try {
      // Tentativo di acquisizione lock con retry (backoff breve)
      for (let i = 0; !lockAcquired && i < 3; i++) {
        if (lock.tryLock(2000)) {
          lockAcquired = true;
          break;
        }
        if (i < 2) {
          Utilities.sleep(500 * (i + 1));
        }
      }

      if (lockAcquired) {
        // Rilegge le proprietà dopo aver acquisito il lock per evitare condizioni di concorrenza.
        // Usa la data del Pacifico per seguire il ripristino delle quote Google.
        // Il ripristino di Google avviene a mezzanotte del Pacifico = 9:00 AM italiana
        const storedDate = this.props.getProperty('rate_limit_date');
        const pacificDate = this._getPacificDate();

        // Reset quando cambia la data Pacific (non italiana!)
        if (storedDate !== pacificDate) {
          console.log(`📅 Giorno Pacific cambiato (${pacificDate}), reset contatori giornalieri`);
          console.log(`   (Ora italiana: ${Utilities.formatDate(new Date(), 'Europe/Rome', 'HH:mm')})`);
          this._resetDailyCounters();
          // Svuota la cache locale per rendere immediato il ripristino.
          this.cache.lastCacheUpdate = 0;
        }
      } else {
        console.warn('⚠️ Impossibile acquisire lock per reset quota, salto controllo');
        this._syncQuotaStateAfterResetLockMiss_();
      }
    } catch (e) {
      console.error(`❌ Errore durante lock inizializzazione quota: ${e.message}`);
    } finally {
      if (lockAcquired && lock) {
        try {
          lock.releaseLock();
        } catch (e) {
          console.warn(`⚠️ Errore rilascio lock (QuotaReset): ${e.message}`);
        }
      }
    }
  }

  _syncQuotaStateAfterResetLockMiss_() {
    try {
      this._ensureWindowCache();
      const pacificDate = this._getPacificDate();
      const storedDate = this.props.getProperty('rate_limit_date');
      if (storedDate === pacificDate) {
        console.log('✓ Reset quota già persistito da un altro trigger concorrente, riallineo cache locale');
        this._refreshCache();
        return true;
      }

      this.cache.lastCacheUpdate = 0;
    } catch (e) {
      console.warn(`⚠️ Riallineamento quota dopo lock mancato fallito: ${e.message}`);
    }
    return false;
  }

  _resetDailyCounters() {
    const todayPacific = this._getPacificDate();
    const newProps = {};
    for (const modelKey in this.models) {
      newProps[`rpd_${modelKey}`] = '0';
      newProps[`rpd_date_${modelKey}`] = todayPacific;
      newProps[`tokens_${modelKey}`] = '0';
    }

    // Le finestre RPM/TPM sono rolling e non seguono il confine giornaliero RPD.
    // Mantenerle evita un burst artificiale a cavallo della mezzanotte Pacific.
    newProps.rate_limit_date = todayPacific;
    this.props.setProperties(newProps);
    this.cache.lastCacheUpdate = 0;
    console.log('✓ Contatori giornalieri resettati');
  }

  /**
   * Ottieni data in formato italiano (per logging user-friendly)
   */
  _getItalianDate() {
    const now = new Date();
    const italianDate = Utilities.formatDate(now, 'Europe/Rome', 'yyyy-MM-dd');
    return italianDate;
  }

  /**
   * Restituisce la data del Pacifico usata per il ripristino delle quote Google.
   * La mezzanotte del Pacifico corrisponde alle 9:00 italiane in inverno e alle 8:00 in estate.
   */
  _getPacificDate() {
    const now = new Date();
    try {
      // America/Los_Angeles gestisce automaticamente DST (PST/PDT)
      const pacificDate = Utilities.formatDate(now, 'America/Los_Angeles', 'yyyy-MM-dd');

      return pacificDate;
    } catch (error) {
      console.error(`❌ Errore getPacificDate: ${error.message}`);
      const intlPacific = this._formatPacificDateWithIntl_(now);
      if (intlPacific) return intlPacific;
      // Fallback conservativo se il timezone IANA non è disponibile: PST fisso (UTC-8).
      const fallbackPacific = new Date(now.getTime() - (8 * 60 * 60 * 1000));
      const year = fallbackPacific.getUTCFullYear();
      const month = String(fallbackPacific.getUTCMonth() + 1).padStart(2, '0');
      const day = String(fallbackPacific.getUTCDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
  }

  _formatPacificDateWithIntl_(date = new Date()) {
    if (typeof Intl === 'undefined' || !Intl || typeof Intl.DateTimeFormat !== 'function') {
      return null;
    }
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).formatToParts(date);
      const byType = {};
      parts.forEach(part => {
        if (part && part.type) byType[part.type] = part.value;
      });
      if (byType.year && byType.month && byType.day) {
        return `${byType.year}-${byType.month}-${byType.day}`;
      }
    } catch (_) {
      // Ultimo fallback nel chiamante.
    }
    return null;
  }

  // ================================================================
  // SELEZIONE MODELLO
  // ================================================================

  selectModel(taskType, options, alreadyLocked = false) {
    options = options || {};


    if (alreadyLocked) {
      this._recoverFromWAL(true);
      this._refreshCache();
      return this._selectModelUnlocked(taskType, options);
    }

    const lockResult = this._withRateLimitLock_(function () {
      this._recoverFromWAL(true);
      this._refreshCache();
      return this._selectModelUnlocked(taskType, options);
    }.bind(this), {
      timeoutReason: 'rate_limiter_lock_timeout',
      lockDescription: 'selezione modello'
    });

    if (!lockResult.ok) {
      return lockResult.result;
    }
    return lockResult.result;
  }

  _selectModelUnlocked(taskType, options) {
    options = options || {};
    const forceModel = options.forceModel || null;
    const requireBackupKey = options.requireBackupKey === true;
    const allowBackupKey = options.allowBackupKey !== false;
    const estimatedTokens = options.estimatedTokens || 1000;
    const excludedModelKeys = options.excludeModelKeys instanceof Set
      ? options.excludeModelKeys
      : new Set(Array.isArray(options.excludeModelKeys) ? options.excludeModelKeys : []);

    if (forceModel && this.models[forceModel] && !excludedModelKeys.has(forceModel)) {
      const forcedModelIsBackup = this._modelUsesBackupKey_(forceModel, this.models[forceModel]);
      if ((!requireBackupKey || forcedModelIsBackup) && (allowBackupKey || !forcedModelIsBackup)) {
        return this._validateModelAvailability(forceModel, estimatedTokens);
      }
    }

    const candidates = this._getCandidateModels(taskType);
    for (let i = 0; i < candidates.length; i++) {
      const modelKey = candidates[i];
      if (excludedModelKeys.has(modelKey)) continue;
      const candidateUsesBackupKey = this._modelUsesBackupKey_(modelKey, this.models[modelKey]);
      if (requireBackupKey && !candidateUsesBackupKey) continue;
      if (!allowBackupKey && candidateUsesBackupKey) continue;
      const result = this._validateModelAvailability(modelKey, estimatedTokens);
      if (result.available) {
        console.log(`✓ Selezionato: ${modelKey} per ${taskType}`);
        return result;
      }
    }

    return {
      available: false,
      modelKey: null,
      reason: 'all_quotas_exhausted',
      nextResetTime: this._getNextResetTime()
    };
  }

  _getCandidateModels(taskType) {
    const taskStrategies = this.strategies || {};
    const resolvedStrategies = Object.assign(
      {
        classification: taskStrategies['quick_check'] || ['flash-lite'],
        language: taskStrategies['quick_check'] || ['flash-lite'],
        newsletter_summary: taskStrategies['quick_check'] || ['flash-lite']
      },
      taskStrategies
    );

    return resolvedStrategies[taskType] || resolvedStrategies['fallback'] || ['flash-lite', 'flash-lite-backup'];
  }

  _withRateLimitLock_(fn, options) {
    options = options || {};
    const timeoutReason = options.timeoutReason || 'lock_timeout';
    const lockDescription = options.lockDescription || 'rate limiter';
    const lock = LockService.getScriptLock();
    let lockAcquired = false;
    const maxLockAttempts = 3;

    for (let attempt = 0; attempt < maxLockAttempts; attempt++) {
      lockAcquired = lock.tryLock(5000);
      if (lockAcquired) break;
      if (attempt < maxLockAttempts - 1) {
        const backoffMs = 150 * Math.pow(2, attempt) + Math.floor(Math.random() * 100);
        Utilities.sleep(backoffMs);
      }
    }

    if (!lockAcquired) {
      console.warn(`⚠️ Lock non acquisito per ${lockDescription} dopo retry`);
      return {
        ok: false,
        result: {
          available: false,
          modelKey: null,
          reason: timeoutReason,
          nextResetTime: this._getNextResetTime()
        }
      };
    }

    try {
      return { ok: true, result: fn() };
    } finally {
      try {
        lock.releaseLock();
      } catch (releaseError) {
        console.warn(`⚠️ Errore rilascio lock ${lockDescription}: ${releaseError.message}`);
      }
    }
  }

  _validateModelAvailability(modelKey, estimatedTokens) {
    const model = this.models[modelKey];
    if (!model) {
      return { available: false, reason: 'model_not_found_in_config', message: `Modello '${modelKey}' non trovato in GEMINI_MODELS` };
    }

    // Controllo quote per modelKey logico (evita over-count tra alias fisici)
    const todayPacific = this._getPacificDate();
    const rpdDate = this.props.getProperty(`rpd_date_${modelKey}`) || '';
    const rpdUsed = rpdDate === todayPacific
      ? (parseInt(this.props.getProperty(`rpd_${modelKey}`) || '0', 10) || 0)
      : 0;
    const rpmUsed = this._getRequestsInWindow('rpm', modelKey);
    const tpmUsed = this._getTokensInWindow('tpm', modelKey);
    const rpdLeft = model.rpd - rpdUsed;

    if (rpdLeft <= 0) {
      return {
        available: false,
        modelKey: modelKey,
        reason: 'rpd_exhausted',
        quotaLeft: { rpd: 0 }
      };
    }

    // Controllo RPM (ultimo minuto)
    const rpmLeft = model.rpm - rpmUsed;

    if (rpmLeft <= 0) {
      return {
        available: false,
        modelKey: modelKey,
        reason: 'rpm_exhausted',
        retryAfter: 60
      };
    }

    // Controllo TPM (ultimo minuto)
    const tpmLeft = model.tpm - tpmUsed;

    if (tpmLeft < estimatedTokens) {
      return {
        available: false,
        modelKey: modelKey,
        reason: 'tpm_insufficient',
        quotaLeft: { tpm: tpmLeft },
        retryAfter: 60
      };
    }

    // Modello disponibile
    return {
      available: true,
      modelKey: modelKey,
      model: model,
      quotaLeft: {
        rpd: rpdLeft,
        rpm: rpmLeft,
        tpm: tpmLeft
      },
      shouldThrottle: this._shouldThrottle(modelKey, rpdUsed, rpmUsed, tpmUsed)
    };
  }

  _shouldThrottle(modelKey, rpdUsed, rpmUsed, tpmUsed) {
    const model = this.models[modelKey];

    const rpdRatio = rpdUsed / model.rpd;
    const rpmRatio = rpmUsed / model.rpm;
    const tpmRatio = tpmUsed / model.tpm;

    if (rpdRatio >= this.safetyMargin.rpd) {
      this._applySafetyValve_();
      const rpdDelay = Math.min(60000, Math.max(this.throttleDelays.rpd, Math.round((rpdRatio - this.safetyMargin.rpd + 0.05) * 120000)));
      return { needed: true, reason: 'rpd', delay: rpdDelay };
    }
    if (rpmRatio >= this.safetyMargin.rpm) {
      const minIntervalMs = Math.ceil(60000 / Math.max(1, model.rpm));
      const overSafetyRequests = Math.max(1, rpmUsed - Math.floor(model.rpm * this.safetyMargin.rpm) + 1);
      const rpmDelay = Math.min(30000, Math.max(this.throttleDelays.rpm, overSafetyRequests * minIntervalMs));
      return { needed: true, reason: 'rpm', delay: rpmDelay };
    }
    if (tpmRatio >= this.safetyMargin.tpm) {
      const tpmDelay = Math.min(30000, Math.max(this.throttleDelays.tpm, Math.round((tpmRatio - this.safetyMargin.tpm + 0.05) * 60000)));
      return { needed: true, reason: 'tpm', delay: tpmDelay };
    }

    return { needed: false };
  }

  _applySafetyValve_() {
    if (typeof CONFIG === 'undefined') return;
    const initialCap = Number(CONFIG.MAX_EMAILS_PER_RUN);
    if (!Number.isFinite(initialCap) || initialCap <= 1) return;


    const todayPacific = this._getPacificDate();
    const dateKey = 'safety_valve_last_date';
    const valueKey = 'safety_valve_reduced_value';
    const originalKey = 'safety_valve_original_value';
    const alreadyAppliedToday = this.props.getProperty(dateKey) === todayPacific;

    if (alreadyAppliedToday) {
      // GAS usa runtime effimero: ricarichiamo il valore ridotto persistito a ogni esecuzione.
      const currentCap = Number(CONFIG.MAX_EMAILS_PER_RUN);
      if (!Number.isFinite(currentCap) || currentCap <= 1) return;
      const stored = parseInt(this.props.getProperty(valueKey) || '0', 10);
      const canReapplyStored =
        stored > 0 &&
        currentCap >= stored;

      if (canReapplyStored && stored < currentCap) {
        console.warn(`🚨 Safety Valve (persistita rilevata): raccomando MAX_EMAILS_PER_RUN → ${stored}`);
      }
      return;
    }

    const currentCap = Number(CONFIG.MAX_EMAILS_PER_RUN);
    if (!Number.isFinite(currentCap) || currentCap <= 1) return;
    const reduced = Math.max(1, Math.floor(currentCap / 2));
    if (reduced < currentCap) {
      console.warn(`🚨 Safety Valve attiva: MAX_EMAILS_PER_RUN ${currentCap} → ${reduced}`);
      this.props.setProperty(dateKey, todayPacific);
      this.props.setProperty(valueKey, String(reduced));
      this.props.setProperty(originalKey, String(currentCap));
    }
  }

  // ================================================================
  // ESECUZIONE RICHIESTA (SINCRONO)
  // ================================================================

  /**
   * Esegue una richiesta tramite il limitatore.
   * L'esecuzione è sincrona in Google Apps Script.
   * 
   * @param {string} taskType - Tipo di attività: 'quick_check', 'generation' e altri valori configurati.
   * @param {Function} requestFn - Funzione che riceve (modelName, requestContext) ed esegue la richiesta
   * @param {Object} options - {estimatedTokens, maxRetries, forceModel, skipRateLimit}
   * @returns {Object} {success, result, modelUsed, quotaUsed}
   */
  executeRequest(taskType, requestFn, options) {
    options = options || {};

    // ═══════════════════════════════════════════════════════════════════
    // BYPASS ESPLICITO
    // Mantiene il percorso diretto solo per i chiamanti che lo richiedono.
    // ═══════════════════════════════════════════════════════════════════
    if (options.skipRateLimit) {
      console.warn('\u23E9 RateLimiter bypass esplicito');
      try {
        const startTime = Date.now();
        // Esecuzione diretta senza controlli quota
        const backupModelName = options.modelNameOverride || 'gemini-3.8-flash';
        let resolvedModelKey = this._resolveModelKey_(options.forceModel || options.modelKeyOverride || backupModelName);
        if (options.usesBackupKey && resolvedModelKey && !this._modelUsesBackupKey_(resolvedModelKey, this.models[resolvedModelKey])) {
          const primaryModelKey = resolvedModelKey;
          resolvedModelKey = Object.keys(this.models).find(key =>
            this.models[key].name === backupModelName && this._modelUsesBackupKey_(key, this.models[key]));
          // Il failover può usare anche un modello privo di una strategia backup esplicita.
          if (!resolvedModelKey) {
            resolvedModelKey = primaryModelKey + '-backup';
            this.models[resolvedModelKey] = Object.assign({}, this.models[primaryModelKey]);
          }
        }
        const resolvedModel = resolvedModelKey && this.models ? this.models[resolvedModelKey] : null;
        // Ogni tentativo consuma RPD prima della chiamata, anche se fallisce.
        let counters = resolvedModelKey
          ? this._incrementCountersAtomic(resolvedModelKey, 0)
          : { rpd: 0, tokens: 0 };
        const requestResult = this._safeExecuteRequestFn_(requestFn, backupModelName, {
          taskType: taskType,
          modelKey: resolvedModelKey,
          model: resolvedModel,
          usesBackupKey: this._modelUsesBackupKey_(resolvedModelKey, resolvedModel)
        });
        const normalizedResult = this._normalizeRequestResultEnvelope_(requestResult);
        const accountedTokens = this._resolveAccountedTokens_(normalizedResult, options.estimatedTokens || 0);
        const duration = Date.now() - startTime;
        if (resolvedModelKey) {
          counters = this._incrementCountersAtomic(resolvedModelKey, accountedTokens, false, false);
        }

        return {
          success: true,
          result: normalizedResult.result,
          modelUsed: backupModelName,
          actualTokens: normalizedResult.actualTokens,
          usageMetadata: normalizedResult.usageMetadata,
          // Tracciamo almeno i consumi giornalieri anche in bypass per mantenere coerenza locale/remota.
          quotaUsed: { rpd: counters.rpd || 0, rpm: 1, tokens: accountedTokens },
          duration: duration
        };
      } catch (e) {
        throw e;
      }
    }
    // ═══════════════════════════════════════════════════════════════════

    const estimatedTokens = options.estimatedTokens ?? 1000;
    let maxRetries = options.maxRetries ?? this.defaultMaxRetries ?? 2;
    const forceModel = options.forceModel || null;
    const requireBackupKey = options.requireBackupKey === true;
    const allowBackupKey = options.allowBackupKey !== false;
    const excludedModelKeys = new Set();

    // 1. Esecuzione con retry (sincrono)
    var lastError = null;
    for (var attempt = 0; attempt < maxRetries; attempt++) {
      const selection = this._selectAndReserveModel(taskType, {
        estimatedTokens: estimatedTokens,
        forceModel: forceModel,
        requireBackupKey: requireBackupKey,
        allowBackupKey: allowBackupKey,
        excludeModelKeys: excludedModelKeys
      });

      if (!selection.available) {
        console.error(`\u274C Nessun modello disponibile (tentativo ${attempt + 1}): ${selection.reason}`);
        if (selection.reason === 'model_not_found_in_config') {
          throw new Error('CONFIG_ERROR: ' + (selection.message || selection.reason));
        }
        if (selection.reason === 'lock_timeout' || selection.reason === 'rate_limiter_lock_timeout') {
          throw new Error('TEMPORARY_LOCK_TIMEOUT: Impossibile selezionare il modello per elevata concorrenza.');
        }
        throw new Error('QUOTA_EXHAUSTED: ' + selection.reason);
      }

      const modelKey = selection.modelKey;
      const model = selection.model;
      const shouldThrottle = selection.shouldThrottle;
      const reservationId = selection.reservationId;
      let requestStartTime = Date.now();

      // 1.2 Throttling
      if (shouldThrottle && shouldThrottle.needed) {
        console.warn(`\u23F8\uFE0F Throttling (${shouldThrottle.reason}): ${shouldThrottle.delay}ms`);
        Utilities.sleep(shouldThrottle.delay);
      }

      try {
        requestStartTime = Date.now();

        console.log(`🚀 Tentativo richiesta ${attempt + 1}/${maxRetries}`);
        console.log(`   Modello: ${model.name}, Task: ${taskType}`);

        // CHIAMATA SINCRONA (nessuna attesa)
        const requestResult = this._safeExecuteRequestFn_(requestFn, model.name, {
          taskType: taskType,
          modelKey: modelKey,
          model: model,
          usesBackupKey: this._modelUsesBackupKey_(modelKey, model)
        });
        const normalizedResult = this._normalizeRequestResultEnvelope_(requestResult);

        const duration = Date.now() - requestStartTime;

        // Completa la richiesta consumando contatori giornalieri e consolidando la riserva RPM/TPM.
        // Se Gemini restituisce usageMetadata.totalTokenCount, usiamo il consumo reale;
        // altrimenti manteniamo la stima prudenziale precedente.
        const accountedTokens = this._resolveAccountedTokens_(normalizedResult, estimatedTokens);
        try {
          this._trackRequest(modelKey, accountedTokens, duration, reservationId);
        } catch (trackingError) {
          // La chiamata remota e gia riuscita: non scartiamo l'output e non la
          // ripetiamo. La reservation RPM/TPM e gia persistita e resta prudenziale;
          // il mancato accounting RPD viene reso visibile per il recupero operativo.
          console.warn(`⚠️ Accounting post-risposta fallito per ${modelKey}; risposta preservata: ${trackingError.message}`);
          try {
            if (this.props && typeof this.props.setProperty === 'function') {
              this.props.setProperty(`quota_tracking_recovery_${modelKey}`, JSON.stringify({
                ts: Date.now(),
                tokens: accountedTokens,
                error: String(trackingError.message || trackingError).substring(0, 300)
              }));
            }
          } catch (_) { }
        }

        console.log(`✓ Successo (${duration}ms)`);

        return {
          success: true,
          result: normalizedResult.result,
          modelUsed: model.name,
          modelKey: modelKey,
          reservationId: reservationId,
          duration: duration,
          actualTokens: normalizedResult.actualTokens,
          usageMetadata: normalizedResult.usageMetadata,
          quotaUsed: {
            rpd: parseInt(this.props.getProperty(`rpd_${modelKey}`) || '0', 10) || 0,
            rpm: this._getRequestsInWindow('rpm', modelKey),
            tokens: accountedTokens
          }
        };

      } catch (error) {
        lastError = error;
        const errorMsg = error.message || '';

        // Uso la classificazione centralizzata (difensiva in caso di runtime modulare)
        let classifiedError = typeof classifyError === 'function' ? classifyError(error) : { type: 'UNKNOWN', retryable: false, message: errorMsg };
        const normalizedErrorMsg = String(errorMsg || '').toLowerCase();
        if (!classifiedError.retryable && (
          error.isTransient === true ||
          normalizedErrorMsg.indexOf('testo vuoto') !== -1 ||
          normalizedErrorMsg.indexOf('empty text') !== -1
        )) {
          classifiedError = { type: 'NETWORK', retryable: true, message: errorMsg };
        }

        const shouldConsumeMinuteReservation = classifiedError.retryable ||
          error.code === 'TRUNCATED_OUTPUT' ||
          errorMsg.indexOf('PRIMARY_QUOTA_EXHAUSTED') !== -1 ||
          errorMsg.indexOf('QUOTA_EXHAUSTED_ALL_KEYS') !== -1;

        try {
          if (reservationId) {
            if (shouldConsumeMinuteReservation) {
              this._finalizeReservation(modelKey, reservationId, Date.now() - requestStartTime);
            } else {
              this._releaseReservation(modelKey, reservationId);
            }
          }
        } catch (reservationError) {
          console.warn(`⚠️ Aggiornamento reservation fallito (${modelKey}/${reservationId}): ${reservationError.message}`);
        }

        // Un endpoint ritirato non si recupera con sleep o con un'altra chiave.
        // Prova ogni nome distinto della catena al massimo una volta per richiesta.
        if (/\b404\b/.test(errorMsg) && !/cached\s*content|cachedcontent/i.test(errorMsg)) {
          for (const key of Object.keys(this.models)) {
            if (this.models[key].name === model.name) excludedModelKeys.add(key);
          }
          const chain = this.strategies[taskType] || this.strategies.fallback || [];
          if (!forceModel && chain.some(key => {
            if (!this.models[key] || excludedModelKeys.has(key)) return false;
            const backup = this._modelUsesBackupKey_(key, this.models[key]);
            return backup ? allowBackupKey : !requireBackupKey;
          })) {
            maxRetries++;
            console.warn(`Modello ${model.name} non disponibile: passo al successivo configurato.`);
            continue;
          }
          throw error;
        }

        // Se fallisce la chiave primaria, escludiamo soltanto quel modelKey e
        // lasciamo che il tentativo successivo selezioni il corrispondente backup.
        if (error.code === 'MODEL_QUOTA_EXCEEDED' && !forceModel) {
          excludedModelKeys.add(modelKey);
          const hasCandidate = this._getCandidateModels(taskType).some(key => {
            if (excludedModelKeys.has(key) || !this.models[key]) return false;
            const backup = this._modelUsesBackupKey_(key, this.models[key]);
            return backup ? allowBackupKey : !requireBackupKey;
          });
          if (!hasCandidate) throw error;
          maxRetries++;
          continue;
        }
        if (errorMsg.indexOf('PRIMARY_QUOTA_EXHAUSTED') !== -1) {
          excludedModelKeys.add(modelKey);
          console.warn(`↪️ ModelKey primario non utilizzabile (${modelKey}); provo un candidato di riserva.`);
          if (attempt < maxRetries - 1) {
            continue;
          }
          throw error;
        }

        // Interrompi immediatamente solo quando il chiamante ha verificato
        // che non resta alcuna chiave utilizzabile.
        if (errorMsg.indexOf('QUOTA_EXHAUSTED_ALL_KEYS') !== -1) {
          console.error('❌ Quota API completamente esaurita su tutte le chiavi. Interruzione retry immediata.');
          throw error;
        }

        if (classifiedError.retryable) {

          console.warn(`⚠️ Errore transitorio o quota (${classifiedError.type}) al tentativo ${attempt + 1}: ${classifiedError.message}`);

          if (attempt < maxRetries - 1) {
            const backoffDelay = Math.min(
              this.backoffBase * Math.pow(this.backoffMultiplier, attempt),
              this.maxBackoff
            ) + Math.floor(Math.random() * 500);
            console.log(`   Attesa ${backoffDelay}ms...`);
            Utilities.sleep(backoffDelay);
          }
        } else {
          // Errore non ritentabile
          throw error;
        }
      }
    }

    // Tutti i tentativi falliti
    console.error(`❌ Tutti i ${maxRetries} tentativi falliti`);
    throw lastError || new Error('Richiesta fallita dopo tutti i tentativi');
  }

  _modelUsesBackupKey_(modelKey, model) {
    const normalizedKey = String(modelKey || '');
    if (/(^|[-_])backup($|[-_])/i.test(normalizedKey)) return true;
    return !!(model && Array.isArray(model.useCases) && model.useCases.includes('backup'));
  }

  _safeExecuteRequestFn_(requestFn, modelName, requestContext = null) {
    if (typeof requestFn !== 'function') {
      throw new Error('requestFn non valido: attesa funzione');
    }

    let raw;
    try {
      raw = requestFn(modelName, requestContext || {});
    } catch (e) {
      if (e && e._nonRetryable) throw e;
      const wrapped = new Error(`requestFn exception (${modelName}): ${e && e.message ? e.message : e}`);
      if (e && typeof e === 'object') {
        Object.keys(e).forEach((key) => {
          if (key !== 'message' && key !== 'name' && key !== 'stack') {
            wrapped[key] = e[key];
          }
        });
      }
      throw wrapped;
    }

    if (raw === null || raw === undefined) {
      const emptyErr = new Error(`requestFn ha restituito payload vuoto (${modelName})`);
      emptyErr._nonRetryable = true;
      throw emptyErr;
    }

    return raw;
  }

  _normalizeRequestResultEnvelope_(raw) {
    if (!raw || typeof raw !== 'object' || raw.__rateLimiterEnvelope !== true) {
      return {
        result: raw,
        actualTokens: null,
        usageMetadata: null
      };
    }

    const usageMetadata = raw.usageMetadata && typeof raw.usageMetadata === 'object'
      ? raw.usageMetadata
      : null;
    const tokenCandidates = [
      raw.actualTokens,
      raw.totalTokenCount,
      usageMetadata && usageMetadata.totalTokenCount
    ];
    const actualTokens = tokenCandidates
      .map(value => Number(value))
      .find(value => Number.isFinite(value) && value > 0) || null;

    return {
      result: Object.prototype.hasOwnProperty.call(raw, 'result') ? raw.result : raw.text,
      actualTokens: actualTokens,
      usageMetadata: usageMetadata
    };
  }

  _resolveAccountedTokens_(normalizedResult, estimatedTokens) {
    const actualTokens = normalizedResult && Number(normalizedResult.actualTokens);
    if (Number.isFinite(actualTokens) && actualTokens > 0) {
      return Math.max(1, Math.ceil(actualTokens));
    }

    const accountingCfg = (typeof CONFIG !== 'undefined' && CONFIG.TOKEN_ACCOUNTING)
      ? CONFIG.TOKEN_ACCOUNTING
      : {};
    const tokenMultiplier = (accountingCfg.enabled === true &&
        Number.isFinite(accountingCfg.outputMultiplier) &&
        accountingCfg.outputMultiplier > 0)
      ? accountingCfg.outputMultiplier
      : 1.0;
    const safeEstimatedTokens = Number.isFinite(Number(estimatedTokens)) ? Number(estimatedTokens) : 0;
    return Math.max(1, Math.ceil(safeEstimatedTokens * tokenMultiplier));
  }

  // ================================================================
  // TRACCIAMENTO con cache
  // ================================================================

  _trackRequest(modelKey, tokensUsed, duration, reservationId) {
    const now = Date.now();
    const nonce = `${Math.floor(Math.random() * 1000000)}`;

    // Se la richiesta era stata già riservata nelle finestre RPM/TPM, non dobbiamo
    // aggiungere una seconda entry minuto: aggiorniamo solo i contatori giornalieri
    // e marchiamo la reservation come completata per dedup/diagnostica.
    if (reservationId) {
      this._finalizeReservation(modelKey, reservationId, duration, tokensUsed);
    }

    // 1-2. Contatori RPD e token con incremento atomico, per evitare condizioni di concorrenza.
    // Le richieste con reservation hanno gia consumato RPD atomicamente prima
    // della chiamata remota; qui contabilizziamo soltanto i token effettivi.
    const counters = this._incrementCountersAtomic(modelKey, tokensUsed, false, !reservationId);

    // 3. Finestra RPM con cache, solo per richieste non prenotate.
    if (reservationId) {
      console.log(`📊 Tracciato tramite reservation: ${modelKey}`);
      console.log(`   RPD: ${counters.rpd}/${this.models[modelKey].rpd}`);
      return;
    }

    this._updateWindow('rpm', {
      timestamp: now,
      nonce: nonce,
      modelKey: modelKey
    });

    // 4. Finestra TPM (con cache)
    this._updateWindow('tpm', {
      timestamp: now,
      nonce: nonce,
      modelKey: modelKey,
      tokens: tokensUsed
    });

    // GAS esegue trigger in istanze effimere: persistenza immediata evita perdite
    // silenziose delle entry RPM/TPM quando una run termina in meno di 10s.
    this._persistCache();

    // Log
    console.log(`📊 Tracciato: ${modelKey}`);
    console.log(`   RPD: ${counters.rpd}/${this.models[modelKey].rpd}`);
  }

  /**
   * Incrementa contatori persistenti con lock script-level.
   */
  _incrementCountersAtomic(modelKey, tokensUsed, alreadyLocked = false, incrementRpd = true) {
    const lock = alreadyLocked ? null : LockService.getScriptLock();
    // Timeout ridotto per evitare hang prolungati in console sotto concorrenza
    const gotLock = alreadyLocked || lock.tryLock(10000);

    if (!gotLock) {
      console.warn(`⚠️ Lock timeout RPD/Token per ${modelKey}: quota non tracciata`);
      throw new Error(`QUOTA_TRACKING_FAILED: impossibile acquisire lock RPD/Token per ${modelKey}`);
    }

    try {
      const rpdKey = 'rpd_' + modelKey;
      const rpdDateKey = 'rpd_date_' + modelKey;
      const tokensKey = 'tokens_' + modelKey;
      const todayPacific = this._getPacificDate();
      const lastRpdDate = this.props.getProperty(rpdDateKey) || '';
      let currentRpd = parseInt(this.props.getProperty(rpdKey) || '0', 10) || 0;
      let currentTokens = parseInt(this.props.getProperty(tokensKey) || '0', 10) || 0;
      const updates = {};
      if (lastRpdDate !== todayPacific) {
        currentRpd = 0;
        currentTokens = 0;
        updates[rpdDateKey] = todayPacific;
      }
      const nextRpd = currentRpd + (incrementRpd ? 1 : 0);
      const nextTokens = currentTokens + (tokensUsed || 0);

      updates[rpdKey] = String(nextRpd);
      updates[tokensKey] = String(nextTokens);
      this._setRateCounterProperties_(updates);

      return { rpd: nextRpd, tokens: nextTokens };
    } finally {
      if (!alreadyLocked && lock) {
        lock.releaseLock();
      }
    }
  }

  _setRateCounterProperties_(values) {
    const normalized = {};
    Object.keys(values || {}).forEach((key) => {
      normalized[key] = String(values[key]);
    });

    if (this.props && typeof this.props.setProperties === 'function') {
      this.props.setProperties(normalized);
      return;
    }

    Object.keys(normalized).forEach((key) => {
      this.props.setProperty(key, normalized[key]);
    });
  }

  /**
   * Traccia chiamate Gemini ausiliarie non gestite dal normale executeRequest
   * (es. creazione cache REST). Anche queste consumano RPD, quindi passano
   * dallo stesso contatore giornaliero con ScriptLock.
   */
  trackAuxiliaryRequest(modelNameOrKey, tokensUsed, label, alreadyLocked = false) {
    const modelKey = this._resolveModelKey_(modelNameOrKey);
    if (!modelKey) {
      console.warn(`⚠️ Chiamata ausiliaria Gemini non tracciata: modello '${modelNameOrKey}' non in CONFIG`);
      return null;
    }
    const counters = this._incrementCountersAtomic(modelKey, tokensUsed || 0, alreadyLocked);
    console.log(`📊 Chiamata ausiliaria Gemini tracciata (${label || 'aux'}): ${modelKey} RPD ${counters.rpd}/${this.models[modelKey].rpd}`);
    return counters;
  }

  _resolveModelKey_(modelNameOrKey) {
    if (!modelNameOrKey) return null;
    if (this.models[modelNameOrKey]) return modelNameOrKey;
    const modelName = String(modelNameOrKey);
    const keys = Object.keys(this.models || {});
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (this.models[key] && this.models[key].name === modelName) {
        return key;
      }
    }
    return null;
  }

  reserveGoogleSearchGroundingQueries(count) {
    return this._incrementGroundingCounter_(count || 1);
  }

  reconcileGoogleSearchGroundingQueries(reservedCount, actualCount) {
    const reserved = Math.max(0, parseInt(reservedCount || 0, 10) || 0);
    const actual = Math.max(0, parseInt(actualCount || 0, 10) || 0);
    if (actual > reserved) {
      return this._incrementGroundingCounter_(actual - reserved);
    }
    // Conservativo: non rilasciamo la prenotazione se il modello non ha cercato,
    // per evitare race tra esecuzioni concorrenti e sottostime del limite condiviso.
    return this.getGoogleSearchGroundingStats();
  }

  getGoogleSearchGroundingStats() {
    const todayPacific = this._getPacificDate();
    const dateKey = 'grounding_google_search_date';
    const countKey = 'grounding_google_search_rpd';
    const storedDate = this.props.getProperty(dateKey) || '';
    const used = storedDate === todayPacific
      ? (parseInt(this.props.getProperty(countKey) || '0', 10) || 0)
      : 0;
    const notes = (typeof CONFIG !== 'undefined' && CONFIG.GEMINI_FREE_TIER_NOTES) ? CONFIG.GEMINI_FREE_TIER_NOTES : {};
    const limit = Number(notes.groundingSharedRpd) > 0 ? Number(notes.groundingSharedRpd) : 1500;
    return {
      used: used,
      limit: limit,
      percent: (used / limit * 100).toFixed(1),
      date: todayPacific
    };
  }

  _incrementGroundingCounter_(count, alreadyLocked = false) {
    const increment = Math.max(0, parseInt(count || 0, 10) || 0);
    if (increment <= 0) return this.getGoogleSearchGroundingStats();

    const notes = (typeof CONFIG !== 'undefined' && CONFIG.GEMINI_FREE_TIER_NOTES) ? CONFIG.GEMINI_FREE_TIER_NOTES : {};
    const limit = Number(notes.groundingSharedRpd) > 0 ? Number(notes.groundingSharedRpd) : 1500;
    const lock = alreadyLocked ? null : LockService.getScriptLock();
    // Limita a 10 secondi l'attesa del lock.
    const gotLock = alreadyLocked || lock.tryLock(10000);
    if (!gotLock) {
      throw new Error('QUOTA_EXHAUSTED: impossibile acquisire lock per Google Search Grounding');
    }

    try {
      const todayPacific = this._getPacificDate();
      const dateKey = 'grounding_google_search_date';
      const countKey = 'grounding_google_search_rpd';
      const storedDate = this.props.getProperty(dateKey) || '';
      let current = storedDate === todayPacific
        ? (parseInt(this.props.getProperty(countKey) || '0', 10) || 0)
        : 0;

      if (current + increment > limit) {
        throw new Error(`QUOTA_EXHAUSTED: Google Search Grounding ${current + increment}/${limit} query giornaliere`);
      }

      current += increment;
      this.props.setProperties({
        [dateKey]: todayPacific,
        [countKey]: String(current)
      });
      return {
        used: current,
        limit: limit,
        percent: (current / limit * 100).toFixed(1),
        date: todayPacific
      };
    } finally {
      if (!alreadyLocked && lock) {
        lock.releaseLock();
      }
    }
  }

  /**
   * Aggiorna finestra con cache (riduce PropertiesService I/O)
   */
  _updateWindow(windowType, entry, skipPersist = false) {
    const now = Date.now();

    // Invalida cache se troppo vecchia
    if (now - this.cache.lastCacheUpdate > this.cache.cacheTTL) {
      this._refreshCache();
    }

    // Aggiungi in cache garantendo nonce univoco (chiave dedup merge)
    const cacheKey = windowType + 'Window';
    const safeEntry = Object.assign({}, entry || {});
    if (typeof safeEntry.nonce === 'undefined' || safeEntry.nonce === null || safeEntry.nonce === '') {
      safeEntry.nonce = `${now}-${Math.floor(Math.random() * 1e9)}`;
    }
    this.cache[cacheKey].push(safeEntry);

    // Pulisci vecchie entry (>60 secondi)
    this.cache[cacheKey] = this.cache[cacheKey].filter(e => now - e.timestamp < 60000);

    // GAS è runtime effimero: persiste subito per non perdere stato RPM/TPM tra esecuzioni.
    if (!skipPersist) {
      this._persistCache();
    }
  }

  _ensureWindowCache() {
    if (!this.cache || typeof this.cache !== 'object') {
      this.cache = {};
    }
    if (!Array.isArray(this.cache.rpmWindow)) this.cache.rpmWindow = [];
    if (!Array.isArray(this.cache.tpmWindow)) this.cache.tpmWindow = [];
    if (!Number.isFinite(this.cache.lastCacheUpdate)) this.cache.lastCacheUpdate = 0;
    if (!Number.isFinite(this.cache.lastPersistUpdate)) this.cache.lastPersistUpdate = 0;
    if (!Number.isFinite(this.cache.cacheTTL)) this.cache.cacheTTL = 10000;
  }

  _readWindowFromProperties(windowType, backupKey) {
    const chunkedWindow = this._readChunkedDataWindow(windowType, 'window');
    if (chunkedWindow !== null) {
      this._clearRecoveredWindowQuarantine_(windowType, chunkedWindow);
      return chunkedWindow;
    }

    let windowData = [];
    try {
      windowData = JSON.parse(this.props.getProperty(windowType + '_window') || '[]');
      if (!this._validRateWindow_(windowData)) {
        throw new Error('Invalid rate window');
      }
      if (!windowData.length && backupKey) {
        const backup = this.props.getProperty(backupKey);
        if (backup) {
          const backupData = JSON.parse(backup);
          if (!this._validRateWindow_(backupData)) throw new Error('Invalid backup');
          windowData = backupData;
        }
      }
    } catch (e) {
      console.warn(`⚠️ Stato ${windowType} illeggibile: finestra prudenziale di 60 secondi`);
      return this._quarantineWindow_(windowType);
    }
    this._clearRecoveredWindowQuarantine_(windowType, windowData);
    return windowData;
  }

  _clearRecoveredWindowQuarantine_(windowType, entries) {
    // Ogni stato corrotto indipendente avvia una quarantena di durata limitata.
    const hasQuarantine = entries.some(entry => String(entry.nonce || '').startsWith('corrupt_'));
    if (!hasQuarantine && this.props.getProperty(`rate_limit_corrupt_${windowType}_since`) &&
        typeof this.props.deleteProperty === 'function') {
      this.props.deleteProperty(`rate_limit_corrupt_${windowType}_since`);
    }
  }

  _quarantineWindow_(windowType) {
    const key = `rate_limit_corrupt_${windowType}_since`;
    let since = Number(this.props.getProperty(key));
    if (!since || !Number.isFinite(since) || since > Date.now()) {
      since = Date.now();
      this.props.setProperty(key, String(since));
    }
    if (Date.now() - since >= 60000) {
      this.props.setProperty(windowType + '_window', '[]');
      this.props.setProperty(`rate_limit_window_${windowType}_chunks`, '0');
      this.props.setProperty(`rate_limit_wal_${windowType}_chunks`, '0');
      this.props.deleteProperty(`rate_limit_${windowType}_backup`);
      this.props.deleteProperty(key);
      return [];
    }
    return Object.keys(this.models || {}).flatMap(modelKey => {
      const model = this.models[modelKey];
      return Array.from({ length: windowType === 'rpm' ? Math.max(1, model.rpm) : 1 }, (_, i) => ({
        model: modelKey, modelKey, timestamp: since, tokens: model.tpm,
        nonce: `corrupt_${windowType}_${modelKey}_${since}_${i}`
      }));
    });
  }

  _validRateWindow_(value) {
    return Array.isArray(value) && value.every(entry => entry && typeof entry === 'object' &&
      Number.isFinite(Number(entry.timestamp)) && typeof (entry.modelKey || entry.model) === 'string');
  }

  _refreshCache() {
    this._ensureWindowCache();
    const rpmFromProps = this._readWindowFromProperties('rpm', 'rate_limit_rpm_backup');
    const tpmFromProps = this._readWindowFromProperties('tpm', 'rate_limit_tpm_backup');

    const now = Date.now();

    // 1. Merge dello stato persistito con eventuali entry in-memory recenti.
    const freshFromPropsRpm = rpmFromProps.filter(e => now - e.timestamp < 60000);
    const inMemoryRpm = Array.isArray(this.cache.rpmWindow)
      ? this.cache.rpmWindow.filter(e => now - e.timestamp < 60000)
      : [];
    this.cache.rpmWindow = this._mergeWindowData(freshFromPropsRpm, inMemoryRpm);

    // 2. Stessa logica di merge per TPM.
    const freshFromPropsTpm = tpmFromProps.filter(e => now - e.timestamp < 60000);
    const inMemoryTpm = Array.isArray(this.cache.tpmWindow)
      ? this.cache.tpmWindow.filter(e => now - e.timestamp < 60000)
      : [];
    this.cache.tpmWindow = this._mergeWindowData(freshFromPropsTpm, inMemoryTpm);

    this.cache.lastCacheUpdate = now;
  }

  _persistCache(alreadyLocked = false) {
    this._persistCacheWithWAL(alreadyLocked);
  }

  _persistCacheToStorage(alreadyLocked = false) {
    return this._persistCache(alreadyLocked);
  }

  /**
   * Persiste la cache tramite architettura di persistenza transazionale (WAL)
   * Garantisce coerenza strutturale dei dati in ambienti operativi distribuiti
   */
  _persistCacheWithWAL(alreadyLocked = false) {
    if (alreadyLocked) {
      this._doPersistCacheWrite();
      return;
    }

    const lock = LockService.getScriptLock();
    let lockAcquired = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      lockAcquired = lock.tryLock(8000);
      if (lockAcquired) break;
      Utilities.sleep(200 * Math.pow(2, attempt));
    }
    if (!lockAcquired) {
      throw new Error('Impossibile acquisire lock per salvataggio cache.');
    }

    try {
      this._doPersistCacheWrite();
    } finally {
      lock.releaseLock();
    }
  }

  _doPersistCacheWrite() {
    const walTimestamp = Date.now();
    // Rilegge lo stato persistito dentro lock ed esegue merge con cache locale.
    let currentRpm;
    let currentTpm;
    try {
      currentRpm = this._readWindowFromProperties('rpm', 'rate_limit_rpm_backup');
      currentTpm = this._readWindowFromProperties('tpm', 'rate_limit_tpm_backup');
    } catch (e) {
      currentRpm = [];
      currentTpm = [];
    }

    const mergedRpm = this._mergeWindowData(currentRpm, this.cache.rpmWindow);
    const mergedTpm = this._mergeWindowData(currentTpm, this.cache.tpmWindow);

    this.cache.rpmWindow = mergedRpm;
    this.cache.tpmWindow = mergedTpm;

    this._writeChunkedData(walTimestamp, mergedRpm, mergedTpm);
    this._writePersistentWindowData_('rpm', mergedRpm);
    this._writePersistentWindowData_('tpm', mergedTpm);
    this.props.setProperties({
      rpm_window: JSON.stringify(this._compactWindowForLegacyProperty_(mergedRpm)),
      tpm_window: JSON.stringify(this._compactWindowForLegacyProperty_(mergedTpm)),
      // Memorizzazione persistente per gestire espulsioni della cache e svuotamenti temporanei.
      rate_limit_rpm_backup: JSON.stringify(mergedRpm.slice(-10)),
      rate_limit_tpm_backup: JSON.stringify(mergedTpm.slice(-10))
    });
    this._cleanStorageBuffers();
    this.cache.lastPersistUpdate = Date.now();
  }

  /**
   * Sincronizza lo stato operativo leggendo le transazioni WAL non completate
   * Chiamato nel constructor prima di inizializzare i contatori
   */
  _recoverFromWAL(alreadyLocked = false) {
    // Utilizzo di lock per garantire atomicità durante la sincronizzazione attiva
    let lock = null;
    let lockAcquired = !!alreadyLocked;
    if (!alreadyLocked) {
      lock = LockService.getScriptLock();
      lockAcquired = lock.tryLock(15000);
      if (!lockAcquired) {
        console.warn('⚠️ Sincronizzazione storage ritardata: impossibile acquisire lock entro 15s (recovery rinviato)');
        return;
      }
    }

    try {
      const walTs = this.props.getProperty('rate_limit_wal_ts');
      const oldWalData = this.props.getProperty('rate_limit_wal');
      if (!walTs && !oldWalData) return;

      console.warn('⚠️ Sincronizzazione buffer rilevata - ripristino stato operativo...');
      let wal = null;
      if (oldWalData) {
        wal = JSON.parse(oldWalData);
      } else {
        const chunkedRpm = this._readChunkedDataWindow('rpm');
        const chunkedTpm = this._readChunkedDataWindow('tpm');
        const walRpmStr = this.props.getProperty('rate_limit_wal_rpm');
        const walTpmStr = this.props.getProperty('rate_limit_wal_tpm');
        wal = {
          timestamp: parseInt(walTs, 10),
          rpm: chunkedRpm || (walRpmStr ? JSON.parse(walRpmStr) : []),
          tpm: chunkedTpm || (walTpmStr ? JSON.parse(walTpmStr) : [])
        };
      }

      if (!wal || typeof wal !== 'object' || !wal.timestamp) {
        console.error('❌ Struttura buffer inconsistente, applico reset di sicurezza');
        this._cleanStorageBuffers();
        return;
      }
      if (!Array.isArray(wal.rpm) || !Array.isArray(wal.tpm)) {
        console.error('❌ Buffer con dati invalidi');
        this._cleanStorageBuffers();
        return;
      }

      // Verifica che il WAL non sia troppo vecchio (> 5 minuti)
      const age = Date.now() - wal.timestamp;
      if (age > 300000) {
        console.warn('   Buffer dati obsoleto, ignorato');
        this._cleanStorageBuffers();
        return;
      }

      // Leggi dati attuali
      const currentRpm = this._readWindowFromProperties('rpm', 'rate_limit_rpm_backup');
      const currentTpm = this._readWindowFromProperties('tpm', 'rate_limit_tpm_backup');

      // Merge WAL con dati esistenti (evita duplicati per timestamp)
      const mergedRpm = this._mergeWindowData(currentRpm, wal.rpm || []);
      const mergedTpm = this._mergeWindowData(currentTpm, wal.tpm || []);

      // Salva dati recuperati
      this._writePersistentWindowData_('rpm', mergedRpm);
      this._writePersistentWindowData_('tpm', mergedTpm);
      this.props.setProperties({
        rpm_window: JSON.stringify(this._compactWindowForLegacyProperty_(mergedRpm)),
        tpm_window: JSON.stringify(this._compactWindowForLegacyProperty_(mergedTpm)),
        rate_limit_rpm_backup: JSON.stringify(mergedRpm.slice(-10)),
        rate_limit_tpm_backup: JSON.stringify(mergedTpm.slice(-10))
      });

      // Rimuovi la transazione WAL al ripristino ultimato
      this._cleanStorageBuffers();

      // Aggiorna cache in-memory
      this.cache.rpmWindow = mergedRpm;
      this.cache.tpmWindow = mergedTpm;
      this.cache.lastCacheUpdate = Date.now();

      console.log('✓ Dati recuperati correttamente e cache aggiornata');

    } catch (error) {
      console.error(`❌ Errore di sincronizzazione storage: ${error.message}`);
      this._cleanStorageBuffers();
    } finally {
      if (!alreadyLocked && lockAcquired && lock) lock.releaseLock();
    }
  }

  _recoverFromStorage(alreadyLocked = false) {
    return GeminiRateLimiter.prototype._recoverFromWAL.call(this, alreadyLocked);
  }

  _cleanStorageBuffers() {
    try {
      // Ottimizzazione: evitiamo getProperties() che è lentissimo.
      // Leggiamo il numero di chunk direttamente dalle proprietà note.
      const rpmChunkCount = parseInt(this.props.getProperty('rate_limit_wal_rpm_chunks') || '0', 10) || 0;
      const tpmChunkCount = parseInt(this.props.getProperty('rate_limit_wal_tpm_chunks') || '0', 10) || 0;
      
      const keysToDelete = [
        'rate_limit_wal',
        'rate_limit_wal_ts',
        'rate_limit_wal_rpm',
        'rate_limit_wal_tpm',
        'rate_limit_wal_rpm_chunks',
        'rate_limit_wal_tpm_chunks'
      ];

      // Eliminiamo i chunk RPM
      for (let i = 0; i < rpmChunkCount; i++) {
        keysToDelete.push(`rate_limit_wal_rpm_${i}`);
      }
      // Eliminiamo i chunk TPM
      for (let i = 0; i < tpmChunkCount; i++) {
        keysToDelete.push(`rate_limit_wal_tpm_${i}`);
      }

      // Eliminazione selettiva delle chiavi WAL
      keysToDelete.forEach(k => this.props.deleteProperty(k));
    } catch (e) { 
      console.warn(`⚠️ Errore durante pulizia buffer: ${e.message}`);
    }
  }

  _deletePropertiesList(keys) {
    keys.forEach(k => this.props.deleteProperty(k));
  }

  _writeChunkedData(walTimestamp, mergedRpm, mergedTpm) {
    const rpmChunks = this._chunkWindowForProperties(mergedRpm);
    const tpmChunks = this._chunkWindowForProperties(mergedTpm);
    const walProps = {
      rate_limit_wal_ts: String(walTimestamp),
      rate_limit_wal_rpm_chunks: String(rpmChunks.length),
      rate_limit_wal_tpm_chunks: String(tpmChunks.length)
    };

    for (let i = 0; i < rpmChunks.length; i++) {
      walProps[`rate_limit_wal_rpm_${i}`] = rpmChunks[i];
    }
    for (let i = 0; i < tpmChunks.length; i++) {
      walProps[`rate_limit_wal_tpm_${i}`] = tpmChunks[i];
    }

    this.props.setProperties(walProps);
  }

  _getChunkedWindowPrefix_(windowType, scope = 'wal') {
    return scope === 'window'
      ? `rate_limit_window_${windowType}`
      : `rate_limit_wal_${windowType}`;
  }

  _readChunkedDataWindow(windowType, scope = 'wal') {
    const prefix = this._getChunkedWindowPrefix_(windowType, scope);
    const rawCount = this.props.getProperty(`${prefix}_chunks`);
    const count = Number(rawCount || 0);
    if (!Number.isInteger(count) || count < 0 || count > 200) return this._quarantineWindow_(windowType);
    if (count <= 0) return null;

    const merged = [];
    for (let i = 0; i < count; i++) {
      const chunkStr = this.props.getProperty(`${prefix}_${i}`);
      if (!chunkStr) return this._quarantineWindow_(windowType);
      try {
        const chunk = JSON.parse(chunkStr);
        if (this._validRateWindow_(chunk)) {
          for (const entry of chunk) merged.push(entry);
        } else return this._quarantineWindow_(windowType);
      } catch (e) {
        return this._quarantineWindow_(windowType);
      }
    }
    return merged;
  }

  _chunkWindowForProperties(windowEntries) {
    // PropertiesService ha limite effettivo intorno a 9KB per valore.
    // 4000 code unit UTF-16 tengono ogni chunk sotto ~8KB nominali.
    const maxChunkBytes = 4000;
    const chunks = [];
    let currentChunk = [];
    let currentChunkBytes = 2; // []

    for (const entry of (Array.isArray(windowEntries) ? windowEntries : [])) {
      const serializedEntry = JSON.stringify(entry);
      const candidateBytes = currentChunk.length === 0
        ? 2 + serializedEntry.length
        : currentChunkBytes + 1 + serializedEntry.length; // virgola separatrice

      if (candidateBytes > maxChunkBytes && currentChunk.length > 0) {
        chunks.push(JSON.stringify(currentChunk));
        currentChunk = [entry];
        currentChunkBytes = 2 + serializedEntry.length;
      } else {
        currentChunk.push(entry);
        currentChunkBytes = candidateBytes;
      }
    }

    if (currentChunk.length > 0) {
      chunks.push(JSON.stringify(currentChunk));
    }

    if (chunks.length === 0) {
      chunks.push('[]');
    }

    return chunks;
  }

  _writePersistentWindowData_(windowType, windowEntries) {
    const prefix = this._getChunkedWindowPrefix_(windowType, 'window');
    const chunks = this._chunkWindowForProperties(windowEntries);
    const countKey = `${prefix}_chunks`;
    let previousCount = 0;
    try {
      previousCount = parseInt(this.props.getProperty(countKey) || '0', 10) || 0;
    } catch (_) {
      previousCount = 0;
    }

    const payload = {};
    payload[countKey] = String(chunks.length);
    for (let i = 0; i < chunks.length; i++) {
      payload[`${prefix}_${i}`] = chunks[i];
    }
    this.props.setProperties(payload);

    if (typeof this.props.deleteProperty === 'function') {
      for (let i = chunks.length; i < previousCount; i++) {
        this.props.deleteProperty(`${prefix}_${i}`);
      }
    }
  }

  _compactWindowForLegacyProperty_(windowEntries) {
    const source = Array.isArray(windowEntries) ? windowEntries : [];
    const maxChars = 4000;
    const serializedEntries = source.map(entry => JSON.stringify(entry));
    const retained = [];
    let totalChars = 2; // []

    for (let i = serializedEntries.length - 1; i >= 0; i--) {
      const entryChars = serializedEntries[i].length + (retained.length > 0 ? 1 : 0);
      if (totalChars + entryChars > maxChars) break;
      retained.unshift(source[i]);
      totalChars += entryChars;
    }

    return retained;
  }

  /**
   * Merge dati finestra evitando duplicati
   */
  _mergeWindowData(existing, walData) {
    const cutoff = Date.now() - 60000;
    const toKey = (entry) => {
      const ts = entry && typeof entry.timestamp !== 'undefined' ? entry.timestamp : 'na';
      const nonce = entry && typeof entry.nonce !== 'undefined' ? entry.nonce : 'na';
      const model = entry && entry.modelKey ? entry.modelKey : 'na';
      return `${ts}|${nonce}|${model}`;
    };

    const lifecycleRank = (entry) => {
      if (entry && entry.released === true) return 3;
      if (entry && entry.completed === true) return 2;
      if (entry && entry.reserved === true) return 1;
      return 0;
    };

    const lifecycleTime = (entry) => {
      const candidates = [
        entry && entry.releasedAt,
        entry && entry.completedAt,
        entry && entry.timestamp
      ];
      return candidates
        .map(value => Number(value))
        .filter(value => Number.isFinite(value))
        .reduce((max, value) => Math.max(max, value), 0);
    };

    const shouldReplace = (candidate, current) => {
      const candidateRank = lifecycleRank(candidate);
      const currentRank = lifecycleRank(current);
      if (candidateRank !== currentRank) {
        return candidateRank > currentRank;
      }
      return lifecycleTime(candidate) >= lifecycleTime(current);
    };
    const compareString = (left, right) => {
      const a = String(left || '');
      const b = String(right || '');
      if (a < b) return -1;
      if (a > b) return 1;
      return 0;
    };

    const mergedByKey = new Map();
    const ingest = (entry) => {
      if (!entry || typeof entry !== 'object') return;
      if (!Number.isFinite(Number(entry.timestamp)) || Number(entry.timestamp) <= cutoff) return;
      const copy = Object.assign({}, entry);
      const key = toKey(copy);
      const current = mergedByKey.get(key);
      if (!current || shouldReplace(copy, current)) {
        mergedByKey.set(key, copy);
      }
    };

    (Array.isArray(existing) ? existing : []).forEach(ingest);
    (Array.isArray(walData) ? walData : []).forEach(ingest);

    // Ordina per timestamp e preserva tutta la finestra viva: la serializzazione
    // sicura avviene tramite chunk persistenti, non tagliando lo stato operativo.
    const sorted = Array.from(mergedByKey.values())
      .sort((a, b) => {
        const timestampDiff = (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0);
        if (timestampDiff !== 0) return timestampDiff;
        const modelDiff = compareString(a.modelKey, b.modelKey);
        if (modelDiff !== 0) return modelDiff;
        const nonceDiff = compareString(a.nonce, b.nonce);
        if (nonceDiff !== 0) return nonceDiff;
        return lifecycleTime(a) - lifecycleTime(b);
      });

    return sorted;
  }

  _getRequestsInWindow(windowType, modelKey) {
    const now = Date.now();
    this._ensureWindowCache();

    // Usa la cache se ancora valida
    if (now - this.cache.lastCacheUpdate < this.cache.cacheTTL) {
      const cacheKey = windowType + 'Window';
      const cachedWindow = Array.isArray(this.cache[cacheKey]) ? this.cache[cacheKey] : [];
      return cachedWindow.filter(e => e.modelKey === modelKey && e.released !== true && (now - e.timestamp < 60000)).length;
    }

    // Altrimenti leggi da PropertiesService
    const windowData = this._readWindowFromProperties(windowType);
    return windowData.filter(e => e.modelKey === modelKey && e.released !== true && (now - e.timestamp < 60000)).length;
  }

  _getTokensInWindow(windowType, modelKey) {
    const now = Date.now();

    this._ensureWindowCache();

    // Usa cache
    if (now - this.cache.lastCacheUpdate < this.cache.cacheTTL) {
      const cacheKey = windowType + 'Window';
      const cachedWindow = Array.isArray(this.cache[cacheKey]) ? this.cache[cacheKey] : [];
      return cachedWindow
        .filter(e => e.modelKey === modelKey && e.released !== true && (now - e.timestamp < 60000))
        .reduce((sum, e) => sum + (Number(e.tokens) || 0), 0);
    }

    // Servizio proprietà di fallback
    const windowData = this._readWindowFromProperties(windowType);
    return windowData
      .filter(e => e.modelKey === modelKey && e.released !== true && (now - e.timestamp < 60000))
      .reduce((sum, e) => sum + (Number(e.tokens) || 0), 0);
  }

  // ================================================================
  // STATISTICHE
  // ================================================================

  getUsageStats() {
    const now = new Date();
    const canFormatDates = typeof Utilities !== 'undefined' && Utilities && typeof Utilities.formatDate === 'function';
    const fallbackTime = now.toISOString().slice(11, 16);
    const stats = {
      date: canFormatDates ? this._getItalianDate() : now.toISOString().slice(0, 10),
      italianTime: canFormatDates ? Utilities.formatDate(now, 'Europe/Rome', 'HH:mm') : fallbackTime,
      pacificTime: (canFormatDates ? Utilities.formatDate(now, 'America/Los_Angeles', 'HH:mm') : fallbackTime) + ' (PST/PDT)',
      nextReset: canFormatDates ? this._getNextResetTime() : 'n/a',
      nextResetPacific: '00:00 Pacific Time', // Ripristina Google è sempre mezzanotte Pacifico
      models: {},
      groundingGoogleSearch: null
    };

    const pacificDay = this._getPacificDate();
    for (const modelKey of Object.keys(this.models)) {
      const model = this.models[modelKey];
      const storedDay = this.props.getProperty('rpd_date_' + modelKey) || this.props.getProperty('rate_limit_date');
      const currentDay = storedDay === pacificDay;
      const rpdUsed = currentDay ? Number(this.props.getProperty('rpd_' + modelKey)) || 0 : 0;
      const tokensUsed = currentDay ? Number(this.props.getProperty('tokens_' + modelKey)) || 0 : 0;
      const rpmUsed = this._getRequestsInWindow('rpm', modelKey);
      const tpmUsed = this._getTokensInWindow('tpm', modelKey);

      stats.models[modelKey] = {
        name: model.name,
        rpd: {
          used: rpdUsed,
          limit: model.rpd,
          percent: (rpdUsed / model.rpd * 100).toFixed(1)
        },
        rpm: {
          used: rpmUsed,
          limit: model.rpm,
          percent: (rpmUsed / model.rpm * 100).toFixed(1)
        },
        tpm: {
          used: tpmUsed,
          limit: model.tpm,
          percent: (tpmUsed / model.tpm * 100).toFixed(1)
        },
        tokensToday: tokensUsed
      };
    }

    stats.groundingGoogleSearch = this.getGoogleSearchGroundingStats();

    return stats;
  }

  logUsageStats() {
    const stats = this.getUsageStats();

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📊 UTILIZZO QUOTA GEMINI - ' + stats.date + ' ' + stats.italianTime);
    console.log('⏰ Prossimo reset: ' + stats.nextReset + ' (9:00 AM italiana)');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    for (const modelKey of Object.keys(stats.models)) {
      const model = stats.models[modelKey];
      console.log('\n' + modelKey.toUpperCase() + ' (' + model.name + '):');
      console.log('  RPD: ' + model.rpd.used + '/' + model.rpd.limit + ' (' + model.rpd.percent + '%)');
      console.log('  RPM: ' + model.rpm.used + '/' + model.rpm.limit + ' (' + model.rpm.percent + '%)');
      console.log('  TPM: ' + model.tpm.used + '/' + model.tpm.limit + ' (' + model.tpm.percent + '%)');
      console.log('  Token oggi: ' + String(model.tokensToday));
    }

    if (stats.groundingGoogleSearch) {
      console.log('\nGOOGLE SEARCH GROUNDING (limite condiviso):');
      console.log('  Query: ' + stats.groundingGoogleSearch.used + '/' + stats.groundingGoogleSearch.limit + ' (' + stats.groundingGoogleSearch.percent + '%)');
    }

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  }

  _getNextResetTime() {
    const now = new Date();
    if (typeof Utilities !== 'undefined' && Utilities && typeof Utilities.formatDate === 'function') {
      try {
        // Recupera data/ora corrente Pacific tramite API GAS nativa (robusta su trigger).
        const pacificDate = Utilities.formatDate(now, 'America/Los_Angeles', 'yyyy-MM-dd');
        const pacificTime = Utilities.formatDate(now, 'America/Los_Angeles', 'HH:mm:ss');
        const [y, m, d] = pacificDate.split('-').map(Number);
        const [hh, mm, ss] = pacificTime.split(':').map(Number);

        // Offset istantaneo Pacifico rispetto a UTC (DST-safe, calcolato "adesso").
        const pacificAsUtcMs = Date.UTC(y, m - 1, d, hh, mm, ss);
        const pacificOffsetMs = now.getTime() - pacificAsUtcMs;

        // Mezzanotte Pacific del giorno successivo riportata in UTC.
        const utcAtPacificNextMidnight = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
        return new Date(utcAtPacificNextMidnight + pacificOffsetMs).toISOString();
      } catch (e) {
        console.warn(`⚠️ _getNextResetTime fallback: ${e.message}`);
      }
    }

    // Fallback locale approssimativo se Utilities non è disponibile.
    const tomorrow = new Date(now.getTime() + 86400000);
    tomorrow.setHours(0, 0, 0, 0);
    return tomorrow.toISOString();
  }

  // Nota: niente _estimateTokens locale.
  // Il rate limiter riceve estimatedTokens dal chiamante (es. GeminiService),
  // che può applicare logiche multimodali più accurate rispetto a una stima generica.

  _selectAndReserveModel(taskType, options) {
    options = options || {};
    const estimatedTokens = options.estimatedTokens ?? 1000;
    const forceModel = options.forceModel || null;
    const excludeModelKeys = options.excludeModelKeys instanceof Set
      ? options.excludeModelKeys
      : new Set(Array.isArray(options.excludeModelKeys) ? options.excludeModelKeys : []);

    const lockResult = this._withRateLimitLock_(function () {
      this._recoverFromWAL(true);
      this._refreshCache();

      const selection = this._selectModelUnlocked(taskType, {
        forceModel: forceModel,
        estimatedTokens: estimatedTokens,
        requireBackupKey: options.requireBackupKey === true,
        allowBackupKey: options.allowBackupKey !== false,
        excludeModelKeys: excludeModelKeys
      });

      if (!selection.available) {
        return selection;
      }

      const reservationId = this._createReservationUnlocked(selection.modelKey, estimatedTokens);
      // Prenota anche RPD sotto lo stesso ScriptLock della selezione. In questo
      // modo due trigger non possono consumare entrambi l'ultima richiesta.
      this._incrementCountersAtomic(selection.modelKey, 0, true, true);
      selection.reservationId = reservationId;
      return selection;
    }.bind(this), {
      timeoutReason: 'rate_limiter_lock_timeout',
      lockDescription: 'selezione+reservation modello'
    });

    if (!lockResult.ok) {
      return lockResult.result;
    }
    return lockResult.result;
  }

  _createReservationUnlocked(modelKey, estimatedTokens) {
    const now = Date.now();
    const reservationId = `res_${now}_${Math.floor(Math.random() * 1000000)}`;

    this._updateWindow('rpm', {
      timestamp: now,
      nonce: reservationId,
      modelKey: modelKey,
      reserved: true,
      completed: false
    }, true);

    this._updateWindow('tpm', {
      timestamp: now,
      nonce: reservationId,
      modelKey: modelKey,
      tokens: estimatedTokens ?? 0,
      reserved: true,
      completed: false
    }, true);

    this._persistCache(true);
    console.log(`🧾 Reservation creata: ${modelKey} (${reservationId})`);
    return reservationId;
  }

  _finalizeReservation(modelKey, reservationId, duration, tokensUsed) {
    const normalizedTokens = Number(tokensUsed);
    this._mutateReservation(modelKey, reservationId, function (entry) {
      // Una reservation già rilasciata rappresenta una chiamata non eseguita:
      // un finalize tardivo/doppio non deve reintrodurla nelle finestre minuto.
      if (entry.released === true) return true;
      if (entry.completed !== true) {
        entry.completedAt = Date.now();
      }
      entry.completed = true;
      entry.duration = duration || entry.duration || 0;
      if (Number.isFinite(normalizedTokens) && normalizedTokens > 0 &&
          Object.prototype.hasOwnProperty.call(entry, 'tokens')) {
        if (!Object.prototype.hasOwnProperty.call(entry, 'estimatedTokens')) {
          entry.estimatedTokens = entry.tokens;
        }
        entry.tokens = Math.max(1, Math.ceil(normalizedTokens));
        entry.actualTokens = entry.tokens;
      }
      return true;
    });
  }

  // RPD resta prudenziale: un rilascio locale non prova che il provider non abbia
  // ricevuto la richiesta. Solo RPM/TPM vengono liberati per errori non consumabili.
  _releaseReservation(modelKey, reservationId) {
    this._mutateReservation(modelKey, reservationId, function (entry) {
      // Idempotenza: se la chiamata è già stata contabilizzata come completata,
      // un release successivo (es. errore post-finalize nei contatori) non deve
      // trasformare una richiesta reale in una reservation esclusa dai limiti RPM/TPM.
      if (entry.completed === true) return true;
      if (entry.released !== true) {
        entry.releasedAt = Date.now();
      }
      entry.released = true;
      return true;
    });
  }

  _mutateReservation(modelKey, reservationId, mutatorFn) {
    if (!reservationId) return;

    const lockResult = this._withRateLimitLock_(function () {
      this._refreshCache();

      ['rpmWindow', 'tpmWindow'].forEach(function (cacheKey) {
        const currentWindow = Array.isArray(this.cache[cacheKey]) ? this.cache[cacheKey] : [];
        this.cache[cacheKey] = currentWindow.map(function (entry) {
          if (!entry || entry.modelKey !== modelKey || entry.nonce !== reservationId || entry.reserved !== true) {
            return entry;
          }

          const mutableEntry = Object.assign({}, entry);
          const keepEntry = mutatorFn(mutableEntry);
          if (keepEntry === false) {
            return null;
          }
          return mutableEntry;
        }).filter(Boolean);
      }.bind(this));

      this._persistCache(true);
      return true;
    }.bind(this), {
      timeoutReason: 'rate_limiter_lock_timeout',
      lockDescription: 'mutation reservation'
    });

    if (!lockResult.ok) {
      console.warn(`⚠️ mutateReservation non completata per ${reservationId}: ${lockResult.result.reason}`);
    }
  }
}

// ================================================================
// FUNZIONI UTILITÀ (per dashboard e manutenzione)
// ================================================================

/**
 * Dashboard quota (esegui manualmente da editor script)
 */
function showQuotaDashboard() {
  const limiter = new GeminiRateLimiter();
  limiter.logUsageStats();

  // Avviso se >80%
  const stats = limiter.getUsageStats();
  for (const modelKey of Object.keys(stats.models)) {
    const model = stats.models[modelKey];
    if (parseFloat(model.rpd.percent) > 80) {
      console.warn('⚠️  ATTENZIONE: ' + modelKey + ' RPD > 80% (' + model.rpd.percent + '%)');
    }
  }
}

/**
 * Reset manuale contatori (usare con cautela!)
 */
function resetQuotaCounters() {
  const limiter = new GeminiRateLimiter();
  limiter._resetDailyCounters();
  limiter.props.setProperty('rate_limit_date', limiter._getPacificDate());
  console.log('✓ Contatori quota resettati manualmente (usando data Pacific)');
}
