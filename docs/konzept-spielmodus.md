# Notch: Konzept Spielmodus, Audio, Assistent (Entwurf, 17.12.2026)

Nur Planung, nichts davon gebaut. Grundlage: Wünsche vom 17.12., Bestand im Code, Messungen am PC des Nutzers.

## 0. Was ich geprüft habe

- **Sonar hat eine lokale Schnittstelle, ohne Anmeldung.** `%ProgramData%\SteelSeries\SteelSeries Engine 3\coreProps.json`
  nennt die Adresse von GG (`127.0.0.1:6327`); `GET /subApps` liefert daraus die Sonar-Adresse (bei der Messung
  `http://127.0.0.1:56595`, ändert sich bei jedem Start). Lesend getestet (nichts verstellt):
  - `GET /audioDevices`: alle Geräte mit Name, Kennung, Ein-/Ausgabe, auch **„Lautsprecher (Bedroom (SONOS 9EF2))“**,
    die Arctis Nova Pro, der Monitor, Realtek und die fünf virtuellen Sonar-Kanäle.
  - `GET /classicRedirections`: je Kanal (`game`, `chat`, `media`, `aux`, `mic`) das Gerät, auf das er gerade geht.
    Auf dem PC gehen alle vier Ausgaben auf die Arctis, das Mikrofon auf ein Eingabegerät.
  - Modus `classic` (nicht Streamer-Modus).
  - Setzen läuft nach dem, was Fremdprojekte beschreiben, per `PUT /classicRedirections/{kanal}/deviceId/{gerät}`.
    **Das habe ich nicht ausprobiert** (würde die echte Einstellung ändern), und die Schnittstelle ist nicht offiziell
    dokumentiert: ein GG-Update kann sie ändern. Deshalb: Schritt 0 ist ein Test mit Ihrem OK, und die Notch fällt
    ohne Sonar auf Windows-Standardgeräte zurück.
- **Messung am 17.12. (mit OK des Nutzers):** Schreibweg bestätigt. `PUT /classicRedirections/aux/deviceId/<URL-kodierte Kennung>`
  setzte den Aux-Kanal auf die Sonos-Box (HTTP 200, sofort in `GET` sichtbar, `isRunning` blieb true), danach
  zurück auf die Arctis (HTTP 200). Die anderen Kanäle blieben unverändert, Endzustand = Ausgangszustand. Die Kennung
  muss URL-kodiert werden (enthält `{`, `}`). Nicht gemessen: Hörbarkeit/Umschaltlücke bei laufender Musik
  (Aux war still) und das Mikrofon (`mic`, Eingabekennung beginnt mit `{0.0.1…`).
- **Der Screenshot ist bei mir nicht angekommen.** Bitte nochmal schicken; die Liste oben ersetzt ihn nur teilweise
  (ich sehe nicht, welche Gruppierung Sie in Sonar benutzen).
- **Freefall** (so heißt es richtig) ist gefunden: siehe Abschnitt 6.
- Tab in League: im Code gibt es **keine** Tab-Behandlung. Das Einfahren kommt vermutlich vom Vollbild-Modus
  („ausblenden“, nur bei Rand-Berührung öffnen). Das prüfe ich vor dem Bauen am echten Spiel.

## 1. Programme beenden („Aufräumen“)

**Ziel:** im Spiel Hintergrundprogramme (WhatsApp, ChatGPT, Launcher …) mit einem Klick beenden, ohne Taskleiste.

- **Liste:** Programme mit Fenster oder Tray-Symbol, gruppiert nach Programm (nicht nach Prozess), je Zeile Name,
  Symbol, RAM/CPU, Knopf **Beenden**. Sortiert nach RAM; oben „Fresser“.
- **Beenden:** erst höflich (WM_CLOSE an alle Fenster, 2 s warten), dann der ganze Prozessbaum. Tray-Programme
  schließen sich auf „Schließen“ meist nur ins Tray, deshalb braucht es den harten Weg.
- **Geschützt (nie anbietbar):** Windows-Shell, Explorer, Treiber/Dienste, das aktive Spiel, Riot/Vanguard,
  Anti-Cheat, Notch selbst, Sonar/GG, Sicherheitsprogramme. Liste im Code, nicht verhandelbar.
