/**
 * @file gas_setup_ui.js
 * @description Setup UI "single-sheet first" per Controllo, con validazioni e protezioni dei dati.
 */

const UI_CONFIG = {
  CONTROLLO_SHEET: 'Controllo',
  SHEET_RESET_RANGE: 'A1:Z300',
  DAYS: ['Lunedì', 'Martedì', 'Mercoledì', 'Giovedì', 'Venerdì', 'Sabato', 'Domenica']
};

function logMessage_(message) {
  if (typeof Logger !== 'undefined' && Logger && typeof Logger.log === 'function') {
    Logger.log(message);
    return;
  }
  if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
    console.log(message);
  }
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Parrocchia AI')
    .addItem('Configura foglio Controllo (Reset Layout)', 'setupConfigurationSheets')
    .addItem('🔧 Applica regole validazione e basta', 'applyValidationOnly')
    .addItem('🗑️ Svuota cache conoscenza', 'clearKnowledgeCache')
    .addItem('Test configurazione', 'testConfiguration')
    .addToUi();
}

/**
 * Applica SOLO le regole di validazione dati al foglio Controllo.
 * Non modifica layout, colori o testi. Utile per formattare i dati inseriti.
 * ORA RICREA ANCHE I NAMED RANGES MANCANTI.
 */
function applyValidationOnly() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(UI_CONFIG.CONTROLLO_SHEET);
  const setupWarnings = [];

  if (!sheet) {
    SpreadsheetApp.getUi().alert('Errore: Foglio "Controllo" non trovato.');
    return;
  }

  // PULIZIA Totale delle validazioni per evitare conflitti
  const rangesToClean = ['B2', 'F2', 'B5:B7', 'D5:D7', 'B10:B16', 'D10:D16', 'E11:F11', 'E13:E120', 'F13:F120'];
  rangesToClean.forEach(a1 => {
    try {
      sheet.getRange(a1).clearDataValidations();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      const warning = `clearDataValidations ${a1}: ${msg}`;
      setupWarnings.push(warning);
      console.warn('⚠️ ' + warning);
    }
  });

  SpreadsheetApp.flush();

  // Applica constraints usando la funzione helper dell'utente
  applyControlloInputConstraints_(sheet);

  // Assicura che B4 (cfg_timezone) sia valorizzata anche senza setup completo
  const ctrl = ss.getSheetByName(UI_CONFIG.CONTROLLO_SHEET);
  if (ctrl && !ctrl.getRange('B4').getValue()) {
    ctrl.getRange('B4').setValue(
      (typeof Session !== 'undefined' && Session.getScriptTimeZone)
        ? Session.getScriptTimeZone()
        : 'Europe/Rome'
    );
  }

  // CRUCIALE: Ricrea i Named Ranges se mancano!
  createNamedRanges(ss, setupWarnings);

  SpreadsheetApp.flush();

  if (setupWarnings.length > 0) {
    SpreadsheetApp.getUi().alert(
      '⚠️ Regole applicate con avvisi:\n\n' +
      setupWarnings.map(w => '• ' + w).join('\n')
    );
    return;
  }

  SpreadsheetApp.getUi().alert('✅ Regole di validazione applicate e Named Ranges ripristinati!');
}

/**
 * Setup principale: mantiene il layout nel foglio Controllo (stile base), senza imporre multi-foglio.
 */
function setupConfigurationSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const errors = [];

  runSetupStep_('Controllo', function () {
    setupControlloSheet(ss);
  }, errors);

  runSetupStep_('Named Ranges', function () {
    createNamedRanges(ss, errors);
  }, errors);

  if (errors.length > 0) {
    SpreadsheetApp.getUi().alert('Configurazione completata con avvisi\n\n' + errors.join('\n'));
    return;
  }

  SpreadsheetApp.getUi().alert('Configurazione completata con successo sul foglio Controllo.');
}

