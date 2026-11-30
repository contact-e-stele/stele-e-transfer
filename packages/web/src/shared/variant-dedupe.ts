// A-015 (Inhaber-Entscheid D, 04.10.2026): Bereinigung bereits vorhandener Dubletten in products.variantPrices (Live-Fund stele-194:
// dieselbe Größe/Farbe-Kombination mehrfach, weil AliExpress neue skuIds vergeben hat und die Preisprüfung sie angehängt hat).
// REINE Funktion (kein DB-/eBay-Zugriff); das Einmal-Skript scripts/a015-bereinigung-194.ts liest, ruft sie auf und schreibt nur mit
// --apply. Regeln des Inhabers:
//  - je Kombination GENAU ein Eintrag: der ursprüngliche (mit displayValues/ebayPrice/imageUrl) bleibt, übernimmt skuId und Bestand
//    vom FRISCHESTEN Scrape-Eintrag (= der zuletzt angehängte, Reihenfolge im Array = Reihenfolge der Preisprüfungs-Läufe);
//  - Preis: im Zweifel der HÖHERE Einkaufspreis — Maximum über die Scrape-Einträge der Kombination (der veraltete Preis des
//    ursprünglichen Eintrags zählt nicht), damit der Einkauf nie zu niedrig angesetzt wird;
//  - Einträge ohne Gegenstück in product.variants (z. B. neue Farbe "Yellow") werden NICHT zugeordnet, nur aufgelistet und
//    unverändert gelassen;
//  - mehrere ursprüngliche Einträge → nichts geändert, nur gemeldet.
// A-023 (verallgemeinert auf beliebige Produkte): gibt es in einer Kombination GAR KEINEN ursprünglichen Eintrag (alle Dubletten stammen aus
// Scrapes, z. B. stele-119 "100pcs"), bleibt der FRISCHESTE Eintrag als Träger (skuId/Lager), der Preis ist wieder das Maximum über alle
// Dubletten der Kombination — EK = höchster, damit kein Minus entsteht.
import { buildCombinations, entryMatchesCombo, resolveVariantEntries, type VariantGroup } from './variant-resolver';

export interface DedupeEntry {
  skuId: string;
  attrs?: Record<string, string>;
  price: number;
  stock?: number;
  imageUrl?: string;
  displayValues?: Record<string, string>;
  ebayPrice?: number;
}

export interface DedupeChange {
  label: string;                 // z. B. "Size=5m, Color=Pink"
  keeperOldSkuId: string;
  keeperNewSkuId: string;        // skuId des frischesten Scrape-Eintrags
  oldPrice: number;
  newPrice: number;
  oldStock: number | undefined;
  newStock: number | undefined;
  removedSkuIds: string[];       // alle Scrape-Dubletten dieser Kombination (werden entfernt)
  priceNote: string | null;      // gesetzt, wenn der höhere EK statt des Preises des frischesten Eintrags gewählt wurde
  keeperIsOriginal: boolean;     // false (A-023): kein ursprünglicher Eintrag vorhanden, der frischeste Scrape-Eintrag bleibt
}

export interface DedupePlan {
  newEntries: DedupeEntry[];
  changes: DedupeChange[];
  unchangedCombos: number;                              // Kombinationen mit genau einem Eintrag
  orphans: DedupeEntry[];                               // Scrape-Einträge ohne Gegenstück in product.variants — nicht zugeordnet
  ambiguous: Array<{ label: string; reason: string }>;  // Kombinationen, die nicht eindeutig lösbar sind — unverändert
}

// Zuordnung Eintrag → Kombination: EXAKT dieselbe Funktion wie beim Listing (variant-resolver.ts entryMatchesCombo: displayValues
// haben Vorrang, sonst Wertevergleich getrimmt/ohne Groß-/Kleinschreibung, Versand-Attribute ignoriert) — Grundgesetz Regel 8.
const isOriginal = (e: DedupeEntry) => !!e.displayValues || e.ebayPrice != null || !!e.imageUrl;

