# TabDeclutter — Audit completo, piano di risanamento e decisioni aperte

- **Data audit:** 2026-12-28
- **Commit analizzato:** `c625f5d` (confrontato con `cdf7a31` — milestone finale `M7.6` del piano originale [PLAN.md](../PLAN.md))
- **Scopo del file:** raccogliere in un unico posto tutti i problemi trovati nell'app, chiarire cosa è utile e cosa invece crea confusione/bug, definire un piano concreto per far funzionare TabDeclutter **davvero**, e tenere pronte le decisioni da prendere prima di mettere mano al codice.

---

## Indice

1. [Sintesi esecutiva e diagnosi storica](#1-sintesi-esecutiva-e-diagnosi-storica)
2. [Inventario completo dei bug](#2-inventario-completo-dei-bug)
   - [2.1 Bug critici (perdita dati / azioni distruttive / tradimento fiducia)](#21-bug-critici-perdita-dati--azioni-distruttive--tradimento-fiducia)
   - [2.2 Bug alti — Core, URL, Scoring, Protezione duplicati, Riconciliazione e Archivio](#22-bug-alti--core-url-scoring-protezione-duplicati-riconciliazione-e-archivio)
   - [2.3 Bug alti — Organize, Clustering locale, AI on-device e YouTube](#23-bug-alti--organize-clustering-locale-ai-on-device-e-youtube)
   - [2.4 Bug medi/alti — UI, Stato, Reattività, Accessibilità, Tastiera e Layout](#24-bug-medialti--ui-stato-reattività-accessibilità-tastiera-e-layout)
3. [Analisi della dispersione, conflitti UX e triage delle funzionalità](#3-analisi-della-dispersione-conflitti-ux-e-triage-delle-funzionalità)
   - [3.1 Inventario quantitativo delle superfici](#31-inventario-quantitativo-delle-superfici)
   - [3.2 Modelli mentali in conflitto e bug di coerenza](#32-modelli-mentali-in-conflitto-e-bug-di-coerenza)
   - [3.3 Promesse sulla privacy vs comportamento reale](#33-promesse-sulla-privacy-vs-comportamento-reale)
   - [3.4 Triage brutale: cosa tenere, cosa semplificare, cosa tagliare](#34-triage-brutale-cosa-tenere-cosa-semplificare-cosa-tagliare)
4. [Piano di intervento in 4 fasi per farla funzionare davvero](#4-piano-di-intervento-in-4-fasi-per-farla-funzionare-davvero)
5. [Decisioni aperte — Questionario da compilare](#5-decisioni-aperte--questionario-da-compilare)

---

## 1. Sintesi esecutiva e diagnosi storica

**Risposta breve:** sì, oggi l'app è **troppo dispersiva ed è piena di bug reali e gravi**, soprattutto nei flussi quotidiani (riavvio browser, chiusura duplicati, gestione finestre, YouTube, AI locale e interfaccia del pannello).

### Come si è arrivati qui

Fino al commit `cdf7a31` (**M7.6**), TabDeclutter seguiva rigorosamente la specifica originale in [PLAN.md](../PLAN.md): **73 file / 15.969 righe** in `src/`, tre responsabilità nette (*Riordina*, *Organizza in gruppi nativi*, *Protezione duplicati* + *Archivio*) e tre principi vincolanti:
1. **«Suggerisci, non agire»** (`PLAN.md` §3.1 — unica eccezione: chiusura duplicati se esplicitamente attivata).
2. **«Zero richieste di rete»** (`PLAN.md` §3.4).
3. **«Poche cose fatte bene, niente feature fuori scope»** (`PLAN.md` §0.4, §2.2).

Nei **34 commit successivi** (`cdf7a31..c625f5d`, 102 file modificati, **+19.585 righe aggiunte / -3.326 rimosse**), la codebase di `src/` è esplosa a **81 file / 23.132 righe (+45%)**, portando:
- **308 chiavi i18n** (~55 KB per lingua), **48 manopole/impostazioni**, **43 controlli** tra Impostazioni e Duplicati, **6 sistemi di Annulla separati** in un pannello largo ~360 px;
- budget gzip del background alzato più volte (`18 KB → 25 KB → 30 KB` in [tools/size.mjs](../tools/size.mjs)) per farci stare clustering automatico e AI in background;
- introduzione di un **Autopilot** che chiude schede/finestre e fonde/divide finestre da solo;
- convivenza forzata di **due architetture opposte** in *Organizza* (finestre senza gruppi colorati *vs* gruppi colorati nativi);
- oltre **2.800 righe** di orchestrazione per Gemini Nano (warmup fino a 10 min, keepalive VRAM da 4 GB, micro-prompt incrementali, euristiche tarate su titoli di una specifica sessione personale come *"Lorenzo Vargas"*, *"Lectio Magistralis"*, *"Breviario"*);
- oltre **1.500 righe** di scraping HTML/protobuf diretto su `www.youtube.com` (durate video + chiusura video con Mi piace).

### Il paradosso dei test verdi (perché 1.634 test passano ma l'app si rompe nell'uso vero)

Al momento dell'audit `pnpm typecheck`, `pnpm lint` e `pnpm test` (**58 file, 1.634 test, coverage 99,33%**) risultano tutti verdi. È un **falso positivo di qualità** dovuto a quattro buchi nella rete di sicurezza:

1. **Coverage misurata solo su `src/core/`**: [vitest.config.ts](../vitest.config.ts#L18) imposta `include: ['src/core/**/*.ts']` (1.644 righe eseguibili). Tutto `src/platform/`, `src/entrypoints/background/` e `src/entrypoints/sidepanel/` (**~18.000 righe**) è escluso dalla soglia di copertura.
2. **Test E2E su una configurazione finta**: [tests/e2e/fixtures/extension.ts](../tests/e2e/fixtures/extension.ts#L98-L105) inietta in tutti i test Playwright:
   `{ autoDeclutter: false, autoOrganize: false, useTabGroups: true }` — **l'opposto esatto** di ciò che ottiene un utente reale dopo il primo avvio (`autoDeclutter: true, autoOrganize: true, useTabGroups: false`).
3. **Test di riavvio incompleto**: [tests/e2e/restart.spec.ts](../tests/e2e/restart.spec.ts) verifica solo che l'*Archivio* sopravviva al riavvio di Chrome, **non** verifica che l'età delle schede aperte (`local:activity`) sopravviva.
4. **Verifiche manuali disabilitate prima delle aggiunte**: in [docs/MANUAL-CHECKS.md](MANUAL-CHECKS.md) le verifiche a mano sono state fermate il `2026-11-09`, prima dei 34 commit che hanno stravolto il prodotto.

---

## 2. Inventario completo dei bug

Ogni bug riportato qui sotto è stato verificato direttamente nei sorgenti.

### 2.1 Bug critici (perdita dati / azioni distruttive / tradimento fiducia)

1. **Al riavvio del browser sparisce tutta la storia di inattività delle schede (`cleanup.ts` vs `tracker.ts`)**
   - **Dove:** [src/entrypoints/background/index.ts](../src/entrypoints/background/index.ts#L18-L20), [src/entrypoints/background/cleanup.ts](../src/entrypoints/background/cleanup.ts#L91-L95), [src/entrypoints/background/tracker.ts](../src/entrypoints/background/tracker.ts#L314-L327), [src/core/archive.ts](../src/core/archive.ts#L197-L207).
   - **Causa:** `registerCleanup()` chiama `trigger()` **a livello top-level** appena il Service Worker si carica (e poi di nuovo su `runtime.onStartup`), eseguendo `pruneActivity(openTabIds)` → `sweepActivity()`. Al riavvio di Chrome tutti i `tabId` cambiano: `sweepActivity` vede che nessun vecchio ID è più aperto e **sovrascrive `local:activity` con `{}`** prima o in gara con `reconcileActivity()` di `tracker.ts`.
   - **Effetto:** tutte le schede tornano "nuove" dopo un riavvio; inoltre, essendo `trigger()` top-level, il cleanup gira a ogni risveglio del Service Worker (~30 s) invece che ogni 6 ore.

2. **Onboarding "esca e scambio": attiva Autopilot e fonde le finestre di nascosto**
   - **Dove:** [src/entrypoints/sidepanel/views/OnboardingView.tsx](../src/entrypoints/sidepanel/views/OnboardingView.tsx#L25-L88), [src/entrypoints/sidepanel/state/onboarding.ts](../src/entrypoints/sidepanel/state/onboarding.ts#L57-L68), [src/entrypoints/sidepanel/settings-fields.ts](../src/entrypoints/sidepanel/settings-fields.ts#L57).
   - **Causa:** la schermata iniziale promette *"TabDeclutter ti suggerisce quali schede chiudere e ti aiuta a organizzare le altre"* e chiede solo la soglia giorni + *«Quando apri una scheda già aperta»* (con `'auto'` preselezionato). Ma `finishOnboarding()` scrive silenziosamente `autoDeclutter: guardMode === 'auto'` e `autoOrganize: guardMode === 'auto'`.
   - **Effetto:** premendo *Inizia* col default, dopo 1,2 secondi [autopilot.ts](../src/entrypoints/background/autopilot.ts#L305-L445) parte in background e **fonde tutte le finestre aperte in una sola** (`autoWindowMode: 'merge-windows'`) senza avviso, consenso né Undo.

3. **Chiusura delle "finestre dimenticate" ignora OGNI guardrail di sicurezza (incluse schede fissate, audio, protette, `localhost` e Incognito)**
   - **Dove:** [src/core/scoring.ts](../src/core/scoring.ts#L401-L416), [src/core/scoring.ts](../src/core/scoring.ts#L463-L469), [src/entrypoints/background/autopilot.ts](../src/entrypoints/background/autopilot.ts#L357-L370), [src/entrypoints/sidepanel/sections.ts](../src/entrypoints/sidepanel/sections.ts#L165-L172).
   - **Causa:** `scoreTabs` calcola `window.idleMs = Math.min(win.idleMs, fact.idleMs)` su tutte le schede e imposta `forgotten: window.idleMs > staleMs` senza verificare se la finestra contenga schede non chiudibili. `autopilot.ts` filtra solo `win.forgotten && win.windowId !== focusedId` (senza controllare `closeCount > 0` né `isSafeToAutoClose`) e chiama `closeWindow()`. Anche Declutter (`sections.ts`) controlla solo `closeCount > 0`, quindi 1 scheda vecchia + 10 schede fissate/protette offre «Chiudi finestra» e le chiude tutte.
   - **Effetto:** intere finestre con sole schede fissate, audio attivi, siti protetti, `file://`, `localhost` o **finestre incognito** vengono distrutte da Autopilot, arrivando persino a salvare gli URL incognito in `local:archive`.

4. **Autopilot chiude silenziosamente schede `review` (che Declutter e Badge non vogliono chiudere) e falsifica l'Archivio**
   - **Dove:** [src/entrypoints/background/autopilot.ts](../src/entrypoints/background/autopilot.ts#L706-L733) (`isSafeToAutoClose`), [src/entrypoints/background/autopilot.ts](../src/entrypoints/background/autopilot.ts#L389), [src/entrypoints/background/autopilot.ts](../src/entrypoints/background/autopilot.ts#L417), [src/core/archive.ts](../src/core/archive.ts#L50-L52).
   - **Causa:** `isSafeToAutoClose` blocca il bucket `review` (punteggio 40–69) solo se `scored.idleMs < staleMs` (riga 712) e alla riga 732 ritorna `scored.idleMs >= staleMs`. Così qualsiasi scheda normale molto letta (`inactivityPoints = 55 → review`) o raggruppata (`0.6x → review`) viene chiusa da Autopilot anche se Declutter e il Badge non la mettono in `close`. Inoltre Autopilot archivia tutto con `reason: 'manual'`, che `ArchiveView` etichetta come *«Chiusa da te»*.

5. **YouTube "Mi piace": doppio bug che può chiudere video non piaciuti o che stai guardando**
   - **Dove:** [src/core/youtube.ts](../src/core/youtube.ts#L108-L125) (`parseYouTubeLikeStatusHtml`), [src/entrypoints/sidepanel/state/youtube-liked.ts](../src/entrypoints/sidepanel/state/youtube-liked.ts#L71-L114) (`closeLikedYouTubeNow`).
   - **Causa A (Fail-open):** riga `121` scrive `if (decodedId !== null && decodedId !== expectedVideoId) continue;`. Se `decodeLikeEntityVideoId(key)` restituisce `null` (chiave assente o cambio formato protobuf YouTube), il controllo viene aggirato e il `"LIKE"` di un commento o di un video consigliato fa chiudere la scheda.
   - **Causa B (Snapshot stantio):** `closeLikedYouTubeNow` salva `candidates` *prima* della scansione (che dura 20–60+ s) e poi richiama `closeTabs` sullo stesso array vecchio. Se durante l'attesa sei passato su quella scheda, hai avviato l'audio, l'hai fissata o hai aperto un altro sito, viene chiusa comunque.

6. **Perdita silenziosa di schede nel clustering locale a 3 livelli (`mergeSubtopicClusters`)**
   - **Dove:** [src/core/cluster.ts](../src/core/cluster.ts#L1076-L1128).
   - **Causa:** se `C` (2 tab) confluisce in `B` (4 tab) e `B` confluisce in `A` (8 tab), il ciclo esegue prima `merged[B].push(...clusters[C]); merged[C] = []` e poi `merged[A].push(...clusters[B])` — spingendo in `A` il vecchio `clusters[B]` e svuotando `merged[B]`.
   - **Effetto:** tutte le schede di `C` spariscono sia da `groups` che da `ungrouped`.

7. **Comparatore non transitivo nei duplicati (`compareKeepPriority`)**
   - **Dove:** [src/core/duplicates.ts](../src/core/duplicates.ts#L175-L190).
   - **Causa:** riga `184` salta il confronto sull'età se *almeno una* scheda non ha `createdAt` (comune nei 1.000 ms di debounce del tracker o in `resolveAllDuplicates`). Con 3 schede `A (id:10, t:2000)`, `B (id:20, t:1000)`, `C (id:15, t:undefined)` si crea un ciclo `B < A < C < B`: `chooseTabToKeep` sceglie una scheda diversa a seconda dell'ordine dell'array.

8. **Disattivare i gruppi colorati distrugge tutti i gruppi manuali senza conferma né Annulla**
   - **Dove:** [src/entrypoints/sidepanel/views/SettingsView.tsx](../src/entrypoints/sidepanel/views/SettingsView.tsx#L231-L236), [src/entrypoints/sidepanel/views/OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L303-L313), [src/entrypoints/sidepanel/views/OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L451), [src/platform/windows.ts](../src/platform/windows.ts#L251-L258).
   - **Causa:** togliere la spunta a `useTabGroups` o cliccare *«Rimuovi tutti i gruppi colorati dalla barra»* chiama subito `ungroupAllOpenTabs()`, sciogliendo **tutti** i gruppi del browser (compresi quelli creati a mano dall'utente) senza chiedere conferma né salvare uno snapshot di Undo.

---

### 2.2 Bug alti — Core, URL, Scoring, Protezione duplicati, Riconciliazione e Archivio

9. **Gmail e tutte le SPA non-root chiuse come duplicati (`isSpaRoute`)**
   - [src/core/url.ts](../src/core/url.ts#L164): `const isSpaRoute = path === '/' && parsed.hash.startsWith('#/');`.
   - URL come `https://mail.google.com/mail/u/0/#inbox` e `#sent`, oppure `https://app.esempio.it/admin/#/users` e `/admin/#/billing`, hanno `path !== '/'`: vengono normalizzati allo stesso URL e il Duplicate Guard chiude la seconda scheda.

10. **Annulla / Riapri un duplicato viene richiuso subito dal Guard (`isExempt`)**
    - [src/core/duplicate-guard.ts](../src/core/duplicate-guard.ts#L102-L106) confronta `e.url === url` come stringa grezza (mentre in [src/platform/storage.ts](../src/platform/storage.ts#L883-L890) esiste una `isExempt` con `keepKey` mai usata!). Se la scheda ripristinata riceve un redirect (`http → https`, `www.`, slash finale o parametri), `e.url === url` fallisce e il Guard la richiude all'istante.

11. **`Duplicati (N)` in Declutter contraddice `Chiudi tutti (M)` e salta tutte le sicurezze**
    - [src/entrypoints/sidepanel/components/Section.tsx](../src/entrypoints/sidepanel/components/Section.tsx#L76-L80) e [Section.tsx](../src/entrypoints/sidepanel/components/Section.tsx#L188-L204): l'intestazione conta `scoreTabs` (ignora `guard.scope === 'window'`, ma protegge siti protetti, Mantieni, audio, grazia), mentre il pulsante `Chiudi tutti (M)` chiama `closeAllDuplicates()` ([src/entrypoints/sidepanel/state/guard.ts](../src/entrypoints/sidepanel/state/guard.ts#L86-L107)) che fa l'opposto: rispetta `scope: 'window'` ma **ignora** siti protetti, Mantieni, audio, grazia e **salta** la conferma >25 schede / scheda attiva. In più `Canc` sulla testata usa `requestClose()`, facendo una cosa diversa dal click sul bottone.

12. **Chiudere un duplicato in background ruba il focus e salta di finestra**
    - [src/entrypoints/sidepanel/state/commands.ts](../src/entrypoints/sidepanel/state/commands.ts#L137-L155) e [src/entrypoints/background/autopilot.ts](../src/entrypoints/background/autopilot.ts#L384-L393) chiamano `activateTab()` su una scheda duplicata sopravvissuta **sempre**, ignorando `guard.after === 'none'` e ignorando che la scheda chiusa non fosse attiva.

13. **`scoring.ts` non esclude `tab.incognito`**
    - [src/core/scoring.ts](../src/core/scoring.ts#L280-L365) e [src/platform/tabs.ts](../src/platform/tabs.ts#L90) non filtrano `tab.incognito`: su Chrome, schede incognito possono accoppiarsi come duplicati con schede normali, chiudere la scheda normale, attivare la finestra incognito o finire in `local:archive`.

14. **Step 1 (`graceMs` 2 h) blocca Step 2 (`duplicate` / `blank`)**
    - [src/core/scoring.ts](../src/core/scoring.ts#L358) e [scoring.ts](../src/core/scoring.ts#L529-L541): in modalità *Solo avvisi*, un duplicato appena aperto è nascosto da Declutter per 2 ore (24 ore se bootstrapped), e le schede vuote non vengono mai chiuse dopo 1 ora come promesso finché `graceMs` è ≥ 2 ore.

15. **`stale` scatta a ~27 minuti, rendendo «Da valutare» quasi irraggiungibile**
    - [src/core/scoring.ts](../src/core/scoring.ts#L547-L551) e [scoring.ts](../src/core/scoring.ts#L380-L387): `Math.round(55 * ln(1 + idleMs/DAY) / ln(1 + 7))` vale `1` già a 27 minuti (`9` min con `staleDays = 1`). Siccome `primaryReasonOf` preferisce `stale`/`stale-unread` a `review`, quasi nessuna scheda finisce mai in *«Da valutare»* e una pagina di errore dopo 2 ore viene descritta come *«Vecchia e mai riletta»*.

16. **Schede preesistenti (`bootstrapped`) falsamente penalizzate come «mai lette» (+15)**
    - [src/core/reconcile.ts](../src/core/reconcile.ts#L79-L91) inizializza `activations: 0, foregroundMs: 0`; dopo 24 h (`BOOTSTRAP_GRACE_MS`), [src/core/scoring.ts](../src/core/scoring.ts#L556-L566) aggiunge `+15 low-engagement` senza controllare `bootstrappedAt === undefined`.

17. **`near-duplicate` penalizza tutti i video YouTube e tutte le ricerche Google (+15)**
    - [src/core/scoring.ts](../src/core/scoring.ts#L286) e [scoring.ts](../src/core/scoring.ts#L568-L577): usa `ignoreAllParams: true`, facendo collidere `/watch?v=A` e `/watch?v=B`, `/search?q=A` e `/search?q=B`, `/item?id=1` e `/item?id=2`. Due ricerche Google raggiungono `70` (`close`) in ~11 ore.

18. **Bug di classificazione e regole (`classify.ts`, `rules.ts`, `scoring.config.ts`)**
    - `AUTH_PATH_TOKENS` ([rules.ts](../src/core/rules.ts#L73-L75), [classify.ts](../src/core/classify.ts#L110-L119)) genera falsi positivi su pagine normali come MDN `/Glossary/Callback_function`, GitHub `next-auth`/`oauth-apps`, Wikipedia `/wiki/OAuth`, Supabase `/docs/guides/auth` — disattivando Duplicate Guard e Organize su quei tab.
    - Nessuna regola per **pagine di pagamento** nonostante la promessa esplicita nel README.
    - `matchesHostPattern` ([classify.ts](../src/core/classify.ts#L91-L97)) con `google.*` + `allowPrivateDomains: true` classifica come `'search'` `maps.google.com/?q=roma`, `mail.google.com/search`, `google.github.io` e `amazon.netlify.app/s`.
    - `ERROR_TITLE_PATTERNS` ([rules.ts](../src/core/rules.ts#L90-L93)) matcha falsamente *"401(k) Contribution Limits"*, *"500 Days of Summer"*, *"404 Media"* e articoli tecnici con *"Not Found"* / *"Access Denied"*.
    - `errorPoints` ([scoring.config.ts](../src/core/scoring.config.ts#L26-L27)) è commentato *"Lower than the others"* ma vale `25` come `transientPoints`.
    - `TabInfo` ([types.ts](../src/core/types.ts#L23-L51)) non trasporta `status: 'loading'`, contraddicendo la protezione promessa per le schede in caricamento.
    - `normalizeProtectedSites` ([scoring.ts](../src/core/scoring.ts#L190-L194)) ignora silenziosamente `https://...`, `www....`, `.dominio.it` o porte, e permette a `settings` di proteggere `chrome://settings`.

19. **Bug di URL parsing e tab-suspender unwrapping (`url.ts`)**
    - `extractFromParamString` ([url.ts](../src/core/url.ts#L72-L83)) tronca URL reali contenenti `&title=`/`&pos=` e viceversa incolla parametri del suspender sconosciuti (`&ts=123`) sull'URL estratto creando 404; inoltre perde `#fragment` su suspender basati su query.
    - Il loop `depth < 2` ([url.ts](../src/core/url.ts#L88-L105)) non può mai iterare due volte perché `asWebUrl` accetta solo `http:`/`https:`.
    - `stripWww` ([url.ts](../src/core/url.ts#L38-L45)) trasforma `www.co.uk` in `co.uk` e `www.github.io` in `github.io` invece di consultare il PSL.
    - `normalizeUrl` ([url.ts](../src/core/url.ts#L139-L145)) elimina `username@` e con `ignorePath: true` fonde tutti i `file:///...` in un unico `'file:///'`.
    - `displayHost` ([url.ts](../src/core/url.ts#L193-L204)) mostra `'settings'` / `'extensions'` / `'newtab'` per gli URL `chrome://`.

20. **ReDoS e bug nella whitelist e menu contestuali (`patterns.ts`, `menus.ts`)**
    - [src/core/patterns.ts](../src/core/patterns.ts#L66-L99): nessun limite anti-backtracking sulle `/regex/` fino a 500 caratteri, e i wildcard con 5 `*` generano backtracking $O(n^5)$ (misurato: 649 ms a 120 caratteri, decine di secondi su URL lunghi), bloccando sia l'editor UI che il Service Worker.
    - Flag regex non inclusi in `[gimsuy]*` (es. `v`, `d`, o un typo `/foo/x`) fanno scadere la riga a wildcard silenzioso invece di segnalare errore; path con slash `/docs/api/` vengono scambiati per regex non ancorate.
    - [src/entrypoints/background/menus.ts](../src/entrypoints/background/menus.ts#L192-L231): `*://example.com/*` compila in `^.*://example\.com/.*\/?$` (matcha `https://evil.com/?next=https://example.com/`); inoltre cliccando destro su una scheda sospesa salva `*://<id-estensione-suspender>/*` invece del sito reale.

21. **Bug residui del Duplicate Guard (`duplicate-guard.ts`, `guard.ts`)**
    - Ignora completamente `tab.audible`: in modalità *Più recente* può chiudere una scheda che sta riproducendo audio/video.
    - `isGuardedUrl` controllato solo sul `trigger`, non sui candidati: con `ignorePath: true`, una pagina di login aperta prima viene chiusa quando apri un'altra pagina dello stesso sito.
    - Rilevamento *"Duplica scheda"* ([duplicate-guard.ts](../src/core/duplicate-guard.ts#L164-L174)) fallisce quando `trigger.url === ''` (solo `pendingUrl`) o duplicando una scheda fissata (non finisce a `index - 1`).
    - `reloadKeptWith` confronta `keep.url` (non unwrapped) con `triggerUrl` (unwrapped) e non ricarica se gli URL sono identici.
    - `preferActiveWindow` ([duplicates.ts](../src/core/duplicates.ts#L185)) è codice morto dietro `createdAt` al millisecondo.
    - `guard.ts` riga `568` attiva `kept` quando `closed.active` è vero anche se `resolution.after === 'none'`.

22. **Riconciliazione, Archivio, Azioni, Segnalibri e Container (`reconcile.ts`, `archive.ts`, `actions.ts`, `badge.ts`, `capabilities.ts`)**
    - [reconcile.ts](../src/core/reconcile.ts#L125) esegue `.shift()` su `byUrl` *prima* di controllare `fromSession`: su Firefox una scheda con `fromSession` brucia il record URL della scheda gemella senza sessione.
    - [reconcile.ts](../src/core/reconcile.ts#L152-L155) (`bootstrapActivity`) non verifica che l'URL corrisponda al vecchio `tabId`.
    - [actions.ts](../src/core/actions.ts#L50-L56): ID archivio `${ts}-${tabId}` collide nello stesso millisecondo (soprattutto su Firefox con `Date.now()` quantizzato); nessun limite di dimensione sulle favicon `data:` (rischio saturazione quota `10 MB` con 1.000 voci); possibili voci duplicate in archivio se `tabs.remove()` fallisce dopo la scrittura.
    - [archive.ts](../src/core/archive.ts#L80-L168): `weekStart` sbaglia di 1 h sui cambi dell'ora legale (DST); `exportArchive` non rimuove `\n` dal titolo e non gestisce `\` finale o URL `javascript:`; `retentionDays = NaN` svuota l'intero archivio.
    - [actions.ts](../src/core/actions.ts#L161-L177): `planRestores` usa `keepKey` (perdendo i `#hash` nel pairing delle sessioni) e ignora `session.window` al ripristino di una finestra.
    - [badge.ts](../src/entrypoints/background/badge.ts#L131-L138) e [autopilot.ts](../src/entrypoints/background/autopilot.ts#L349-L355) non passano `bookmarkedUrls` a `scoreTabs` (a differenza di `sidepanel/state/tabs.ts:137`), facendo discordare il numero sul badge, Declutter e Autopilot.
    - [capabilities.ts](../src/platform/capabilities.ts#L74): `caps.containers` controlla `browser.contextualIdentities`, permesso non dichiarato nel manifest Firefox (`build/manifest.ts:117`), quindi l'opzione container è sempre nascosta.

---

### 2.3 Bug alti — Organize, Clustering locale, AI on-device e YouTube

23. **I radio button delle finestre in Organize eseguono subito azioni distruttive (anche con Autopilot OFF) e perdono Undo**
    - [OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L313-L348) e [OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L506-L512): cambiare il radio *Unica finestra* / *Una finestra per argomento* lancia immediatamente `runWindowOrganizeNow()`, riorganizzando tutto anche se `autoOrganize` è spento; se `useTabGroups === true`, `<WindowOrganizedToast>` non è nemmeno renderizzato (zero Undo).

24. **Il pulsante «Raggruppa» in Declutter non fa nulla con le impostazioni di default**
    - [SelectionBar.tsx](../src/entrypoints/sidepanel/components/SelectionBar.tsx#L86-L93) + [organize-request.ts](../src/entrypoints/sidepanel/state/organize-request.ts#L89-L94) impostano `scope = 'selection'` e aprono *Organizza*, ma quando `useTabGroups === false` (default) [OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L352) e [OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L442) nascondono sia il selettore Scope che `GroupPreview`, ignorando la selezione.

25. **I run automatici dell'AI cancellano lo snooze di 5 minuti dell'Undo**
    - [src/entrypoints/sidepanel/state/organize.ts](../src/entrypoints/sidepanel/state/organize.ts#L803-L808): `organizeSnoozeUntilItem.setValue(0)` sta **fuori** dal blocco `if (request.automatic !== true)`.
    - **Effetto:** clicchi *Annulla* dopo aver organizzato le finestre (`snooze = +5 min`), il `useEffect` automatico di `AiPanel` parte, azzera lo snooze e riorganizza subito le finestre appena annullate.

26. **`autoOrganize && useTabGroups`: auto-applica mentre scrivi e crea un loop su Annulla**
    - [OrganizeView.tsx](../src/entrypoints/sidepanel/views/OrganizeView.tsx#L242-L264): un `setTimeout(600 ms)` applica la bozza a ogni cambio di `autoProposalKey`. Scrivere un nome di gruppo e fermarsi 600 ms applica il nome troncato; premere *Annulla* (`undoApply`) resetta `edited` e 600 ms dopo riapplica tutto.

27. **Race condition Sidepanel vs Autopilot & codice disallineato in `windows.ts`**
    - Cliccare controlli in `OrganizeView` chiama insieme `setSetting(...)` e `runWindowOrganizeNow(...)`: dopo 1,2 s scatta anche `autopilot.ts` in background senza alcun lock condiviso su `organizeWindows`.
    - `finish()` ([state/organize.ts](../src/entrypoints/sidepanel/state/organize.ts#L809-L841)) non controlla `windowWorking`, dimentica di passare `proposalSignature` a `organizeWindows`, e può bloccarsi su `resolveYouTubeDurations` senza `AbortSignal`.
    - `OrganizeWindowsOptions.useTabGroups` ([platform/windows.ts](../src/platform/windows.ts#L218)) è un parametro morto mai letto; `windowPlan` (`state/organize.ts:633-638`) include schede già raggruppate mentre `organizeWindows` (`platform/windows.ts:261,283`) le esclude; `OrganizeView.tsx:162` blocca tutta la vista se `!caps.tabGroups`.

28. **Bug nel clustering locale (`src/core/cluster.ts` — 1.393 righe)**
    - **Stemmer difettoso sull'inglese** ([cluster.ts](../src/core/cluster.ts#L224-L244)): rimuove `-s` e ritorna prima della regola italiana che taglia `-[aeio]` (`>= 6` car.). Risultato: `recipe`→`recip` vs `recipes`→`recipe`, `update`→`updat` vs `updates`→`update`, `database`→`databas` vs `databases`→`database`, `movie` vs `movies`→`movy` — i plurali inglesi non matchano più i singolari.
    - **Collisione `group.key` tra finestre** ([sidepanel/organize.ts](../src/entrypoints/sidepanel/organize.ts#L146-L234)): le chiavi (`'github.com'`, `'react'`) collidono tra finestre diverse in ambito *Tutte le finestre*, rompendo rinomina, sposta, unisci e chiavi Preact.
    - **`stripSiteSuffixWith`** ([cluster.ts](../src/core/cluster.ts#L357-L402)) ignora la tabella `SITE_NAMES` (non toglie `- Corriere della Sera`, `- TypeScript`, `- npm`, ecc.).
    - **`snapTypoStems`** ([cluster.ts](../src/core/cluster.ts#L705-L761)) fonde parole diverse (`project`/`protect`, `context`/`content`) e non aggiorna `surfacePairs` (lasciando titoli troncati come `"Databas"`).
    - **IDF appiattita** ([cluster.ts](../src/core/cluster.ts#L825)), slot `maxGroups` sprecati da cluster senza token di contenuto ([cluster.ts](../src/core/cluster.ts#L1265)), `siteBuckets` che non applica `maxGroups`, ed euristiche iper-tarate su casi d'uso personali (*"Lorenzuo Vargas"*, *"Lectio Magistralis"*, *"Breviario"*).

29. **Bug e sovra-ingegnerizzazione nell'AI on-device (Gemini Nano)**
    - `downloadModel()` ([state/ai.ts](../src/entrypoints/sidepanel/state/ai.ts#L91) + [platform/llm.ts](../src/platform/llm.ts#L765-L774)) inizializza il singleton con **20 s** di timeout, bloccando a 20 s anche le chiamate successive che richiedevano 90 s.
    - Il recupero su timeout in streaming di `#stream` ([llm.ts](../src/platform/llm.ts#L555-L564)) è **codice morto** perché `#within` rifiuta la Promise sull'abort prima che `#stream` possa restituire il testo parziale.
    - Il keepalive ogni 40 s ([llm.ts](../src/platform/llm.ts#L661-L679)) tiene impegnati **~4 GB di VRAM** anche dopo che l'utente disattiva l'AI o cambia vista (viene chiuso solo su `pagehide`).
    - Chiudere il pannello durante un run lascia `aiBusyUntilItem` bloccato fino a **19 minuti** ([state/organize.ts](../src/entrypoints/sidepanel/state/organize.ts#L871-L873)), impedendo al background di girare nonostante i Web Lock.
    - `BroadcastChannel` preemption ha una finestra di race ([autopilot.ts](../src/entrypoints/background/autopilot.ts#L241-L255)); `onWarm` ([state/organize.ts](../src/entrypoints/sidepanel/state/organize.ts#L1032-L1039)) può rieseguire una richiesta vecchia fino a 10 minuti dopo e sopravvive a `AiSession.close()`.
    - **Triplicazione orchestratori**: `autopilot.ts` re-implementa `llm.ts` dimenticando `colorFor` (tutti i gruppi diventano `'grey'`) e scartando i batch falliti; in `core/ai-grouping.ts` 6 batch lenti possono concatenare 9 minuti di timeout, e con 5/6 batch falliti mostra comunque il badge *«AI on-device»*; `fitsContext` non conta `SYSTEM_PROMPT`; `extractRegexGroups` e `extractCompleteGroupsJson` ([ai-prompt.ts](../src/core/ai-prompt.ts#L107-L151)) corrompono virgolette e bloccano l'early-stop; `sameTopicTitle` fonde `"AI Tools"` e `"Go Tools"`; `pruneEntityOutliers` e `isIncoherentMegaDump` ([ai-prompt.ts](../src/core/ai-prompt.ts#L201-L271)) rigettano proprio i raggruppamenti semantici; `aiQuestion` ([state/organize.ts](../src/entrypoints/sidepanel/state/organize.ts#L204)) non include le schede aperte (preview congelata); telemetria di debug inglese grezza mostrata all'utente (`warmup (LanguageModel.create, cold) · 47s / 600s`).

30. **Bug di rete e scraping YouTube (`core/youtube.ts`, `platform/youtube.ts`)**
    - I redirect 302 verso `accounts.google.com` (utente non loggato) o `consent.youtube.com` (GDPR UE) vengono scambiati per `BLOCKED` ([platform/youtube.ts](../src/platform/youtube.ts#L429,L452)), scatenando il blocco globale da 30 min e nascondendo lo stato `logged-out`.
    - `anonymousNeedsSession = true` resta bloccato in memoria per sempre; video privati/rimossi provocano una seconda richiesta autenticata.
    - `fetch(..., { credentials: 'include' })` usa l'account Google predefinito e ignora i container Firefox.
    - Overlap streaming di 64 caratteri insufficiente per `likeStatusEntity` (80–120+ caratteri); dirette con DVR scambiate per VOD finiti; playlist vuota o >3 MB gestite male; `ytLikedCheckedAtItem` scritto prima del lock.

---

### 2.4 Bug medi/alti — UI, Stato, Reattività, Accessibilità, Tastiera e Layout

31. **`GuardChip` rotto su pausa, ripresa e link all'Archivio**
    - [state/guard.ts](../src/entrypoints/sidepanel/state/guard.ts#L256-L267) e [GuardChip.tsx](../src/entrypoints/sidepanel/components/GuardChip.tsx#L44-L47): mettere in pausa dal pannello non crea l'alarm `guard-resume`, quindi a scadenza il chip resta bloccato su *«In pausa fino alle…»* finché non chiudi il pannello; cambiare modalità mentre sei in pausa non toglie la pausa, e cliccare *Riprendi* sovrascrive il cambio con il vecchio `resumeMode`; cliccare *«Vedi»* imposta l'origine ma non azzera ricerca e filtro data.

32. **Frammentazione dell'Undo**
    - **6 meccanismi diversi** (`lastClose`, `applied`, `windowOrganized`, `windowGroupSaved`, `youTubeSorted`, più *Riapri ultimo duplicato*).
    - `<Toast>` e `Ctrl+Z` esistono solo dentro `DeclutterView`: usare *«Chiudi tutti i duplicati»* dal `GuardChip` mentre sei in *Organizza*, *Archivio* o *Impostazioni* non mostra nessun toast e non offre `Ctrl+Z`.
    - [state/undo.ts](../src/entrypoints/sidepanel/state/undo.ts#L40-L75): un solo flag `held` per hover e focus fa scadere il toast mentre ha il focus se esci col mouse, o lo blocca aperto per sempre se cambi vista mentre ci sei sopra; `ClosedBatch.windows` non viene mostrato; una chiusura da 0 schede apre *"0 schede chiuse"*.
    - In `OrganizeView` possono impilarsi **3 toast persistenti** nel footer occupando ~180 px e nessun undo di Organize risponde a `Ctrl+Z`.

33. **Trappole nei permessi e nelle Impostazioni**
    - Revocare il permesso `youtube.com` dalle impostazioni di Chrome fa risultare le checkbox YouTube spente in [SettingsView.tsx](../src/entrypoints/sidepanel/views/SettingsView.tsx#L140,L157) (quindi cliccarle chiede di riattivarlo!), rendendo impossibile spegnerle mentre le card restano bloccate visibili in *Riordina* e *Organizza*.
    - `includeGroupedTabs` in *Impostazioni* ([SettingsView.tsx](../src/entrypoints/sidepanel/views/SettingsView.tsx#L241)) è nascosto quando `useTabGroups` è spento, anche se controlla quali schede protegge *Riordina/Autopilot* (default: le chiude!).
    - Spegnere l'AI in *Impostazioni* non ferma l'AI già in corso; `PatternListEditor` ([PatternListEditor.tsx](../src/entrypoints/sidepanel/components/PatternListEditor.tsx#L37-L85)) ha una race su blur `onChange={save}` che sovrascrive *«Ripristina predefiniti»*; quando *Riordina* è vuoto sparisce il toggle Autopilot.

34. **Reattività e memory leak**
    - [state/settings.ts](../src/entrypoints/sidepanel/state/settings.ts#L194-L199): `startLanguage()` si riesegue su **ogni** evento di qualsiasi scheda (perché `panelData` crea una nuova reference `Settings` a ogni refresh).
    - Listener `storage.onChanged` / `tabs.on*` / `.watch()` mai rimossi in `state/guard.ts:238-248`, `state/tabs.ts:207-247` e `state/organize.ts:154-169,555-566,604-617`; `withExtensionMoves` ha un TTL di 15 s (spostamenti lenti vengono marcati come trascinamenti manuali); `OrganizeSlot` in `App.tsx` resta pagina bianca permanente se `import()` fallisce.

35. **Tastiera, Accessibilità e Layout stretto (320–360 px)**
    - `Ctrl+K` viene intercettato come *Mantieni* ([DeclutterView.tsx](../src/entrypoints/sidepanel/views/DeclutterView.tsx#L302)); `Ctrl+Shift+Z` (Redo) attiva Undo; eliminare la riga col focus o chiudere `GuardChip` con `Esc` fa cadere il focus su `document.body`; manca `aria-selected` su `TabRow`; il menu `GuardChip` non supporta le frecce su/giù; `GroupPreview` abusa di `aria-current="true"` per multi-selezione; `.td-nav` scorre via invece di restare sticky; `.td-header` va su 3–4 righe mangiando ~110–130 px; `.td-section-head` schiaccia il titolo sezione a ~88 px; i 3 pulsanti sempre visibili su ogni riga allungano ogni riga a 3–4 righe; chiudere una sezione piegata fa lampeggiare le righe aperte per 200 ms.

---

## 3. Analisi della dispersione, conflitti UX e triage delle funzionalità

### 3.1 Inventario quantitativo delle superfici

| Metrica | Valore attuale | Note |
|---|---|---|
| **Dimensione `src/`** | **81 file · 23.132 righe** | +45% rispetto a `M7.6` (73 file · 15.969 righe) |
| **Viste e sotto-viste** | **7 schermate** | Onboarding, Riordina, Organizza (2 UI opposte), Archivio, Impostazioni, Duplicati, + menu `GuardChip` + 8 voci tasto destro + 2 shortcut |
| **Manopole / opzioni totali** | **48** | 23 in `Settings`, 12 in `GuardSettings`, 6 in `MatchOptions`, 2 liste testo, 4 opzioni non salvate in Organize, 1 scope |
| **Controlli in Impostazioni** | **43** | 22 in `SettingsView` + 21 in `DuplicateSettingsView` |
| **Controlli duplicati tra viste** | **9** | `autoDeclutter`, `autoOrganize`, `useTabGroups`, `useOnDeviceAi`, `aiRefreshEveryTab`, `youTubeDurationOrder`, `guard.mode`, `match.ignoreHash`, `includeGroupedTabs`/`options.includeGrouped` |
| **Chiavi traduzione (`_locales`)** | **308** | ~55 KB per lingua |
| **Sistemi di Undo** | **6 separati** | Con durata, scorciatoie e comportamento incongruenti + 4 azioni senza Undo |

### 3.2 Modelli mentali in conflitto e bug di coerenza

1. **Quattro modelli incompatibili dentro `OrganizeView`**:
   - Il testo introduttivo e le due schede radio promettono di organizzare **«senza riempire la barra di gruppi colorati»**.
   - Subito sotto c'è *«Finestre e argomenti»* con i bottoni **«Salva tutti come gruppi di schede»** / **«Salva gruppo»**, che **creano gruppi colorati**, facendo apparire in cima il pulsante **«Rimuovi tutti i gruppi colorati»**.
   - Se attivi *«Usa i gruppi colorati di Chrome»*, la scritta *"senza gruppi colorati"*, i due radio delle finestre e il bottone *"Organizza le finestre adesso"* restano visibili sopra l'anteprima con il bottone *"Applica"*: due bottoni principali che fanno cose diverse nella stessa schermata.
   - Se togli la spunta in `OrganizeView`, la checkbox sparisce (non puoi più riattivarla lì) e distrugge tutti i gruppi del browser.
2. **Impostazione fuori posto e suggerimento copiato sbagliato**: `useTabGroups` sta dentro *«Tempi della pulizia automatica»* con la descrizione di *Per sito / Per argomento* (`windowUseTabGroupsHint`), che lì non esiste.
3. **Impostazioni che si annullano o mentono**: `match.ignorePath` annulla `ignoreHash`, `ignoreTrackingParams` e `ignoreAllParams`, ma restano tutte cliccabili; `settings.useBookmarks` funziona solo nel pannello e non su Badge/Autopilot; attivare l'AI da Impostazioni quando il modello è da scaricare non offre nessun bottone di download.

### 3.3 Promesse sulla privacy vs comportamento reale

- [OnboardingView.tsx](../src/entrypoints/sidepanel/views/OnboardingView.tsx) dice senza eccezioni *"Tutto resta sul tuo dispositivo"*; [README.md](../README.md#L9) dice *"zero network requests"*; [docs/STORE_LISTING.md](STORE_LISTING.md) nella sezione Chrome dice *"The extension reads nothing from the pages themselves"* e nel sommario AMO *"nothing ever leaves your device"*.
- Nella realtà, [src/platform/youtube.ts](../src/platform/youtube.ts#L176-L688) (quando attivato) effettua richieste di rete dirette fino a **3 MB per scheda** leggendo l'HTML interno di `youtube.com/watch?v=` e `playlist?list=LL`, decodificando protobuf privati `likeStatusEntity` e inviando i cookie di sessione Google anche per **schede YouTube sospese/scartate che non toccavi da settimane**.

### 3.4 Triage brutale: cosa tenere, cosa semplificare, cosa tagliare

| Sottosistema / Funzionalità | Righe stimate | Verdetto | Motivazione |
|---|---:|---|---|
| **Riordina spiegato (`Declutter`) + Azioni + Salvaguardie + Archivio + Annulla + Badge + Siti protetti + Mantieni + Sospendi + Unwrap tab-suspender** | ~6.500 | **TENERE E RINFORZARE** | È il cuore sano e utile dell'app. Richiede fix mirati (coerenza regole, riavvio `tracker`, focus/a11y, Undo globale). |
| **Protezione duplicati live + `GuardChip` + Whitelist** | ~3.000 | **TENERE E SEMPLIFICARE** | Molto utile, ma va sfoltita da ~21 a ~6–7 opzioni reali eliminando trappole (`ignorePath`, `ignoreAllParams`, `ignoreCase`, `oldest-reloaded`) e fixando SPA/#hash, `isExempt`, transitività, ReDoS e pausa del chip. |
| **Organizza (`OrganizeView` + `windows.ts` + `groups.ts` + `cluster.ts`)** | ~5.000 | **UNIFICARE E POTARE (-60%)** | Va scelto **un solo modello chiaro** (gruppi nativi *oppure* organizzazione finestre esplicita su clic) e tagliato il 60% delle euristiche iper-tarate di `cluster.ts` (stemmer rotto, `snapTypoStems`, `mergeSubtopicClusters`). |
| **Autopilot background aggressivo (`autoOrganize`, chiusure silenziose finestre/review, protezioni `Ctrl+clic` e `manualMovedTabs`)** | ~1.500 | **RIDIMENSIONARE / TAGLIARE** | `skipBackgroundOpenedTabs` e `skipManuallyMovedTabs` esistono solo come cerotti contro l'auto-organize continuo. Se si organizza su clic dell'utente (e `autoDeclutter` è solo opt-in esplicito e rigoroso), sparisce un'intera classe di bug. |
| **AI on-device (Gemini Nano) in background, keepalive 4 GB VRAM, warmup 10 min, prompt incrementali** | ~2.800 | **TAGLIARE (o isolare a 1 bottone manuale)** | Chrome-only, inutilizzabile/lenta su moltissimi PC, causa metà dei bug e della complessità, tiene 4 GB di VRAM bloccati. Il clustering TF-IDF locale ben fatto gira in <20 ms su Chrome e Firefox. |
| **YouTube: durata video + chiusura video con Mi piace** | ~1.500 | **TAGLIARE** | Fuori scopo totale per un tab manager, fragile allo scraping/blocchi `/sorry/index`, pieno di bug di chiusura falsa/stantia e in conflitto con l'identità privacy "zero rete". Merita semmai un'estensione separata dedicata solo a YouTube. |

---

## 4. Piano di intervento in 4 fasi per farla funzionare davvero

### Fase 1 — Potatura e semplificazione architetturale
1. Applicare le scelte del [Questionario §5](#5-decisioni-aperte--questionario-da-compilare) (rimozione/isolamento YouTube, AI on-device, scelta del modello unico di *Organizza*, rimozione o isolamento di `autoOrganize`/`skipBackgroundOpenedTabs`/`skipManuallyMovedTabs`, riduzione opzioni `DuplicateSettingsView`).
2. Rendere l'onboarding onesto: nessuna impostazione automatica distruttiva attivata di nascosto al clic su *Inizia*.
3. Eliminare le impostazioni duplicate tra viste: configurazione in *Impostazioni*, azioni rapide in *Riordina* / *Organizza* / *GuardChip*.

### Fase 2 — Fix sistematico dei bug critici e alti
- **Background (`tracker`, `cleanup`, `autopilot`, `guard`, `badge`, `menus`)**:
  - Rimuovere `trigger()` top-level da `cleanup.ts` (gira solo su alarm ogni 6 h e dopo che `tracker.ts` ha finito la riconciliazione di `onStartup`), migliorando la riconciliazione URL con `keepKey`.
  - Proteggere `forgotten-window` (una finestra è dimenticata solo se **tutte** le sue schede sono effettivamente chiudibili), allineare `autopilot.ts` al solo bucket `close`, e dare un `ArchiveReason` corretto (`'autopilot'`) alle chiusure automatiche.
  - Escludere `tab.incognito` ovunque (`platform/tabs.ts` / `scoring.ts`), passare `bookmarkedUrls` a `badge.ts` e `autopilot.ts`, togliere l'`activateTab` involontario quando si chiude un duplicato in background.
  - Fissare `menus.ts` su URL sospesi (`unwrapSuspendedUrl`) e pattern wildcard sicuri (`*://host/*` senza `evil.com`).
- **Core (`url`, `scoring`, `classify`, `rules`, `duplicates`, `duplicate-guard`, `patterns`, `cluster`, `archive`, `actions`)**:
  - Fixare `isSpaRoute` (qualsiasi path con `#/` + gestione app hash come Gmail), `isExempt` (con `keepKey`), `compareKeepPriority` (totale e transitivo), `audible` e `isGuardedUrl` simmetrico in `duplicate-guard.ts`.
  - Fixare `scoring.ts`: niente `stale` a 27 min, niente `near-duplicate` sui siti query-routed, niente `low-engagement` sulle schede `bootstrapped`, allineare duplicati e grazia per la modalità *Solo avvisi*, stringere `AUTH_PATH_TOKENS` e `ERROR_TITLE_PATTERNS`, aggiungere regole pagamenti + `status: 'loading'`.
  - Fixare `unwrapSuspendedUrl` (no corruzione query/fragment), `stripWww` tramite PSL, matching lineare per i wildcard (zero ReDoS) e limite/timeout sicuro sulle regex.
  - Fixare `archive.ts` e `actions.ts`: ID univoci (con contatore), limite di taglia sulle favicon `data:`, DST corretto su `weekStart`, sanitizzazione Markdown in `exportArchive`, protezione `NaN`.
  - Riscrivere/semplificare `cluster.ts`: togliere il bug di perdita schede, sostituire lo stemmer difettoso, evitare collisioni multi-finestra su `group.key`.
- **Sidepanel & UI**:
  - Spostare `<Toast>` e `Ctrl+Z` (con supporto a tutti gli undo, `Ctrl+Shift+Z` ignorato, gestione separata hover/focus) nella shell `App.tsx`.
  - Unificare la logica tra testata `Duplicati (N)` e `Chiudi tutti (M)` passando da `safeguardsFor`.
  - Fixare `GuardChip` (alarm su pausa dal pannello + timer live, non sovrascrivere modalità al Resume, reset filtri Archivio su *«Vedi»*).
  - Fixare `startLanguage()` (effect solo su `settings.value.language`, non sull'oggetto intero), rimuovere `ungroupAllOpenTabs()` distruttivo dai toggle, rimuovere i leak di listener e i race su `PatternListEditor`, sistemare focus/ARIA (`aria-selected`, frecce menu, niente `Ctrl+K` rubato) e layout fluido a 320–360 px (`.td-nav` sticky, `.td-header` compatto, azioni riga meno invadenti).

### Fase 3 — Test aderenti alla realtà
1. Estendere la copertura Vitest anche a `src/entrypoints/background/` e `src/platform/` (oggi non misurati).
2. Modificare [tests/e2e/fixtures/extension.ts](../tests/e2e/fixtures/extension.ts) in modo da testare il vero flusso post-onboarding senza override finti.
3. Aggiungere test E2E di regressione per: sopravvivenza età schede dopo riavvio Chrome, Gmail/SPA `#hash` non chiuse come duplicati, Undo duplicato non richiuso, scadenza reale della pausa dal `GuardChip`, nessun furto di focus su chiusura in background.

### Fase 4 — Riallineamento documenti e verifica dei 12 gate
- Aggiornare [README.md](../README.md), [docs/PRIVACY.md](PRIVACY.md), [docs/PERMISSIONS.md](PERMISSIONS.md), [docs/STORE_LISTING.md](STORE_LISTING.md), [docs/AMO_REVIEW.md](AMO_REVIEW.md) e [docs/TEST-COVERAGE.md](TEST-COVERAGE.md).
- Eseguire e portare a verde tutti i gate (`pnpm gates`: `lint`, `typecheck`, `test`, `perf`, `build`, `build:firefox`, `lint:firefox`, `permissions docs`, `e2e`, `e2e:firefox`, `size`, `reproducible`).

---

## 5. Decisioni aperte — Questionario da compilare

Compila le caselle `[ ]` → `[x]` qui sotto (o rispondi citando i numeri 1–7) quando vuoi partire con i fix.

### 1. Funzioni YouTube (durata video + chiusura video con Mi piace)
- [ ] **Rimuovere del tutto** entrambe le funzioni YouTube (l'app torna al 100% locale, zero richieste di rete, zero permessi host, niente blocchi `/sorry/index`, codice più pulito di ~1.500 righe). *(Consigliato)*
- [ ] Tenere solo l'**ordinamento per durata** (fixando GDPR/errori e accettando che faccia richieste di rete verso `youtube.com`).
- [ ] Tenere entrambe le funzioni YouTube (fixando bug fail-open, race condition e aggiornando le informative privacy/store).

### 2. AI on-device (Gemini Nano)
- [ ] **Rimuovere del tutto** Gemini Nano e usare solo il clustering locale TF-IDF potenziato e fixato (~2.800 righe in meno, zero attese da minuti, zero 4 GB VRAM bloccati, identico su Chrome e Firefox). *(Consigliato)*
- [ ] Tenere **solo un bottone manuale opzionale** «Rinomina gruppi con AI» dentro *Organizza* (zero background Service Worker, zero keepalive VRAM, zero warmup da 10 min, nessun micro-prompt automatico).

### 3. Modello unico della vista *Organizza*
- [ ] **Solo Gruppi nativi del browser** (modello originale di `PLAN.md`): scegli ambito + sito/argomento → anteprima modificabile (rinomina, colore, sposta, unisci) → *Applica* → un solo *Annulla*. *(Consigliato)*
- [ ] **Solo Organizzazione finestre** (senza tab group colorati): unisci in 1 finestra / 1 finestra per argomento, **solo su clic esplicito** con anteprima e un solo *Annulla*.
- [ ] **Entrambe ma separate chiaramente** (es. due modalità nette e mutuamente esclusive su clic manuale, mai miste nella stessa schermata e mai automatiche).

### 4. Comportamento di Autopilot (chiusure e organizzazione automatica in background)
- [ ] **Nessuna organizzazione automatica delle finestre** (`autoOrganize` rimosso insieme a `skipBackgroundOpenedTabs` e `skipManuallyMovedTabs`); `autoDeclutter` **spento di default** e attivabile solo esplicitamente in *Impostazioni* (mai all'onboarding) con guardrail completi. *(Consigliato)*
- [ ] Mantenere sia `autoDeclutter` che `autoOrganize` come opzioni esplicite (spente di default) e fixare i conflitti con l'utente.

### 5. Impostazioni *Protezione duplicati*
- [ ] **Semplificare a ~6–7 opzioni essenziali** (Modalità, Ambito, Quale scheda tenere, Azione dopo chiusura, Ignora auth, Ignora hash/tracking, Whitelist), eliminando le trappole (`ignorePath`, `ignoreAllParams`, `ignoreCase`, `oldest-reloaded`). *(Consigliato)*
- [ ] Mantenere tutte le 21 opzioni stile *Duplicate Tabs Closer*, fixando i bug e disabilitando dinamicamente le opzioni incoerenti.

### 6. Clustering locale (`core/cluster.ts`)
- [ ] **Potare e semplificare** il file (~1.393 → ~350–450 righe): eliminare stemmer rotto, `snapTypoStems`, `mergeSubtopicClusters` ed euristiche iper-tarate su sessioni personali, tenendo TF-IDF pulito + normalizzazione semplice + `APP_SUBDOMAINS`. *(Consigliato)*
- [ ] Mantenere tutte le euristiche attuali correggendo solo i bug critici (perdita schede, stemmer inglese, collisione chiavi).

### 7. Browser supportati
- [ ] **Chrome + Firefox** (entrambi supportati e testati, come da specifica attuale). *(Consigliato)*
- [ ] **Solo Chrome** (abbandonare Firefox MV3 e rimuovere il doppio binario di build/test/store).

---

### Note libere
_(Scrivi qui sotto eventuali altri vincoli, preferenze o flussi d'uso reali che per te sono fondamentali.)_

- 
