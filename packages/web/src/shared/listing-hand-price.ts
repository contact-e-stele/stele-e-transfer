// AUFTRAG P-0812-32 Teil C (Aufsicht 08.12.2026, Befund stele-302): Der Weg „Bei eBay listen“ hat den von Hand gesetzten
// Verkaufspreis (14,95 €) durch den frisch gerechneten Mindestpreis (8,45 €) ersetzt.
// Regel: Ein gespeicherter Verkaufspreis bleibt beim Listen stehen, solange er nicht unter dem Mindestpreis liegt.
// Liegt er darunter oder fehlt er, gilt wie bisher der Mindestpreis (kein Verkauf unter der Formel).
// Reine Funktionen, kein DB-/eBay-Zugriff (Grundgesetz 2).

/** Gespeicherter Preis, wenn gültig und ≥ Mindestpreis; sonst der Mindestpreis. */
export function keepHandPrice(minSellPrice: number, handPrice: number | null | undefined): number {
  if (typeof handPrice !== 'number' || !Number.isFinite(handPrice) || handPrice <= 0) return minSellPrice;
  return handPrice >= minSellPrice ? handPrice : minSellPrice;
}

/**
 * Gespeicherter Preis einer Variante: zuerst variant_sell_prices[skuId]. Nur wenn das Angebot genau EINE Variante hat,
 * zählt ersatzweise der Artikel-VK (products.sell_price) — bei mehreren Varianten wäre der Artikel-VK nicht eindeutig.
 */
export function handPriceForVariant(
  skuId: string | null | undefined,
  variantSellPrices: Record<string, number>,
  articleSellPrice: number | null | undefined,
  offeredVariantCount: number,
): number | null {
  if (skuId && typeof variantSellPrices[skuId] === 'number') return variantSellPrices[skuId];
  if (offeredVariantCount === 1 && typeof articleSellPrice === 'number') return articleSellPrice;
  return null;
}
