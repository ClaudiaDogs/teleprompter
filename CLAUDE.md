# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Chi e cosa
- Utente: Giovanni, Slim Dogs Production (produzione video). **Rispondi in italiano.**
- Teleprompter **semplice ma professionale** per un **iPad su un teleprompter a specchio (beam splitter)**.
  È una **web app (PWA)** in `web/`: si usa da Safari, si aggiunge alla schermata Home, funziona offline,
  non serve un account sviluppatore Apple. Va bene anche su iPad 6ª generazione (iPadOS 17).
- **Online: https://claudiadogs.github.io/teleprompter/** — repo `ClaudiaDogs/teleprompter` (pubblico), ramo `main`.
- `Teleprompter.swiftpm`, `LEGGIMI.md` e `ISTRUZIONI_MAC.md` riguardano una **vecchia versione nativa SwiftUI**,
  mai compilata e abbandonata il 19/10/2026: servono solo come riferimento, non aggiornarli.

## Comandi
- Server di prova: `node tools/serve.mjs` → http://localhost:8080 (nel Browser dell'app: configurazione
  `teleprompter` in `.claude/launch.json`). Serve `web/`, stampa anche l'indirizzo in rete locale
  (via http sull'iPad mancano service worker e wake lock).
- Nuova versione: `node tools/bump-version.mjs X.Y.Z` (cambia `web/js/version.js` e `VERSION` in `web/sw.js`).
- Pubblicare: commit e `git push` su `main`; `.github/workflows/pages.yml` pubblica `web/` su GitHub Pages
  (build e deploy in due job: in un job solo deploy-pages falliva con «No artifacts named github-pages»).
  Se il push dalla shell chiede le credenziali, lanciarlo nel Terminale dell'app (Git Credential Manager).
  Commit firmati con l'email noreply di GitHub già configurata nel repo.
- Non ci sono build, dipendenze, linter né test automatici. Controllo sintassi affidabile: caricare il modulo nel
  browser, `await import('/js/x.js?x=' + Date.now())` (`node --check` ha lasciato passare un a capo dentro una stringa).

## Regole di pubblicazione
- **A ogni pubblicazione si cambia versione** (`bump-version.mjs`), altrimenti i dispositivi restano sulla cache vecchia.
- Ogni file nuovo va aggiunto ad `ASSETS` in `web/sw.js`, o non funziona offline.
- Il service worker è cache-first; su localhost/127.0.0.1 prende prima la rete, così le modifiche si vedono subito.
- Gli aggiornamenti arrivano da soli (`reg.update()` all'avvio, al ritorno in primo piano, ogni 15 min).
  Telefono e secondo schermo ricaricano subito e si ricollegano (`sessionStorage` `tp.resume`); l'iPad aspetta
  di tornare alla libreria per non ricaricare durante la lettura. Dispositivi rimasti su versioni vecchie sono
  stati la causa di guasti «misteriosi»: `hello`/`welcome` confrontano le versioni e avvisano.

## Architettura (`web/js/`, moduli ES senza build)
- `app.js` collega tutto: viste (libreria, editor, prompter, telecomando), ruolo di **host** (l'iPad) o di
  **client** (telefono o secondo schermo), service worker e aggiornamenti.
- `prompter.js` (classe `Prompter`): ciclo `requestAnimationFrame` che fa avanzare `offset` (pixel di testo passati
  sotto la linea guida; 0 = prima riga sulla guida). Fasi `paused` / `countdown` / `playing`; scorrimento per
  velocità (righe/min), durata dello script o voce. Tutto ciò che vede chi legge sta in `#mirror`, disegnato
  dritto; lo specchio è un `scale(-1)` esterno, e i trascinamenti invertono le coordinate quando è ribaltato.
  Le impostazioni si leggono sempre con `this.cfg()`. Agganci per gli altri dispositivi:
  `status()`, `onStatus()`, `command(name, arg)`.
- Impostazioni: `settings.js` (`DEFAULTS`, localStorage `tp.settings.v1`); `settings-schema.js` è l'**elenco unico**
  dei controlli, usato da iPad e telefono; `panel.js` lo disegna su uno «store» `{get, set}`.
- Script: `db.js` (IndexedDB `teleprompter`/`scripts`); `{id, title, text, html, duration, …}`. `text` è il testo
  semplice (ricerca, conteggi, voce); `html` esiste solo se c'è formattazione.
- Testo formattato (`rich.js`): grassetto, corsivo, sottolineato, barrato, evidenziato. L'HTML **non entra mai con
  `innerHTML`**: si rilegge in righe (`fromHTML` / `fromDOM`) e si ridisegna (`renderLines`). L'incolla legge anche
  gli stili in linea di Google Documenti e Word. Niente sillabazione (`hyphens: manual`).
- Importazione (`importers.js`): txt, md, rtf (parser proprio), html, pdf. PDF con `web/vendor/pdfjs`
  (pdfjs-dist 4.10.38 build *legacy*, caricato solo quando serve), che ricuce righe, sillabazione e salti di pagina
  in paragrafi con misure prese su tutto il documento. `backup.js`: file .json di script e impostazioni; il
  ripristino unisce senza cancellare (vince la versione più recente); su iPad passa da `navigator.share`.
- Voce (`voice.js`): Web Speech API (`webkitSpeechRecognition`) continua, con riavvio automatico. `findMatch` allinea
  le ultime 5 parole sentite a una finestra più avanti dello script; il testo va solo in avanti e aspetta se si
  improvvisa. Prova senza microfono: sostituire `window.webkitSpeechRecognition` con una classe finta che chiama
  `onresult` (il riconoscitore si legge al play).

## Telecomando, secondo schermo e autore (`link.js`, `mqtt.js`, `remote.js`, `author.js`)
- I messaggi passano da **broker MQTT pubblici gratuiti su wss** (emqx 8084, mosquitto 8081, hivemq 8884), con un
  client MQTT 3.1.1 minimo scritto in casa (`mqtt.js`). Argomenti `slimdogs-teleprompter/v1/<codice>/h`
  (iPad → client) e `/c` (client → iPad). Tutto cifrato AES-GCM con chiave PBKDF2(codice:PIN): un PIN sbagliato
  semplicemente non riceve risposta. L'iPad (`LinkHost`) sta su tutti i broker; il client (`LinkClient`) sul primo
  che risponde. Prima era PeerJS/WebRTC: non funzionava fra reti diverse o con Wi-Fi che isolano i dispositivi.
- I broker sono QoS 0 e **i messaggi possono perdersi**: l'iPad rimanda le impostazioni ogni 2 s; i client che non
  hanno impostazioni o lo script giusto risalutano (`hello`) e l'iPad rimanda tutto; il telefono tiene le sue
  modifiche in `pending` finché l'iPad non le conferma.
- Ruoli dei client: `remote` (telecomando), `display` (secondo schermo), `author` (solo testo da modificare,
  `AuthorView`). `LinkHost.send(msg, role)` accetta anche un elenco di ruoli.
- **Modifiche al testo**: tutte (autore, tocco lungo su iPad/secondo schermo/telefono) passano da `applyEdit` in
  `app.js` sull'iPad, una alla volta. Gli script hanno `rev`; chi modifica manda `{id, baseRev, nonce, title, text,
  html}` e, se `baseRev` è vecchia, `merge3` (`merge.js`) fonde riga per riga con la versione attuale (ultime 20
  versioni in memoria; senza base vince l'ultima). La risposta è uno `script` con `ack` = nonce; i client rimandano
  finché non arriva (rimandare è innocuo). `Prompter.replaceText` ridisegna tenendo il punto di lettura sulla stessa
  parola, senza fermare lo scorrimento. `status` porta anche `rev` e `para` (paragrafo sotto la guida).
- Tocco lungo (`onLongPress`/`paragraphAt` in `util.js`, 550 ms) → `QuickEdit` (`quickedit.js`): editor a **schermo intero**
  con tutto lo script, aperto sul paragrafo toccato; l'anteprima del prompter su quel dispositivo resta coperta
  finché si modifica (scelta dell'utente), lo scorrimento continua.
- Secondo schermo: `Prompter.open(script, {follow})` segue lo stato dell'iPad con estrapolazione della velocità.
  Secondo schermo e anteprima del telefono impaginano la scena **in pixel dell'iPad** (`stageW`×`stageH`) e poi la
  scalano con `transform` (`Prompter.fitHost`, `#rm-pstage`), così le righe vanno a capo negli stessi punti.
- Prova in locale: iPad su http://localhost:8080 e client su http://127.0.0.1:8080 (memorie separate). Le schede
  in secondo piano o con il pannello Browser nascosto quasi non animano (rAF a ~1 fotogramma/s): mostrare il
  pannello prima di misurare lo scorrimento.

## Decisioni dell'utente da rispettare
- Il telefono-telecomando mostra **esattamente** ciò che vede chi legge, ma **mai a specchio**; il secondo schermo
  segue le impostazioni dell'iPad **tranne il ribaltamento**: ogni secondo schermo ha i suoi tasti H/V, ricordati sul
  dispositivo (`tp.displayFlip`), la prima volta dritto.
- Sull'iPad il tocco breve sul testo fa play/pausa, il **tocco lungo** apre la modifica del paragrafo (anche sul
  secondo schermo e sul telefono) e lo scorrimento continua.
- Sul telefono il tocco sul testo **non** fa play/pausa (solo dal tasto); il trascinamento sposta il testo sull'iPad.
- L'autore vede solo il testo (con formattazione e titolo), segue da solo lo script in lettura (barra rossa sul
  paragrafo, «Segui la lettura») e può scegliere altri script dalla libreria senza aprirli sul prompter.
- Dal telefono si cambiano tutte le impostazioni del prompter (tranne il lato del pannello, che è solo dell'iPad).
- «Incolla» apre un riquadro dove tenere premuto e scegliere Incolla: la lettura automatica degli appunti viene
  rifiutata da molti browser. Su iPhone Safari lo schermo intero non esiste: l'alternativa è l'app sulla schermata Home.
- Idee per il futuro, non ancora chieste: segnaposti e capitoli, note di regia, profili di impostazioni,
  importazione .docx.