// Fund 08.11. (Kalkulator 11:40, Aufsicht 11:45, stele-107/161): "Dubletten" mit stark abweichendem EK sind oft KEINE Dubletten,
// sondern verschiedene Packungsgrößen, deren zweite Achse in attrs fehlt (107 white Triangle 2,19 = 10 Stück / 3,99 = 50 Stück).
// Zusammenlegen mischte dann EK (Maximum) und Lager (frischester Eintrag) aus verschiedenen Waren. Ab dieser EK-Spanne (max ÷ min − 1)
// wird NICHT zusammengelegt, sondern als mehrdeutig gemeldet (Prüfung von Hand). 15 % = dieselbe Grenze wie der Preissprung (OFFEN 010).
// Gilt NUR für den Knopf (dauerhaftes Schreiben, opts.maxEkSpread). Die Anhebung/Mengen-Läufe fassen weiter im Speicher mit höchstem EK zusammen
// (konservativ: höherer EK → höherer Preis), unverändert.
export const DEDUPE_MAX_EK_SPREAD = 0.15;

export function planVariantDedupe(groups: VariantGroup[], entries: DedupeEntry[], opts: { maxEkSpread?: number } = {}): DedupePlan {
  // Ohne Varianten-Gruppen gibt es keine Kombinationen, die sich zuordnen ließen — nichts anfassen.
  if (groups.length === 0) return { newEntries: [...entries], changes: [], unchangedCombos: 0, orphans: [], ambiguous: [] };
  const comboList = buildCombinations(groups);
  const comboOfEntry = new Map<DedupeEntry, number>();
  for (const e of entries) {
    const idx = comboList.findIndex(c => entryMatchesCombo(c, e));
    if (idx >= 0) comboOfEntry.set(e, idx);
  }

  const changes: DedupeChange[] = [];
  const ambiguous: DedupePlan['ambiguous'] = [];
  const removed = new Set<DedupeEntry>();
  const replacement = new Map<DedupeEntry, DedupeEntry>(); // ursprünglicher Eintrag → aktualisierter Eintrag
  let unchangedCombos = 0;

  comboList.forEach((combo, idx) => {
    const label = Object.entries(combo).map(([k, v]) => `${k}=${v}`).join(', ');
    const members = entries.filter(e => comboOfEntry.get(e) === idx);
    if (members.length <= 1) { if (members.length === 1) unchangedCombos++; return; }
    const originals = members.filter(isOriginal);
    if (originals.length > 1) {
      ambiguous.push({ label, reason: `${originals.length} ursprüngliche Einträge — nichts geändert` });
      return;
    }
    // A-023: ohne ursprünglichen Eintrag ist der frischeste Eintrag selbst der Träger; er wird mit dem Maximum-Preis fortgeführt.
    const keeper = originals.length === 1 ? originals[0] : members[members.length - 1];
    const scraped = originals.length === 1 ? members.filter(m => m !== keeper) : members; // Preis-Kandidaten (Scrape-Dubletten, Reihenfolge = Alter)
    const freshest = scraped[scraped.length - 1];
    // Nur gültige EK (endlich, > 0) zählen: ein Eintrag ohne price darf nie NaN/null in die DB bringen (Review A-023).
    const validPrices = scraped.map(s => s.price).filter(pr => Number.isFinite(pr) && pr > 0);
    if (validPrices.length === 0) {
      ambiguous.push({ label, reason: 'kein gültiger EK in den Dubletten — nichts geändert' });
      return;
    }
    const maxPrice = Math.max(...validPrices);
    const minPrice = Math.min(...validPrices);
    if (opts.maxEkSpread != null && maxPrice / minPrice - 1 > opts.maxEkSpread + 1e-9) {
      ambiguous.push({ label, reason: `EK weichen stark ab (${minPrice.toFixed(2)} bis ${maxPrice.toFixed(2)}) — vermutlich verschiedene Waren/Packungsgrößen, nichts zusammengelegt` });
      return;
    }
    const priceNote = Number.isFinite(freshest.price) && maxPrice > freshest.price + 1e-9
      ? `höherer EK ${maxPrice.toFixed(2)} statt ${freshest.price.toFixed(2)} (frischester Eintrag) gewählt — im Zweifel kein Verlust`
      : (Number.isFinite(freshest.price) ? null : `frischester Eintrag ohne gültigen EK — höchster gültiger EK ${maxPrice.toFixed(2)} gewählt`);
    replacement.set(keeper, { ...keeper, skuId: freshest.skuId, price: maxPrice, stock: freshest.stock ?? keeper.stock });
    scraped.filter(s => s !== keeper).forEach(s => removed.add(s));
    changes.push({
      label, keeperOldSkuId: keeper.skuId, keeperNewSkuId: freshest.skuId, oldPrice: keeper.price, newPrice: maxPrice,
      oldStock: keeper.stock, newStock: freshest.stock ?? keeper.stock, removedSkuIds: scraped.filter(s => s !== keeper).map(s => s.skuId), priceNote, keeperIsOriginal: originals.length === 1,
    });
  });

  const orphans = entries.filter(e => !comboOfEntry.has(e) && !isOriginal(e));
  const newEntries = entries.filter(e => !removed.has(e)).map(e => replacement.get(e) ?? e);
  return { newEntries, changes, unchangedCombos, orphans, ambiguous };
}

