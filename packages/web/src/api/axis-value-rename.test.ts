// Variantenwerte umbenennen (Inhaber 07.12.2026): „3-layer“ → „3 Ebenen“. Gruppe 3 Phasen, Items nur betroffene, verkaufte Werte → Abbruch.
import { describe, expect, test } from 'bun:test';
import { planGroupValueRename, renameItemAspectValue } from '../shared/axis-rename';
import { renameListingValues } from './axis-rename';

const group = () => ({ aspects: { Marke: ['Markenlos'] }, variantSKUs: ['stele-299-3-LAYER', 'stele-299-4-LAYER'],
  variesBy: { aspectsImageVariesBy: ['Ausführung'], specifications: [{ name: 'Ausführung', values: ['3-layer', '4-layer'] }] } });

describe('planGroupValueRename', () => {
  test('Stufe alt+neu und Stufe nur neu, Reihenfolge der Werte bleibt', () => {
    const p = planGroupValueRename(group(), 'ausführung', { '3-layer': '3 Ebenen' });
    expect(p.ok).toBe(true);
    expect(p.groupBoth?.variesBy?.specifications?.[0].values).toEqual(['3-layer', '4-layer', '3 Ebenen']);
    expect(p.groupNew?.variesBy?.specifications?.[0].values).toEqual(['3 Ebenen', '4-layer']);
    expect(p.groupNew?.variesBy?.aspectsImageVariesBy).toEqual(['Ausführung']);
  });
  test('unbekannter Wert → Fehler', () => expect(planGroupValueRename(group(), 'Ausführung', { '5-layer': 'x' }).ok).toBe(false));
  test('unbekannte Achse → Fehler', () => expect(planGroupValueRename(group(), 'Farbe', { '3-layer': 'x' }).ok).toBe(false));
  test('Zielwert schon vorhanden → Fehler', () => expect(planGroupValueRename(group(), 'Ausführung', { '3-layer': '4-LAYER' }).ok).toBe(false));
  test('gleicher Wert → nichts zu tun', () => expect(planGroupValueRename(group(), 'Ausführung', { '3-layer': '3-layer' }).renames).toEqual([]));
});

describe('renameItemAspectValue', () => {
  const r = [{ von: '3-layer', nach: '3 Ebenen' }];
  test('betroffenes Item: nur der Achsen-Wert ändert sich', () => expect(renameItemAspectValue({ Ausführung: ['3-layer'], Marke: ['X'] }, 'Ausführung', r)).toEqual({ Ausführung: ['3 Ebenen'], Marke: ['X'] }));
  test('anderes Item → null (wird nicht gesendet)', () => expect(renameItemAspectValue({ Ausführung: ['4-layer'] }, 'Ausführung', r)).toBeNull());
});

function fake(opts: { soldSku?: string } = {}) {
  const st = { group: group() as Record<string, unknown>, items: { 'stele-299-3-LAYER': { product: { aspects: { Ausführung: ['3-layer'] } } }, 'stele-299-4-LAYER': { product: { aspects: { Ausführung: ['4-layer'] } } } } as Record<string, { product: { aspects: Record<string, string[]> } }>, log: [] as string[] };
  const f = (async (url: string, init?: RequestInit) => {
    const u = String(url); const gm = /inventory_item_group\//.test(u); const im = u.match(/inventory_item\/([^?]+)/);
    if (init?.method === 'PUT') {
      const b = JSON.parse(String(init.body));
      if (gm) {
        // eBay-Regel nachgebildet: jeder Item-Wert muss in der Gruppe stehen
        const vals: string[] = b.variesBy.specifications[0].values;
        for (const it of Object.values(st.items)) if (!vals.includes(it.product.aspects['Ausführung'][0])) return new Response('Wert fehlt in Gruppe', { status: 400 });
        st.log.push('PUT group ' + vals.join('/')); st.group = b;
      } else {
        const sku = decodeURIComponent(im![1]);
        if (sku === opts.soldSku) return new Response('variation with sales cannot be changed', { status: 400 });
        st.log.push('PUT ' + sku); st.items[sku] = b;
      }
      return new Response(null, { status: 204 });
    }
    if (gm) return new Response(JSON.stringify(st.group), { status: 200 });
    if (im) return new Response(JSON.stringify(st.items[decodeURIComponent(im[1])]), { status: 200 });
    return new Response('?', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, st };
}

describe('renameListingValues', () => {
  const base = { productId: 299, achse: 'Ausführung', renames: { '3-layer': '3 Ebenen' }, token: 't', baseUrl: 'https://x' };
  test('Vorschau schreibt nichts, nennt nur das betroffene Item', async () => {
    const e = fake();
    const r = await renameListingValues({ ...base, confirm: false, fetchFn: e.f });
    expect(e.st.log).toEqual([]);
    expect(r.items).toEqual(['stele-299-3-LAYER']);
  });
  test('confirm: Gruppe alt+neu → Item → Gruppe neu, zurückgelesen', async () => {
    const e = fake();
    const r = await renameListingValues({ ...base, confirm: true, fetchFn: e.f });
    expect(r.error).toBeUndefined();
    expect(e.st.log).toEqual(['PUT group 3-layer/4-layer/3 Ebenen', 'PUT stele-299-3-LAYER', 'PUT group 3 Ebenen/4-layer']);
    expect(e.st.items['stele-299-3-LAYER'].product.aspects['Ausführung']).toEqual(['3 Ebenen']);
    expect(e.st.items['stele-299-4-LAYER'].product.aspects['Ausführung']).toEqual(['4-layer']);
    expect(r.verified).toBe(true);
  });
  test('verkaufter Wert: eBay lehnt Item ab → Abbruch vor Gruppe Schritt 3', async () => {
    const e = fake({ soldSku: 'stele-299-3-LAYER' });
    const r = await renameListingValues({ ...base, confirm: true, fetchFn: e.f });
    expect(r.error).toContain('abgelehnt');
    expect(e.st.log).toEqual(['PUT group 3-layer/4-layer/3 Ebenen']);
  });
});
