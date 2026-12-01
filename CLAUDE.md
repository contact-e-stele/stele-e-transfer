# Stele E-Transfer — Hinweise für Claude Code

Feature-/Roadmap-Übersicht: `P-UEBERSICHT.md`. Architektur-Details: `docs/ARCHITECTURE.md`.
Session-Scratchpad für offene Arbeit: `task.md`.

## GRUNDGESETZ — Arbeitsweise (Regel seit 2026-09-13, gilt für jede Session)

Diese Regeln gehen allen anderen vor. Sie sind aus konkreten Fehlern dieses Projekts entstanden —
die Beispiele stehen bewusst dabei, damit klar ist, warum es die Regel gibt.

**1. Selbst ausführen, nicht dem Nutzer zum Ausführen hinlegen.**
Skripte, Tests, Typechecks, Berichte: selbst laufen lassen und das ECHTE Ergebnis zeigen. Einen
Befehl hinzuschreiben, den der Nutzer abtippen soll, ist der Ausnahmefall — zulässig nur, wenn es
technisch unmöglich ist (Produktions-DB, `api.ebay.com` ist aus der Sandbox proxy-geblockt). Dann
den Grund WÖRTLICH benennen (z.B. `403 request blocked: no rule or allowlist entry allows host
"api.ebay.com"`), nicht bloß "geht nicht". Wo ein Lauf gegen echte Daten unmöglich ist: gegen eine
lokale Test-DB mit realistischen Daten end-to-end ausführen — das findet echte Fehler.
*Beleg: beim ersten echten Lauf des Teil-3B-Berichts fielen zwei Fehler auf, die im Code-Review
nicht aufgefallen waren — Produkt-EK statt Varianten-EK, und eine `undefined`-Spalte.*

**2. Logik testbar bauen, damit Punkt 1 überhaupt möglich ist.**
Rechenlogik gehört in reine Funktionen (eigenes Modul), nicht in ein Skript, das ohne Produktions-
zugang nicht läuft. Skripte formatieren nur noch das Ergebnis. Gilt besonders für alles, woraus
Geldbeträge werden.

**3. Keine Zahl raten. Niemals.**
Jeder Zahlenwert in Tests, Tabellen, Dokumenten und PR-Texten wird frisch nachgerechnet (`bun`),
auch wenn er "offensichtlich" wirkt oder aus einem früheren Schritt erinnert wird.
*Belege: geratene Test-Fixtures in Teil 2A waren falsch; in `teil2c-target-margin-audit.md` standen
2,23 €/4,23 € statt 2,08 €/3,61 € (aus einer anderen Zeile übernommen); die Schätzung "~5 Läufe"
waren nachgerechnet 7.*

**4. Keine Daten erfinden.**
Liegen reale Daten nicht vor, wird die Lücke benannt und die Zeile bleibt leer — keine plausibel
aussehenden Platzhalter. Eine Tabelle mit 2 echten statt 10 erfundenen Zeilen ist das richtige
Ergebnis, wenn nur 2 bekannt sind.

**5. Regressions-Beweis nach jedem Fix.**
Fix testweise kaputt machen → prüfen, dass die Tests WIRKLICH fehlschlagen → zurücksetzen → grün.
Dabei prüfen, ob die Fixture überhaupt unterscheidet: ein Test, der auch mit dem alten Verhalten
grün bleibt, beweist nichts.
*Beleg: die erste Fixture für die `up95`→`nearest95`-Umstellung (2,15 €) rundete in beiden Modi
gleich — der Test wäre folgenlos durchgelaufen. Ersetzt durch 2,55 €.*

**6. Abweichungen von der Vorgabe offenlegen, nicht still entscheiden.**
Widerspricht sich eine Vorgabe in sich, gilt die härtere Anforderung — und die Abweichung kommt
sichtbar in die PR-Beschreibung, mit Begründung und Rückfrage.
*Beleg Teil 2D: "Grenzwert nicht unterschreiten" und "mit roundToNearest95() runden" widersprechen
sich; die 8-%-Grenze bekam Vorrang, die Abweichung wurde oben in der PR benannt.*
Umgekehrt gilt: eine Vorgabe, die sachlich unnötig ist (z.B. eine Migration für ein Feld, das es
schon gibt), wird nicht stillschweigend ausgeführt UND nicht stillschweigend übergangen — sondern
begründet zur Entscheidung vorgelegt.

**7. Strikte Grenzen am Ende nachweisen, nicht behaupten.**
"`AUTO_PRICE_WRITE_ENABLED` unangetastet", "nichts geschrieben", "Migration additiv" werden per
`git diff` / `grep` belegt und das Ergebnis in die PR geschrieben.

**8. Nicht duplizieren, extrahieren.**
Regeln, aus denen Geldbeträge werden (SKU-Zuordnung, Preisformel, Matching), existieren genau
einmal. Braucht ein Skript dieselbe Logik wie die App, wird sie herausgezogen (reiner Extract,
bestehende Tests müssen grün bleiben) statt nachgebaut.
*Beleg: PR #82 war ein Bug, der nur existierte, weil eine Blacklist doppelt gepflegt war.*

**9. Voraussetzungen prüfen, bevor ein Teilauftrag beginnt.**
"PR X ist gemergt und deployed" wird verifiziert (PR-Status + Versionsnummer im Code), nicht
angenommen. Ist der Arbeits-Branch bereits gemergt, wird er frisch von `origin/main` gesetzt.

**10. Deploy-Risiken aktiv benennen.**
Ändert ein PR das DB-Schema, gehört in die Meldung, worauf im Deploy-Log zu achten ist und was
passiert, wenn die Migration nicht greift.
*Beleg: nach `variant_sell_prices` fragen 17 Voll-Abfragen diese Spalte ab — ohne Migration bricht
jede davon.*

**11. Kurz berichten.**
Was gemacht wurde, warum, was der Nutzer entscheiden muss. Keine Wiederholung des PR-Textes im
Chat. Antwortsprache: Deutsch.

**12. Funde festhalten.**
Jeder Fund (Root Cause, Fix, Verifikation, offene Entscheidung) kommt in `task.md` und in die
PR-Beschreibung — mit konkreter Bezeichnung, damit nichts zweimal untersucht wird. Ergänzt den
Abschnitt "Verifikations- & Archivierungs-Workflow" weiter unten, ersetzt ihn nicht.

**13. Merge-Regel (Stand 13.09.2026).**
Der Nutzer mergt PRs **selbst und ohne Wartezeit** — auch bei Geld-/Preis-Logik, Migrationen und
Auth. Claude prüft **danach**: Diff lesen, Zahlen unabhängig gegen die echte Produktions-DB
nachrechnen, Live-Zustand prüfen, Abweichungen melden; bei Fehlern Rollback über Render.
Claude übernimmt **keine Dauervollmacht zum Mergen** — nur auf ausdrückliche Ansage pro einzelnem PR.
Das präzisiert den Abschnitt "Immer manuell bestätigen lassen" weiter unten: Draft-PR, vollständige
Offenlegung und das Benennen aller Risiken bleiben Pflicht — die *Wartezeit* auf eine Freigabe
entfällt. Quelle: Archiv-Dokument "Preis-Fundament Teil 2C, 2D und 3" (13.09.2026), Abschnitt 6.

