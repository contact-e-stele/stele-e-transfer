// D4 Schritt A (ENTSCHEIDUNG INHABER 21.11.2026 11:16 Y, AUFSICHT 12:10 Punkt 3): Achsen-NAMEN der Varianten bei eBay umbenennen
// (z. B. „Number of Pcs“ → „Menge“, „Varianten“ → „Farbe“). WERTE bleiben unverändert (Werte mit Verkäufen darf eBay nicht ändern).
// Reine Planung (Grundgesetz 2): aus Gruppe + Items die neuen Dokumente bauen, Konflikte erkennen. Kein Netz.

export type AspectMap = Record<string, string[]>;
export interface GroupDoc { aspects?: AspectMap; variantSKUs?: string[]; variesBy?: { aspectsImageVariesBy?: string[]; specifications?: Array<{ name?: string; values?: string[] }> }; [k: string]: unknown }

export interface AxisRenamePlan { ok: boolean; error?: string; renames: Array<{ von: string; nach: string }>; group?: GroupDoc }

const norm = (s: string) => s.trim().toLowerCase();

/** Neue Gruppe mit umbenannten Achsen. Fehler: Achse unbekannt, Zielname schon Achse oder Artikelmerkmal (eBay 25013), leerer Name. */
export function planGroupAxisRename(group: GroupDoc, renames: Record<string, string>): AxisRenamePlan {
  const specs = group.variesBy?.specifications ?? [];
  const names = specs.map(s => String(s.name ?? ''));
  const out: Array<{ von: string; nach: string }> = [];
  for (const [vonRaw, nachRaw] of Object.entries(renames)) {
    const von = names.find(n => norm(n) === norm(vonRaw));
    const nach = String(nachRaw ?? '').trim();
    if (!von) return { ok: false, renames: [], error: `Achse „${vonRaw}“ gibt es nicht (vorhanden: ${names.join(', ') || '–'})` };
    if (!nach) return { ok: false, renames: [], error: `neuer Name für „${von}“ ist leer` };
    if (von === nach) continue;
    if (names.some(n => n !== von && norm(n) === norm(nach))) return { ok: false, renames: [], error: `„${nach}“ ist schon eine andere Achse` };
    if (Object.keys(group.aspects ?? {}).some(k => norm(k) === norm(nach))) return { ok: false, renames: [], error: `„${nach}“ ist schon Artikelmerkmal der Gruppe (eBay 25013) – erst dort entfernen` };
    out.push({ von, nach });
  }
  if (out.length === 0) return { ok: true, renames: [], group };
  const map = new Map(out.map(r => [r.von, r.nach]));
  const g: GroupDoc = structuredClone(group);
  g.variesBy = {
    ...(g.variesBy ?? {}),
    specifications: specs.map(s => ({ ...s, name: map.get(String(s.name ?? '')) ?? s.name })),
    aspectsImageVariesBy: (g.variesBy?.aspectsImageVariesBy ?? []).map(n => map.get(n) ?? n),
  };
  return { ok: true, renames: out, group: g };
}

/** Item-Merkmale: alter Schlüssel → neuer Schlüssel. keepOld=true (Phase 1) lässt den alten zusätzlich stehen. Werte unverändert. */
export function renameItemAspects(aspects: AspectMap | undefined, renames: Array<{ von: string; nach: string }>, keepOld: boolean): AspectMap {
  const out: AspectMap = { ...(aspects ?? {}) };
  for (const { von, nach } of renames) {
    const key = Object.keys(out).find(k => norm(k) === norm(von));
    if (!key) continue;
    out[nach] = out[key];
    if (!keepOld && key !== nach) delete out[key];
  }
  return out;
}

// Variantenwerte umbenennen (Inhaber 07.12.2026 17:03: „ja 299 Wert „3 Ebenen“ statt „3-layer““). Nur Werte OHNE Verkäufe –
// eBay lehnt das Ändern verkaufter Varianten-Werte ab. Reine Planung, kein Netz.
export interface ValueRenamePlan { ok: boolean; error?: string; achse?: string; renames: Array<{ von: string; nach: string }>; groupBoth?: GroupDoc; groupNew?: GroupDoc }

/** Gruppe in zwei Stufen: groupBoth (alte + neue Werte, damit kein Item auf einen fehlenden Wert zeigt) und groupNew (nur neue). */
export function planGroupValueRename(group: GroupDoc, achseRaw: string, renames: Record<string, string>): ValueRenamePlan {
  const specs = group.variesBy?.specifications ?? [];
  const idx = specs.findIndex(s => norm(String(s.name ?? '')) === norm(achseRaw));
  if (idx < 0) return { ok: false, renames: [], error: `Achse „${achseRaw}“ gibt es nicht (vorhanden: ${specs.map(s => s.name).join(', ') || '–'})` };
  const achse = String(specs[idx].name);
  const values = (specs[idx].values ?? []).map(String);
  const out: Array<{ von: string; nach: string }> = [];
  for (const [vonRaw, nachRaw] of Object.entries(renames)) {
    const von = values.find(v => norm(v) === norm(vonRaw));
    const nach = String(nachRaw ?? '').trim();
    if (!von) return { ok: false, renames: [], error: `Wert „${vonRaw}“ gibt es bei „${achse}“ nicht (vorhanden: ${values.join(', ') || '–'})` };
    if (!nach) return { ok: false, renames: [], error: `neuer Wert für „${von}“ ist leer` };
    if (nach.length > 65) return { ok: false, renames: [], error: `„${nach}“ länger als 65 Zeichen` };
    if (von === nach) continue;
    if (values.some(v => v !== von && norm(v) === norm(nach)) || out.some(r => norm(r.nach) === norm(nach))) return { ok: false, renames: [], error: `„${nach}“ gibt es schon als Wert` };
    out.push({ von, nach });
  }
  if (out.length === 0) return { ok: true, achse, renames: [] };
  const map = new Map(out.map(r => [r.von, r.nach]));
  const withValues = (vals: string[]): GroupDoc => {
    const g: GroupDoc = structuredClone(group);
    g.variesBy = { ...(g.variesBy ?? {}), specifications: specs.map((s, i) => (i === idx ? { ...s, values: vals } : s)) };
    return g;
  };
  const both = [...values, ...out.map(r => r.nach)];
  const neu = values.map(v => map.get(v) ?? v);
  return { ok: true, achse, renames: out, groupBoth: withValues(both), groupNew: withValues(neu) };
}

/** Item-Merkmal der Achse: alter Wert → neuer Wert. Andere Merkmale unverändert. null = Item hat keinen der umzubenennenden Werte. */
export function renameItemAspectValue(aspects: AspectMap | undefined, achse: string, renames: Array<{ von: string; nach: string }>): AspectMap | null {
  const out: AspectMap = { ...(aspects ?? {}) };
  const key = Object.keys(out).find(k => norm(k) === norm(achse));
  if (!key) return null;
  let changed = false;
  out[key] = (out[key] ?? []).map(v => { const r = renames.find(x => norm(x.von) === norm(v)); if (r) { changed = true; return r.nach; } return v; });
  return changed ? out : null;
}