function runSetupStep_(stepName, fn, errors) {
  try {
    fn();
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    const formatted = '• ' + stepName + ': ' + message;
    errors.push(formatted);
    logMessage_('[setupConfigurationSheets] ' + formatted);
  }
}

function setupControlloSheet(ss) {
  ss.setSpreadsheetTimeZone('Europe/Rome');
  const sheet = getOrCreateSheet(ss, UI_CONFIG.CONTROLLO_SHEET, '#4285F4');
  resetSheetLayout(sheet);

  // HERO
  safeMerge(sheet.getRange('A1:B1'));
  sheet.getRange('A1:B1')
    .setValue('STATO DEL SISTEMA')
    .setFontWeight('bold')
    .setFontSize(18)
    .setHorizontalAlignment('left');

  // Nota: B2 viene gestito da applyControlloInputConstraints_

  safeMerge(sheet.getRange('E1:F1'));
  applyFormulaWithLocaleFallback_(
    sheet.getRange('E1:F1'),
    _buildControlloStatusFormula_()
  );
  sheet.getRange('E1:F1')
    .setFontWeight('bold')
    .setHorizontalAlignment('center')
    .setBackground('#E6F4EA');

  safeMerge(sheet.getRange('A3:F3'));
  sheet.getRange('A3:F3').setValue('La risposta automatica è attiva fuori dagli orari di segreteria, durante le assenze e nelle festività previste.');

  // ASSENZE compatte nel Controllo
  sheet.getRange('A4').setValue('🟢 Assenze segretario').setFontWeight('bold');
  sheet.getRange('C4').setValue('dal: colonna B').setFontWeight('bold');
  sheet.getRange('D4').setValue('al').setFontWeight('bold');

  sheet.getRange('A5:A7').setValues([['Ferie'], ['Permesso'], ['Malattia']]);

  // Le regole date sono applicate dopo

  // RIASSUNTO
  sheet.getRange('E4').setValue('RIASSUNTO').setFontWeight('bold');
  sheet.getRange('E5').setValue('Risposta automatica:').setFontWeight('bold');
  sheet.getRange('E6').setValue('Segretario:').setFontWeight('bold');
  sheet.getRange('E7').setValue('Modalità lingua:').setFontWeight('bold');
  sheet.getRange('E8').setValue('Oggi:').setFontWeight('bold');
  sheet.getRange('E9').setValue('Motivo:').setFontWeight('bold');
  sheet.getRange('E10').setValue('Fascia attuale:').setFontWeight('bold');

  applyFormulaWithLocaleFallback_(sheet.getRange('F5'), _buildControlloStatusFormula_());
  // Formula di convalida delle colonne B e D.
  applyFormulaWithLocaleFallback_(sheet.getRange('F6'), '=IF(SUMPRODUCT((TODAY()>=IF(ISNUMBER($B$5:$B$7);$B$5:$B$7;$C$5:$C$7))*(TODAY()<=$D$5:$D$7)*(IF(ISNUMBER($B$5:$B$7);$B$5:$B$7;$C$5:$C$7)<>"")*($D$5:$D$7<>""))>0;"Assente";"In servizio")');

  applyFormulaWithLocaleFallback_(sheet.getRange('F7'), '=IF($B$2="Spento";"⏹️ Non rilevante (sistema spento)";IF($F$2="Solo straniere";"🇪🇺 Solo lingue straniere";"🌍 Tutte le lingue"))');
  applyFormulaWithLocaleFallback_(sheet.getRange('F8'), '=TODAY()');
  applyFormulaWithLocaleFallback_(sheet.getRange('F9'), '=IF(B2="Spento";"Spento manualmente";IF(F6="Assente";"Assenza segretario";"OK"))');
  // Formula universale: gestisce sia interi (8) che valori orario (08:00)
  applyFormulaWithLocaleFallback_(sheet.getRange('F10'), '=IF(OR(INDEX(B10:B16;WEEKDAY(TODAY();2))="";INDEX(D10:D16;WEEKDAY(TODAY();2))="");"Nessuna";TEXT(IF(INDEX(B10:B16;WEEKDAY(TODAY();2))<1;INDEX(B10:B16;WEEKDAY(TODAY();2));TIME(INDEX(B10:B16;WEEKDAY(TODAY();2));0;0));"hh.mm")&"-"&TEXT(IF(INDEX(D10:D16;WEEKDAY(TODAY();2))<1;INDEX(D10:D16;WEEKDAY(TODAY();2));TIME(INDEX(D10:D16;WEEKDAY(TODAY();2));0;0));"hh.mm"))');

  // Sospensione oraria
  sheet.getRange('A9').setValue('🟡 Risposta automatica sospesa:').setFontWeight('bold');
  sheet.getRange('B9').setValue('dalle').setFontWeight('bold');
  sheet.getRange('D9').setValue('alle').setFontWeight('bold');
  sheet.getRange('A10:A16').setValues(UI_CONFIG.DAYS.map(day => [day]));

  // Filtri nella stessa pagina
  safeMerge(sheet.getRange('E11:F11'));
  sheet.getRange('E11:F11').setValue('email cui non rispondere').setFontWeight('bold').setHorizontalAlignment('center').setBackground('#F4CCCC');
  sheet.getRange('E12').setValue('domini').setFontWeight('bold').setBackground('#F97316').setHorizontalAlignment('center');
  sheet.getRange('F12').setValue('parole').setFontWeight('bold').setBackground('#F97316').setHorizontalAlignment('center');

  sheet.getRange('B4').setValue('Europe/Rome');
  sheet.getRange('B4').setHorizontalAlignment('center');

  // Layout generale
  sheet.setColumnWidth(1, 330);
  sheet.setColumnWidth(2, 140);
  sheet.setColumnWidth(3, 100);
  sheet.setColumnWidth(4, 100);
  sheet.setColumnWidth(5, 290);
  sheet.setColumnWidth(6, 290);
  sheet.setFrozenRows(1);

  // Applica le constraints GUIDATE dall'utente
  applyControlloInputConstraints_(sheet);
}

