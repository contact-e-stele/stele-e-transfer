import { describe, test, expect } from 'bun:test';
import { HERKUNFT_OPTIONS, herkunftVorbelegung, herkunftWeichtAb } from './herkunft-auswahl';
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
});