- **Aufräum-Bereich (Ihre Idee, 17.12.):** statt Markieren in einer Liste ziehen Sie ein Programm aus der Liste der
  laufenden Programme in einen Bereich **„Aufräumen“** (Ablagefläche, Programmsymbole darin). Ein Klick auf den
  Bereich beendet alles darin. Wieder herausziehen = nicht mehr dabei. Der Bereich wird gespeichert.
  Häufige Kandidaten schlägt die Notch selbst vor („WhatsApp war in den letzten 5 Tagen 4× während eines Spiels
  offen: hinzufügen?“). Beim Spielende bietet die Notch **„wieder starten?“** an (Programme merken wir uns mit Pfad;
  Store-Apps über ihre Kennung). Der Bereich kann auch ein Teil des Reiters „Spiel“ und der Rand-Ansicht im
  Vollbild sein, damit er im Spiel erreichbar bleibt.
- **Unsicher beim Beenden:** ungespeicherte Arbeit. Programme mit ungespeicherten Fenstern (Editor, Office) zeigen
  ein Warnzeichen und werden nie in der Aufräum-Bereich vorausgewählt.
- **Wo:** im aufgeklappten Zustand ein neuer Reiter **„Spiel“**; im Vollbild-Spiel über Rand-Berührung (siehe 3) oder
  Controller (Radialmenü, 6).

## 2. Audio: Aus- und Eingänge umschalten

**Darstellung (platzsparend):** eine Zeile mit zwei Chips **🔊 Kopfhörer ▾** und **🎙 Arctis-Mikro ▾**; Antippen klappt
eine kurze Liste. Darüber optional **Szenen** als drei Kacheln: *Kopfhörer · Sonos · Beides*. Das ist das, was Sie
wirklich tun; die Einzelwahl pro Kanal bleibt in Sonar.

- **Quelle der Wahrheit:** Sonar-Schnittstelle (siehe 0). „Kopfhörer → Sonos“ setzt die vier Ausgabekanäle
  (`game`, `chat`, `media`, `aux`) auf das Sonos-Gerät. Ohne Sonar: Windows-Standardgerät umschalten.
- **Szenen:** *Kopfhörer* (alles auf Arctis), *Sonos* (alles auf Sonos, Chat bleibt auf Kopfhörer, einstellbar),
  *Beides* (über Sonars Monitoring-Weg, wenn möglich). Eigene Szenen speichern („Spiel: Game+Chat Kopfhörer,
  Media Sonos“).
- **Eingabe:** Mikrofon-Auswahl wie oben, dazu ein **Mikro-stumm**-Knopf mit Kennzeichnung in der kleinen Notch.
- **AirPods** erscheinen in derselben Liste als Ausgabe (bestehender Verbinden-Weg); Auswahl verbindet bei Bedarf.
- **Lautstärke:** vorhanden (Player-Lautstärke); später je Kanal ein Regler (Sonar-Schnittstelle kann das).
- **Risiko:** GG-Update ändert die Schnittstelle → Rückfall auf Windows-Geräte + Hinweis „Sonar nicht erreichbar“.

### 2b. Sonos-Animation (wie bei den AirPods)

Ja, machbar, mit derselben Technik wie die AirPods-Karte (Tropfen aus der Notch, Rückmeldung, Stoß beim Antippen).
- **Auslöser:** die Sonos-Box ist für Windows ein normales Wiedergabegerät („Lautsprecher (Bedroom (SONOS …))“, auf
  dem PC zurzeit *aktiv*). Windows meldet das Erscheinen/Verschwinden und den Standardwechsel von selbst; außerdem
  der Wechsel in Sonar (Szene *Sonos*). Daraus entsteht: **Sonos verbunden** (Karte mit Boxname, Lautstärke) und
  **Sonos getrennt/zurück auf Kopfhörer**.
- **Karte:** eigene schlichte Lautsprecher-Zeichnung (keine Sonos-Logos oder Produktbilder, Markenname nur als Text),
  Lautstärkeregler und Knöpfe *Kopfhörer / Sonos / Beides*. Die Verbinden-Animation läuft beim Umschalten, nicht bei
  jedem Auftauchen im Hintergrund.
- **Aufbau:** AirPods-Karte wird zur allgemeinen **Geräte-Karte** (AirPods, Sonos, später Controller, Dock-iPhone),
  statt für jedes Gerät eine eigene Animation zu duplizieren.
- **Zu klären:** Lautstärke der Box selbst (statt der Windows-Lautstärke) bräuchte Sonos’ lokale Schnittstelle im
  Heimnetz; das ist ein späterer Schritt.

