// D4 Schritt A: Achsen-Namen eines Varianten-Angebots bei eBay umbenennen (Inventory-API, nicht Seller Hub – keine Abkopplung).
// Ablauf (3 Phasen, damit die Gruppe nie auf fehlende Item-Merkmale zeigt):
//   1) jedes Varianten-Item: neuen Schlüssel ZUSÄTZLICH setzen (Wert = alter Wert)  2) Gruppe: variesBy auf neue Namen
//   3) jedes Item: alten Schlüssel entfernen. Danach zurücklesen. Ohne confirm: nur Vorschau. Preis, Menge, Offer bleiben unberührt.
import { planGroupAxisRename, renameItemAspects, planGroupValueRename, renameItemAspectValue, type GroupDoc, type AspectMap } from '../shared/axis-rename';

export interface AxisRenameRow { schritt: string; ziel: string; ok: boolean; fehler?: string }
export interface AxisRenameResult { productId: number; mode: 'preview' | 'apply'; renames: Array<{ von: string; nach: string }>; rows: AxisRenameRow[]; verified?: boolean; error?: string }

type ItemDoc = Record<string, unknown> & { product?: { aspects?: AspectMap } & Record<string, unknown> };

export async function renameListingAxes(input: {
  productId: number; renames: Record<string, string>; confirm: boolean; token: string; baseUrl: string;
  prepareItem?: (item: Record<string, unknown>) => void; fetchFn?: typeof fetch;
}): Promise<AxisRenameResult> {
  const f = input.fetchFn ?? fetch;
  const h = { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json', 'Content-Language': 'de-DE' };
  const mode = input.confirm ? 'apply' as const : 'preview' as const;
  const groupSku = `stele-${input.productId}-GROUP`;
  const gUrl = `${input.baseUrl}/sell/inventory/v1/inventory_item_group/${encodeURIComponent(groupSku)}`;
  const iUrl = (s: string) => `${input.baseUrl}/sell/inventory/v1/inventory_item/${encodeURIComponent(s)}`;
  const g = await f(gUrl, { headers: h });
  if (!g.ok) return { productId: input.productId, mode, renames: [], rows: [], error: `Gruppe ${groupSku}: GET ${g.status} (kein Varianten-Angebot?)` };
  const group = await g.json() as GroupDoc;
  const plan = planGroupAxisRename(group, input.renames);
  if (!plan.ok) return { productId: input.productId, mode, renames: [], rows: [], error: plan.error };
  if (plan.renames.length === 0) return { productId: input.productId, mode, renames: [], rows: [], error: 'nichts umzubenennen (Namen schon gleich)' };
  const skus = group.variantSKUs ?? [];
  const rows: AxisRenameRow[] = [];
  if (!input.confirm) {
    rows.push({ schritt: 'vorschau', ziel: groupSku, ok: true }, ...skus.map(s => ({ schritt: 'vorschau', ziel: s, ok: true })));
    return { productId: input.productId, mode, renames: plan.renames, rows };
  }
  const items = new Map<string, ItemDoc>();
  const put = async (url: string, doc: unknown) => { const r = await f(url, { method: 'PUT', headers: h, body: JSON.stringify(doc) }); return r.ok || r.status === 204 ? null : `PUT ${r.status}: ${(await r.text().catch(() => '')).slice(0, 300)}`; };
  // Phase 1
  for (const s of skus) {
    const r = await f(iUrl(s), { headers: h });
    if (!r.ok) { rows.push({ schritt: '1 neu dazu', ziel: s, ok: false, fehler: `GET ${r.status}` }); return { productId: input.productId, mode, renames: plan.renames, rows, error: 'abgebrochen vor der Gruppe – nichts umbenannt' }; }
    const doc = await r.json() as ItemDoc;
    items.set(s, doc);
    const next: ItemDoc = { ...doc, product: { ...(doc.product ?? {}), aspects: renameItemAspects(doc.product?.aspects, plan.renames, true) } };
    input.prepareItem?.(next);
    const e = await put(iUrl(s), next);
    rows.push({ schritt: '1 neu dazu', ziel: s, ok: !e, ...(e ? { fehler: e } : {}) });
    if (e) return { productId: input.productId, mode, renames: plan.renames, rows, error: 'abgebrochen vor der Gruppe – Achsen unverändert (Items haben ggf. zusätzlichen Schlüssel)' };
  }
  // Phase 2
  const ge = await put(gUrl, plan.group);
  rows.push({ schritt: '2 Gruppe', ziel: groupSku, ok: !ge, ...(ge ? { fehler: ge } : {}) });
  if (ge) return { productId: input.productId, mode, renames: plan.renames, rows, error: 'Gruppe abgelehnt – Achsen unverändert' };
  // Phase 3
  for (const s of skus) {
    const doc = items.get(s)!;
    const next: ItemDoc = { ...doc, product: { ...(doc.product ?? {}), aspects: renameItemAspects(doc.product?.aspects, plan.renames, false) } };
    input.prepareItem?.(next);
    const e = await put(iUrl(s), next);
    rows.push({ schritt: '3 alt weg', ziel: s, ok: !e, ...(e ? { fehler: e } : {}) });
  }
  // Rücklesen
  const back = await f(gUrl, { headers: h });
  const bg = back.ok ? await back.json() as GroupDoc : null;
  const backNames = (bg?.variesBy?.specifications ?? []).map(x => String(x.name ?? ''));
  const verified = plan.renames.every(r => backNames.includes(r.nach) && !backNames.includes(r.von));
  return { productId: input.productId, mode, renames: plan.renames, rows, verified };
}

// Variantenwerte umbenennen (Inhaber 07.12.2026 17:03). 3 Phasen: 1) Gruppe mit alten + neuen Werten  2) jedes betroffene Item: Wert neu
// 3) Gruppe nur mit neuen Werten. Danach zurücklesen. Verkaufte Werte lehnt eBay ab → Abbruch mit eBay-Text. Preis, Menge, Offer, SKU bleiben.
export interface ValueRenameResult { productId: number; mode: 'preview' | 'apply'; achse?: string; renames: Array<{ von: string; nach: string }>; items: string[]; rows: AxisRenameRow[]; verified?: boolean; error?: string }

export async function renameListingValues(input: {
  productId: number; achse: string; renames: Record<string, string>; confirm: boolean; token: string; baseUrl: string;
  prepareItem?: (item: Record<string, unknown>) => void; fetchFn?: typeof fetch;
}): Promise<ValueRenameResult> {
  const f = input.fetchFn ?? fetch;
  const h = { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json', 'Content-Language': 'de-DE' };
  const mode = input.confirm ? 'apply' as const : 'preview' as const;
  const groupSku = `stele-${input.productId}-GROUP`;
  const gUrl = `${input.baseUrl}/sell/inventory/v1/inventory_item_group/${encodeURIComponent(groupSku)}`;
  const iUrl = (s: string) => `${input.baseUrl}/sell/inventory/v1/inventory_item/${encodeURIComponent(s)}`;
  const base = { productId: input.productId, mode, renames: [] as Array<{ von: string; nach: string }>, items: [] as string[], rows: [] as AxisRenameRow[] };
  const g = await f(gUrl, { headers: h });
  if (!g.ok) return { ...base, error: `Gruppe ${groupSku}: GET ${g.status} (kein Varianten-Angebot?)` };
  const group = await g.json() as GroupDoc;
  const plan = planGroupValueRename(group, input.achse, input.renames);
  if (!plan.ok) return { ...base, error: plan.error };
  if (plan.renames.length === 0) return { ...base, achse: plan.achse, error: 'nichts umzubenennen (Werte schon gleich)' };
  const docs = new Map<string, ItemDoc>();
  for (const s of group.variantSKUs ?? []) {
    const r = await f(iUrl(s), { headers: h });
    if (!r.ok) return { ...base, achse: plan.achse, renames: plan.renames, error: `Item ${s}: GET ${r.status} – nichts geändert` };
    const doc = await r.json() as ItemDoc;
    const next = renameItemAspectValue(doc.product?.aspects, plan.achse!, plan.renames);
    if (next) docs.set(s, { ...doc, product: { ...(doc.product ?? {}), aspects: next } });
  }
  const items = [...docs.keys()];
  const rows: AxisRenameRow[] = [];
  if (!input.confirm) return { ...base, achse: plan.achse, renames: plan.renames, items, rows: [{ schritt: 'vorschau', ziel: groupSku, ok: true }, ...items.map(s => ({ schritt: 'vorschau', ziel: s, ok: true }))] };
  const put = async (url: string, doc: unknown) => { const r = await f(url, { method: 'PUT', headers: h, body: JSON.stringify(doc) }); return r.ok || r.status === 204 ? null : `PUT ${r.status}: ${(await r.text().catch(() => '')).slice(0, 300)}`; };
  const out = (extra: Partial<ValueRenameResult>) => ({ ...base, achse: plan.achse, renames: plan.renames, items, rows, ...extra });
  const e1 = await put(gUrl, plan.groupBoth);
  rows.push({ schritt: '1 Gruppe alt+neu', ziel: groupSku, ok: !e1, ...(e1 ? { fehler: e1 } : {}) });
  if (e1) return out({ error: 'Gruppe abgelehnt – nichts geändert' });
  for (const [s, doc] of docs) {
    input.prepareItem?.(doc);
    const e = await put(iUrl(s), doc);
    rows.push({ schritt: '2 Item Wert neu', ziel: s, ok: !e, ...(e ? { fehler: e } : {}) });
    if (e) return out({ error: `Item ${s} abgelehnt (verkaufter Wert?) – Gruppe enthält alte + neue Werte, Items ggf. teilweise umbenannt` });
  }
  const e3 = await put(gUrl, plan.groupNew);
  rows.push({ schritt: '3 Gruppe nur neu', ziel: groupSku, ok: !e3, ...(e3 ? { fehler: e3 } : {}) });
  if (e3) return out({ error: 'Gruppe Schritt 3 abgelehnt – Items haben schon den neuen Wert, Gruppe zeigt alte + neue' });
  const back = await f(gUrl, { headers: h });
  const bg = back.ok ? await back.json() as GroupDoc : null;
  const vals = ((bg?.variesBy?.specifications ?? []).find(x => String(x.name) === plan.achse)?.values ?? []).map(String);
  const verified = plan.renames.every(r => vals.includes(r.nach) && !vals.includes(r.von));
  return out({ verified });
}