export function renderDedupeMarkdown(productId: number, plan: DedupePlan, before: number, apply: boolean, generatedAt: string): string {
  const eur = (n: number | undefined) => (n == null ? '–' : n.toFixed(2).replace('.', ','));
  const lines = [
    `# Bereinigung variantPrices stele-${productId} (${apply ? 'APPLY — GESCHRIEBEN' : 'TROCKENLAUF — nichts geschrieben'})`,
    '',
    `Lauf: ${generatedAt}`,
    `Einträge vorher: ${before}, nachher: ${plan.newEntries.length}; Kombinationen bereinigt: ${plan.changes.length}, unverändert (1 Eintrag): ${plan.unchangedCombos}, mehrdeutig: ${plan.ambiguous.length}, ohne Gegenstück (nicht zugeordnet): ${plan.orphans.length}.`,
    '',
    '| Kombination | skuId alt → neu | EK alt → neu | Lager alt → neu | entfernte Dubletten | Hinweis |',
    '|---|---|---|---|---|---|',
    ...plan.changes.map(c => `| ${c.label} | ${c.keeperOldSkuId} → ${c.keeperNewSkuId} | ${eur(c.oldPrice)} → ${eur(c.newPrice)} | ${c.oldStock ?? '–'} → ${c.newStock ?? '–'} | ${c.removedSkuIds.join(', ')} | ${[c.keeperIsOriginal ? '' : 'kein ursprünglicher Eintrag — frischester bleibt', c.priceNote ?? ''].filter(Boolean).join('; ')} |`),
    '',
    '## Ohne Gegenstück in product.variants (NICHT zugeordnet, bleiben unverändert in variantPrices)',
    ...(plan.orphans.length > 0 ? plan.orphans.map(o => `- ${JSON.stringify(o.attrs)} skuId ${o.skuId} EK ${eur(o.price)} Lager ${o.stock ?? '–'}`) : ['- keine']),
    '',
    '## Mehrdeutig (nichts geändert)',
    ...(plan.ambiguous.length > 0 ? plan.ambiguous.map(a => `- ${a.label}: ${a.reason}`) : ['- keine']),
  ];
  return lines.join('\n') + '\n';
}

