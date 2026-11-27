/**
 * TerritoryValidator.gs - Validazione indirizzi territorio parrocchiale
 * 
 * Verifica se un indirizzo appartiene al territorio della parrocchia
 * basandosi su un database di vie e numeri civici.
 */

var TerritoryValidator = class TerritoryValidator {
    constructor(options = {}) {
        this.logger = options.logger || console;
        this._streetTypePatternSource = this._buildStreetTypePatternSource();
        // Pre-compila le regex per riuso (ottimizzazione performance)
        this._addressPatterns = this._buildAddressPatterns();
        this._streetOnlyPattern = this._buildStreetOnlyPattern();
        this._abbreviationRegexes = this._buildAbbreviationRegexes_();

        // Database territorio parrocchiale
        this.territory = {
            'via adolfo cancani': {
                tutti: true
            },
            'via ulisse aldrovandi': {
                dispari: [1, 99]
            },
            'via andrea del sarto': {
                pari: [2, 50],
                dispari: [1, 51]
            },
            'via dei monti parioli': {
                pari: [2, 98],
                dispari: [1, 33]
            },
            'largo dei monti parioli': {
                tutti: true
            },
            'via antonio allegri detto il correggio': {
                tutti: true
            },
            'via antonio gramsci': { tutti: true },
            'via armando spadini': { tutti: true },
            'via bartolomeo ammannati': { tutti: true },
            'piazzale delle belle arti': { tutti: true },
            'viale delle belle arti': { tutti: true },
            'viale bruno buozzi': { dispari: [109, null], pari: [90, null] },
            'via cardinal de luca': { tutti: true },
            'via carlo dolci': { tutti: true },
            'via cesare fracassini': { dispari: [1, null] },
            'via cimabue': { tutti: true },
            'via domenico alberto azuni': { dispari: [1, null] },
            'piazzale don giovanni minzoni': { tutti: true },
            'via enrico chiaradia': { tutti: true },
            'via enrico pessina': { tutti: true },
            'via filippo lippi': { tutti: true },
            'via flaminia': { dispari: [109, 217], pari: [158, 162] },
            // Civici reali nel tratto parrocchiale: solo pari 16-38
            'lungotevere flaminio': { pari: [16, 38] },
            'via francesco jacovacci': { tutti: true },
            'via giovanni vincenzo gravina': { tutti: true },
            'via giuseppe ceracchi': { tutti: true },
            'via giuseppe de notaris': { tutti: true },
            'via giuseppe mangili': { dispari: [1, null] },
            'via jacopo da ponte': { tutti: true },
            'via luigi canina': { tutti: true },
            'piazzale manila': { tutti: true },
            // Gestione automatica degli articoli tramite normalizzazione deterministica.
            'piazza della marina': { tutti: [24, 35] },
            'piazzale miguel cervantes': { tutti: true },
            'lungotevere delle navi': { tutti: true },
            'via omero': { dispari: [1, null] },
            'via paolo bartolini': { tutti: true },
            'salita dei parioli': { dispari: [1, null] },
            'via pietro da cortona': { tutti: true },
            'via pietro paolo rubens': { pari: [2, null] },
            'via pomarancio': { tutti: true },
            'via sandro botticelli': { tutti: true },
            'via sassoferrato': { tutti: true },
            'via sebastiano conca': { tutti: true },
            'viale tiziano': { tutti: true },
            'via valmichi': { dispari: [1, null] },
            'via di villa giulia': { tutti: true },
            'piazzale di villa giulia': { tutti: true }
        };

        // Espone le regole come Map mutabile per accesso diretto nei test
        this.rules = new Map(Object.entries(this.territory));
    }

    _buildAbbreviationRegexes_() {
        return Object.entries({
            '^s(?:\\.\\s*|\\s+)': 'san ',
            '(?:^\\s*v\\.\\s*le\\b)': 'viale ',
            '(?:^\\s*p\\.\\s*zza\\b)': 'piazza ',
            '(?:^\\s*p\\.?\\s*za\\b)': 'piazza ',
            '(?:^\\s*p\\.?\\s*le\\b)': 'piazzale ',
            '(?:^\\s*l\\.\\s*go\\b)': 'largo ',
            '(?:^\\s*c\\.\\s*so\\b)': 'corso ',
            '(?:^\\s*l\\.?\\s*tevere\\b)': 'lungotevere ',
            '(?:^\\s*l\\.\\s*|^\\s*l\\s+)': 'largo ',
            '(?:^\\s*v\\.\\s*|^\\s*v\\s+)(?!ia)': 'via ',
            '^c(?:\\.\\s*|\\s+)': 'corso ',
            '(?:\\bl\\.?\\s*tevere\\b)': 'lungotevere '
        }).map(([pattern, replacement]) => ({
            regex: new RegExp(pattern, 'gi'),
            replacement: replacement
        }));
    }

    /**
     * Costruisce il pattern regex tollerante per i tipi strada.
     * Esempi accettati: "Via", "V i a", "V.ia", "Vía".
     */
    _buildStreetTypePatternSource() {
        return [
            'v\\.\\s*le', 'p\\.\\s*zza', 'p\\.?\\s*za', 'p\\.?\\s*le', 'l\\.\\s*go', 'l\\.\\s*tevere', 'c\\.\\s*so',
            'circonvallazione', 'borgo', 'clivo', 'scalinata', 'traversa', 'rampa', 'villaggio', 'strada',
            'v[\\s.]*[iìíï][\\s.]*a(?:[\\s.]*l[\\s.]*e)?', // via / viale
            'p[\\s.]*[iìíï][\\s.]*a[\\s.]*z[\\s.]*z[\\s.]*a(?:[\\s.]*l[\\s.]*e)?', // piazza / piazzale
            'l[\\s.]*a[\\s.]*r[\\s.]*g[\\s.]*o', // largo
            'l[\\s.]*u[\\s.]*n[\\s.]*g[\\s.]*o[\\s.]*t[\\s.]*e[\\s.]*v[\\s.]*e[\\s.]*r[\\s.]*e', // lungotevere
            's[\\s.]*a[\\s.]*l[\\s.]*[iìíï][\\s.]*t[\\s.]*a', // salita
            'v[\\s.]*[iìíï][\\s.]*c[\\s.]*o[\\s.]*l[\\s.]*o', // vicolo
            'c[\\s.]*o[\\s.]*r[\\s.]*s[\\s.]*o' // corso
        ].join('|');
    }

    /**
     * Normalizza il tipo strada estratto dalla regex in una forma canonica.
     */
    _normalizeStreetType(rawType) {
        if (!rawType) return null;

        const canonical = String(rawType)
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[^a-z]/g, '');

        const abbreviations = { vle: 'viale', pzza: 'piazza', pza: 'piazza', ple: 'piazzale', lgo: 'largo', ltevere: 'lungotevere', cso: 'corso' };
        if (abbreviations[canonical]) return abbreviations[canonical];
        if (['circonvallazione', 'borgo', 'clivo', 'scalinata', 'traversa', 'rampa', 'villaggio', 'strada'].includes(canonical)) return canonical;
        if (canonical.startsWith('piazzale')) return 'piazzale';
        if (canonical.startsWith('piazza')) return 'piazza';
        if (canonical.startsWith('viale')) return 'viale';
        if (canonical.startsWith('via')) return 'via';
        if (canonical.startsWith('lungotevere')) return 'lungotevere';
        if (canonical.startsWith('salita')) return 'salita';
        if (canonical.startsWith('largo')) return 'largo';
        if (canonical.startsWith('vicolo')) return 'vicolo';
        if (canonical.startsWith('corso')) return 'corso';

        return null;
    }

    _areEquivalentStreetTypes(inputType, dbType) {
        if (inputType === dbType) return true;

        const groups = [
            ['via', 'viale'],
            ['piazza', 'piazzale', 'largo']
        ];

        return groups.some(group => group.includes(inputType) && group.includes(dbType));
    }

    _buildAddressPatterns() {
        const streetType = this._streetTypePatternSource;
        // Nome via tollerante:
        // - lettere accentate e apostrofo (range À-ÿ copre la maggior parte dei caratteri europei)
        // - abbreviazioni con punto (es. "S.")
        // - numeri nel toponimo (es. "24 Maggio")
        const streetNameToken = `[a-zA-Z0-9\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF'.-]{1,50}`;
        const streetName = `${streetNameToken}(?:\\s+${streetNameToken}){0,5}?`;
        // I suffissi separati da spazio devono essere autonomi; a/e seguite da
        // testo sono preposizioni/congiunzioni, non estensioni del civico.
        const spacedSuffix = `\\s+(?:bis\\b|ter\\b|(?![ae]\\b\\s+[^,;.!?\\s])[a-z]\\b)`;
        const civic = `\\d{1,4}(?:[a-zA-Z]{1,3}|[/-]\\s*[a-zA-Z]{1,3}|${spacedSuffix})?|snc`;
        return [
            // Pattern 1: "via Rossi 10" o "Via: Rossi 10" - Supporto alfanumerico esteso e SNC
            new RegExp(`\\b(${streetType})(?:\\s*:\\s*|\\s+)(${streetName})\\s{0,3}(?:,|\\.|\\-|numero|civico|n\\.?|n[°º])?\\s{0,3}(${civic})\\b`, 'gi'),

            // Pattern 2: "abito in via Rossi 10" o "abito in via: Rossi 10"
            new RegExp(`\\b(?:in|abito\\s+in|abito\\s+al|abito\\s+alle|abito\\s+a|al|alle)\\s+(${streetType})(?:\\s*:\\s*|\\s+)(${streetName})\\s{0,3}(?:,|\\.|\\-|numero|civico|n\\.?|n[°º])?\\s{0,3}(${civic})\\b`, 'gi')
        ];
    }

    /**
     * Pre-compila regex per vie senza civico
     */
    _buildStreetOnlyPattern() {
        // Pattern ottimizzato per la scansione efficiente di nomi strada composti.
        const streetType = this._streetTypePatternSource;
        const streetNameToken = `[a-zA-Z0-9\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF'.-]{1,50}`;
        const streetName = `${streetNameToken}(?:[ \\t]+${streetNameToken}){0,5}`;
        return new RegExp(`\\b(${streetType})[ \\t]+(${streetName})\\b(?!\\s*(?:n\\.?\\s*|civico\\s+)?(?:\\d+|snc\\b))`, 'gi');
    }

    _trimStreetOnlyCandidate(name) {
        if (!name) return '';

        let trimmed = String(name)
            .replace(/(?<!\b[A-Z\u00C0-\u00DE])\.(?=\s+[A-Z\u00C0-\u00DE])/g, '\n')
            .split(/[\n\r,;:?!()[\]{}]/)[0]
            .trim();

        const stopPattern = /\b(?:vorrei|volevo|vogliamo|chiedo|chiediamo|sapere|rientra|rientri|rientro|rientriamo|rientrare|fa|fanno|parte|appartiene|apparteniamo|confini|territorio|competenza|parrocchia|parrocchiale|nostra|vostra|se|sono|siamo)\b/i;
        const stopMatch = trimmed.match(stopPattern);
        if (stopMatch && stopMatch.index > 0) {
            trimmed = trimmed.substring(0, stopMatch.index).trim();
        }

        return trimmed.replace(/[.\s]+$/g, '').trim();
    }

    /**
     * Cerca una via nel database e accetta nomi abbreviati solo se identificano una corrispondenza unica.
     */
    findTerritoryMatch(inputStreet) {
        if (!inputStreet || typeof inputStreet !== 'string') {
            console.log(`⚠️ Input via non valido per findTerritoryMatch: '${inputStreet}'`);
            return null;
        }
        const normalizedInput = this.normalizeStreetName(inputStreet);

        // 1. Match Esatto (priorità massima)
        if (this.rules.has(normalizedInput)) {
            console.log(`🔍 Match esatto trovato: '${normalizedInput}'`);
            return { key: normalizedInput, rules: this.rules.get(normalizedInput) };
        }

        // 1b. Match con normalizzazione articoli opzionali (deterministico)
        // Gestisce alias tipo "piazza marina" → "piazza della marina",
        // "via del corso" → "via corso", ecc.
        // La strip avviene SOLO sui token intermedi (non sul tipo strada in pos. 0).
        const STOP_ARTICLES = new Set([
            'della', 'delle', 'del', 'dei', 'degli', 'di',
            'de', 'la', 'il', 'lo', 'le', 'gli', 'i', "l'"
        ]);
        const stripArticles = (name) => {
            const tokens = name.split(' ');
            if (tokens.length < 2) return name;
            // Preserva sempre il token 0 (tipo strada: via/piazza/viale...)
            const significant = tokens.slice(1).filter(t => !STOP_ARTICLES.has(t));
            return significant.length > 0 ? tokens[0] + ' ' + significant.join(' ') : name;
        };
        const inputStripped = stripArticles(normalizedInput);
        for (const [dbKey, dbRules] of this.rules.entries()) {
            if (stripArticles(dbKey) === inputStripped) {
                console.log(`🔍 Match normalizzato (articoli) trovato: '${normalizedInput}' → '${dbKey}'`);
                return { key: dbKey, rules: dbRules };
            }
        }

        // Un cognome finale può identificare una via abbreviata se resta un solo candidato.
        const inputTokens = inputStripped.split(" ");
        const inputNames = inputTokens.slice(1);
        const candidates = [];
        for (const [dbKey, dbRules] of this.rules.entries()) {
            const dbTokens = stripArticles(dbKey).split(" ");
            const dbNames = dbTokens.slice(1);
            if (!this._areEquivalentStreetTypes(inputTokens[0], dbTokens[0])) continue;
            if (!inputNames.length || inputNames[inputNames.length - 1] !== dbNames[dbNames.length - 1]) continue;
            let position = 0;
            const orderedSubset = inputNames.every(token => {
                const index = dbNames.findIndex((name, index) => index >= position &&
                    (name === token || (token.length === 1 && name.startsWith(token))));
                if (index < 0) return false;
                position = index + 1;
                return true;
            });
            if (orderedSubset && inputNames.length > 0) {
                candidates.push({ key: dbKey, rules: dbRules });
            }
        }
        if (candidates.length === 1) return candidates[0];
        console.log(`❌ Nessun match trovato per: '${inputStreet}'`);
        return null;
    }

    /**
     * Normalizza civico grezzo: rimuove tutti gli spazi e converte in maiuscolo
     * @param {string} raw - Civico grezzo (es. "10 A", "5   B")
     * @returns {string} Civico normalizzato (es. "10A", "5B")
     */
    static normalizeCivic(raw) {
        if (raw === null || raw === undefined) {
            return '';
        }
        const compact = String(raw).replace(/\s+/g, '').toUpperCase();
        if (compact === 'SNC') {
            return 'SNC';
        }
        // Normalizza varianti tipiche: 10/A, 10-A -> 10A
        return compact.replace(/^(\d{1,4})[/-]([A-Z])$/, '$1$2');
    }

    /**
     * Normalizza nome via: lowercase, trim, spazi, espansione abbreviazioni
     * Conserva le iniziali personali per risolverle sul database senza ambiguità.
     */
    normalizeStreetName(street) {
        if (!street) {
            return '';
        }
        const safeStreet = String(street);
        let normalized = safeStreet
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .trim();
        normalized = normalized.replace(/\b([a-z])\.(?=[a-z])/g, '$1. ');

        // Espandi abbreviazioni comuni italiane
        for (const { regex, replacement } of this._abbreviationRegexes) {
            regex.lastIndex = 0;
            normalized = normalized.replace(regex, replacement);
        }

        // Rimuovi caratteri speciali non ammessi in nomi vie (mantiene lettere, numeri, spazi, apostrofi)
        // Range esplicitamente ristretto per conservare accentate evitando simboli matematici (es. ×, ÷).
        normalized = normalized.replace(/-/g, ' ');
        normalized = normalized.replace(/[^a-z0-9\s'\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]/g, '');

        // Pulizia finale degli spazi per garantire coerenza con il database.
        normalized = normalized.replace(/\s+/g, ' ').trim();

        return normalized;
    }

    /**
     * Estrae indirizzi completi (via + civico) dal testo
     */
    extractAddressFromText(text) {
        if (!text || typeof text !== 'string') return null;

        // Analizza tutto il messaggio: pattern e numero di risultati sono già limitati.

        // Utilizzo di regex pre-compilate (ottimizzazione performance)
        const patterns = this._addressPatterns;

        const addresses = [];

        for (const pattern of patterns) {
            let match;
            let iterations = 0;
            const MAX_ITERATIONS = 100;

            try {
                pattern.lastIndex = 0;
                while ((match = pattern.exec(text)) !== null) {
                    iterations++;
                    if (iterations > MAX_ITERATIONS) {
                        console.warn('⚠️ Limite iterazioni regex raggiunto (timeout sicurezza)');
                        break;
                    }

                    const viaType = this._normalizeStreetType(match[1]);
                    if (!viaType) continue;
                    const viaName = match[2].trim();

                    // Validazione lunghezza nome via
                    if (viaName.length < 2 || viaName.length > 100) continue;
                    if (/(?:^|\s)(?:da|e|ma|per|alle?|nel|nella|in|tra|fra|dopo|prima|quando|passeremo|passero|passerò|andremo|verremo)\s*$/i.test(viaName)) continue;
                    const matchEnd = match.index + match[0].length;
                    const followingText = text.slice(matchEnd, matchEnd + 30);
                    if (/^\s*(?:anni|giorni|mesi|settimane|ore|volte|dopo|prima|passeremo|passero|passerò|andremo|verremo)\b/i.test(followingText)) continue;

                    const street = viaType + ' ' + viaName;
                    const civicRaw = match[3];
                    // Parsifica parte numerica principale per validazione range
                    let civicNum;
                    const isWithoutCivicNumber = /snc/i.test(civicRaw);
                    if (isWithoutCivicNumber) {
                        civicNum = null;
                    } else {
                        const civicMatch = civicRaw.match(/\d+/);
                        if (!civicMatch) continue;
                        civicNum = parseInt(civicMatch[0], 10);
                    }

                    // Consenti anche civico 0 (presente in alcuni catasti), range valido 0-9999
                    if (!isWithoutCivicNumber && (isNaN(civicNum) || civicNum < 0 || civicNum > 9999)) continue;

                    // Mantieni il civico completo (es. "10A") per l'output
                    const fullCivic = TerritoryValidator.normalizeCivic(civicRaw);

                    // Deduplica basandosi anche sul suffisso (fullCivic) per distinguere 10A da 10B
                    const isDuplicate = addresses.some(addr =>
                        addr.street.toLowerCase() === street.toLowerCase() &&
                        addr.fullCivic === fullCivic
                    );

                    if (!isDuplicate) {
                        addresses.push({ street: street.trim(), civic: civicNum, fullCivic: fullCivic });
                        console.log(`📍 Indirizzo rilevato: ${street.trim()} n. ${fullCivic}`);
                    }
                }
            } catch (e) {
                pattern.lastIndex = 0;
                console.error(`❌ Errore analisi indirizzo: ${e.message}`);
            }
        }

        return addresses.length > 0 ? addresses : null;
    }

    /**
     * Pulisce il testo usato per l'estrazione vie senza civico.
     * Evita di includere etichette del form (es. "Data Nascita") nel nome strada.
     */
    _sanitizeStreetOnlyInput(text) {
        const stopWords = [
            'data nascita', 'luogo nascita', 'nome', 'cognome', 'telefono', 'cellulare',
            'email', 'codice fiscale', 'cap', 'comune', 'provincia', 'documento',
            'parrocchia', 'battesimo', 'cresima', 'indirizzo', 'residenza'
        ];

        let sanitized = String(text || '').replace(/\r/g, '\n');

        // Quando le email arrivano come form "campo: valore", isoliamo solo il valore.
        sanitized = sanitized.replace(/\b(?:via|viale|piazza|piazzale|largo|lungotevere|salita|vicolo|corso)\b\s*:\s*/gi, (m) => {
            return m.replace(':', ' ');
        });

        for (const stopWord of stopWords) {
            const escaped = stopWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const inlineRegex = new RegExp(`(^|[^\\wÀ-ÖØ-öø-ÿ])${escaped}(?![\\wÀ-ÖØ-öø-ÿ])\\s*:?`, 'gi');
            const keepAddressCue = ['parrocchia', 'indirizzo', 'residenza'].includes(stopWord);
            sanitized = sanitized.replace(inlineRegex, keepAddressCue ? '$1\n' + stopWord + '\n' : '$1\n');
        }

        sanitized = sanitized
            .replace(/^\s*\d[^\n]*$/gm, '')
            .replace(/\n{2,}/g, '\n')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();

        return sanitized;
    }

    /**
     * Estrae solo vie (senza civico) dal testo
     */
    extractStreetOnlyFromText(text) {
        if (!text || typeof text !== 'string') return null;

        text = this._sanitizeStreetOnlyInput(text);

        // Usa regex pre-compilata (ottimizzazione performance)
        const pattern = this._streetOnlyPattern;

        const streets = [];
        let match;
        let iterations = 0;
        const MAX_ITERATIONS = 100;

        try {
            pattern.lastIndex = 0;
            while ((match = pattern.exec(text)) !== null) {
                iterations++;
                if (iterations > MAX_ITERATIONS) {
                    console.warn('⚠️ Limite iterazioni estrazione vie raggiunto');
                    break;
                }

                const viaType = this._normalizeStreetType(match[1]);
                if (!viaType) continue;
                const viaName = this._trimStreetOnlyCandidate(match[2]);

                if (viaName.length < 2 || viaName.length > 100) continue;

                const street = viaType + ' ' + viaName;
                if (!this.findTerritoryMatch(street)) {
                    const prefix = text.slice(0, match.index);
                    const explicitAddress = /^\s*$/.test(prefix) || /\b(?:abitare|abito|abitiamo|vivo|viviamo|residente|residenza|indirizzo|domicilio)\b/i.test(prefix) ||
                        /\b(?:fa parte|rientra nel territorio|parrocchia)\b/i.test(text.slice(match.index));
                    if (!explicitAddress || /^(?:email|e-mail|mail|fax|telefono|internet|di\b)/i.test(viaName) ||
                        (viaType === 'corso' && /\b(?:cresima|catechismo|matrimonio|preparazione)\b/i.test(viaName))) continue;
                }
                const isDuplicate = streets.some(existing =>
                    existing.toLowerCase() === street.toLowerCase()
                );

                if (!isDuplicate) {
                    streets.push(street);
                    console.log(`📍 Via rilevata senza civico: ${street}`);
                }
            }
        } catch (e) {
            console.error(`❌ Errore estrazione via: ${e.message}`);
        }

        return streets.length > 0 ? streets : null;
    }

    /**
     * Verifica se un indirizzo appartiene al territorio parrocchiale
     * @returns {Object} {inTerritory: boolean, matchedKey: string|null, rule: string|null, needsReview: boolean}
     */
    verifyAddress(street, civic, fullCivic = null) {
        if (typeof civic !== 'number' || !isFinite(civic) || civic < 0) {
            console.warn(`\u26A0 Civico non valido per verifica territorio: ${civic}`);
            return { inTerritory: false, matchedKey: null, rule: 'invalid_civic', needsReview: false };
        }

        const hasSuffix = fullCivic && String(fullCivic).length > String(civic).length;

        const match = this.findTerritoryMatch(street);

        if (!match) {
            console.log(`❌ Via '${street}' non trovata nel territorio parrocchiale`);
            return { inTerritory: null, matchedKey: null, rule: 'street_not_found', needsReview: true };
        }

        const rules = match.rules;
        const matchedKey = match.key;

        if (!rules) {
            console.warn(`\u26A0 Rules undefined for matched key: ${matchedKey}`);
            return { inTerritory: false, matchedKey: matchedKey, rule: 'error_undefined_rules' };
        }


        // Gestione esplicita tipo Array vs Boolean per 'tutti'
        if (Array.isArray(rules.tutti)) {
            const [min, max] = rules.tutti;
            if (min === null && max === null) {
                console.warn(`\u26A0 Range invalido [null, null] per ${matchedKey}: configurazione non accettata`);
                return { inTerritory: false, matchedKey: matchedKey, rule: 'invalid_tutti_range', needsReview: false };
            }
            const minValue = (min == null || !Number.isFinite(Number(min))) ? 0 : Number(min);
            const maxValue = (max == null || !Number.isFinite(Number(max))) ? Infinity : Number(max);
            const maxLabel = maxValue === Infinity ? '∞' : maxValue;

            if (civic >= minValue && civic <= maxValue) {
                console.log(this._sanitize(`✅ ${matchedKey} n. ${fullCivic || civic}: nel range [${minValue}, ${maxLabel}]`));
                return { inTerritory: true, matchedKey: matchedKey, rule: `range [${minValue}-${maxLabel}]`, needsReview: hasSuffix };
            } else {
                console.log(this._sanitize(`❌ ${matchedKey} n. ${fullCivic || civic}: fuori dal range [${minValue}, ${maxLabel}]`));
                return { inTerritory: false, matchedKey: matchedKey, rule: 'fuori range tutti', needsReview: false };
            }
        } else if (rules.tutti === true) {
            console.log(`✅ ${matchedKey} n. ${civic}: TUTTI i civici nel territorio`);
            return { inTerritory: true, matchedKey: matchedKey, rule: 'tutti' };
        }

        // Caso 2: Solo pari
        if (rules.pari === true && civic % 2 === 0) {
            console.log(`✅ ${matchedKey} n. ${civic}: regola PARI (tutti i civici pari)`);
            return { inTerritory: true, matchedKey: matchedKey, rule: 'pari (tutti)' };
        }
        if (Array.isArray(rules.pari) && civic % 2 === 0) {
            const [min, max] = rules.pari;
            const minValue = (min == null || !Number.isFinite(Number(min))) ? 0 : Number(min);
            const maxValue = (max == null || !Number.isFinite(Number(max))) ? Infinity : Number(max);
            const maxLabel = maxValue === Infinity ? '∞' : maxValue;

            if (civic >= minValue && civic <= maxValue) {
                console.log(`✅ ${matchedKey} n. ${fullCivic || civic}: nel range PARI [${minValue}, ${maxLabel}]`);
                return { inTerritory: true, matchedKey: matchedKey, rule: `pari [${minValue}-${maxLabel}]`, needsReview: hasSuffix };
            }
        }

        // Caso 3: Solo dispari
        if (rules.dispari === true && civic % 2 !== 0) {
            console.log(`✅ ${matchedKey} n. ${civic}: regola DISPARI (tutti i civici dispari)`);
            return { inTerritory: true, matchedKey: matchedKey, rule: 'dispari (tutti)' };
        }
        if (Array.isArray(rules.dispari) && civic % 2 !== 0) {
            const [min, max] = rules.dispari;
            const minValue = (min == null || !Number.isFinite(Number(min))) ? 0 : Number(min);
            const maxValue = (max == null || !Number.isFinite(Number(max))) ? Infinity : Number(max);
            const maxLabel = maxValue === Infinity ? '∞' : maxValue;

            if (civic >= minValue && civic <= maxValue) {
                console.log(`✅ ${matchedKey} n. ${fullCivic || civic}: nel range DISPARI [${minValue}, ${maxLabel}]`);
                return { inTerritory: true, matchedKey: matchedKey, rule: `dispari [${minValue}-${maxLabel}]`, needsReview: hasSuffix };
            }
        }

        console.warn(`❌ Nessuna regola matchata per ${matchedKey} n. ${fullCivic || civic}`);
        return { inTerritory: false, matchedKey: matchedKey, rule: 'no_match', needsReview: false };
    }

    // ==================================================================================
    // METODI ADAPTER (Per compatibilità con il resto del sistema)
    // ==================================================================================

    /**
     * Verifica una via senza numero civico
     */
    verifyStreetWithoutCivic(street) {
        const match = this.findTerritoryMatch(street);

        if (!match) {
            return {
                inParish: null,
                needsCivic: false,
                needsReview: true,
                reason: `'${street}' non identificata: verifica manuale necessaria`,
                details: 'street_not_found'
            };
        }

        const rules = match.rules;

        if (rules.tutti === true) {
            return {
                inParish: true,
                needsCivic: false,
                reason: `'${street}' è completamente nel territorio parrocchiale`,
                details: 'all_numbers'
            };
        }

        if (Array.isArray(rules.tutti)) {
            const [min, max] = rules.tutti;
            if (min === null && max === null) {
                return {
                    inParish: false,
                    needsCivic: false,
                    reason: `'${street}' ha una configurazione territorio invalida: range tutti [null, null]`,
                    details: 'invalid_tutti_range'
                };
            }
            return {
                inParish: null,
                needsCivic: true,
                reason: `'${street}' ha copertura parziale (${min}-${max}): serve il numero civico per la verifica`,
                details: 'range_civic_required'
            };
        }

        return {
            inParish: null,
            needsCivic: true,
            reason: `'${street}' è solo parzialmente compresa nel territorio parrocchiale: serve il numero civico`,
            details: 'civic_required'
        };
    }

    /**
     * Analizza un'email per trovare e verificare indirizzi
     */
    analyzeEmailForAddress(emailContent, emailSubject) {
        const fullText = `${emailSubject} ${emailContent}`;
        const addressesInfo = this.extractAddressFromText(fullText) || [];
        const streetsOnly = this.extractStreetOnlyFromText(fullText) || [];
        const addresses = [];

        // 1. Aggiungi prima gli indirizzi completi (più affidabili)
        addressesInfo.forEach(addrInfo => {
            const isWithoutCivicNumber = /^snc$/i.test(String(addrInfo.fullCivic || '').trim());
            if (isWithoutCivicNumber) {
                const streetResult = this.verifyStreetWithoutCivic(addrInfo.street);
                const verification = streetResult.inParish === null && streetResult.needsCivic
                    ? {
                        inParish: null,
                        needsCivic: false,
                        reason: `'${addrInfo.street}' è indicata SNC e ha copertura parziale: serve verifica manuale del territorio`,
                        details: 'snc_manual_review'
                    }
                    : streetResult;
                addresses.push({
                    street: addrInfo.street,
                    civic: null,
                    fullCivic: 'snc',
                    verification: verification
                });
                return;
            }
            const result = this.verifyAddress(addrInfo.street, addrInfo.civic, addrInfo.fullCivic);
            const civicLabel = addrInfo.fullCivic || addrInfo.civic;

            // Adattatore formato con awareness del suffisso ambiguo
            const suffixWarning = result.needsReview ? ' (Attenzione: Verifica il suffisso alfanumerico se incide nei confini del sub-civico)' : '';
            const verification = {
                inParish: result.inTerritory,
                // Campo esplicito per contratto con EmailProcessor: con civico presente non va richiesto.
                needsCivic: false,
                needsReview: Boolean(result.needsReview),
                reason: result.inTerritory === null
                    ? `'${addrInfo.street}' n. ${civicLabel}: verifica manuale necessaria, via non identificata`
                    : result.inTerritory
                    ? `'${addrInfo.street}' n. ${civicLabel} è nel territorio (${result.rule})${suffixWarning}`
                    : `'${addrInfo.street}' n. ${civicLabel} non è nel territorio`,
                details: result.rule
            };

            addresses.push({
                street: addrInfo.street,
                civic: addrInfo.civic,
                fullCivic: addrInfo.fullCivic || null,
                verification: verification
            });
        });

        // 2. Aggiunge le vie parziali SOLO se non sovrapposte
        streetsOnly.forEach(street => {
            const streetNormalized = this.normalizeStreetName(street);
            const isCovered = addresses.some(addr => {
                const addrNorm = this.normalizeStreetName(addr.street); return addrNorm.includes(streetNormalized) || streetNormalized.includes(addrNorm);
            });

            if (!isCovered) {
                const verification = this.verifyStreetWithoutCivic(street);
                addresses.push({
                    street: street,
                    civic: null,
                    verification: verification
                });
            }
        });

        if (addresses.length > 0) {
            return {
                addressFound: true,
                addresses: addresses,
                street: addresses[0].street,
                civic: addresses[0].civic,
                verification: addresses[0].verification
            };
        }

        return {
            addressFound: false,
            addresses: [],
            verification: null
        };
    }

    /**
     * Sanitizza le stringhe per i log
     */
    _sanitize(text) {
        if (typeof text !== 'string') return text;
        return text.replace(/[\r\n\t]/g, ' ').trim();
    }
}

// Funzione factory
function createTerritoryValidator() {
    return new TerritoryValidator();
}
