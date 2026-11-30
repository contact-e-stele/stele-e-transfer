import { describe, test, expect } from 'bun:test';
import { HERKUNFT_OPTIONS, herkunftVorbelegung, herkunftWeichtAb, herkunftBelegFehler } from './herkunft-auswahl';
import { countryIso } from './origin-shipping';
import { classifyOrigin } from './listing-origin';

describe('P-2911-26B f: Herkunft-Auswahl im Import-Tab', () => {
  test('Vorbelegung aus Ali "Ships From"', () => {
    expect(herkunftVorbelegung('Germany')).toBe('Germany');
    expect(herkunftVorbelegung('China')).toBe('China');
    expect(herkunftVorbelegung('Poland')).toBe('Poland');
    expect(herkunftVorbelegung('CZ')).toBe('Czech Republic');
  });
  test('unbekannt bleibt leer – nie geraten', () => {
    expect(herkunftVorbelegung('')).toBe('');
    expect(herkunftVorbelegung(null)).toBe('');
    expect(herkunftVorbelegung('Mars')).toBe('');
  });
  test('jeder Auswahlwert wird vom Listen-Weg erkannt (gleiche Regel, Grundgesetz 8)', () => {
    for (const o of HERKUNFT_OPTIONS) {
      expect(countryIso(o.value)).toBe(o.iso);
      const kind = classifyOrigin(o.value).kind;
      expect(o.iso === 'CN' ? kind === 'CN' : o.iso === 'DE' ? kind === 'DE' : kind === 'EU').toBe(true);
    }
  });
  test('Abweichung von Ali wird erkannt', () => {
    expect(herkunftWeichtAb('China', 'Germany')).toBe(true);
    expect(herkunftWeichtAb('Germany', 'Germany')).toBe(false);
    expect(herkunftWeichtAb('', 'Poland')).toBe(true);
    expect(herkunftWeichtAb('China', '')).toBe(false);
  });
  test('Abweichung ohne Beleg wird nicht gespeichert (Kalkulator 30.11. 10:55)', () => {
    expect(herkunftBelegFehler('China', 'Germany', '')).not.toBeNull();
    expect(herkunftBelegFehler('China', 'Germany', '  ')).not.toBeNull();
    expect(herkunftBelegFehler('China', 'Germany', 'ERGEBNIS Nachrichten 30.11. 10:30')).toBeNull();
    expect(herkunftBelegFehler('Germany', 'Germany', '')).toBeNull();
    expect(herkunftBelegFehler('China', 'China', '')).toBeNull();
    expect(herkunftBelegFehler('China', '', '')).toBeNull();
  });
});

import { filterEntriesByShipsFrom, mergeImportDuplicates } from './variant-dedupe';

describe('P-3011-27A: Import speichert die SKU aus der gewählten Herkunft (Ali 1005008624865295)', () => {
  // Echte Werte laut EINSTELLER-PROTOKOLL 30.11. 10:46 / Entwurf 294: …235 DE 14,69 Lager 93, …237 UK 17,89 Lager 111.
  const de = { skuId: '12000046002956235', attrs: { Color: 'green', 'Ships From': 'Germany' }, price: 14.69, stock: 93 };
  const uk = { skuId: '12000046002956237', attrs: { Color: 'green', 'Ships From': 'United Kingdom' }, price: 17.89, stock: 111 };
  const groups = [{ name: 'Color', values: ['green'] }];
  test('alter Weg: ohne Filter gewinnt UK (größtes Lager) mit EK 17,89 – der Fehler', () => {
    const m = mergeImportDuplicates(groups, [de, uk]);
    expect(m.entries.length).toBe(1);
    expect(m.entries[0].skuId).toBe(uk.skuId);
    expect(m.entries[0].price).toBe(17.89);
  });
  test('neuer Weg: Herkunft Germany → nur …235, EK 14,69', () => {
    const f = filterEntriesByShipsFrom([de, uk], 'Germany', countryIso);
    const m = mergeImportDuplicates(groups, f.entries);
    expect(m.entries.map(e => e.skuId)).toEqual([de.skuId]);
    expect(m.entries[0].price).toBe(14.69);
    expect(f.removed.map(e => e.skuId)).toEqual([uk.skuId]);
  });
  test('Herkunft unbekannt → nichts gefiltert, Grund gemeldet', () => {
    const f = filterEntriesByShipsFrom([de, uk], '', countryIso);
    expect(f.entries.length).toBe(2);
    expect(f.reason).not.toBeNull();
  });
  test('Einträge ohne eigenes Ships From bleiben immer', () => {
    const plain = { skuId: '1', attrs: { Color: 'red' }, price: 5 };
    const f = filterEntriesByShipsFrom([plain, de, uk], 'Germany', countryIso);
    expect(f.entries.map(e => e.skuId)).toEqual(['1', de.skuId]);
  });
});