function _buildControlloStatusFormula_() {
  // Stesse festività fisse del runtime; Pasqua gregoriana calcolata per l'anno corrente.
  const fixedDays = ALWAYS_OPERATING_DAYS.map(([month, day]) =>
    `TODAY()=DATE(yr;${month + 1};${day})`);
  const specialDays = fixedDays.concat([-1, 0, 1, 49, 63].map(offset => `TODAY()=easter+(${offset})`)).join(';');
  return '=LET(yr;YEAR(TODAY());golden;MOD(yr;19);century;INT(yr/100);' +
    'epact;MOD(19*golden+century-INT(century/4)-INT((century-INT((century+8)/25)+1)/3)+15;30);' +
    'shift;MOD(32+2*MOD(century;4)+2*INT(MOD(yr;100)/4)-epact-MOD(MOD(yr;100);4);7);' +
    'correction;INT((golden+11*epact+22*shift)/451);easter;DATE(yr;3;22)+epact+shift-7*correction;' +
    'startval;INDEX($B$10:$B$16;WEEKDAY(TODAY();2));endval;INDEX($D$10:$D$16;WEEKDAY(TODAY();2));' +
    'prevstart;INDEX($B$10:$B$16;WEEKDAY(TODAY()-1;2));prevend;INDEX($D$10:$D$16;WEEKDAY(TODAY()-1;2));' +
    'prevstartHour;IF(prevstart<1;prevstart*24;prevstart);prevendHour;IF(prevend<1;prevend*24;prevend);' +
    'starthour;IF(startval<1;startval*24;startval);endhour;IF(endval<1;endval*24;endval);hourNow;MOD(NOW();1)*24;' +
    'IF($B$2="Spento";"🔴 Spento";IF(OR(' + specialDays + ');"🟢 Attiva (festività)";' +
    'IF(SUMPRODUCT((TODAY()>=IF(ISNUMBER($B$5:$B$7);$B$5:$B$7;$C$5:$C$7))*(TODAY()<=$D$5:$D$7)*(IF(ISNUMBER($B$5:$B$7);$B$5:$B$7;$C$5:$C$7)<>"")*($D$5:$D$7<>""))>0;"🟢 Attiva (Ferie/H24)";' +
    'IF(OR(AND(prevstart<>"";prevend<>"";prevstartHour>prevendHour;hourNow<prevendHour);' +
    'AND(startval<>"";endval<>"";hourNow>=starthour;OR(starthour>endhour;hourNow<endhour)));"🟡 Sospesa (orari)";"🟢 Attiva")))))';
}