## 3. League: Tab und Rand

Ihre Idee: im Spiel soll die **große Ansicht** erreichbar sein; bei **Tab** (Scoreboard) soll sie sowieso da sein.

**Präzisiert am 17.12.:** Ist in den Einstellungen „im Spiel nur Anzeige“ (Overlay, kein Öffnen mit der Maus) gewählt,
dann gilt für **Tab**:
1. Solange Tab gedrückt ist, ist diese Einstellung **aufgehoben**: die Maus öffnet die große Ansicht wieder.
2. Zusätzlich fährt die Notch beim Drücken **komplett in den Bildschirmrand ein** (kein halb verdecktes Overlay
   hinter dem Scoreboard) und **reagiert dann auf die Maus** am Rand (Berühren = große Ansicht).
3. Loslassen: zurück in den Zustand der Einstellung (Overlay).
- Erkennung der Taste per Abfrage (wie bei der Maus), keine Eingriffe ins Spiel, kein Anti-Cheat-Thema; nur aktiv,
  wenn League vorn ist.
- **Offen:** Was passiert mit der offenen Ansicht beim Loslassen, wenn die Maus noch darauf steht? Vorschlag: sie bleibt
  offen, bis die Maus weg ist, dann fährt sie ein (nicht mitten in der Bedienung zuklappen).
- **Zu messen:** Im Code gibt es heute keine Tab-Behandlung; ich prüfe im Spiel (Bildschirmfoto bei gedrücktem Tab),
  wie das Scoreboard und die eingefahrene Notch zusammen aussehen.

## 4. Zweite Leiste am Rand (wie iOS)

Meine Einschätzung: **jetzt nicht bauen.**

- Die Notch kann schon links/rechts andocken; eine zweite, gleichzeitige Leiste wäre ein zweites Fenster mit eigener
  Trefferfläche, eigenen Zuständen und zusätzlicher Leerlaufarbeit. Die Notch hat gerade ohnehin ein Leerlaufproblem
  (gemessen: ~30 % eines Kerns, bis 1 GB RAM beim Notch-Fenster).
- Was die Leiste leisten soll (Einstellungen, Zusatzinfos, Schnellzugriff), lässt sich mit dem neuen Reiter **Spiel**
  und der Rand-Berührung abdecken.
- **Später neu bewerten**, wenn Reiter Spiel + Audio im Alltag genutzt werden und etwas fehlt. Dann als *Ausfahrmodus
  derselben Notch* (Seitenschublade im selben Fenster), nicht als zweites Fenster.

## 5. Optik: Ausbuchtungen an den Kanten

Ursache (aus dem Code): die Hohlkehlen oben links/rechts (`.ear`) sind feste Elemente außerhalb der Form; Karten und
Blasen (AirPods, Sprachassistent seitlich) liegen als eigene Schichten daneben, die AirPods-Karte mischt sich über
einen Goo-Filter. Wo die Ränder sich überlappen, entstehen kleine Wölbungen.

- **Lösung:** *eine* Silhouette für alles: Notch, Hohlkehlen und angehängte Teile werden als ein Pfad bzw. eine
  gemeinsame Maske gezeichnet und animiert (Rechtecke + Eckenradien interpoliert), kein Goo-Filter mehr auf
  Kanten, die gerade bleiben sollen.
- **Vorgehen:** erst Fehler mit Bildschirmfotos nachstellen (AirPods, Assistent seitlich, links/rechts angedockt),
  dann Silhouette bauen, danach mit denselben Fotos prüfen (Pixelvergleich der Kanten).

## 6. Sprachassistent

**Bestand:** OpenAI Realtime (Standard heute `gpt-realtime-2.1-mini`, günstig, aber laut Ihnen zu schwach); Option
volles `gpt-realtime-2.1`; Kette Sprache → Claude → Sprache (Haiku/Sonnet/Opus 5.5); PC-Werkzeuge (Programme, Fenster,
Bedienen über UI-Automation/OCR, League-Lobby).

**Vorschlag: Zweiteilung („Mund und Kopf“)**
- **Mund:** schnelles Sprachmodell für Gespräch und einfache Befehle (volles Realtime oder Gemini Live).
- **Kopf:** alles, was Nachdenken oder mehrere Schritte braucht, geht über ein Werkzeug **„frage_claude“** an
  Claude (Sonnet, bei Bedarf Opus); Ergebnis wird vom Mund vorgelesen. So bekommen Sie Claude-Qualität dort, wo
  Realtime-Modelle schwächeln, ohne jede Sekunde Claude-Preise zu zahlen.