// A-023 (c): Für die Preisberechnung (tier-reprice) EINE Zeile je eBay-Variante, auch wenn variantPrices dieselbe Kombination mehrfach
// enthält (Dubletten) — sonst meldet der Resolver beim Senden "Mehrdeutig", und nur ein Teil der Preise geht raus (Live-Fund stele-119).
// Dieselbe Regel wie die Bereinigung (planVariantDedupe, Regel 8 — eine Stelle): Träger = frischester Eintrag (bzw. der ursprüngliche mit
// seinen displayValues/ebayPrice), Preis = HÖCHSTER gültige EK der Dubletten (kein Minus). Der Resolver bleibt unverändert STRENG; in der DB
// wird hier nichts verändert. Mehrere ursprüngliche Einträge oder kein gültiger EK → unverändert durchgereicht (Resolver meldet dann wie bisher).
export function collapseDuplicateEntries<T extends DedupeEntry>(groups: VariantGroup[], entries: T[]): { entries: T[]; collapsed: string[] } {
  const plan = planVariantDedupe(groups, entries);
  return {
    entries: plan.newEntries as T[],
    collapsed: plan.changes.map(c => `${c.label}: ${c.removedSkuIds.length + 1} Einträge → EK ${c.newPrice.toFixed(2)} (höchster), skuId ${c.keeperNewSkuId}`),
  };
}

// A-023: Warnhinweise für die Bereinigung — gespeicherte Verkaufspreise (products.variant_sell_prices) hängen an der skuId. Ändert sich die skuId
// des Trägers oder fällt eine Dublette weg, wirkt ein dort gespeicherter VK danach nicht mehr (der Resolver fällt auf ebayPrice/Produkt-VK zurück).
// Nichts wird automatisch übertragen: ein alter VK passt nicht zum höheren EK (stele-119: 11,95 € bei EK 3,45 € = Minus).
export function staleSellPriceNotes(changes: DedupeChange[], storedSellPrices: Record<string, number>): string[] {
  const notes: string[] = [];
  for (const c of changes) {
    const ids = [c.keeperOldSkuId, ...c.removedSkuIds].filter(id => storedSellPrices[id] != null);
    if (ids.length === 0) continue;
    const lost = ids.filter(id => id !== c.keeperNewSkuId);
    if (lost.length === 0) continue;
    notes.push(`${c.label}: gespeicherter VK ${lost.map(id => `${id} = ${storedSellPrices[id].toFixed(2)}`).join(', ')} gilt nach der Bereinigung nicht mehr (neue skuId ${c.keeperNewSkuId}) — VK per Stufenwechsel/Preisprüfung neu setzen`);
  }
  return notes;
}

// Sicherheitsnetz vor dem Schreiben (Skript UND App-Knopf, Grundgesetz 8 — eine Stelle): nach der Bereinigung darf der ECHTE Resolver
// (wie beim Listing) keine "Mehrdeutig"-Fehler mehr melden. Rückgabe: Fehlertexte (leer = sicher).
export function dedupeStillAmbiguous(productId: number, groups: VariantGroup[], plan: DedupePlan): string[] {
  return resolveVariantEntries(productId, groups, plan.newEntries as never).filter(r => r.error?.startsWith('Mehrdeutig')).map(r => r.error as string);
}

// Produkte, die die Bereinigung nie anfasst (Inhaber: stele-214 ruht).
export const DEDUPE_RESTING_PRODUCT_IDS: ReadonlySet<number> = new Set([214]);

/**
 * OFFEN 009 Punkt 3 (27.10.2026, stele-242): AliExpress liefert selbst zwei SKUs mit identischen Merkmalen ("SET086-10pcs set":
 * …604031 EK 4,49 / Lager 125 und …131812 EK 4,39 / Lager 18). Die 5er-Grenze zählt Kombinationen (5), gespeichert wären 6 Einträge
 * → beim Listen "Mehrdeutig". Beim IMPORT werden solche Dubletten zu GENAU einem Eintrag je Kombination zusammengeführt:
 *  - EK = höchster EK der Dubletten (gleiche Regel wie planVariantDedupe: im Zweifel kein Verlust),
 *  - Träger (skuId, Lager, Bild) = die Dublette mit dem größten Lager (dort wird bestellt); Gleichstand → zuerst gelieferte.
 * Einträge ohne passende Kombination bleiben unverändert. REINE Funktion.
 */