function applyFormulaWithLocaleFallback_(range, formula) {
  if (!range) return;
  const safeFormula = typeof formula === 'string' ? formula : '';
  const hasLocalSeparators = safeFormula.includes(';');

  if (hasLocalSeparators && typeof range.setFormulaLocal === 'function') {
    try {
      range.setFormulaLocal(safeFormula);
      return;
    } catch (err) {
      logMessage_('[applyFormulaWithLocaleFallback_] setFormulaLocal fallita, provo fallback US: ' + (err && err.message ? err.message : String(err)));
    }
  }

  if (typeof range.setFormula !== 'function') return;

  try {
    range.setFormula(safeFormula);
  } catch (err) {
    if (!hasLocalSeparators) throw err;
    const fallbackFormula = safeFormula.replace(/;/g, ',');
    range.setFormula(fallbackFormula);
  }
}

function createNamedRanges(ss, warningsCollector) {
  const ranges = [
    { name: 'cfg_system_master', range: "'Controllo'!B2" },
    { name: 'cfg_language_mode', range: "'Controllo'!F2" },
    { name: 'cfg_timezone', range: "'Controllo'!B4" }, // Inizializzata in setupControlloSheet
    // Alias della prima data di ferie, disponibile per i chiamanti compatibili.
    { name: 'cfg_holidays_mode', range: "'Controllo'!B5" },
    // Nome esplicito consigliato per nuove integrazioni.
    { name: 'cfg_vacation_start_date', range: "'Controllo'!B5" },
    { name: 'sum_auto_status', range: "'Controllo'!F5" },
    { name: 'sum_secretary_status', range: "'Controllo'!F6" },
    { name: 'sum_today_date', range: "'Controllo'!F8" },
    { name: 'sum_today_reason', range: "'Controllo'!F9" },
    { name: 'sum_today_slot', range: "'Controllo'!F10" },
    { name: 'tbl_week_schedule', range: "'Controllo'!B10:D16" }, // Schedule da B10 a D16
    { name: 'tbl_absences', range: "'Controllo'!A5:D7" }, // Assenze da A5 a D7
    { name: 'lst_ignore_domains', range: "'Controllo'!E13:E120" },
    { name: 'lst_ignore_keywords', range: "'Controllo'!F13:F120" }
  ];

  const documentLock = LockService.getDocumentLock();
  let lockAcquired = false;

  try {
    // Garantisce consistenza in esecuzioni parallele (es. trigger simultanei).
    lockAcquired = documentLock.tryLock(5000);
    if (!lockAcquired) {
      const warning = 'Lock documento non acquisito: creazione named ranges saltata per evitare stato incoerente.';
      console.warn(warning);
      if (Array.isArray(warningsCollector)) warningsCollector.push(warning);
      return;
    }

    ranges.forEach(def => {
      removeNamedRangeIfExists(ss, def.name);
      try { ss.setNamedRange(def.name, ss.getRange(def.range)); } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        const warning = 'Errore creazione named range ' + def.name + ': ' + msg;
        console.warn(warning);
        if (Array.isArray(warningsCollector)) {
          warningsCollector.push(warning);
        }
      }
    });
  } finally {
    if (lockAcquired) {
      documentLock.releaseLock();
    }
  }
}