- **Neue Werkzeuge:** `programm_beenden`, `aufraeumen`, `audio_ausgabe(szene)`, `mikro_stumm`, `spielmodus`.

**Kosten (Richtwerte aus Webquellen, nicht an Preisseiten geprüft; vor Entscheidung bitte nachprüfen):**
Gemini-Live-Klasse etwa 1–2 Cent/Min., OpenAI-Realtime-mini etwa 1,5 Cent/Min., volles Realtime etwa 5–10 Cent/Min.
(Gesprächsverlauf wird je Runde mitberechnet, daher steigt es bei langen Gesprächen). Bei 20 Minuten Nutzung am
Tag wären das grob 0,30 bis 2 €/Tag je nach Modell. Claude-Aufrufe über „frage_claude“ kommen nach Tokens dazu.

**Computer-Use mit offenen Modellen:** es gibt UI-TARS-1.5-7B (Apache-2.0), OpenCUA (7B/32B/72B), Microsofts Fara und
Agent S3 (laut Herstellerseiten). Bewertung für die Notch:
- Der bestehende Weg (UI-Automation + OCR) ist schneller, billiger und zuverlässiger, wo er geht.
- Ein Bildmodell lohnt nur als **Rückfall**, wenn ein Programm keine Bedienelemente liefert (Spiele, manche Electron-
  Apps). Dafür reicht zunächst das vorhandene „Bild des Fensters an Claude“ (nur auf Anforderung).
- Lokales 7B-Modell auf Ihrer AMD-Karte würde im Spiel Leistung kosten und ist langsamer als die API.
- **Empfehlung:** noch nicht einbauen; in 3 Monaten neu messen.