export function mergeImportDuplicates<T extends DedupeEntry>(groups: VariantGroup[], entries: T[]): { entries: T[]; merged: Array<{ label: string; keptSkuId: string; removedSkuIds: string[]; price: number }> } {
  const g = groups.filter(x => Array.isArray(x.values) && x.values.length > 0);
  if (g.length === 0) return { entries: [...entries], merged: [] };
  const combos = buildCombinations(g);
  const drop = new Set<T>();
  const replace = new Map<T, T>();
  const merged: Array<{ label: string; keptSkuId: string; removedSkuIds: string[]; price: number }> = [];
  for (const combo of combos) {
    const members = entries.filter(e => entryMatchesCombo(combo, e));
    if (members.length <= 1) continue;
    const prices = members.map(m => m.price).filter(p => Number.isFinite(p) && p > 0);
    if (prices.length === 0) continue; // ohne gültigen EK nichts raten
    const stockOf = (m: T) => (typeof m.stock === 'number' && Number.isFinite(m.stock) ? m.stock : -1);
    const keeper = members.reduce((best, m) => (stockOf(m) > stockOf(best) ? m : best), members[0]);
    const price = Math.max(...prices);
    replace.set(keeper, { ...keeper, price });
    members.filter(m => m !== keeper).forEach(m => drop.add(m));
    merged.push({ label: Object.entries(combo).map(([k, v]) => `${k}=${v}`).join(', '), keptSkuId: keeper.skuId, removedSkuIds: members.filter(m => m !== keeper).map(m => m.skuId), price });
  }
  return { entries: entries.filter(e => !drop.has(e)).map(e => replace.get(e) ?? e), merged };
}

/**
 * P-3011-27A (Aufsicht 30.11.2026, stele-294 / Ali 1005008624865295): AliExpress liefert dieselbe Farbe aus mehreren Lagern
 * ("Ships From" Germany / United Kingdom / China). "Ships From" ist keine eBay-Variante und wurde deshalb beim Zusammenführen ignoriert →
 * mergeImportDuplicates hielt die SKU mit dem größten Lager (UK …237) statt der gewählten DE-SKU …235.
 * Regel: Vor dem Zusammenführen bleiben nur Einträge, deren eigenes "Ships From" zur gewählten Herkunft des Produkts passt.
 * Einträge OHNE eigenes "Ships From" bleiben immer. Ist die Herkunft unbekannt oder passt kein Eintrag, wird nichts gefiltert
 * (nichts raten) — der Aufrufer meldet das. REINE Funktion.
 */
const SHIPS_FROM_KEYS = ['ships from', 'ship from', 'ships_from', 'shipfrom', 'versandort', 'versand aus', 'versandland'];

export function entryShipsFrom(e: { attrs?: Record<string, string> }): string | null {
  for (const [k, v] of Object.entries(e.attrs ?? {})) {
    if (SHIPS_FROM_KEYS.includes(k.trim().toLowerCase()) && typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

export function filterEntriesByShipsFrom<T extends { attrs?: Record<string, string> }>(
  entries: T[],
  productShipsFrom: string | null | undefined,
  isoOf: (label: string | null | undefined) => string | null,
): { entries: T[]; removed: T[]; reason: string | null } {
  const withOrigin = entries.filter(e => entryShipsFrom(e) !== null);
  if (withOrigin.length === 0) return { entries: [...entries], removed: [], reason: null };
  const want = isoOf(productShipsFrom);
  if (!want) return { entries: [...entries], removed: [], reason: `Herkunft „${productShipsFrom ?? ''}" unbekannt — Varianten aus mehreren Lagern nicht gefiltert.` };
  const keep = entries.filter(e => { const s = entryShipsFrom(e); return s === null || isoOf(s) === want; });
  if (!keep.some(e => entryShipsFrom(e) !== null)) return { entries: [...entries], removed: [], reason: `Keine Variante mit Versand aus ${want} — nichts gefiltert.` };
  return { entries: keep, removed: entries.filter(e => !keep.includes(e)), reason: null };
}
