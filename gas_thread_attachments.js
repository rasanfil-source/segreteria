/** Pre-check, look-back limitato, budget di estrazione e interpretazione OCR.
 * Le sorgenti documentali storiche restano separate dai target del burst corrente.
 * GAS: namespace globale sincrono; dipendenze esplicite, nessun caricatore runtime.
 */
var ThreadAttachments = {
  /** prepare: ingressi locali espliciti; restituisce i dati della fase. */
  prepare(deps, {
    responseContextMessages, candidate, threadLogger, messageDetails, messages, ownAddresses,
    quickAttachmentIntent, quickDocumentDelivery, attachmentIntentContext,
    preQuickAttachmentIntentContext, categoryHintSource, quickCheck, detectedLanguage,
    forceReceiptOnlyForSubmission, buildRuleContext, result
  }) {
    let attachmentBlobs = [];
    let textFromAttachments = '';
    let attachmentSkipped = [];
    let attachmentItems = [];
    let physicalAttachmentsDetected = false;
    let attachmentPreCheckFailed = false;
    let usedLookbackAttachments = false;
    let attachmentAnalysis;
    const receivedAttachments = [];
    let inventoryComplete = false;

    if (typeof CONFIG !== 'undefined' && CONFIG.ATTACHMENT_CONTEXT && CONFIG.ATTACHMENT_CONTEXT.enabled) {
      if (deps._isNearDeadline(deps.config.maxExecutionTimeMs)) {
        inventoryComplete = false;
        attachmentSkipped.push({ reason: 'near_deadline' });
        console.warn('   ⏳ Allegati multimodali saltati: tempo residuo insufficiente.');
      } else {
        const attachmentSettings = Object.assign(
          { maxFiles: 3 },
          (typeof CONFIG !== 'undefined' && CONFIG.ATTACHMENT_CONTEXT) ? CONFIG.ATTACHMENT_CONTEXT : {}
        );
        const maxAttachmentMessageBytes = deps._getAttachmentDownloadLimitBytes_(attachmentSettings);
        const attachmentSourceMessages = (responseContextMessages && responseContextMessages.length > 0)
          ? responseContextMessages.slice()
          : [candidate].filter(Boolean);
        let hasAttachments = false;
        attachmentPreCheckFailed = false;
        try {
          // Controlla le dimensioni di ogni sorgente anche quando è già presente un allegato.
          // Il budget dei file include il controllo dei messaggi successivi di dimensioni eccessive.
          inventoryComplete = attachmentSourceMessages.includes(candidate);
          hasAttachments = attachmentSourceMessages.reduce((found, message) => {
            const sizeEstimate = deps._getMessageSizeEstimateForAttachmentDownload_(message, threadLogger);
            if (Number.isFinite(sizeEstimate) && sizeEstimate > maxAttachmentMessageBytes) {
              inventoryComplete = false;
              let messageId = 'unknown';
              try {
                messageId = message && typeof message.getId === 'function' ? message.getId() : 'unknown';
              } catch (_) { }
              attachmentSkipped.push({
                messageId: messageId,
                reason: 'message_too_large_for_attachment_download',
                sizeEstimate: sizeEstimate,
                maxBytes: maxAttachmentMessageBytes
              });
              console.warn(`   📎 Allegati saltati per ${messageId}: messaggio troppo grande (${sizeEstimate}/${maxAttachmentMessageBytes} byte)`);
              return found;
            }
            if (found && message !== candidate) return true;
            const attachments = (typeof filterDocumentAttachments_ === 'function' ? filterDocumentAttachments_ : value => value)(message.getAttachments({ includeInlineImages: true, includeAttachments: true }) || []);
            if (message === candidate) {
              receivedAttachments.push(...attachments.map(file => ({ name: file.getName() })));
            }
            return found || attachments.length > 0;
          }, false);
        } catch (e) {
          ThreadAttachments.propagateServiceFailure(deps, e);
          console.warn(`⚠️ Impossibile leggere allegati per pre-check: ${e.message}`);
          attachmentPreCheckFailed = true;
          inventoryComplete = false;
          attachmentSkipped.push({ reason: 'attachment_precheck_failed' });
        }

        // LOOK-BACK STRETTO: se il messaggio corrente non ha allegati propri, recuperiamo
        // quello del messaggio immediatamente precedente SOLO se il corpo vi fa esplicito
        // riferimento testuale (es. "come da documento già inviato", "il modulo precedente")
        // e SOLO se quel messaggio precedente non è nostro. Nessuna scansione profonda del
        // thread: un solo salto indietro, ancorato semanticamente, per evitare di ripescare
        // allegati di mesi prima non più pertinenti al messaggio corrente.
        let lookBackData;
        try {
          lookBackData = ThreadAttachments.lookBack(deps, {
            messageDetails, hasAttachments, attachmentPreCheckFailed, messages, candidate, ownAddresses,
            attachmentSourceMessages, attachmentSkipped, maxAttachmentMessageBytes, threadLogger
          });
        } catch (error) {
          const classification = deps._classifyError(error);
          // Conserva la gestione batch di quote, rete e configurazione.
          if (classification.retryable ||
              ['SYSTEM_ERROR', 'CONFIG_ERROR', 'INVALID_API_KEY'].includes(classification.type)) throw error;
          // Il documento storico è richiesto dal testo corrente: rinvia senza
          // rispondere con contesto incompleto né consumare il nuovo messaggio.
          threadLogger.warn(`Lettura allegato storico fallita: ${error && error.message ? error.message : String(error)}`);
          result.status = 'dilata';
          result.reason = 'historical_attachment_read_failed';
          result.retryDelayMs = 60000;
          return { terminal: true };
        }
        ({ hasAttachments } = lookBackData);
        usedLookbackAttachments = Boolean(lookBackData.usedLookbackAttachments);
        physicalAttachmentsDetected = Boolean(hasAttachments);

        if (!hasAttachments && !attachmentPreCheckFailed) {
          if (!attachmentSkipped.some(s => s.reason === 'message_too_large_for_attachment_download')) {
            attachmentSkipped.push({ reason: 'no_attachments' });
            console.log('   📎 Elaborazione allegati saltata: nessun allegato nel messaggio candidato');
          }
        } else {
          // Un documento può contenere l'intera richiesta: le parole nel corpo
          // non ne decidono la leggibilità. Restano i filtri decorativi e i budget.
            console.log('   📎 Elaborazione allegati multimodale (Vision)...');
            const collectData = ThreadAttachments.collect(deps, {
              attachmentSettings, attachmentSourceMessages, threadLogger, maxAttachmentMessageBytes
            });
            let { attachmentData, countProcessedAttachments } = collectData;
            // Gli errori restituiti come dati non devono diventare documenti assenti.
            for (const skipped of attachmentData.skipped || []) {
              if (skipped.error) ThreadAttachments.propagateServiceFailure(deps, new Error(skipped.error));
            }
            if ((attachmentData.skipped || []).some(item => ['read_error', 'extraction_crash'].includes(item.reason))) {
              result.status = 'dilata';
              result.reason = 'attachment_read_failed';
              result.retryDelayMs = 60000;
              return { terminal: true };
            }
            attachmentBlobs = attachmentData.blobs || [];
            textFromAttachments = attachmentData.textContext || '';
            attachmentSkipped = attachmentSkipped.concat(attachmentData.skipped || []);
            attachmentItems = attachmentData.items || [];
            physicalAttachmentsDetected = Boolean(
              physicalAttachmentsDetected ||
              countProcessedAttachments() > 0 ||
              attachmentBlobs.length > 0 ||
              attachmentItems.length > 0
            );
            // Una sola lettura semantica prima del routing: include richiesta e coerenza.
            // Errori, limiti e file non letti non autorizzano una ricevuta automatica.
            attachmentAnalysis = { status: 'unknown', consistent: null };
            if (!deps._isNearDeadline(deps.config.maxExecutionTimeMs) &&
                typeof deps._analyzeAttachmentRequest_ === 'function') {
              attachmentAnalysis = deps._analyzeAttachmentRequest_({
                subject: messageDetails.subject, body: messageDetails.body,
                attachmentItems, ocrText: textFromAttachments, attachmentBlobs,
                documentCount: countProcessedAttachments(), historicalReference: usedLookbackAttachments,
                expectedAttachmentDescription: (quickDocumentDelivery && quickDocumentDelivery.expected_document_description) || ''
              });
            }
            attachmentAnalysis = Object.assign({ status: 'unknown', consistent: null }, attachmentAnalysis, {
              partial: textFromAttachments.length > 9000 || attachmentSkipped.some(item => !['micro_image_ignored', 'no_attachments'].includes(item.reason))
            });
            const interpretOcrData = ThreadAttachments.interpretOcr(deps, {
              messageDetails, attachmentItems, textFromAttachments, attachmentIntentContext,
              preQuickAttachmentIntentContext, categoryHintSource, quickCheck, detectedLanguage,
              forceReceiptOnlyForSubmission, buildRuleContext, result, attachmentAnalysis, usedLookbackAttachments
            });
            ({ attachmentIntentContext, categoryHintSource, forceReceiptOnlyForSubmission } = interpretOcrData);
            if (attachmentBlobs.length > 0) {
              const blobNames = attachmentBlobs.map((b) => b.getName()).join(', ');
              console.log(`   📎 Pronti ${attachmentBlobs.length} allegati visivi per Gemini (${blobNames})`);
            }

            if (attachmentSkipped.length > 0) {
              const skippedNames = attachmentSkipped.map((s) => s.name || s.reason).join(', ');
              console.log(`   📎 Allegati ignorati/non supportati: ${attachmentSkipped.length} (${skippedNames})`);
            }
        }

      }
    }

    if (receivedAttachments.length || attachmentSkipped.some(item => item.reason !== 'no_attachments')) {
      const remainingAttachments = receivedAttachments.map(file => file.name);
      for (const item of attachmentItems) {
        const index = remainingAttachments.indexOf(item.name);
        if (index >= 0) remainingAttachments.splice(index, 1);
      }
      attachmentIntentContext = Object.assign({}, attachmentIntentContext, {
        acquisition: {
          received: receivedAttachments,
          processed: attachmentItems.map(item => item.name),
          notProcessed: remainingAttachments,
          inventoryComplete,
          historicalContent: usedLookbackAttachments,
          limits: attachmentSkipped.filter(item => !['micro_image_ignored', 'no_attachments'].includes(item.reason))
            .map(item => ({ name: item.name || '', reason: item.reason }))
        }
      });
    }
    return {
      attachmentBlobs, textFromAttachments, attachmentItems, physicalAttachmentsDetected,
      attachmentPreCheckFailed, attachmentIntentContext, categoryHintSource, forceReceiptOnlyForSubmission,
      attachmentSkipped, usedLookbackAttachments, attachmentAnalysis
    };
  },
  /** collect: restituisce attachmentData, countProcessedAttachments; conserva l’ordine delle operazioni sui servizi. */
  collect(deps, { attachmentSettings, attachmentSourceMessages, threadLogger, maxAttachmentMessageBytes }) {
    const maxAttachmentFiles = Math.max(1, parseInt(attachmentSettings.maxFiles, 10) || 3);
    const parsedMaxTotalChars = parseInt(attachmentSettings.maxTotalChars, 10);
    const maxTextChars = Number.isFinite(parsedMaxTotalChars) && parsedMaxTotalChars >= 0
      ? parsedMaxTotalChars
      : 9000;
    let attachmentData = { blobs: [], textContext: '', skipped: [], items: [], processedCount: 0 };
    const getReportedProcessedCount = (data) => {
      const reported = Number(data && data.processedCount);
      return Number.isFinite(reported) && reported >= 0 ? reported : null;
    };
    const inferProcessedAttachmentCount = (data) => Math.max(
      Array.isArray(data && data.items) ? data.items.length : 0,
      Array.isArray(data && data.blobs) ? data.blobs.length : 0
    );
    const countProcessedAttachments = () => attachmentData.processedCount || 0;
    // Aggrega allegati dai messaggi esterni inclusi nel contesto corrente, non solo dal candidato.
    // Evita perdita di contesto quando l'utente invia allegati in messaggi precedenti.
    for (let i = attachmentSourceMessages.length - 1; i >= 0; i--) {
      try {
        const remainingFiles = maxAttachmentFiles - countProcessedAttachments();
        if (remainingFiles <= 0) {
          attachmentData.skipped.push({ reason: 'max_files' });
          break;
        }

        const sizeEstimate = deps._getMessageSizeEstimateForAttachmentDownload_(attachmentSourceMessages[i], threadLogger);
        if (Number.isFinite(sizeEstimate) && sizeEstimate > maxAttachmentMessageBytes) {
          let messageId = 'unknown';
          try {
            messageId = attachmentSourceMessages[i] && attachmentSourceMessages[i].getId ? attachmentSourceMessages[i].getId() : 'unknown';
          } catch (_) { }
          attachmentData.skipped.push({
            messageId: messageId,
            reason: 'message_too_large_for_attachment_download',
            sizeEstimate: sizeEstimate,
            maxBytes: maxAttachmentMessageBytes
          });
          console.warn(`   📎 Elaborazione allegati saltata per ${messageId}: messaggio troppo grande (${sizeEstimate}/${maxAttachmentMessageBytes} byte)`);
          continue;
        }

        const usedChars = (attachmentData.textContext || '').length;
        const safeMaxChars = maxTextChars > 0
          ? Math.max(0, maxTextChars - usedChars)
          : 0;
        const msgData = deps.gmailService.getProcessableAttachments(attachmentSourceMessages[i], {
          maxFiles: remainingFiles,
          maxTotalChars: safeMaxChars,
          ...(maxTextChars > 0 && safeMaxChars === 0 ? { textBudgetExhausted: true } : {}),
          shouldContinue: () => !deps._isNearDeadline(deps.config.maxExecutionTimeMs)
        });
        if (Array.isArray(msgData.blobs)) attachmentData.blobs.push(...msgData.blobs);
        if (msgData.textContext) {
          if (maxTextChars > 0) {
            const remainingChars = Math.max(0, maxTextChars - (attachmentData.textContext || '').length);
            if (remainingChars <= 0) {
              attachmentData.skipped.push({ reason: 'max_total_chars' });
            } else {
              const boundedText = msgData.textContext.length > remainingChars
                ? msgData.textContext.substring(0, remainingChars)
                : msgData.textContext;
              attachmentData.textContext += boundedText;
              if (boundedText.length < msgData.textContext.length) {
                attachmentData.skipped.push({ reason: 'max_total_chars', kept: boundedText.length });
              }
            }
          } else {
            attachmentData.textContext += msgData.textContext;
          }
        }
        if (Array.isArray(msgData.skipped)) attachmentData.skipped.push(...msgData.skipped);
        if (Array.isArray(msgData.items)) attachmentData.items.push(...msgData.items);
        const reportedCount = getReportedProcessedCount(msgData);
        attachmentData.processedCount += reportedCount !== null
          ? reportedCount
          : inferProcessedAttachmentCount(msgData);
        if (countProcessedAttachments() >= maxAttachmentFiles && i > 0) {
          attachmentData.skipped.push({ reason: 'max_files' });
          break;
        }
      } catch (attError) {
        ThreadAttachments.propagateServiceFailure(deps, attError);
        let messageId = 'unknown';
        try {
          messageId = attachmentSourceMessages[i] && attachmentSourceMessages[i].getId ? attachmentSourceMessages[i].getId() : 'unknown';
        } catch (idError) {
          threadLogger.debug(`Impossibile recuperare ID messaggio durante errore allegati: ${idError.message}`);
        }
        console.warn(`   ⚠️ Errore critico estrazione allegati nel messaggio ${messageId}: ${attError.message}`);
        attachmentData.skipped.push({ reason: 'extraction_crash', error: attError.message });
      }
    }
    return { attachmentData, countProcessedAttachments };
  },
  /** Conserva gli errori di servizio per la gestione centralizzata del batch. */
  propagateServiceFailure(deps, error) {
    const classification = deps._classifyError(error);
    if (classification.retryable ||
        ['SYSTEM_ERROR', 'CONFIG_ERROR', 'INVALID_API_KEY'].includes(classification.type) ||
        /\b(401|403|404)\b/.test(String(error && error.message || error))) throw error;
  },
  /** interpretOcr: restituisce attachmentIntentContext, categoryHintSource, forceReceiptOnlyForSubmission; conserva l’ordine delle operazioni sui servizi. */
  interpretOcr(deps, {
    messageDetails, attachmentItems, textFromAttachments, attachmentIntentContext,
    preQuickAttachmentIntentContext, categoryHintSource, quickCheck, detectedLanguage,
    forceReceiptOnlyForSubmission, buildRuleContext, result, attachmentAnalysis, usedLookbackAttachments
  }) {
    const postOcrAttachmentIntentContext = deps._deriveAttachmentIntentContext_(
      messageDetails.body,
      messageDetails.subject,
      attachmentItems,
      textFromAttachments,
      'post_ocr'
    );
    attachmentIntentContext = postOcrAttachmentIntentContext || preQuickAttachmentIntentContext;

    const reliable = attachmentAnalysis?.status === 'analyzed' && attachmentAnalysis.confidence >= 0.75;
    const hasBodyQuestions = Boolean(attachmentIntentContext?.hasQuestions) ||
      (typeof deps._hasCurrentOperationalRequest_ === 'function' &&
        deps._hasCurrentOperationalRequest_(messageDetails.body, messageDetails.subject));
    if (reliable) {
      const docs = attachmentAnalysis.documents || [];
      const readableAttachmentText = typeof deps._documentEvidenceText_ === 'function'
        ? deps._documentEvidenceText_(textFromAttachments)
        : String(textFromAttachments || '')
          .replace(/^\s*--- (?:File visivo inviato|Contenuto file):[^\n]*$/gim, '')
          .replace(/^\s*Ruolo allegato:[^\n]*$/gim, '')
          .replace(/^\s*\[Avviso di sistema[^\n]*$/gim, '').trim();
      const normalizedAttachmentText = readableAttachmentText.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
      const attachmentCoverage = typeof normalizeRequestCoverage_ === 'function'
        ? normalizeRequestCoverage_(attachmentAnalysis.requestCoverage) : attachmentAnalysis.requestCoverage;
      const attachmentOpenRequests = attachmentCoverage && Array.isArray(attachmentCoverage.openRequests)
        ? attachmentCoverage.openRequests : [];
      const groundedAttachmentRequests = attachmentOpenRequests.length
        ? attachmentOpenRequests.filter(request => {
          const evidence = String(request.evidence || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
          return evidence && normalizedAttachmentText.includes(evidence);
        })
        : [];
      const hasGroundedAttachmentRequest = groundedAttachmentRequests.length > 0;
      if (attachmentOpenRequests.length && !hasGroundedAttachmentRequest) {
        console.log('   📎 Richieste degli allegati ignorate: nessuna evidenza testuale leggibile da riscontrare.');
      }
      // I file storici sono contesto, non nuove istanze da riaprire.
      const requests = usedLookbackAttachments ? [] : docs.filter(doc => doc.role === 'request');
      const hasDocumentRequest = requests.length > 0;
      const hasActionPurpose = !usedLookbackAttachments && (hasDocumentRequest || hasBodyQuestions) &&
        ['information_request', 'operational_request', 'mixed'].includes(attachmentAnalysis.requestPurpose);
      const pureDelivery = attachmentAnalysis.consistent === true && !attachmentAnalysis.partial && !usedLookbackAttachments &&
        docs.length > 0 && docs.every(doc => ['delivery', 'supporting'].includes(doc.role)) &&
        ['status_update', 'acknowledgment'].includes(attachmentAnalysis.requestPurpose);
      attachmentIntentContext = {
        intent: hasDocumentRequest ? 'attachment_request' : pureDelivery ? 'document_submission' : 'attachment_context',
        phase: 'document_analysis', confidence: attachmentAnalysis.confidence,
        hasQuestions: hasBodyQuestions || hasDocumentRequest || hasActionPurpose,
        requestPurpose: hasActionPurpose ? attachmentAnalysis.requestPurpose : null,
        requestSummary: requests.map(doc => doc.request).join(' ').slice(0, 400),
        requestCoverage: !usedLookbackAttachments && hasDocumentRequest
          ? Object.assign({}, attachmentCoverage, { openRequests: groundedAttachmentRequests }) : null,
        responseDirective: '',
        categoryHintSource: (hasDocumentRequest || hasActionPurpose) && attachmentAnalysis.category !== 'unknown'
          ? attachmentAnalysis.category : null,
        detectedDocTypes: postOcrAttachmentIntentContext?.detectedDocTypes,
        analysisStatus: 'analyzed', pureDelivery
      };
      forceReceiptOnlyForSubmission = pureDelivery && !hasBodyQuestions;
      // Nomi dei file e metadati non determinano più il routing post-lettura.
      if (!hasDocumentRequest && /submission/i.test(String(categoryHintSource || ''))) {
        categoryHintSource = pureDelivery ? 'document_submission' : (quickCheck.classification?.category || 'information');
      }
    }

    // Se post-OCR cambia la categoria (es. rilevato modulo sbattezzo), aggiorniamo il routing
    if (attachmentAnalysis && !reliable) {
      attachmentIntentContext = Object.assign({}, attachmentIntentContext, {
        hasQuestions: Boolean(hasBodyQuestions), analysisStatus: 'unknown', pureDelivery: false
      });
      forceReceiptOnlyForSubmission = false;
    }
    if (attachmentIntentContext && attachmentIntentContext.categoryHintSource) {
      console.log(`   📎 Routing categoria aggiornato post-OCR: ${attachmentIntentContext.categoryHintSource}`);
      categoryHintSource = attachmentIntentContext.categoryHintSource;
    }

    if (attachmentIntentContext && /submission/i.test(String(attachmentIntentContext.intent || ''))) {
      const hasSubmissionQuestions = Boolean(attachmentIntentContext.hasQuestions);
      const sponsorSubmission = Boolean(
        (attachmentIntentContext.detectedDocTypes && attachmentIntentContext.detectedDocTypes.sponsor) ||
        /sponsor|padrin|madrin|idoneit/i.test(String(attachmentIntentContext.intent || '')) ||
        /sponsor|padrin|madrin|idoneit/i.test(`${messageDetails.subject || ''} ${messageDetails.body || ''}`)
      );
      const canonicalSubmissionText = [
        messageDetails.subject || '',
        messageDetails.body || '',
        Array.isArray(attachmentItems) ? attachmentItems.map((i) => (i && i.name) ? i.name : '').join(' ') : '',
        textFromAttachments || ''
      ].join(' ');
      const hasSacramentalTopic =
        /battesim|cresim|confermazion|confirmation|comunion|matrimon|sacrament/i.test(canonicalSubmissionText);
      const hasCanonicalActionRequest =
        /\b(?:permesso|autorizzazion\w*|nulla\s*osta|consenso|assenso|delega|firmare|firma|timbrare|timbro|restituir\w*|rinviare|approv\w*|permission|permit|authori[sz]ation|consent|sign|stamp|return|approve|approval)\b/i.test(canonicalSubmissionText);
      const isComplexCanonicalSubmission = Boolean(
        /sbattezz|apostasi|nullit/i.test(canonicalSubmissionText) ||
        (hasSacramentalTopic && hasCanonicalActionRequest)
      );
      let shouldProvideEligibilityGuidance = false;
      if (sponsorSubmission) {
        shouldProvideEligibilityGuidance = deps._shouldProvideEligibilityGuidance_(
          messageDetails.subject,
          messageDetails.body,
          attachmentIntentContext,
          quickCheck.needs_sponsor_guidance,
          detectedLanguage
        );
      }
      const submissionPolicyState = {
        forceReceiptOnlyForSubmission: forceReceiptOnlyForSubmission
      };
      const submissionPolicyContext = buildRuleContext({
        phase: 'post_ocr_policy',
        state: submissionPolicyState,
        isDocumentSubmission: true,
        hasSubmissionQuestions: hasSubmissionQuestions,
        isSponsorSubmission: sponsorSubmission,
        isComplexCanonicalSubmission: isComplexCanonicalSubmission,
        shouldProvideEligibilityGuidance: shouldProvideEligibilityGuidance
      });
      const submissionPolicyDecision = deps._evaluatePreAiRules_(submissionPolicyContext);
      deps._applyPreAiRuleDecision_(submissionPolicyDecision, submissionPolicyContext, result);
      forceReceiptOnlyForSubmission = submissionPolicyState.forceReceiptOnlyForSubmission;
    }
    return { attachmentIntentContext, categoryHintSource, forceReceiptOnlyForSubmission };
  },
  /** lookBack: restituisce hasAttachments; conserva l’ordine delle operazioni sui servizi. */
  lookBack(deps, {
    messageDetails, hasAttachments, attachmentPreCheckFailed, messages, candidate, ownAddresses,
    attachmentSourceMessages, attachmentSkipped = [], maxAttachmentMessageBytes, threadLogger
  }) {
    const explicitPastReference = deps._hasPastAttachmentReference_(messageDetails.body);
    let usedLookbackAttachments = false;

    if (!hasAttachments && !attachmentPreCheckFailed && messages.length > 1 && explicitPastReference) {
      const candidateIndex = messages.findIndex((m) => m.getId() === candidate.getId());

      // Finestra mobile invece di candidateIndex-1 fisso: nel flusso reale il bot
      // risponde quasi sempre al primo invio, quindi il messaggio immediatamente
      // precedente è spesso la NOSTRA risposta. Risaliamo saltando i nostri messaggi
      // fino al primo messaggio esterno, con un tetto di 3 passi per restare "stretto"
      // e non degenerare in una scansione dell'intero thread.
      let foundValidPastMsg = null;
      for (let j = candidateIndex - 1; j >= Math.max(0, candidateIndex - 3); j--) {
        const pastMsgCandidate = messages[j];
        const pastSenderRawCandidate = (pastMsgCandidate && typeof pastMsgCandidate.getFrom === 'function') ? (pastMsgCandidate.getFrom() || '') : '';
        const pastSenderEmailCandidate = (deps.gmailService && typeof deps.gmailService._extractEmailAddress === 'function')
          ? deps._normalizeEmailAddress_(deps.gmailService._extractEmailAddress(pastSenderRawCandidate) || '')
          : '';
        const pastIsUsCandidate = Boolean(pastSenderEmailCandidate) && ownAddresses.has(pastSenderEmailCandidate);
        if (!pastIsUsCandidate) {
          foundValidPastMsg = pastMsgCandidate;
          break;
        }
      }

      if (foundValidPastMsg) {
        const sizeEstimate = deps._getMessageSizeEstimateForAttachmentDownload_(foundValidPastMsg, threadLogger);
        if (Number.isFinite(sizeEstimate) && sizeEstimate > maxAttachmentMessageBytes) {
          attachmentSkipped.push({ messageId: foundValidPastMsg.getId(),
            reason: 'message_too_large_for_attachment_download', sizeEstimate, maxBytes: maxAttachmentMessageBytes });
          return { hasAttachments, usedLookbackAttachments };
        }
        const pastAttachments = (typeof filterDocumentAttachments_ === 'function' ? filterDocumentAttachments_ : value => value)(foundValidPastMsg.getAttachments({ includeInlineImages: true, includeAttachments: true }) || []);
        if (pastAttachments.length > 0) {
          console.log(`   📎 Look-back stretto: recuperato allegato dal messaggio precedente (${foundValidPastMsg.getId()}) referenziato esplicitamente nel testo.`);
          attachmentSourceMessages.push(foundValidPastMsg);
          hasAttachments = true;
          usedLookbackAttachments = true;
        }
      } else {
        console.log('   📎 Look-back stretto: nessun messaggio esterno trovato nel raggio di ricerca (3 passi).');
      }
    }
    return { hasAttachments, usedLookbackAttachments };
  },
};