**14. Merge nur mit Aufsichts-Freigabe (Inhaber 03.11.2026 08:42, gilt ab sofort).**
Kein PR wird gemergt, bevor im Postfach-Ordner das Dokument **"AUFSICHT FREIGABE PR <Nr>"** liegt UND der Inhaber im Chat
"ja" geschrieben hat. Beides ist Pflicht. Claude meldet bei jedem PR, ob das Freigabe-Dokument schon vorliegt.
Ergänzt Regel 13 (der Inhaber mergt selbst) — die Prüfung durch 0 Aufsicht kommt jetzt VOR den Merge.
*Präzisierung (21.11.2026, Gesetzbuch v66 Nr 172, Doku-PR mit Inhaber-Ja):* Bei PRs **ohne** Geld-/Preis-Logik, **ohne**
DB-Schema/Migration, **ohne** Login/Auth und **ohne** eBay-Konto-Änderung reicht das Dokument "AUFSICHT FREIGABE PR <Nr>" —
dann mergt Claude ohne zusätzliches Inhaber-"ja" im Chat (z. B. Versions-Nachträge, Doku, reine UI-Texte, Tests). Bei allen
anderen PRs bleibt Regel 14 unverändert: FREIGABE-Dokument UND Inhaber-"ja <Nr>" im Chat. Im Zweifel gilt die strengere Regel.

**Archiv:** Grundgesetz und alle Funde liegen zusätzlich im Google-Drive-Ordner
"stele-e-transfer – Bug-Analyse" (Dokument "GRUNDGESETZ Arbeitsweise + Teil 3B …", 13.09.2026).
Dort nachschlagen, bevor etwas erneut untersucht wird.

**Änderungen an diesem Grundgesetz:** nur ergänzen/verbessern, nie bestehende Punkte löschen —
dieselbe Regel wie beim Workflow-Text.

## Immer manuell bestätigen lassen (Regel seit 2026-09-01)

Unabhängig davon, was der Auto-Modus sonst automatisch ausführen würde: bei
**Geld-/Preis-Logik** (Preisformel, Margen, Gebühren, Zölle etc.), **DB-Migrationen** und
**Auth/Sicherheit** (Login, Sessions, Tokens, Berechtigungen) immer explizit beim Nutzer
nachfragen, bevor umgesetzt/gemergt/deployed wird — auch wenn die Aufgabe sonst klar und
risikoarm erscheint.

*Präzisiert durch Grundgesetz-Regel 13 (13.09.2026): Draft-PR und vollständige Offenlegung bleiben
Pflicht, aber der Nutzer mergt selbst ohne Wartezeit; die Prüfung durch Claude erfolgt danach gegen
den echten Live-Zustand.*

## Automatische Versionsnummer-Erhöhung (Regel seit 2026-08-31)

Nach jedem **4. größeren gemergten Update/PR** seit der letzten Versionserhöhung wird die
App-Versionsnummer automatisch um einen Schritt erhöht (z.B. v1.4 → v1.5) — **ohne dass der
Nutzer extra danach fragen muss.** Das gilt für jede Session, die an diesem Repo arbeitet.

**"Größer" zählt:** ein eigenständiger Feature- oder Bugfix-PR (egal von welcher
Session/welchem Branch). **Zählt nicht:** reine Doku-/Test-Anpassungen ohne funktionale
Änderung, oder Folge-Commits, die zu einem bereits gezählten PR gehören (z.B. ein
Merge-Konflikt-Fix im selben PR).

Zwei Stellen synchron aktualisieren, wenn ein Bump fällig ist:
- `packages/web/src/web/app.tsx` (`.stele-tab-version`)
- `packages/web/src/web/pages/einstellungen.tsx` ("Version"-Zeile)

**Aktueller Zählerstand (Stand 2026-12-01, aktuelle Version: v1.63):**