**Freefall (gefunden, 17.12.):** [walidboulanouar/freefall](https://github.com/walidboulanouar/freefall), MIT, „Open-Source-
Alternative zu OpenAI Skydive“, Sprach- und Bildschirm-Agent. Was die Projektseiten sagen (nicht selbst ausprobiert):
- **macOS-App** (Swift) mit einem Python-„Gehirn“ (Planer, Entscheidungsmodell, Sicherheitsschranke im Code). **Windows
  und Linux nur „Preview“**, unsignierter Windows-Installer, unklar, was dort geprüft ist. Wie es unter Windows den
  Bildschirm liest und bedient, steht nirgends.
- Modelle frei wählbar (OpenAI, Anthropic, Gemini, OpenRouter, lokal über Ollama/LM Studio). Software kostenlos, Sie
  zahlen nur das Modell.
- Anbindung von außen: `freefall mcp` (MCP über stdio/HTTP) oder `freefall serve` (WebSocket, Protokoll nicht
  dokumentiert). Für Rust/Tauri nichts vorgesehen.
- Spracheingabe per Taste, Teiltexte werden schon beim Sprechen geprüft; Live-Modus (ein Realtime-Modell hört, sieht
  und handelt) ausdrücklich „Preview“, OpenAI-Variante noch nie gegen die echte API gelaufen.
- Zahlen wirken widersprüchlich (die Seite nennt „1.200 Sterne am ersten Tag“, das Repo 24,7 k); Messwerte sind
  Selbstangaben vom Mac.

**Bewertung für unser Jarvis:**
- **Nicht einbetten.** Python-Prozess + unsignierter Fremd-Installer + Windows nur Preview + Doppelarbeit zu dem, was
  wir schon haben (UI-Automation, Texterkennung, Werkzeuge, Bestätigungen, Wake-Wort).
- **Ideen übernehmen** (kleine, eigene Umsetzung, MIT erlaubt Ansehen und Lernen):
  1. *Sofortbefehle ohne Modell* („runter scrollen“, „nächster Tab“) in ~1 ms statt über das Sprachmodell.
  2. *Handeln, sobald die Zeile fertig ist* (Befehlszeile für Befehlszeile ausführen, nicht erst nach der ganzen Antwort).
  3. *Sicherheitsschranke im Code*, nicht im Modell (haben wir in Stufen schon; Beenden/Schließen kommt als Stufe 2 dazu).
  4. *Hintergrund-Modus*: in das Zielprogramm eingeben, ohne die Maus zu bewegen.
  5. *Zweimal Esc stoppt alles.*
  6. *Bild nur bei Änderung* statt jedes Mal (spart Kosten beim Bildabruf).
- **Optionaler Versuch (nur mit Ihrem OK):** Freefall in einem getrennten Windows-Benutzer oder einer VM testen und
  über `freefall mcp` als zusätzliches Werkzeug „frage_freefall“ anbinden – erst nachdem ich den Quelltext und den
  Installer geprüft habe. Ergebnis wäre ein Vergleich, kein Einbau.

## 7. Weitere Ideen (nach Nutzen sortiert)

1. **Spielmodus als Profil, automatisch:** League startet → Aufräum-Bereich beenden, Audio-Szene setzen, Windows-„Nicht
   stören“ an, OneDrive pausieren; League endet → alles zurück (mit Rückfrage). Ein Schalter statt vier Handgriffe.
2. **Controller-Radialmenü:** Taste am Controller öffnet im Spiel ein Rad (Aufräumen, Audio-Szene, Mikro stumm,
   Notch groß) – es gibt schon die Controller-Erkennung.
3. **Sonos direkt:** Lautstärke/Gruppe der Sonos-Box aus der Notch (lokale Sonos-Schnittstelle im Heimnetz).
4. **Fresser-Alarm:** Notch meldet, wenn ein Programm im Spiel plötzlich viel RAM/CPU nimmt, mit „beenden?“.
5. **Frame-/Ping-Leiste im Spiel:** kleine Zeile (FPS, Ping, GPU-Temperatur) in der eingefahrenen Notch.
6. **Kontext-Szenen:** je Programm im Vordergrund eigene Audio-/Aufräum-Profile (Spiel, Arbeit, Film).
7. **Verrückt:** Sprachbefehl „Mach Feierabend“ = Spiel beenden, Programme zurück, Ausgabe auf Sonos, Licht/Notch
   dimmen. **Verrückt 2:** Notch als „Kopilot“ für League: Sprachabfrage von Item-/Timer-Fragen ohne Tab.

## 8. Reihenfolge (Vorschlag)

0. **Messung (klein):** Sonar-Schreibweg testen (mit Ihrem OK), Tab-Verhalten im Spiel fotografieren.
1. Audio-Zeile + Szenen (Sonar + Rückfall Windows).
2. Programme beenden (Liste, geschützte Liste, Aufräum-Bereich zum Hineinziehen, „wieder starten“).
2b. Geräte-Karte (AirPods + Sonos-Animation).
3. League: Tab halten / große Ansicht am Rand.
4. Silhouette (Optik).
5. Assistent: Werkzeuge + „frage_claude“ + Modellwahl.
6. Spielmodus automatisch; danach Controller-Radial.
7. Zweite Leiste: erst wieder anschauen, wenn 1–3 benutzt wurden.

Dazwischen laufen die offenen Punkte aus der Überarbeitung (Leerlauf-Last, Praxistest AirPods).

## 9. Offene Fragen an den Nutzer

- Screenshot von Sonar nochmal? Welche Kanäle nutzen Sie wirklich (Game, Chat, Media, Aux, Mikro)?
- Szene *Sonos*: soll Chat/Mikro beim Kopfhörer bleiben?
- Welche Programme gehören in den Aufräum-Bereich (WhatsApp, ChatGPT, …)? Soll „wieder starten“ automatisch oder nur
  per Rückfrage?
- Tab: beim Loslassen mit Maus auf der Notch: offen lassen, bis die Maus weg ist?
- Freefall: nur Ideen übernehmen (Empfehlung) oder zusätzlich ein Test in getrenntem Benutzer/VM?

## 10. Stand 17.12. (abends): Rückmeldung zur Audio-Zeile

- **Alle Geräte statt Szenen:** jede verbundene Ausgabe und Eingabe ist ein gleich breiter Knopf in einem gemeinsamen
  Raster (Grundeinheit 4 px, bis 4 Spalten, Ausgabe und Eingabe fluchten). AirPods erscheinen, sobald sie verbunden
  sind (der zweite Windows-Eintrag „Hands-Free“ wird bei den Ausgängen nicht gezeigt). Steam-Geräte sind immer
  ausgeblendet. In den Einstellungen › App › Audio-Zeile: je Gerät Beschriftung, Ein/Aus und Reihenfolge.
  Chat zieht bei Kopfhörern mit um, bei Lautsprechern (Sonos, Monitor) bleibt er im Kopfhörer.
- **Echte Lautstärke:** der Regler der Notch verschiebt jetzt den Regler des echten Geräts hinter dem Sonar-Kanal,
  nicht mehr den des virtuellen Sonar-Kanals. Je Gerät wird die zuletzt eingestellte Lautstärke gemerkt
  (`%APPDATA%\de.nojo.notch\audio-volumes.json`) und beim Wechsel zurückgesetzt.
- **Sonos (geprüft, lesend):** zwei Era 100 im WLAN gefunden (Kitchen 30 %, Bedroom 51 %), je eigene Zone. Für Windows
  ist nur „Bedroom“ ein Wiedergabegerät; sein Windows-Regler ist nur ein digitaler Regler am PC. Darum steuert die
  Notch bei Sonos die **Lautstärke der Box selbst** (UPnP im Heimnetz, ohne Konto). Beim ersten Wechsel auf Sonos wird
  sie auf ein Drittel gesetzt, danach gilt die zuletzt eingestellte.
- **Noch offen:** Sonos-Karte mit Animation (beide Boxen, Gruppieren, Lautstärke je Box, WLAN-Status). Machbar:
  Suchen, Lautstärke, Stumm sind schon da; Gruppieren/Trennen geht über denselben Weg (Zonengruppen). Aufwand
  grob so groß wie die AirPods-Karte. Empfehlung: ja, als nächster Schritt, wenn die Lautstärke im Alltag passt.
- **Outplayed-Ursache:** Overwolf kennt ein Spiel namens „Notch: The Innocent LunA: Eclipsed SinnerS“, das
  ebenfalls `notch.exe` heißt. Das Protokoll (`%LOCALAPPDATA%\Overwolf\Log\Trace_….log`) zeigt bei jedem Notch-Start
  „Potential game found: 168661 – Notch: …“, danach startet Outplayed die Aufnahme. Das ist eine Namensgleichheit,
  keine Eigenschaft der Notch-Fenster. Lösungen: (a) in Outplayed/Overwolf dieses Spiel abschalten, oder (b) die
  Programmdatei umbenennen (z. B. `notch-bar.exe`). (b) berührt Installer, Signatur-Ablauf (SignPath),
  Autostart-Eintrag und Update; deshalb nur als eigener, geplanter Schritt.

## Umgesetzt am 18.12. (Branch `ueberarbeitung`, uncommittet)

- **Outplayed:** Programmdatei heißt jetzt `notch-bar.exe` (Cargo `[[bin]]`, `mainBinaryName`, release.yml, SignPath-Konfiguration, Doku, Autostart-Migration vom alten Pfad). Ungeprüft: CI-Lauf, Installer-Update über eine bestehende Installation, SignPath mit dem neuen Dateinamen; ein alter `notch.exe` im Installationsordner bleibt liegen, bis der Installer ihn ersetzt.
- **Tab in League:** `fullscreen.tab` (Standard an): Tab halten holt die Notch am Rand heraus, solange League vorn ist (`TAB_HELD`, Ereignis `tab-held`). Ungeprüft im echten Spiel.
- **Aufräum-Bereich:** neuer Reiter „Spiel“ (`cleanup.rs`, `cleanup.ts`). Links läuft, rechts liegt der Bereich (Ziehen oder Klick), „n beenden“ schließt höflich, dann hart; danach „wieder starten“. Geschützt: Windows, Riot/Anti-Cheat, Sonar, Notch, diese Arbeitsumgebung (`claude.exe`, Terminal, Editor). Gespeichert in `settings.cleanup.items`.
- **Automatisch:** `cleanup.auto` (Standard aus): beim Start von League aufräumen, am Ende Wiederstart anbieten (nicht automatisch).
- **Sonos-Karte** öffnet sich, sobald eine Sonos-Ausgabe in der Audio-Zeile gewählt wird.
- **Assistent:** Werkzeuge `programm_beenden` (mit Bestätigung), `aufraeumen`, `spielmodus`, `audio_ausgabe`, `mikro_waehlen`, `frage_claude` (Sonnet, mit `tief` Opus; braucht den Claude-Schlüssel).
- **Nicht gebaut:** Sonar-Szene „Beides“ (Monitoring-Pfad der Sonar-API nicht geprüft), einheitliche Silhouette statt Ohren (Abschnitt 5: erst Fehlerbild mit Screenshots), zweite Randleiste, Freefall einbetten, lokale Computer-Use-Modelle.