function testConfiguration() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const checks = [];

  checks.push({ name: 'Foglio Controllo', ok: !!ss.getSheetByName('Controllo') });

  // Verifica puntuale dei named range critici
  // cfg_timezone inclusa: B4 viene inizializzata in setupControlloSheet con Session.getScriptTimeZone()
  const nrList = ['cfg_system_master', 'cfg_language_mode', 'cfg_timezone', 'sum_auto_status', 'tbl_week_schedule', 'tbl_absences', 'lst_ignore_domains'];
  nrList.forEach(n => {
    const nr = ss.getRangeByName(n);
    let isOk = false;
    if (nr) {
      try {
        nr.getA1Notation();
        isOk = true;
      } catch (e) { }
    }
    checks.push({ name: 'Named range ' + n, ok: isOk });
  });

  const lines = checks.map(c => (c.ok ? '✅ ' : '❌ ') + c.name);
  SpreadsheetApp.getUi().alert(lines.join('\n'));
}

function getOrCreateSheet(ss, name, tabColor) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  sheet.setTabColor(tabColor);
  return sheet;
}

function resetSheetLayout(sheet) {
  const range = sheet.getRange(UI_CONFIG.SHEET_RESET_RANGE);
  range.breakApart();
  // Ricrea la presentazione del foglio e conserva impostazioni, elenchi, date e destinatari delle notifiche.
  range.clearFormat();
}

function safeMerge(range) {
  range.breakApart();
  range.merge();
}

function applyFormulaValidationWithFallback_(range, formulas, helpText) {
  let lastError = null;
  for (let i = 0; i < formulas.length; i++) {
    try {
      const rule = SpreadsheetApp.newDataValidation()
        .requireFormulaSatisfied(formulas[i])
        .setAllowInvalid(false)
        .setHelpText(helpText)
        .build();
      range.setDataValidation(rule);
      return;
    } catch (e) {
      lastError = e;
    }
  }
  console.warn('Formula validation failed: ' + (lastError ? lastError.message : 'Unknown error'));
}

function removeNamedRangeIfExists(ss, name) {
  const existing = ss.getNamedRanges().find(nr => nr.getName() === name);
  if (existing) ss.removeNamedRange(name);
}

/**
 * Applica validazioni e protezioni input sul foglio Controllo
 * (Logica suggerita dall'utente)
 */
