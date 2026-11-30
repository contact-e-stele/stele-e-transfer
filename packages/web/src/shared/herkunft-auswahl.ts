// P-2911-26B f (Aufsicht 29.11.2026, Inhaber „ja 26B"): Herkunft („Versand aus") im Import-Tab wählen.
//
// Vorbelegung aus AliExpress "Ships From". Gespeichert wird der gewählte Wert wie bisher in products.shipsFrom —
// keine Migration, keine neue Quelle. Die Werte sind so geschrieben, dass countryIso / classifyOrigin
// (shared/origin-shipping.ts, shared/listing-origin.ts) sie unverändert erkennen (Grundgesetz 8).

import { countryIso } from './origin-shipping';

export interface HerkunftOption { value: string; label: string; iso: string }

/** Auswahlliste. value = Wert für products.shipsFrom (englisch, wie Ali ihn liefert). */
export const HERKUNFT_OPTIONS: HerkunftOption[] = [
  { value: 'China', label: 'China', iso: 'CN' },
  { value: 'Germany', label: 'Deutschland (Inland)', iso: 'DE' },
  { value: 'Poland', label: 'Polen', iso: 'PL' },
  { value: 'Czech Republic', label: 'Tschechien', iso: 'CZ' },
  { value: 'Spain', label: 'Spanien', iso: 'ES' },
  { value: 'France', label: 'Frankreich', iso: 'FR' },
  { value: 'Italy', label: 'Italien', iso: 'IT' },
  { value: 'Netherlands', label: 'Niederlande', iso: 'NL' },
  { value: 'Belgium', label: 'Belgien', iso: 'BE' },
  { value: 'Austria', label: 'Österreich', iso: 'AT' },
];

/** Vorbelegung aus Ali "Ships From": passende Option oder '' (= unbekannt, Nutzer muss wählen). Nie geraten. */
export function herkunftVorbelegung(aliShipsFrom: string | null | undefined): string {
  const iso = countryIso(aliShipsFrom);
  if (!iso) return '';
  return HERKUNFT_OPTIONS.find(o => o.iso === iso)?.value ?? '';
}

/** true, wenn die Wahl von der Ali-Angabe abweicht (Hinweis in der Oberfläche). */
export function herkunftWeichtAb(aliShipsFrom: string | null | undefined, gewaehlt: string): boolean {
  const a = countryIso(aliShipsFrom);
  const g = countryIso(gewaehlt);
  return !!g && a !== g;
}
