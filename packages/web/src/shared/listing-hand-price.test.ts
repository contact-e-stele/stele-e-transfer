import { describe, expect, test } from 'bun:test';
import { keepHandPrice, handPriceForVariant } from './listing-hand-price';

describe('keepHandPrice (P-0812-32 C)', () => {
  test('Hand-VK über Mindestpreis bleibt (stele-302: 14,95 statt 8,45)', () => {
    expect(keepHandPrice(8.45, 14.95)).toBe(14.95);
  });
  test('Hand-VK gleich Mindestpreis bleibt', () => {
    expect(keepHandPrice(15.95, 15.95)).toBe(15.95);
  });
  test('Hand-VK unter Mindestpreis → Mindestpreis (kein Verlust)', () => {
    expect(keepHandPrice(18.45, 14.95)).toBe(18.45);
  });
  test('kein / ungültiger Hand-VK → Mindestpreis wie bisher', () => {
    expect(keepHandPrice(8.45, null)).toBe(8.45);
    expect(keepHandPrice(8.45, undefined)).toBe(8.45);
    expect(keepHandPrice(8.45, 0)).toBe(8.45);
    expect(keepHandPrice(8.45, Number.NaN)).toBe(8.45);
  });
});

describe('handPriceForVariant', () => {
  const vsp = { a: 16.45, b: 23.45 };
  test('variant_sell_prices je skuId zuerst', () => {
    expect(handPriceForVariant('a', vsp, 99, 2)).toBe(16.45);
  });
  test('eine angebotene Variante: Artikel-VK als Ersatz (stele-302 vor dem Listen)', () => {
    expect(handPriceForVariant('x', {}, 14.95, 1)).toBe(14.95);
  });
  test('mehrere Varianten ohne eigenen Eintrag: kein Ersatz durch Artikel-VK', () => {
    expect(handPriceForVariant('x', {}, 14.95, 2)).toBeNull();
  });
  test('ohne skuId und ohne Artikel-VK → null', () => {
    expect(handPriceForVariant(undefined, {}, null, 1)).toBeNull();
  });
});