function applyControlloInputConstraints_(sheet) {
  // B2: interruttore
  const switchRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Acceso', 'Spento'], true)
    .setAllowInvalid(false)
    .setHelpText('Inserisci solo "Acceso" o "Spento".')
    .build();
  sheet.getRange('B2').setDataValidation(switchRule).setHorizontalAlignment('center').setFontWeight('bold');

  if (!sheet.getRange('B2').getDisplayValue()) {
    sheet.getRange('B2').setValue('Acceso');
  }

  // F2: modalità lingua
  const languageModeRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['Tutte le lingue', 'Solo straniere'], true)
    .setAllowInvalid(false)
    .setHelpText('Seleziona se l\'IA deve operare su tutte le email o solo su lingue straniere.')
    .build();
  sheet.getRange('F2').setDataValidation(languageModeRule).setHorizontalAlignment('center').setFontWeight('bold');
  if (!sheet.getRange('F2').getDisplayValue()) {
    sheet.getRange('F2').setValue('Tutte le lingue');
  }

  // Date ferie/malattia: B5,D5 - B7,D7
  const dateRule = SpreadsheetApp.newDataValidation()
    .requireDate()
    .setAllowInvalid(false)
    .setHelpText('Inserisci una data valida (formato italiano: gg/mm/aaaa).')
    .build();

  ['B5', 'D5', 'B6', 'D6', 'B7', 'D7'].forEach(a1 => {
    sheet.getRange(a1).setDataValidation(dateRule).setNumberFormat('dd/MM/yyyy');
  });

  // Coerenza data inizio <= data fine per ogni riga 5..7
  applyFormulaValidationWithFallback_(
    sheet.getRange('D5:D7'),
    [
      '=OR(AND($B5="";$D5="");AND(ISNUMBER($B5);ISNUMBER($D5);$B5<=$D5))',
      '=OR(AND($B5="",$D5=""),AND(ISNUMBER($B5),ISNUMBER($D5),$B5<=$D5))'
    ],
    'Inserisci due date valide; la data fine deve essere uguale o successiva alla data inizio.'
  );

  // Orari sospensione: B10 e D10...B16 e D16 (interi 0-23)
  applyFormulaValidationWithFallback_(
    sheet.getRange('B10:B16'),
    [
      '=OR($B10="";AND(ISNUMBER($B10);$B10=INT($B10);$B10>=0;$B10<=23))',
      '=OR($B10="",AND(ISNUMBER($B10),$B10=INT($B10),$B10>=0,$B10<=23))'
    ],
    'Inserisci un numero intero tra 0 e 23 (es. 8, 20).'
  );
  sheet.getRange('B10:B16').setNumberFormat('0');
  sheet.getRange('D10:D16').setNumberFormat('0');

  // Controllo orario B < D
  applyFormulaValidationWithFallback_(
    sheet.getRange('D10:D16'),
    [
      '=OR(AND($B10="";$D10="");AND(ISNUMBER($B10);$B10=INT($B10);$B10>=0;$B10<=23;ISNUMBER($D10);$D10=INT($D10);$D10>=0;$D10<=23;$B10<>$D10))',
      '=OR(AND($B10="",$D10=""),AND(ISNUMBER($B10),$B10=INT($B10),$B10>=0,$B10<=23,ISNUMBER($D10),$D10=INT($D10),$D10>=0,$D10<=23,$B10<>$D10))'
    ],
    'Inserisci orari validi (interi 0-23) e assicurati che inizio e fine siano diversi.'
  );

  // Filtri domini/keyword direttamente su Controllo
  applyFormulaValidationWithFallback_(
    sheet.getRange('E13:E120'),
    [
      '=OR(E13="";REGEXMATCH(TRIM(E13);"^(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)$"))',
      '=OR(E13="",REGEXMATCH(TRIM(E13),"^(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}|[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*)$"))'
    ],
    'Inserisci solo dominio/email parziale (es. amazon.com).'
  );

  applyFormulaValidationWithFallback_(
    sheet.getRange('F13:F120'),
    [
      '=OR(F13="";LEN(TRIM(F13))>0)',
      '=OR(F13="",LEN(TRIM(F13))>0)'
    ],
    'Inserisci una parola/frase da escludere.'
  );

  // Protezioni Avvertenza Solo sulle etichette
  // Nota: E11:F11 è usato come etichetta modificabile e viene escluso volutamente dagli avvisi.
  protectRangesWithWarning_(sheet, ['A1:F1', 'A3:A16', 'C4:D4', 'C5:C7', 'E4:F10', 'E12:F12']);
}

/**
 * Imposta protezioni in modalità warning-only sui range specificati.
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet
 * @param {string[]} rangesA1
 */
function protectRangesWithWarning_(sheet, rangesA1) {
  // Recupera tutte le protezioni esistenti per evitare cloni su run ripetuti.
  const existingProtections = sheet.getProtections(SpreadsheetApp.ProtectionType.RANGE);

  rangesA1.forEach(a1 => {
    const range = sheet.getRange(a1);

    // Pulire eventuali protezioni precedenti sullo stesso A1.
    existingProtections.forEach(protection => {
      const protectedRange = protection.getRange();
      if (protectedRange && protectedRange.getA1Notation() === range.getA1Notation()) {
        try {
          protection.remove();
        } catch (e) {
          // Silenzioso: potrebbe fallire se non siamo owner
        }
      }
    });

    const protection = range.protect();
    protection.setWarningOnly(true);
    protection.setDescription('Area protetta setup UI: ' + a1);
  });
}