Der Zähler war seit dem 2026-09-08-Stand (v1.8, "2 von 4" mit #71/#74) erneut über mehrere PRs
hinweg nicht weitergepflegt worden — hier anhand von `git log --merges` für #75 bis #87
(Fortschreibung bis #137: siehe Nachtrag A-009 unter der Tabelle) nachträglich rekonstruiert (PR-Body gegen "eigenständiger Feature-/Bugfix-PR ohne/mit
funktionaler Änderung" geprüft). #75 selbst (der letzte Versions-Nachtrag) zählt NICHT mit —
reine Zähler-/Versions-Housekeeping, kein Feature-/Bugfix-PR. #76/#80 zählen NICHT — beide laut
eigener PR-Beschreibung ausdrücklich "reine Doku-Aktualisierung" ohne Code-/Preis-Bezug.

| # | PR | Zählt zu |
|---|---|---|
| — | #75 | *(zählt nicht — Versionsnummer-Nachtrag selbst, reine Housekeeping)* |
| — | #76 | *(zählt nicht — reine Doku-Aktualisierung task.md)* |
| 3 | #77 | P-27/P-28-Fix: individuelle Preise pro Varianten-SKU statt Einheitspreis (Live-Fund stele-138) |
| 4 | #78 | P-27/P-28 PR 3: einmalige Reparatur bereits falsch bepreister Varianten-Listings → **Bump v1.8 → v1.9 bei #78** |
| 1 | #79 | P-27/P-28 PR 4: Varianten-Preise-reparieren in Chargen statt Single-Request (502-Fix) |
| — | #80 | *(zählt nicht — reine Doku-Ergänzung CLAUDE.md, kein Code-/Preis-Bezug)* |
| 2 | #81 | P-27/P-28 PR 5: SKU-gewichtetes statt produktgewichtetes Chunking (502-Fix bei vielen Varianten) |
| 3 | #82 | "Ships From"-Attribut sprengt SKU-Matching beim Varianten-Preis-Update (Bugfix Produkte 71/77/92/95) |
| 4 | #83 | P-27/P-28 PR 6: Reparatur-Job robust (Job-Persistenz, Voll-Audit) + AliExpress-Verfügbarkeits-Check + eBay-Auto-Deaktivierung → **Bump v1.9 → v1.10 bei #83** |
| 1 | #84 | Folge-Fix: Playwright-Hard-Timeout + DS-API-482-Erkennung + täglicher Verfügbarkeits-Cron + orange UI-Kennzeichnung |
| 2 | #85 | Preis-Fundament Teil 2A: eine zentrale Kalkulationsfunktion (reiner Refactor, 8 Formel-Kopien konsolidiert) |
| 3 | #86 | Preis-Fundament Teil 2B: Gebühren-Konstanten auf real gemessene Werte (15%/0,30€ statt 13/17/18%) |
| 4 | #87 | Preis-Fundament Teil 2C: Zielgewinn trifft exakt (Sicherheitspuffer entfernt, Zielgewinn pro Produkt persistiert) → **Bump v1.10 → v1.11 bei #87** |
| 1 | #88 | Preis-Fundament Teil 2D: Senkungsbremse (max. 8 % Absenkung pro Lauf) |
| 2 | #89 | Preis-Fundament Teil 3: Varianten mit eigenen Preisen (Preisregel + eigene Spalte `variant_sell_prices`) |
| 3 | #90 | Varianten-Verkaufszahlen (variant-sales.ts, order-matching.ts, index.ts); Grundgesetz-Doku nur Nebenanteil |
| 4 | #91 | Sentry-Fehlerüberwachung Backend + Frontend → **Bump v1.11 → v1.12 bei #91** |
| 1 | #92 | Fix: KUNDENSERVICE-Block/Dritt-Kontakte aus eBay-Beschreibung |
| 2 | #93 | GRENZFALL (zählt wörtlich): neues Modul shared/gpsr-parser.ts + Tests + Berichts-/Schreib-Skripte, in der App noch nicht eingebunden |
| 3 | #94 | Fix: Gewinn-Anzeige lieferanten.tsx an zentrale Preisformel |
| 4 | #95 | Fix: Dashboard-Gewinn ohne Versand/Zoll-Abzug → **Bump v1.12 → v1.13 bei #95** |
| 1 | #96 | Sentry Source Maps + Testendpunkt-Absicherung |
| 2 | #97 | Preis-Automatik nur noch anheben (Teil 4/5) |
| — | #98 | *(zählt nicht — Trockenlauf-Bericht (docs + Berichts-Skript) + 11 Zeilen Kommentar in pricing.ts, keine funktionale Änderung = Doku)* |
| 3 | #99 | Sendungsnummer-Übernahme (Cron hinter Schalter) |
| 4 | #100 | Fix: Preisalarm nur unter Mindestpreis → **Bump v1.13 → v1.14 bei #100** |
| 1 | #101 | Fix: Workflow-Text (P-79), App-Inhalt, behebt reale Fehlbestellung |
| 2 | #102 | Fix: Sendungsnummer-Cron (aliexpress-api.ts, tracking-sync.ts) |
| 3 | #103 | Sendungsnummer aus AliExpress-Mails |
| 4 | #104 | Fix: Gmail-Suche paginiert nicht → **Bump v1.14 → v1.15 bei #104** |
| 1 | #105 | Sendungsnummer-Cron scharf geschaltet |
| 2 | #106 | P-82 Shop-Kategorie beim Listen |
| 3 | #107 | P-81 Stufe 1: ebay.ts +110, lieferanten.tsx (Anzeigentarif prüfen) |
| 4 | #108 | Fix: eBay Neu-Verbinden-Knopf + Scope-Anzeige → **Bump v1.15 → v1.16 bei #108** |
| 1 | #109 | Fix: Knopf "Erneut an eBay übermitteln" stumm |
| 2 | #110 | Import-Gate: manuelle Übersteuerung (P-66 Schritt 3, Migration) |
| 3 | #111 | P-88 Teil 1: Pflichtmerkmale universell |
| 4 | #114 | P-88 Nacharbeit: 5 Code-Punkte (einstellungen.tsx, ebay.ts, validation …) → **Bump v1.16 → v1.17 bei #114** |
| 1 | #115 | P-85 Schritt 2b: Varianten-Zuordnung |
| 2 | #113 | Design v1 Schritt 1: Markenfarben/Icons/Kopfleiste (UI-Änderung) |
| 3 | #116 | P-85 Schritt 2c: Waisen warnen statt blockieren |
| 4 | #117 | Fix A1: Preisprüfung mergt variantPrices → **Bump v1.17 → v1.18 bei #117** |
| 1 | #118 | Paket 2: Rundung + Mengen-Obergrenze |
| 2 | #119 | Nachtrag: Rundungs-Toleranz (pricing.ts) |
| 3 | #120 | Paket 3: GPSR strukturiert |
| 4 | #121 | Paket 3b: GPSR-Land als Feld (Migration) → **Bump v1.18 → v1.19 bei #121** |
| 1 | #122 | PRIO-1: Bestellungs-Gewinn korrigiert |
| 2 | #124 | Beschreibungsvorlage grundsatzkonform |
| 3 | #125 | P71-B Teil 1: Nachzieh-Weg |
| 4 | #126 | P71-B Teil 2: Dauerregeln + Knopf → **Bump v1.19 → v1.20 bei #126** |
| 1 | #127 | P71-B Nachtrag: Varianten-Beschreibung in Gruppe |
| 2 | #128 | P71-C Teil 1: Vorlage 5 Tabs |
| 3 | #129 | P71-C Teil 2: regulatory im selben PUT |
| 4 | #130 | P71-C Teil 3: Hersteller nur vollständig → **Bump v1.20 → v1.21 bei #130** |
| 1 | #133 | A-004: Preis-PUT volles Offer |
| 2 | #134 | A-005: check-all-prices ohne Teil-PUT |
| 3 | #135 | A-008 PR A: Hersteller-Parser, Spalten, Backfill |
| — | #132 | *(zählt nicht — reine Doku (CLAUDE.md Befehl "Postfach"))* |
| — | #136 | *(zählt nicht — Zwischen-Merge in den PR-Branch von #135 (kein Merge nach main); Inhalt zählt über #137)* |
| 4 | #131 | GRENZFALL (zählt wörtlich): P71-D Prüfskript + reine Funktionen + Tests, nicht in der App, Compliance-API lieferte 404 → **Bump v1.21 → v1.22 bei #131** |
| 1 | #137 | A-008 PR B auf main: GPSR-Brücke |
| 2 | #139 | A-010: GPSR-Einzelfelder im Import-Tab + Auswahllisten |
| — | #138 | *(zählt nicht — Versions-Nachtrag A-009, Housekeeping)* |
| 3 | #140 | A-012: EAN immer setzen ("Nicht zutreffend"), "Das Feld … fehlt" erkennen |
| 4 | #141 | A-013: Titel-PUT Fehlertext, EAN ergänzen, AliExpress-ID als MPN ersetzen → **Bump v1.22 → v1.23 bei #141** |
| — | #142 | *(zählt nicht — Versions-Nachtrag v1.23, Housekeeping)* |
| 1 | #143 | A-013b: Titel-PUT ohne Gewicht 0 (eBay 25709) |
| 2 | #144 | A-014: Preisformel v2 (Kosten Ware+Versand+Einfuhr, ,95-Rundung mit Boden, Margen-Stufen A–D) |
| 3 | #145 | A-016: Listings-Tab Margen-Stufen A–D + Filter "Neu eingestellt" |
| 4 | #147 | A-015: Merge ohne Dubletten (neue skuId = derselbe Eintrag) + Einmal-Skript Bereinigung stele-194 → **Bump v1.23 → v1.24 bei #147** |
| — | #146 | *(zählt nicht — Zwischen-Merge in den PR-Branch von #145 (kein Merge nach main); Inhalt kam über #148)* |
| 1 | #148 | A-017: Stufe A–D → Varianten-/Einzelpreise (Formel v2), Senden an eBay nur auf Knopfdruck (auf main) |
| — | #149 | *(zählt nicht — Ersatz-PR mit gleichem Inhalt wie #148, Baum identisch: `git diff 327c974 39096ac` leer)* |
| — | #150 | *(zählt nicht — A-019: in den alten A-017-Branch gemergt, NICHT nach main; `variant-raise.ts` fehlt auf main — Nachtrag A-020)* |
| — | #151 | *(zählt nicht — Versions-Nachtrag v1.24, Housekeeping)* |
| 2 | #152 | A-019 auf main: Varianten-Erkennung vereinheitlicht (stele-95) + Varianten unter Boden anheben (Schalter AUS) |
| 3 | #153 | A-021: beim Listen die gesendeten Preise speichern (variant_sell_prices / sellPrice) |
| 4 | #154 | A-023/A-025: Dubletten-Bereinigung für beliebige Produkte + Stufenwechsel mit Dubletten → **Bump v1.24 → v1.25 bei #154** |
| — | #155 | *(zählt nicht — Versions-Nachtrag v1.25, Housekeeping)* |
| 1 | #156 | A-027: App-Status gegen eBay abgleichen (ebay.ts + listing-status-abgleich.ts) |
| 2 | #157 | Produkte-Tab: Suche findet auch Produktnummer (71, stele-71) |
| 3 | #158 | A-029: Elektro Kat. 5 (WEEE-Nr., Elektro-Sperre, Nachweise, EAR-Umlage, CSV) |
| — | #159 | *(zählt nicht — A-030 reine Test-Isolation, nur Testdateien)* |
| 4 | #160 | A-038: AliExpress-Bestellnummer nie als Sendungsnummer (AH-02) → **Bump v1.25 → v1.26 bei #160** |
| 1 | #161 | A-040: Import und erstes Listen nur mit vollständigem Hersteller + EU-Person (GPSR) |
| — | #162 | *(zählt nicht — Versions-Nachtrag v1.26, Housekeeping)* |
| 2 | #163 | A-043: Titel-PUT ohne brand, wenn kein mpn (eBay 25002 BrandMPN) |
| 3 | #164 | A-048: Mengen-PUT bereinigt (BrandMPN/Gewicht 0), Marke sichern, Ampel-Text |
| 4 | #165 | A-045: Beschreibung v2 Schritt 1 — Produktdaten + Ampel R8 (Migration) → **Bump v1.26 → v1.27 bei #165** |
| — | #166 | *(zählt nicht — Versions-Nachtrag v1.27, Housekeeping)* |
| 1 | #167 | K-004: Formel v2 Lücken (Varianten-EK Bestellung, Herkunft je Variante, EU ohne Versand, Anzeigensatz) |
| — | #168 | *(nicht gemergt — Dublette zu #167, geschlossen)* |
| 2 | #169 | K-005: Ali-Preisfelder-Diagnose, Versandland aus Varianten, Bewerbung je Angebot, Senk-Kandidaten |
| 3 | #170 | Fix: Senk-Kandidaten nur mit echtem Varianten-VK |
| 4 | #171 | K-006: Preisendungen ,45/,95 + Toleranz 0,10 €, nie unter 1,00 € → **Bump v1.27 → v1.28 bei #171** |
| — | #172 | *(zählt nicht — Versions-Nachtrag v1.28, Housekeeping)* |
| 1 | #173 | K-005 Diagnose: Seitenpreise je SKU neben DS-API-Preis (nur lesen, App-Funktion) |
| 2 | #174 | K-005 Weg b: Kassen-Faktor je Produkt aus AliExpress-Rechnung (Migration) |
| 3 | #175 | K-005: Faktor-Grenze 0,85 + Warnhinweis bei Verlust ohne Faktor |
| — | #176 | *(zählt nicht — Zwischen-Merge in den PR-Branch von #175 (Base `k005d-grenze-085`, kein Merge nach main))* |
| 4 | #177 | K-009: Anzeige 0 % (aus) wählbar → **Bump v1.28 → v1.29 bei #177** (nachgetragen 19.10.) |
| 1 | #178 | App-Preise aus eBay übernehmen (nur lesen bei eBay) |
| 2 | #179 | K-011: Käuferpreis = Wahrheit, Sperre bei Abweichung |
| 3 | #180 | Mengen-Lese-Prüfung je Variante |
| 4 | #181 | K-009 Rest: Sammel-Auswahl Anzeige 0 % → **Bump v1.29 → v1.30 bei #181** (nachgetragen 19.10.) |
| 1 | #182 | K-010 Schritt 1: AliExpress-Bestellbeträge lesen |
| 2 | #183 | Mengen-Fix A+B: Offer-Menge folgt der Lagermenge |
| 3 | #184 | Mengen-Fix Nachtrag: kein Offer-PUT ohne gleichen Käuferpreis |
| 4 | #185 | Zeitlimit je Produkt/eBay-Aufruf im Mengen-Lauf → **Bump v1.30 → v1.31 bei #185** (nachgetragen 19.10.) |
| 1 | #186 | Dubletten-Bereinigung als Knopf (stele-189) |
| 2 | #187 | Plan F: Restmenge bei eBay je Bestellposition |
| 3 | #188 | Varianten aufräumen + höchstens 5 Varianten |
| 4 | #189 | Multi-Rabatt (2 Stück −3 €, 3 Stück −5 €) → **Bump v1.31 → v1.32 bei #189** (nachgetragen 19.10.) |
| 1 | #190 | Sendungsnummer bei eBay prüfen + Kopieren/Einfügen |
| 2 | #191 | OFFEN 006: Sterne-Sperre ab 4,2 + höchstens 5 Varianten mit Vorauswahl |
| 3 | #192 | Multi-Rabatt automatisch beim ersten Listen |
| 4 | #193 | Angebot verknüpfen (außerhalb der App eingestelltes Angebot zuordnen, danach Multi-Rabatt) → **Bump v1.32 → v1.33** (mit dem Folge-Fix unten umgesetzt) |
| — | #195 | *(zählt nicht — Versionszähler-Nachtrag, Housekeeping)* |
| 1 | #194 | Sendungsnummer prüfen: Hermes-Nummer mit/ohne „H“ gleich |
| 2 | #196 | OFFEN 008: EAN als product.ean statt gtin |
| — | #197 | *(zählt nicht — Folge-Fix zu #193 (volle GetItem-Antwort) + Versions-Bump)* |
| 3 | #198 | OFFEN 007: Packmenge je Angebot (Ware × N, Lager ÷ N, Bestellmenge) |
| 4 | #199 | Multi-Rabatt nach dem Listen nachholen (eBay 38227) + neue Aktion bei neuem Angebot → **Bump v1.33 → v1.34 bei #199** |
| 1 | #200 | Mengen-Lauf: umbenannte Varianten wurden nie nachgefüllt (stele-224 u. 10 weitere) |
| 2 | #201 | EAN-Merkmal im Live-Angebot korrigieren (stele-228) |
| 3 | #202 | EAN-Schutz: ungültige EAN beim Speichern ablehnen, beim Listen ersetzen |
| 4 | #204 | P-EINFUHR: Einfuhr 5,95 statt 3,57 + Varianten-Anhebung AN → **Bump v1.34 → v1.35 bei #204** (nachgetragen 24.10.) |
| 1 | #205 | Preisprüfung: ohne AliExpress-Daten mit gespeichertem EK anheben |
| 2 | #203 | Mengen: Varianten-Dubletten bekommen Lager, kein falsches „ok“, Multi-Rabatt-Hinweis (stele-119) |
| 3 | #206 | Anhebung: Waisen überspringen, Dubletten zusammenfassen |
| 4 | #207 | K-011 automatisch angleichen bei höherem eBay-Preis → **Bump v1.35 → v1.36 bei #207** |
| — | #208 | *(zählt nicht — Versions-Nachtrag v1.36, Housekeeping)* |
| 1 | #209 | PR A: Einfuhr in allen Anzeigen (Einstellungen, Bestellungen, Bericht, Grenze 22.10.) |
| 2 | #210 | PR B: eBay-Preise automatisch in die App + Einzelartikel ohne AliExpress-Daten anheben |
| 3 | #211 | P-37: Suche-Tab über aliexpress.ds.text.search (502-Fix) |
| — | #212 | *(zählt nicht — nur temporäres Debug-Log, keine Verhaltensänderung)* |
| — | #213 | *(zählt nicht — nur temporäre Log-Probe (Squash-Commit „nur Log, temporär“))* |
| 4 | #214 | P-37b: Suche filtert per /sync, Sortierung + Relevanz in der App, Bewertung in % → **Bump v1.36 → v1.37 bei #214** (nachgetragen 25.10.) |
| 1 | #215 | Bildsuche „Gleiche Ware günstiger?“ + P-37 Rest |
| 2 | #216 | Punkt C: AliExpress-Artikelmerkmale speichern, nachladen, beim Listen an eBay |
| 3 | #218 | Multi-Rabatt 6 €/11 €: Sperre je Stück + alle Angebote neu senden |
| 4 | #217 | K-012: AliExpress-Tokens nie ins Log → **Bump v1.37 → v1.38 bei #217** (nachgetragen 27.10.) |
| — | #220 | *(zählt nicht — Versions-Nachtrag v1.37, Housekeeping)* |
| 1 | #219 | C2: Artikelmerkmale übersetzt in Live-Angebote ergänzen |
| 2 | #221 | Multi-Rabatt: laufende Aktion behält Startdatum (eBay 38260) |
| 3 | #222 | Multi-Rabatt: Update laufender Aktion mit SCHEDULED (eBay 38240) |
| 4 | #223 | Multi-Rabatt: aktive Aktion sicher ersetzen (eBay 38232) → **Bump v1.38 → v1.39 bei #223** (nachgetragen 27.10.) |
| 1 | #224 | Multi-Rabatt: alte Aktion beenden, wenn Mengenrabatt nicht lohnt (EU-Ware) |
| 2 | #225 | OFFEN 009: KI-Titel bereinigen, Versanddienst, Varianten-Dubletten beim Import |
| 3 | #226 | Versanddienst: Gegencheck eBay + AliExpress |
| — | #227 | *(zählt nicht — Versions-Nachtrag v1.39, Housekeeping)* |
| 4 | #228 | Merkmale live: Kategorie aus nächster Varianten-SKU → **Bump v1.39 → v1.40 bei #228** |
| 1 | #229 | MPN: AliExpress-ID in Live-Angeboten ersetzen |
| — | #230 | *(zählt nicht — Versions-Nachtrag v1.40, Housekeeping)* |
| 2 | #231 | Merkmale live: Kategorie aus GetItem |
| 3 | #232 | Import-Tab: stele-Nummer bei „Bereits importiert“ + Sprung in den Produkte-Tab |
| 4 | #233 | PRIO 1: englischer Titel (stele-245), KI-Titel nur bei titleFinal überspringen → **Bump v1.40 → v1.41 bei #233** |
| 1 | #234 | OFFEN 010: Ausnahmeliste Preisprüfung, Preissprung 15 %, AliExpress-Namen je SKU |
| 2 | #235 | K-016: AliExpress App-Secret ohne Klartext-Fallback |
| 3 | #236 | K-014 Schritt 2: Erwartet + Preisalarm nur gelistete Varianten mit eigenem VK |
| — | #237 | *(zählt nicht — Versions-Nachtrag v1.41, Housekeeping)* |
| 4 | #238 | OFFEN 013: „Ende“ nur nach eBay-Bestätigung, kein Doppel-Listen, zweite Bestätigung bei Verkäufen/Beobachtern → **Bump v1.41 → v1.42 bei #238** |
| — | #239 | *(nicht gemergt — geschlossen auf Inhaber-Wunsch, 220-Preise bleiben)* |
| — | #240 | *(zählt nicht — Versions-Nachtrag v1.42, Housekeeping)* |
| 1 | #241 | OFFEN 014: Artikel-VK auf angebotene Varianten übernehmen |
| 2 | #242 | OFFEN 017: Status bleibt listed, Produkte-Tab springt nicht, Pflichtfeld sichtbar |
| 3 | #243 | Knopf „Pflichtmerkmale prüfen“ im Produkte-Tab |
| 4 | #244 | ENTSCHEIDUNG 018: Kampagne 5 % je Anzeige (Marketing API) + neue Angebote automatisch → **Bump v1.42 → v1.43 bei #244** |
| — | #245 | *(zählt nicht — Versions-Nachtrag v1.43, Housekeeping)* |
| 1 | #246 | Stufenwechsel: verwaiste Varianten zählen beim Senden nicht als Fehler |
| 2 | #247 | Produkte-Tab: Kacheln anklickbar (Preisalarm / AliExpress nicht verfügbar …) |
| 3 | #248 | Produkte-Tab: Alle auswählen + Preise/Dubletten prüfen für Auswahl |
| 4 | #249 | AliExpress tot: deutschen Wortlaut erkennen (stele-150/229) → **Bump v1.43 → v1.44 bei #249** (nachgetragen 03.11.) |
| 1 | #250 | Bestellungen-Tab: Bestellnummer öffnet eBay-Bestellung in neuem Tab |
| 2 | #251 | Bestellungen-Tab: Retoure-Nummer mit eBay-Link + Retouren-Abruf repariert (IAF) |
| 3 | #252 | Bestellungen-Tab: Name, Telefon, Adresse einzeln kopieren |
| 4 | #253 | Bestellungen-Tab: Filter Retoure → **Bump v1.44 → v1.45 bei #253** (nachgetragen 03.11.) |
| 1 | #254 | Bestellungen-Tab: Kopieren neben Bestellnummer und Retoure |
| 2 | #255 | OFFEN 020: Gewinn-Anzeige nach Formel v2 + keine geratene Kategorie 79720 |
| 3 | #256 | OFFEN 022: Produkte-Tab „Ausgewählte löschen (n)“ mit Sperre + Sicherung |
| 4 | #257 | OFFEN 024: Anzeige-Rate 0 %/5 % – Kampagne bei eBay + Variantenpreise → **Bump v1.45 → v1.46 bei #257** (nachgetragen 03.11.) |
| — | #259 | *(zählt nicht — reine Doku: CLAUDE.md Regel 14)* |
| 1 | #258 | OFFEN 021: Knopf „Retoure-Workflow kopieren“ + editierbare Vorlage |
| 2 | #261 | OFFEN 025: eBay-Fehlertext bei Variantenpreisen + Fehlende Preise nachholen |
| — | #262 | *(zählt nicht — Versions-Nachtrag v1.46, Housekeeping)* |
| 3 | #260 | OFFEN 023: Varianten-Texte auf Deutsch (Import-Vorschau, Produkte-Tab) |
| 4 | #263 | Anzeige-Rate überall live (Karte, alle angezeigten, Massenaktion) → **Bump v1.46 → v1.47 bei #263** (nachgetragen 05.11.) |
| 1 | #264 | Werbung höchstens 5 %: Umschalter nur 0/2/3/5 % (Gesetz 72) |
| 2 | #265 | OFFEN 026: Größen-/Farb-Achse je Kategorie auf eBay-Pflichtnamen |
| 3 | #266 | OFFEN 026c: Größen-Werteliste verbindlich auch bei Taxonomy FREE_TEXT |
| 4 | #268 | OFFEN 030 Weg B: Knopf legt Versandrichtlinien je Herkunft an → **Bump v1.47 → v1.48 bei #268** (nachgetragen 05.11.) |
| 1 | #267 | OFFEN 029 + 030 Teil 1 + 2: Fußzeile, Lieferzeit, Lagerort und Versandrichtlinie je Herkunft |
| — | #269 | *(zählt nicht — Versions-Nachtrag v1.48, Housekeeping)* |
| 2 | #270 | Fix: Bestandsliste 502 (über 10 s) – Lesungen parallel |
| 3 | #271 | Fix: Bestandsliste/Ampel – Lagerort und Richtlinie aus dem richtigen Offer + GetItem-Fallback |
| 4 | #272 | Fix: Bestandsliste – Richtlinie per GetItem ergänzen (224/225/189) + 12 parallel → **Bump v1.48 → v1.49 bei #272** |
| 1 | #273 | K-017: Anzeige App ↔ eBay (Gebühr nach eBay-Kennzeichen, Zurücklesen, täglicher Abgleich, Karten-Gewinn = Erwartet) |
| 2 | #275 | Beschreibung v3 einfach (buildEbayHTMLLight neu, Fußzeile Versand/Rückgabe) |
| 3 | #276 | Beschreibung v3: Gemini-Stichpunkte "STICHWORT: Satz" |
| 4 | #277 | OFFEN 033: "Auswahl senken" (POST /products/variant-reprice) → **Bump v1.49 → v1.50 bei #277** (nachgetragen 07.11.) |
| 1 | #278 | OFFEN 033b: Mindestgewinn max(1,00; Ziel), gewinnOhneFaktor |
| 2 | #279 | Senk-Bericht: nicht angebotene Einträge als nichtBeiEbay |
| 3 | #280 | OFFEN 034: "Auswahl anheben" (direction up) |
| 4 | #281 | K-018 c1: Kassen-Faktor je Bestellung einmal + Senken ohne Faktor → **Bump v1.50 → v1.51 bei #281** (nachgetragen 07.11.) |
| 1 | #282 | OFFEN 035: Auswahl anheben auch unter Mindestgewinn, wenn der Gewinn steigt |
| — | #283 | *(zählt nicht — Versions-Nachtrag v1.51, Housekeeping)* |
| 2 | #284 | K-018 PR B: automatisch senken im Tages-Preislauf (Schalter) |
| 3 | #285 | OFFEN 030 4b: Standort Bestand umstellen |
| 4 | #286 | Nebenbefund 285: Beschreibungs-PUT nur nach Käuferpreis-Vergleich → **Bump v1.51 → v1.52 bei #286** (nachgetragen 08.11.) |
| 1 | #287 | Weg B Schritt 1: GET buyer-offer-prices (nur lesen) |
| 2 | #288 | Auto-Senken höchstens einmal je 20 h |
| — | #289 | *(zählt nicht — Versions-Nachtrag v1.52, Housekeeping)* |
| 3 | #290 | Dubletten-Knopf: stark abweichende EK (>15 %) nicht zusammenlegen (107/161) |
| 4 | #291 | Formel je Standort: eBay-Provision × 1,19 bei China-Standort → **Bump v1.52 → v1.53 bei #291** (nachgetragen 08.11.) |
| 1 | #292 | Beschreibung v4 „eine Seite“ (Schalter Default v3 = AUS) |
| 2 | #293 | Beschreibung v4: Titelleiste am ganzen Wort, Chips ohne Doppelungen |
| 3 | #296 | Fix 251: Preislauf ohne Ab-Preis – kleinster Varianten-Preis |
| 4 | #297 | Gewinn unter 1,00 € nur angebotene Varianten (Anzeige) → **Bump v1.53 → v1.54 bei #297** (nachgetragen 09.11.) |
| — | #294 | *(zählt nicht — Versions-Nachtrag v1.53, Housekeeping)* |
| 1 | #295 | Beschreibung v4: Chip „Kostenloser Versand“ |
| 2 | #299 | Alte Formel → zentrale Rechnung mit Standort-Faktor (Bestellungen, Lieferanten, Verhandlungsrechner) |
| 3 | #298 | Design S2: Pflicht-Daten P1–P7 mit Quelle (Migration pflicht_daten) |
| 4 | #300 | Käuferpreis auf Angebotsdaten heben (162/208) → **Bump v1.54 → v1.55 bei #300** (nachgetragen 09.11.) |
| 1 | #301 | Fix 251 Teil 2: AliExpress-Daten ohne Varianten-Preise = keine Daten |
| — | #302 | *(zählt nicht — Versions-Nachtrag v1.55, Housekeeping)* |
| 2 | #303 | S2-Folge: Übersetzungsliste P1 mit Titel-Abgleich + Maß aus Varianten |
| 3 | #304 | GELD-LOGIK: eBay-Fixgebühr gestaffelt 0,35/0,45 € nach Bestellwert |
| 4 | #305 | Fix: Listings-Tab 0 bei eBay-Fehler + Käuferpreis-Vorschau 162 Zeitlimit → **Bump v1.55 → v1.56 bei #305** (nachgetragen 17.11.) |
| 1 | #306 | AUFTRAG 048: Varianten-Angebot neu veröffentlichen (stele-208) |
| 2 | #307 | Fix 208: Offers vor erneutem Listen zurückziehen |
| 3 | #308 | Fix 208 Diagnose: eBay-Rohfehler loggen + generatedDescription änderbar |
| 4 | #309 | 050 P3: eBay-Grund aus parameters anzeigen (stele-208 nur Inlandsverkauf) → **Bump v1.56 → v1.57 bei #309** (nachgetragen 17.11.) |
| 1 | #311 | 050 P2: Lieferant tauschen |
| 2 | #312 | 050 P4: Pflicht-Daten-Vorschlag statt Stopp |
| 3 | #310 | 050 P1: Verkaufspreis je Variante (von Hand) |
| — | #313 | *(zählt nicht — Versions-Nachtrag v1.57, Housekeeping)* |
| 4 | #314 | 051: Mindestlager 2 (Lager < 2 oder unbekannt → eBay 0) + Schutz Lager-Zuordnung → **Bump v1.57 → v1.58 bei #314** |
| — | #315 | *(zählt nicht — Versions-Nachtrag v1.58, Housekeeping)* |
| 1 | #316 | 052: Varianten-Vorauswahl Mindestlager 2 |
| 2 | #318 | P-KATEGORIESATZ: 6 eBay-Kategorien in die Provisions-Tabelle |
| — | #319 | *(zählt nicht — reine Test-Anpassung: Datum im Test fest)* |
| 3 | #320 | P-BESCHREIBUNG: keine Marke, keine nicht angebotene Farbe im KI-Text |
| 4 | #322 | Nachzieh-Weg: nach dem Senden bei eBay zurücklesen (Fund 243) → **Bump v1.58 → v1.59 bei #322** |
| 1 | #321 | P-BESCHREIBUNG Teil 2: Marke nicht in Überschrift, Farbe-Zeile nur angebotene Varianten |
| — | #324 | *(zählt nicht — reine Doku: CLAUDE.md Regel 14 = Nr 172)* |
| — | #323 | *(zählt nicht — Versions-Nachtrag v1.59, Housekeeping)* |
| 2 | #327 | Vorschau Produkte-Tab: gesendeter VK statt alter Vorschlag |
| 3 | #325 | Merkmal ersetzen über Inventory-API (stele-259 Material) |
| 4 | #328 | P-KATEGORIESATZ 2: 66762 + 2917 = 14 % → **Bump v1.59 → v1.60 bei #328** |
| 1 | #326 | D4 Schritt A: Achsen-Namen bei eBay umbenennen |
| — | #329 | *(zählt nicht — Versions-Nachtrag v1.60, Housekeeping)* |
| 2 | #317 | P-MINDESTGEWINN: Gewinn ohne Rabatt ≥ 0,50 € (Alarm, Anheben nur mit Schalter) |
| 3 | #330 | K1: echter Ali-Versand in der Preisformel |
| 4 | #331 | Nachzieh-Weg: Beschreibung v4 je Produkt → **Bump v1.60 → v1.61 bei #331** |
| — | #332 | *(zählt nicht — Versions-Nachtrag v1.61, Housekeeping)* |
| 1 | #333 | v4 Inhalt-Fallback: Stichpunkte aus der bisherigen Beschreibung |
| 2 | #334 | v4 Fallback: widersprüchliche KI-Stichpunkte (Menge, Mehrweg/Einweg) ausblenden |
| 3 | #335 | P-2611-25B GPSR-PLZ: „PLZ Stadt“ aus der Adresse, sonst „PLZ fehlt“ + Knopf „PLZ suchen“ |
| 4 | #336 | GELD-LOGIK: „Auswahl senken“ von Hand optional bis Gesetz Nr 152 (0,50 €) → **Bump v1.61 → v1.62 bei #336** |
| 1 | #337 | P-2611-25E: Produkte-Tab auf-/zuklappbar + Knopf „Lagerort eintragen“ |
| — | #338 | *(zählt nicht — Versions-Nachtrag v1.62, Housekeeping)* |
| 2 | #339 | GELD-LOGIK: nach „Auswahl senken“ mit Nr 152 Preis halten (0,50 €) |
| — | #340 | *(zählt nicht — reine Doku)* |
| 3 | #341 | P-2911-26B f + P-3011-27A: Herkunft im Import wählen, nur SKUs aus diesem Lager speichern |
| 4 | #342 | P-3011-27D: Herkunft Deutschland → Versandrichtlinie „Versand aus Deutschland“ → **Bump v1.62 → v1.63 bei #342** |

Nachtrag 2026-10-01 (A-009): #90 bis #137 nachträglich anhand von `gh pr list --state merged` (Titel, Dateiliste, PR-Body) einzeln
eingeordnet; Reihenfolge = Merge-Zeitpunkt. Zählregel wörtlich wie oben: "zählt nicht" = reine Doku-/Test-/Kommentar-Änderung ohne
funktionale Änderung, Housekeeping, oder ein Zwischen-Merge in einen anderen PR-Branch. **#98** (Trockenlauf-Bericht + Doku + 11 Zeilen
Kommentar) zählt deshalb nicht; **#132** reine Doku; **#136** wurde nur in den PR-Branch von #135 gemergt (der Inhalt kam über #137 nach
main). **Grenzfälle, die wörtlich zählen:** #93 (neues Modul `gpsr-parser.ts` + Tests + Skripte, noch nicht in der App eingebunden) und
#131 (Prüfskript + reine Funktionen + Tests, nicht in der App). Nicht gemergt, daher nicht gezählt: #112 (offen), #123 (geschlossen).
*Strengere Lesart (nur Änderungen am App-Verhalten zählen, also #93/#131 NICHT): 41 statt 43 gezählte PRs seit #90 → v1.21, "3 von 4".
Die Entscheidung liegt beim Inhaber; hier gilt die wörtliche Lesart.* Gezählt: 43 PRs ab #90 plus Startwert 2 (#88, #89) = 45 = 11 × 4 + 1.

Nachtrag 2026-10-19: #172 bis #192 anhand von `gh api …/pulls` (Titel, Base-Branch, Dateiliste) eingeordnet. Die vier fälligen Sprünge
(#177, #181, #185, #189) wurden nie umgesetzt und werden hier in einem Schritt v1.28 → v1.32 nachgeholt. #173 zählt wörtlich (neue
Diagnose-Anzeige in der App, kein reines Doku-PR). *Lesart „erst ab #174 zählen“: dann Bumps bei #178/#182/#186/#190 → ebenfalls v1.32,
aber „2 von 4“.*

**→ Zähler: 0 von 4 seit v1.63** (nächster Bump beim 4. größeren PR). Nachtrag 01.12.: #340 Doku zählt nicht, #341 = 3, #342 = 4 von 4 → v1.63. Nachtrag 26.11.: #337 (vor #338 gemergt) = 1, #338 Housekeeping zählt nicht, #339 = 2. Nachtrag 25.11.: #336 = 4 von 4 → v1.62 (#332 Housekeeping zählt nicht; Reihenfolge = Merge-Zeitpunkt #333, #334, #335, #336). Nachtrag 23.11.: #331 = 4 von 4 → v1.61 (#329 Housekeeping zählt nicht; Reihenfolge = Merge-Zeitpunkt #326, #317, #330, #331). Nachtrag 21.11. abends: #328 = 4 von 4 → v1.60 (#324 Doku, #323 Housekeeping zählen nicht; #326 = 1). Nachtrag 21.11.: #322 = 4 von 4 → v1.59 (#315 Housekeeping, #319 reine Test-Anpassung zählen nicht; #322 vor #321 gemergt). Nachtrag 17.11. abends: #314 = 4 von 4 → v1.58 (#313 Housekeeping zählt nicht). Nachtrag 17.11.: zwei fällige Sprünge (#305, #309) in einem Schritt v1.55 → v1.57 nachgeholt; Reihenfolge = Merge-Zeitpunkt (#302 Housekeeping zählt nicht; #312 vor #310 gemergt). Nachtrag 09.11.: zwei fällige Sprünge (#297, #300) in einem Schritt v1.53 → v1.55 nachgeholt; Reihenfolge = Merge-Zeitpunkt (#294 Housekeeping zählt nicht; #295 wurde 17 s vor #294 gemergt). Nachtrag 08.11. abends: #291 = 4 von 4 → v1.53 (#289 Housekeeping zählt nicht; #290 war im Zähler vergessen). Nachtrag 08.11.: #286 = 4 von 4 → v1.52 (#283 Housekeeping zählt nicht). Nachtrag 07.11.: zwei fällige Sprünge (#277, #281) in einem Schritt v1.49 → v1.51 nachgeholt; Reihenfolge = Merge-Zeitpunkt. Nachtrag 05.11. abends: #272 = 4 von 4 → v1.49 (#269 Housekeeping zählt nicht). Nachtrag 05.11.: zwei fällige Sprünge (#263, #268) in einem Schritt v1.46 → v1.48 nachgeholt; Reihenfolge = Merge-Zeitpunkt (#262 Housekeeping zählt nicht; #260 nach #262 gemergt). Nachtrag 03.11.: drei fällige Sprünge (#249, #253, #257) in einem Schritt v1.43 → v1.46 nachgeholt; Reihenfolge = Merge-Zeitpunkt (#259 vor #258). Reihenfolge = Merge-Zeitpunkt (#218 vor #217, #220 vor #219). *Lesart #212/#213 wie oben. Lesart „#221–#223 sind Folge-Fixes eines Themas und zählen nur einmal“: dann v1.38 und „4 von 4“ — Entscheidung beim Inhaber; hier wörtlich (eigenständige Bugfix-PRs, wie #205/#206).*

Vorherige Bump-Historie (zur Nachvollziehbarkeit, danach hier löschen wenn zu lang):
- v1.4 → v1.5: PR #45 (P-92 Kandidatenliste), #46 (SOFORT-Fix Zoll-Preis stele-93), #47 (P-27/P-28 Dauerlösung), #48 (Sicherheitspuffer + relative Preisprüfungs-Anzeige)
- v1.5 → v1.6: PR #49 (P-90 Workflow-kopieren-Button + 4 Bestellkarten-Lücken), #50 (Sicherheitspuffer vom Import-Preisvorschlag getrennt + Mindestgewinn-Auswahl), #51 (P-93 Verfügbarkeits-Monitor), #52 (P-93 zweite Funktion — Dateinamensschema AliExpress-Rechnungen)
- v1.6 → v1.7: PR #63, #64, #65, #66
- v1.7 → v1.8: PR #67, #68, #69, #70
- v1.8 → v1.9: PR #77, #78 (siehe Tabelle oben)
- v1.9 → v1.10: PR #79, #81, #82, #83 (siehe Tabelle oben)
- v1.10 → v1.11: PR #84, #85, #86, #87 (siehe Tabelle oben)
- v1.11 → v1.12: PR #88, #89, #90, #91 (siehe Tabelle oben)
- v1.12 → v1.13: PR #92, #93, #94, #95 (siehe Tabelle oben)
- v1.13 → v1.14: PR #96, #97, #99, #100 (siehe Tabelle oben)
- v1.14 → v1.15: PR #101, #102, #103, #104 (siehe Tabelle oben)
- v1.15 → v1.16: PR #105, #106, #107, #108 (siehe Tabelle oben)
- v1.16 → v1.17: PR #109, #110, #111, #114 (siehe Tabelle oben)
- v1.17 → v1.18: PR #115, #113, #116, #117 (siehe Tabelle oben)
- v1.18 → v1.19: PR #118, #119, #120, #121 (siehe Tabelle oben)
- v1.19 → v1.20: PR #122, #124, #125, #126 (siehe Tabelle oben)
- v1.20 → v1.21: PR #127, #128, #129, #130 (siehe Tabelle oben)
- v1.21 → v1.22: PR #133, #134, #135, #131 (siehe Tabelle oben)
- v1.22 → v1.23: PR #137, #139, #140, #141 (siehe Tabelle oben)
- v1.23 → v1.24: PR #143, #144, #145, #147 (siehe Tabelle oben)
- v1.24 → v1.25: PR #148, #152, #153, #154 (siehe Tabelle oben)
- v1.25 → v1.26: PR #156, #157, #158, #160 (siehe Tabelle oben)
- v1.26 → v1.27: PR #161, #163, #164, #165 (siehe Tabelle oben)
- v1.27 → v1.28: PR #167, #169, #170, #171 (siehe Tabelle oben)
- v1.28 → v1.29: PR #173, #174, #175, #177 (nachgetragen 19.10.)
- v1.29 → v1.30: PR #178, #179, #180, #181 (nachgetragen 19.10.)
- v1.30 → v1.31: PR #182, #183, #184, #185 (nachgetragen 19.10.)
- v1.31 → v1.32: PR #186, #187, #188, #189 (nachgetragen 19.10.)
- v1.32 → v1.33: PR #190, #191, #192, #193
- v1.33 → v1.34: PR #194, #196, #198, #199
- v1.34 → v1.35: PR #200, #201, #202, #204 (nachgetragen 24.10.)
- v1.35 → v1.36: PR #205, #203, #206, #207
- v1.36 → v1.37: PR #209, #210, #211, #214 (nachgetragen 25.10.)
- v1.37 → v1.38: PR #215, #216, #218, #217 (nachgetragen 27.10.)
- v1.38 → v1.39: PR #219, #221, #222, #223 (nachgetragen 27.10.)
- v1.39 → v1.40: PR #224, #225, #226, #228
- v1.40 → v1.41: PR #229, #231, #232, #233
- v1.41 → v1.42: PR #234, #235, #236, #238
- v1.42 → v1.43: PR #241, #242, #243, #244
- v1.43 → v1.44: PR #246, #247, #248, #249 (nachgetragen 03.11.)
- v1.44 → v1.45: PR #250, #251, #252, #253 (nachgetragen 03.11.)
- v1.45 → v1.46: PR #254, #255, #256, #257 (nachgetragen 03.11.)
- v1.46 → v1.47: PR #258, #261, #260, #263 (nachgetragen 05.11.)
- v1.47 → v1.48: PR #264, #265, #266, #268 (nachgetragen 05.11.)
- v1.48 → v1.49: PR #267, #270, #271, #272
- v1.49 → v1.50: PR #273, #275, #276, #277 (nachgetragen 07.11.)
- v1.50 → v1.51: PR #278, #279, #280, #281 (nachgetragen 07.11.)
- v1.51 → v1.52: PR #282, #284, #285, #286 (nachgetragen 08.11.)
- v1.52 → v1.53: PR #287, #288, #290, #291 (nachgetragen 08.11.)
- v1.53 → v1.54: PR #292, #293, #296, #297 (nachgetragen 09.11.)
- v1.54 → v1.55: PR #295, #299, #298, #300 (nachgetragen 09.11.)
- v1.55 → v1.56: PR #301, #303, #304, #305 (nachgetragen 17.11.)
- v1.56 → v1.57: PR #306, #307, #308, #309 (nachgetragen 17.11.)
- v1.57 → v1.58: PR #311, #312, #310, #314
- v1.58 → v1.59: PR #316, #318, #320, #322
- v1.59 → v1.60: PR #321, #327, #325, #328
- v1.60 → v1.61: PR #326, #317, #330, #331
- v1.61 → v1.62: PR #333, #334, #335, #336
- v1.62 → v1.63: PR #337, #339, #341, #342

## Bestellabwicklungs-Workflow-Text (Regel seit P-94, 2026-08-31)

Der Text für den "Workflow kopieren"-Button (Bestellungen-Tab) liegt seit P-94 nicht mehr fest
im Code, sondern editierbar in der DB (`app_settings`, Key `workflow_template`) und im
Einstellungen-Tab pflegbar. Startinhalt/Fallback: `packages/web/src/shared/workflow-template.ts`
(`DEFAULT_WORKFLOW_TEMPLATE`).

**Feste Regel bei jeder künftigen Aktualisierung dieses Texts (auch für Dich als Claude Code):**
neue Version immer gegen die vorherige vergleichen, nur ergänzen/verbessern, niemals bestehende
Punkte einfach löschen. Grundstruktur (Rolle, Schritte 1-6, Effizienz-Hinweis) bleibt erhalten.

## Verifikations- & Archivierungs-Workflow (Regel seit 2026-09-08)

Bei jeder Bug-Untersuchung / jedem Fix, unabhängig vom Themenbereich:

- Erfolgsmeldungen (eigene oder von Sub-Agents) nie ungeprüft übernehmen — Diff lesen,
  Tests/Typecheck selbst laufen lassen, nach einem Deploy den tatsächlichen Live-Zustand
  unabhängig prüfen (Browser: App-Seite, eBay-Seite, Netzwerk-Requests, Konsole;
  Render-Deploy-/App-Logs). Eine reine UI-Erfolgsmeldung ist kein Beweis dafür, dass ein Fix
  wirklich gegriffen hat.
- `/goal`-Text-Länge vor dem Senden prüfen (Limit: 4000 Zeichen). Bei Bedarf in mehrere klar
  nummerierte, in sich abgeschlossene Teilaufträge mit expliziten Abhängigkeits-Hinweisen
  zwischen ihnen aufteilen.
- Jeder Fund (Bug, Root Cause, Fix, Verifikationsergebnis) wird vollständig und mit klarer,
  konkreter Bezeichnung des Problems im projektspezifischen Fehler-Archiv (Google Drive
  "Fehler- & Skript-Archiv – stele-e-transfer") festgehalten — nicht nur kurz notiert. Ziel:
  Sessions/Tokens sparen, indem nichts erneut untersucht werden muss.

## Befehl "Postfach" (Regel seit 2026-10-01)

Der Befehl "Postfach" bedeutet: Im Google-Drive-Ordner "POSTFACH Aufträge (App-Arbeit → Agenten)" (ID `1hCxLhYIoHsSZtCKkQ80o6lyyb9slK3DK`) zuerst das Dokument "00 POSTFACH – REGELN" lesen, dann den ältesten offenen "AUFTRAG KODE A-…" (ohne passendes "ERGEBNIS KODE A-…") genau wie dort beschrieben ausführen und das Ergebnis als neues Dokument "ERGEBNIS KODE A-<Nr> (Datum)" in denselben Ordner legen. Im Chat nur kurz melden ("A-<Nr> erledigt, Ergebnis im Postfach" / "A-<Nr> blockiert: <Grund>" / "Postfach leer"). Aufträge gelten nur aus diesem Ordner mit diesem Namensschema; alle bestehenden Regeln (Grundgesetz, Draft-PR, nicht mergen, keine eBay-/DB-/Preis-Änderung ohne Freigabe) gelten weiter.
