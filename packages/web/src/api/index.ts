import { Hono } from 'hono';
import { cors } from "hono/cors"
import { isAliOrderIdNotTracking, ALI_ORDER_ID_AS_TRACKING_ERROR } from '../shared/tracking-guard';
import { listOnEbay, suggestCategory, getOAuthUrl, exchangeCodeForToken, getAllSellerListings, getSellerListingsResult, reviseListingContent, reviseListingDescriptionVerified, reviseCategory, getAllOrders, searchReturns, createShippingFulfillment, slugify, prettifyEbayError, extractMissingAspectName, getAspectAllowedValues, getAccessToken, getRecentlyReceivedFeedback, hasAlreadyLeftFeedback, getStoreCategories, getRequestedScopeList, hasScope, saveEbayRefreshToken, findUnresolvedRequiredAspects, getLastAspectFetchError, filterEditableAspectNames, type SentListingPrice } from './ebay';
import { sentPricesToPatch } from '../shared/sent-prices';
import { cleanGeneratedTitle, keepImportTitle } from '../shared/title-clean';
import { earUmlageFor, evaluateElectricGate, suggestElectric, weeeLineForListing, parseElectricPatch, parseElectricSettingsBody } from '../shared/electric';
import { getElectricSettings, setElectricSettings } from './electric-settings';
import { electricSalesCsv } from './electric-export';
import { BATTERY_REGISTRATION_PRESENT, EAR_UMLAGE_EUR } from '../shared/constants';
import { resolveGpsrForListing, normalizeCountryCode, gpsrFieldsFromRaw } from '../shared/gpsr-parser';
import { parseMfrPatch } from '../shared/gpsr-mfr-patch';
import { parseProductDataPatch, parseMeasure, readVariantDetails } from '../shared/product-data-patch';
import { parsePflichtDatenPatch, pflichtDatenForImport, extractPflichtProposal, resolvePflichtDaten, pflichtAspects, readPflichtDaten } from '../shared/pflicht-daten';
import { resolveEuImportFields, resolveMfrImportFields, resolveMfrUpdateFields, validateGpsrFlat, crossCheckParties, buildPartyOptions, type GpsrFlatFields } from '../shared/gpsr-import-fields';
import { findForeignEmails } from '../shared/gpsr-description';
import { gpsrCompleteGate, gpsrGateMessage, gpsrFinalFields, GPSR_IMPORT_BLOCKED_PREFIX, GPSR_LISTING_BLOCKED_PREFIX } from '../shared/gpsr-import-gate';
import { findDescriptionComplianceViolations, checkOutgoingListingText, formatComplianceViolations, type DescriptionComplianceViolation } from '../shared/description-compliance';
import { resolveListingDescription, originOfProduct } from './ebay-description-builder';
import { deliveryTimeFor } from '../shared/listing-origin';
import { scrapeAliExpressUrl, backfillVariantImages, fetchPageVariantPrices } from './aliexpress';
import { getAliExpressOAuthUrl, exchangeAliCodeForToken, refreshAliToken, getAliProductByApi, getAliAccessToken, saveAliTokens, ensureFreshAliToken } from './aliexpress-api';
import { getDriveOAuthUrl, handleDriveCallback, isDriveConnected, verifyFileSignature } from './drive';
import { getGmailOAuthUrl, handleGmailCallback, isGmailConnected, searchRecentTrackingEmails, searchRecentDeliveryEmails, addressMatchesEmail, addressMatchesEmailByStreetOnly } from './gmail';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { eq, or, like, inArray } from 'drizzle-orm';
import { authRouter, authMiddleware } from './auth';
import { MIN_GEWINN_EUR, MAX_PRICE_DECREASE_PERCENT, aliEinfuhrEur, MARGIN_TIERS } from '../shared/constants';
import { parseMissingAspectNames, stillMissingAspectNames } from '../shared/missing-aspects';
import { isStringRecord } from '../shared/validation';
import { parseBulkTargetMarginBody } from '../shared/target-margin-bulk';
import { parseTierRepriceBody } from '../shared/tier-reprice';
import { isVariantProduct } from '../shared/variant-product';
import { runTierReprice, type TierRepriceProductRow } from './tier-reprice';
import { syncDisplayValuesOnRename, type VariantPriceEntry } from '../shared/variant-resolver';
import { evaluateVariantGate } from '../shared/variant-gate';
import { maxVariantsError, pruneRemovedVariantEntries } from '../shared/variant-cleanup';
import { applyAliUnitValues, normalizePackQty, aliOrderQuantity, type PackFields } from '../shared/pack-qty';
import { NON_VARIATION_ASPECTS, type VariantGroup } from '../shared/variant-resolver';
import { activeCheckoutFactor } from '../shared/checkout-factor';
import { buildProductLookups, findProductForSku as findProductForSkuShared, computeOrderNettoErgebnis, orderProductInfoFromRow, getOrderChinaZollEur, DEFAULT_ORDER_CHINA_ZOLL_EUR } from './order-matching';
import { Sentry } from '../instrument';
import { v3BulletsPromptBlock, V3_BULLET_RULES } from '../shared/description-prompt';

// ─── Beschreibung generieren (Gemini oder Fallback) ──────────────────────────
function generateFallbackDescription(
  title: string,
  specs: Record<string, string>,
  rawDescription?: string,
  setContents?: Record<string, string>
): string {
  // Intro: Produkttitel sauber formulieren
  const cleanTitle = title.replace(/\(.*?\)/g, '').trim();
  const intro = `${cleanTitle} – solide Verarbeitungsqualität für den täglichen Einsatz.`;

  // Bullets: aus Specs + Set-Inhalte
  const bullets: string[] = [];

  // Bis zu 6 Specs als Bullets
  for (const [k, v] of Object.entries(specs).slice(0, 6)) {
    bullets.push(`${k}: ${v}`);
  }

  // Fehlende Bullets mit rawDescription-Sätzen auffüllen (falls vorhanden)
  if (rawDescription && bullets.length < 4) {
    const sentences = rawDescription
      .replace(/<[^>]*>/g, ' ')
      .split(/[.;]\s+/)
      .map(s => s.trim())
      .filter(s => s.length > 20 && s.length < 120 && !/aliexpress|amazon|china/i.test(s));
    for (const s of sentences.slice(0, 4 - bullets.length)) {
      bullets.push(s);
    }
  }

  // Set-Inhalte als eigenen Bullet
  if (setContents && Object.keys(setContents).length > 0) {
    const setLine = Object.entries(setContents).map(([k, v]) => `${k}: ${v}`).join(' | ');
    bullets.push(`Lieferumfang je Variante: ${setLine}`);
  }

  // Beschreibung v3 (06.11.2026): keine Füllsätze mehr ("Schnelle Lieferung aus dem EU-Lager", "30 Tage Rückgabe …") —
  // falsch für China-Ware und doppelt zur Fußzeile (Grundgesetz 4). Weniger echte Stichpunkte sind richtig.

  // Outro
  const outro = 'Für zuverlässigen Einsatz im Alltag – einfache Handhabung.';

  return [
    '###INTRO###',
    intro,
    '###BULLETS###',
    ...bullets.map(b => `- ${b}`),
    '###OUTRO###',
    outro,
  ].join('\n');
}

// Modelle in Reihenfolge: primary zuerst, dann Fallback-Modelle bei 503
const GEMINI_MODELS = ['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-2.5-flash-lite'];

async function generateDescriptionWithGemini(title: string, specs: Record<string, string>, description: string, retries = 3, setContents?: Record<string, string>): Promise<string> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.log('[Gemini] Kein API Key – nutze Fallback-Beschreibung');
    return generateFallbackDescription(title, specs, description, setContents);
  }

  const specsText = Object.entries(specs).slice(0, 15).map(([k, v]) => `- ${k}: ${v}`).join('\n');
  
  // SET-Inhalte formatieren falls vorhanden
  const setContentsText = setContents && Object.keys(setContents).length > 0
    ? '\nLIEFERUMFANG JE SET:\n' + Object.entries(setContents).map(([k, v]) => `- ${k}: ${v}`).join('\n')
    : '';

  const prompt = `Du bist ein Top-eBay-Produkttexter für den deutschen Markt. Deine Beschreibungen sind sachlich, überzeugend und basieren NUR auf echten Produktdaten.

PRODUKTTITEL: ${title}
${specsText ? `\nTECHNISCHE DATEN (alle verwenden!):\n${specsText}` : ''}
${setContentsText}
${description ? `\nPRODUKTINFO VOM HERSTELLER:\n${description.slice(0, 1200)}` : ''}

AUFGABE: Erstelle eine strukturierte eBay-Beschreibung auf Deutsch. Nutze ALLE verfügbaren Produktinfos oben.

FORMAT (exakt so zurückgeben, mit den Trennzeichen):
###INTRO###
[1 starker Einleitungssatz: Was ist das Produkt, für wen, welcher Hauptnutzen – max. 25 Wörter]
###BULLETS###
${v3BulletsPromptBlock(!!setContentsText)}
###OUTRO###
[1 Abschlusssatz: Qualität + Einsatzbereich – max. 20 Wörter]

REGELN (unbedingt einhalten):
- Nur echte Infos aus den Produktdaten – KEIN generisches "hochwertig", "perfekt" ohne Beleg
- Keine Emojis, kein Markdown (kein **, kein #)
- NICHT erwähnen: AliExpress, China, Amazon, Händlername
- EU-Maße: cm statt inch, ml statt oz, Komma als Dezimalzeichen
- Wenn LIEFERUMFANG JE SET vorhanden: ALLE Sets mit ihren Inhalten im Bullet aufführen
- Anwendungsbereich konkret nennen (Auto, Motorrad, LKW etc.) wenn aus Produktinfo ersichtlich
- Sprache: sachlich, direkt, kein Marketingsprech
${V3_BULLET_RULES}`;


  // Versuche jedes Modell nacheinander (Fallback bei 503/Überlastung)
  for (const modelName of GEMINI_MODELS) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const genAI = new GoogleGenerativeAI(key);
        const model = genAI.getGenerativeModel({ model: modelName });
        const result = await model.generateContent(prompt);
        const text = result.response.text().trim();
        console.log(`[Gemini] Beschreibung generiert (Modell: ${modelName}, Versuch ${attempt})`);
        return text;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const is503 = msg.includes('503') || msg.includes('Service Unavailable') || msg.includes('overloaded');
        const isQuota = msg.includes('429') || msg.includes('quota') || msg.includes('RESOURCE_EXHAUSTED');
        console.error(`[Gemini] ${modelName} Versuch ${attempt}/${retries} fehlgeschlagen:`, msg.slice(0, 120));

        if (attempt < retries) {
          // Exponential Backoff: 5s, 10s, 20s — länger bei 503
          const waitMs = (is503 || isQuota) ? 5000 * attempt : 2000 * attempt;
          console.log(`[Gemini] Warte ${waitMs / 1000}s vor Versuch ${attempt + 1}…`);
          await new Promise(r => setTimeout(r, waitMs));
        } else if (is503 || isQuota) {
          // Modell überlastet → nächstes Modell versuchen
          console.log(`[Gemini] ${modelName} überlastet → versuche nächstes Modell`);
          break; // aus dem attempt-Loop raus, nächstes Modell
        }
      }
    }
  }

  console.log('[Gemini] Alle Modelle fehlgeschlagen – nutze Fallback');
  return generateFallbackDescription(title, specs, description, setContents);
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

// ─── Deutschen eBay-Titel generieren (max. 80 Zeichen) ────────────────────────
async function generateGermanTitle(rawTitle: string, specs: Record<string, string>): Promise<string> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return rawTitle.slice(0, 80);

  const specsHint = Object.entries(specs).slice(0, 5).map(([k, v]) => `${k}: ${v}`).join(', ');
  const prompt = `Du bist ein eBay-Titeltexter für den deutschen Markt.

AUFGABE: Übersetze und optimiere diesen englischen Produkttitel für eBay Deutschland.
Englischer Rohtitel: "${rawTitle}"
${specsHint ? `Produktinfos: ${specsHint}` : ''}

REGELN:
- Ausgabe: NUR der fertige deutsche eBay-Titel, keine Erklärung, kein Kommentar
- Sprache: Deutsch
- Länge: exakt 75-80 Zeichen (sehr wichtig – eBay nutzt alle 80 Zeichen)
- Schreibe NIE eine Längen- oder Zeichenangabe in den Titel (z. B. nicht "78 Zeichen")
- Keine Mengenangaben (Stück, Set, Pack)
- Keine Maße/Größen (werden als Varianten gelistet)
- Keine Sonderzeichen, keine Emojis
- Wichtigste Keywords vorne
- Kein AliExpress, China, Amazon, Markenname
- Sachlich, klar, verkaufsstark`;

  for (const modelName of GEMINI_MODELS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const genAI = new GoogleGenerativeAI(key);
        const model = genAI.getGenerativeModel({ model: modelName });
        const result = await model.generateContent(prompt);
        // OFFEN 009: Anhängsel wie "78 Zeichen" entfernen (stele-181/241)
        const text = cleanGeneratedTitle(result.response.text());
        console.log(`[Gemini-Titel] "${text}" (${text.length} Zeichen)`);
        return text;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const is503 = msg.includes('503') || msg.includes('Service Unavailable') || msg.includes('overloaded');
        if (attempt < 2) await new Promise(r => setTimeout(r, is503 ? 5000 : 2000));
        else if (is503) break; // nächstes Modell
      }
    }
  }
  // Fallback: Rohtitel kürzen
  return rawTitle.slice(0, 80);
}

const PIECE_TRANSLATIONS: Record<string, string> = {
  // Italienisch
  'pezzi': 'Stück', 'pezzo': 'Stück', 'pz': 'Stück',
  // Französisch
  'pièces': 'Stück', 'pièce': 'Stück',
  // Spanisch
  'piezas': 'Stück', 'pieza': 'Stück', 'unidades': 'Stück', 'unidad': 'Stück',
  // Englisch
  'pieces': 'Stück', 'piece': 'Stück', 'pcs': 'Stück', 'pc': 'Stück', 'units': 'Stück', 'unit': 'Stück', 'pack': 'Stück',
  // Niederländisch
  'stuks': 'Stück', 'stuk': 'Stück',
  // Polnisch
  'sztuki': 'Stück', 'sztuka': 'Stück', 'szt': 'Stück',
};

function translatePieceTerms(text: string): string {
  // Muster: (5 pezzi), (3er Set), (10 pcs) — in Klammern oder direkt nach Zahl
  return text.replace(/\((\d+)\s+([a-zA-ZäöüÄÖÜßàáâãèéêìíîòóôùúûñç]+)\)/gi, (match, num, word) => {
    const lower = word.toLowerCase();
    if (PIECE_TRANSLATIONS[lower]) {
      return `(${num} ${PIECE_TRANSLATIONS[lower]})`;
    }
    return match;
  });
}

function fixText(text: string): string {
  // "SpÜLmaschinen" → normalisiere gemischte Groß/Klein-Schreibung
  let fixed = text.replace(/\b([A-ZÄÖÜa-zäöüß]+)\b/g, word => {
    if (/[a-zäöüß][A-ZÄÖÜ]/.test(word) && /[A-ZÄÖÜ][a-zäöüß].*[A-ZÄÖÜ]/.test(word)) {
      return word[0].toUpperCase() + word.slice(1).toLowerCase();
    }
    return word;
  });
  // Direkt aneinanderhängende Duplikate: "dauer backfoliedauer backfolie" → "dauer backfolie"
  fixed = fixed.replace(/(\b[\wäöüÄÖÜß][\wäöüÄÖÜß\s]{4,40}?)(\1)/gi, '$1');
  // Mit Leerzeichen getrennte Duplikate
  fixed = fixed.replace(/\b(.{8,40})\s+\1\b/gi, '$1');
  // Nonsense-Keyword-Einschübe entfernen: alleinstehende Produktnamen ohne Kontext
  // z.B. "dauer backfolie," oder ", backmatte," mitten im Satz
  fixed = fixed.replace(/,\s*[a-zäöüß][a-zäöüßA-ZÄÖÜ\s]{3,25}?\s*,/g, (match) => {
    // Nur entfernen wenn es kein normaler Satzteil ist (kein Verb, kein Adjektiv-Kontext)
    const inner = match.replace(/,/g, '').trim();
    // Behalte wenn es nach Komma ein sinnvolles Wort ist (Adjektiv/Verb-Form)
    if (/^(und|oder|aber|sowie|bzw|auch|sehr|noch|mehr|für|mit|bei|von|zu|an)\b/i.test(inner)) return match;
    // Entferne wenn es ein alleinstehender Compound-Nomen-Keyword ist (kein Verb, kein Artikel)
    if (/^[a-z][a-zäöüß]+\s[a-z][a-zäöüß]+$/.test(inner)) return ', ';
    return match;
  });
  fixed = translatePieceTerms(fixed);
  return fixed.replace(/,\s*,/g, ',').replace(/\s{2,}/g, ' ').trim();
}

function extractBullets(html: string): string[] {
  const section = html.match(/<div[^>]*id="feature-bullets"[^>]*>([\s\S]*?)<\/div>/)?.[1] || '';
  const items: string[] = [];
  const re = /<li[^>]*>\s*<span[^>]*class="[^"]*a-list-item[^"]*"[^>]*>([\s\S]*?)<\/span>\s*<\/li>/g;
  let m;
  while ((m = re.exec(section)) !== null) {
    const text = fixText(stripTags(m[1]).trim());
    if (text.length > 10 && !text.toLowerCase().includes('make sure') && !text.toLowerCase().includes('stellen sie sicher')) {
      items.push(text);
    }
  }
  // Fallback: alle li > span
  if (items.length === 0) {
    const re2 = /<li[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>\s*<\/li>/g;
    while ((m = re2.exec(section)) !== null) {
      const text = fixText(stripTags(m[1]).trim());
      if (text.length > 10 && !text.toLowerCase().includes('make sure') && !text.toLowerCase().includes('stellen sie sicher')) {
        items.push(text);
      }
    }
  }
  return items;
}

function extractVariants(html: string): string[] {
  const variants = new Set<string>();

  // Primär: dimensionValuesDisplayData (zuverlässigste Quelle)
  const dimMatch = html.match(/"dimensionValuesDisplayData"\s*:\s*(\{[^}]+\})/);
  if (dimMatch) {
    try {
      const dimData = JSON.parse(dimMatch[1]) as Record<string, string[]>;
      for (const vals of Object.values(dimData)) {
        for (const v of vals) {
          if (v && v.length > 1 && v.length < 80) variants.add(v.trim());
        }
      }
    } catch { /* ignore */ }
  }

  // Fallback: data-value auf li-Elementen
  if (variants.size === 0) {
    const re = /data-value="([^"]{1,80})"/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const v = m[1].trim();
      if (
        v.length > 1 &&
        !v.startsWith('search-') &&
        !v.includes('amazon') &&
        /[a-zA-ZäöüÄÖÜß]/.test(v)
      ) variants.add(v);
    }
  }

  return [...variants]
    .filter(v =>
      !/^(Größe|Farbe|Menge|Stil|Modell)\s*:?\s*$/.test(v) &&
      // Keine reinen Dimensionen wie "40 x 33 x 0 cm" oder "30x40"
      !/^\d+\s*[xX×]\s*\d+\s*([xX×]\s*\d+)?\s*(cm|mm|m)?$/.test(v.trim())
    )
    .map(v => translatePieceTerms(v))
    .slice(0, 20);
}

async function scrapeAmazon(url: string): Promise<{
  title: string;
  bullets: string[];
  variants: string[];
  description: string;
} | null> {
  const attempts: Record<string, string>[] = [
    {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
      'Accept-Encoding': 'identity',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Upgrade-Insecure-Requests': '1',
      'Cookie': 'lc-acbde=de_DE; i18n-prefs=EUR; sp-cdn=L5Z9:DE',
    },
    {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'de-DE,de;q=0.9',
      'Accept-Encoding': 'identity',
      'Cookie': 'lc-acbde=de_DE; i18n-prefs=EUR',
    },
  ];

  for (const headers of attempts) {
    try {
      const res = await fetch(url, { headers });
      if (!res.ok) {
        console.log(`HTTP ${res.status} for ${url}`);
        continue;
      }
      const html = await res.text();

      // Captcha / Bot-Detection
      if (
        html.includes('api-services-support@amazon.com') ||
        html.includes('Enter the characters you see below') ||
        html.includes('validateCaptcha') ||
        html.includes('Type the characters you see in this image')
      ) {
        console.log('Got captcha/bot-detection page, trying next...');
        continue;
      }

      const titleMatch = html.match(/<span[^>]*id="productTitle"[^>]*>([\s\S]*?)<\/span>/);
      if (!titleMatch) {
        console.log('No productTitle found in response');
        continue;
      }

      const title = stripTags(titleMatch[1]).trim();
      if (!title) continue;

      const bullets = extractBullets(html);
      const variants = extractVariants(html);
      const descMatch =
        html.match(/<div[^>]*id="productDescription"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/) ||
        html.match(/<div[^>]*id="aplus"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/);
      const description = descMatch ? fixText(stripTags(descMatch[1]).trim()) : '';

      console.log(`Scraped: "${title.slice(0, 60)}" | bullets:${bullets.length} variants:${variants.length}`);

      return { title, bullets, variants, description };
    } catch (e) {
      console.error('Fetch attempt failed:', e);
    }
  }
  return null;
}

// OFFEN 030: Lieferzeiten je Herkunft aus app_settings (fehlt → Startwerte: nur China 7–12 Werktage).
async function loadDeliveryTimes() {
  const { parseDeliveryTimes } = await import('../shared/listing-origin');
  try {
    const { db } = await import('../db/index');
    const { appSettings } = await import('../db/schema');
    const row = await db.select().from(appSettings).where(eq(appSettings.key, 'delivery_times')).get();
    return parseDeliveryTimes(row?.value ?? null);
  } catch {
    return parseDeliveryTimes(null);
  }
}

// OFFEN 030 Teil 2: Lagerorte je Herkunft aus app_settings "origin_locations" (KEINE Migration). Fehlt → nur China-Standardort.
async function loadOriginLocations() {
  const { parseOriginLocations } = await import('../shared/origin-shipping');
  try {
    const { db } = await import('../db/index');
    const { appSettings } = await import('../db/schema');
    const row = await db.select().from(appSettings).where(eq(appSettings.key, 'origin_locations')).get();
    return parseOriginLocations(row?.value ?? null);
  } catch {
    return parseOriginLocations(null);
  }
}

const app = new Hono()
  .basePath('api')
  .use(cors({ origin: (origin) => origin ?? '*', credentials: true }))
  .route('/auth', authRouter)
  // P-18: Diese beiden Routen laufen VOR der Session-Auth-Middleware und sind bewusst
  // davon ausgenommen — Google kann beim OAuth-Callback kein Session-Cookie mitschicken,
  // und der Bild-Proxy muss für eBay-Hotlinking ohne Cookie erreichbar sein.
  // Ersatzschutz für den Proxy: signierter Token pro fileId (siehe verifyFileSignature in drive.ts).
  .get('/drive/callback', async (c) => {
    const code = c.req.query('code');
    if (!code) return c.json({ error: 'Kein Code von Google' }, 400);
    try {
      await handleDriveCallback(code);
      return c.html(`
        <html><body style="font-family:sans-serif;padding:40px;background:#111;color:#fff;font-family:Montserrat,sans-serif">
          <h2 style="color:#4285F4">✅ Google Drive erfolgreich verbunden!</h2>
          <p>Ab sofort werden Backups, Bilder und Rechnungen automatisch auf Google Drive gesichert.</p>
          <br>
          <a href="/" style="color:#4285F4;font-weight:bold">→ Zurück zur App</a>
        </body></html>
      `);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .get('/gmail/callback', async (c) => {
    const code = c.req.query('code');
    if (!code) return c.json({ error: 'Kein Code von Google' }, 400);
    try {
      await handleGmailCallback(code);
      return c.html(`
        <html><body style="font-family:sans-serif;padding:40px;background:#111;color:#fff;font-family:Montserrat,sans-serif">
          <h2 style="color:#4285F4">✅ Gmail erfolgreich verbunden!</h2>
          <p>Ab sofort können erkannte Sendungsnummern aus AliExpress-Logistik-Mails im Bestellungen-Tab vorgeschlagen werden.</p>
          <br>
          <a href="/" style="color:#4285F4;font-weight:bold">→ Zurück zur App</a>
        </body></html>
      `);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  // Liefert eine Drive-Datei über unseren Server mit korrektem Content-Type aus
  // (Bilder für eBay-Hotlinking + PDFs/Handbücher). Öffentlich erreichbar, aber nur mit
  // gültiger Signatur (?sig=...) — die nur getProxyUrl() selbst erzeugen kann.
  .get('/drive/file/:fileId', async (c) => {
    const fileId = c.req.param('fileId');
    if (!verifyFileSignature(fileId, c.req.query('sig'))) {
      return c.json({ error: 'Ungültige oder fehlende Signatur' }, 403);
    }
    try {
      const { downloadDriveFile } = await import('./drive');
      const { buffer, mimeType, name } = await downloadDriveFile(fileId);
      c.header('Content-Type', mimeType);
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
      c.header('Content-Disposition', `inline; filename="${name.replace(/"/g, '')}"`);
      return c.body(new Uint8Array(buffer)); // Node-Buffer ist Uint8Array<ArrayBufferLike>, Hono will Uint8Array<ArrayBuffer>
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .use('*', authMiddleware)
  .get('/ping', (c) => c.json({ message: `Pong! ${Date.now()}` }, 200))
  .get('/health', (c) => c.json({ status: 'ok' }, 200))
  // ─── TESTCODE: löst einen kontrollierten Fehler aus, um die Sentry-Anbindung zu verifizieren ──
  // Nur zum manuellen Nachweis der Fehlerüberwachung gedacht, nicht Teil der Fachlogik.
  // In Produktion deaktiviert (404, damit die Existenz des Endpunkts dort nicht sichtbar ist) —
  // lokal/staging (NODE_ENV != 'production') bleibt er nutzbar, um die Anbindung erneut zu prüfen.
  .get('/sentry-test-error', (c) => {
    if (process.env.NODE_ENV === 'production') {
      return c.json({ error: 'Not found' }, 404);
    }
    throw new Error('[Sentry-Testfehler] Kontrolliert ausgelöst zur Verifikation der Fehlerüberwachung');
  })
  .get('/scrape-amazon', async (c) => {
    let url = c.req.query('url');
    if (!url) return c.json({ error: 'url fehlt' }, 400);
    if (!url.includes('amazon')) return c.json({ error: 'Keine Amazon-URL' }, 400);

    try {
      const u = new URL(url);
      if (!u.searchParams.has('language')) u.searchParams.set('language', 'de_DE');
      if (!u.searchParams.has('th')) u.searchParams.set('th', '1');
      url = u.toString();
    } catch { /* ignore malformed url params */ }

    const data = await scrapeAmazon(url);
    if (!data) return c.json({ error: 'Amazon-Seite konnte nicht geladen werden. Bitte direkte Produkt-URL verwenden (amazon.de/dp/ASIN).' }, 503);
    return c.json(data, 200);
  })
  // eBay Marketplace Account Deletion Notification Endpoint
  // Docs: https://developer.ebay.com/marketplace-account-deletion
  .get('/ebay/deletion', async (c) => {
    const challengeCode = c.req.query('challenge_code');
    if (!challengeCode) return c.json({ error: 'challenge_code fehlt' }, 400);

    const VERIFY_TOKEN = 'stele-ebay-marketplace-deletion-verify-2024';
    const ENDPOINT = 'https://stele-e-transfer.onrender.com/api/ebay/deletion';

    // eBay erwartet SHA-256 Hash von: challengeCode + verificationToken + endpoint
    const crypto = await import('crypto');
    const hash = crypto.createHash('sha256')
      .update(challengeCode + VERIFY_TOKEN + ENDPOINT)
      .digest('hex');

    return c.json({ challengeResponse: hash }, 200);
  })
  .post('/ebay/deletion', async (c) => {
    // Eingehende Löschbenachrichtigungen — einfach 200 zurückgeben
    console.log('eBay deletion notification received');
    return c.json({ acknowledged: true }, 200);
  })

  // ─── eBay OAuth ─────────────────────────────────────────────────────────────
  .get('/ebay/auth', (c) => {
    const state = Math.random().toString(36).slice(2);
    const url = getOAuthUrl(state);
    return c.redirect(url);
  })
  .get('/ebay/callback', async (c) => {
    const code = c.req.query('code');
    if (!code) return c.json({ error: 'Kein Code' }, 400);
    try {
      const tokens = await exchangeCodeForToken(code);
      const grantedScopes = getRequestedScopeList().join(' ');
      await saveEbayRefreshToken(tokens.refresh_token, grantedScopes);
      return c.html(`
        <html><body style="font-family:sans-serif;padding:40px;background:#111;color:#fff">
          <h2 style="color:#4ADE80">✅ eBay erfolgreich neu verbunden!</h2>
          <p>Der neue Refresh Token wurde gespeichert und wird ab sofort verwendet.</p>
          <br>
          <a href="/einstellungen" style="color:#4ADE80;font-weight:bold">→ Zurück zu den Einstellungen</a>
        </body></html>
      `);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── eBay Verbindungsstatus (für Einstellungen-UI) ────────────────────────────
  .get('/ebay/status', async (c) => {
    let dbToken: string | null = null;
    let scopeValue: string | null = null;
    let updatedAt: string | null = null;
    try {
      const { db: database } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const tokenRow = await database.select().from(appSettings).where(eq(appSettings.key, 'ebay_refresh_token')).get();
      const scopeRow = await database.select().from(appSettings).where(eq(appSettings.key, 'ebay_refresh_token_scope')).get();
      if (tokenRow?.value) { dbToken = tokenRow.value; updatedAt = tokenRow.updatedAt ?? null; }
      if (scopeRow?.value) scopeValue = scopeRow.value;
    } catch { /* DB nicht verfügbar */ }

    const source: 'db' | 'env' | 'none' = dbToken ? 'db' : process.env.EBAY_REFRESH_TOKEN ? 'env' : 'none';
    const hasRefreshToken = source !== 'none';
    const scopes = scopeValue ? scopeValue.split(/\s+/).map(s => s.split('/').pop() ?? s) : null;
    const hasMarketingScope = scopeValue ? hasScope(scopeValue, 'sell.marketing') : false;

    return c.json({ connected: hasRefreshToken, hasRefreshToken, scopes, hasMarketingScope, source, updatedAt }, 200);
  })

  // ─── P-82: Shop-Kategorien des eigenen eBay-Shops abrufen (Server-Cache 1h) ─────────────────
  // Kategorien ändern sich selten — analog zum Listings-Cache unten (Muster übernommen, TTL
  // länger, da hier keine Preis-/Bestandsdaten drinstehen, die zeitnah aktuell sein müssen).
  .get('/ebay/store-categories', async (c) => {
    const CACHE_TTL = 60 * 60 * 1000; // 1 Stunde
    const cacheKey = 'ebay_store_categories';
    const cached = (globalThis as Record<string, unknown>)[cacheKey] as { ts: number; data: unknown } | undefined;
    const forceRefresh = c.req.query('refresh') === '1';

    if (!forceRefresh && cached && (Date.now() - cached.ts) < CACHE_TTL) {
      return c.json({ categories: cached.data }, 200);
    }

    try {
      const token = await getAccessToken();
      const categories = await getStoreCategories(token);
      (globalThis as Record<string, unknown>)[cacheKey] = { ts: Date.now(), data: categories };
      return c.json({ categories }, 200);
    } catch (e) {
      console.error('[eBay] getStoreCategories fehlgeschlagen:', e);
      return c.json({ error: e instanceof Error ? e.message : String(e), categories: [] }, 502);
    }
  })

  // ─── eBay alle Listings abrufen (Server-Cache 10 Min) ───────────────────────
  // In-Memory Cache damit der Browser nicht auf eBay API warten muss
  .get('/ebay/listings', async (c) => {
    // Cache
    const CACHE_TTL = 10 * 60 * 1000; // 10 Minuten
    const cacheKey = 'ebay_listings';
    const cached = (globalThis as Record<string, unknown>)[cacheKey] as { ts: number; data: unknown } | undefined;
    const forceRefresh = c.req.query('refresh') === '1';

    let ebayListings;
    if (!forceRefresh && cached && (Date.now() - cached.ts) < CACHE_TTL) {
      console.log('[eBay listings] Serving from cache');
      ebayListings = cached.data;
    } else {
      // Fund 11.11.2026: ein fehlgeschlagener/leerer eBay-Abruf wurde 10 Min als "0 Listings" gecacht. Jetzt: Fehler anzeigen,
      // nur volle Ergebnisse cachen.
      const res = await getSellerListingsResult();
      if (res.error) {
        delete (globalThis as Record<string, unknown>)[cacheKey];
        return c.json({ error: `eBay-Abruf fehlgeschlagen (${res.error}) — bitte neu laden` }, 502);
      }
      ebayListings = res.listings;
      if (res.listings.length > 0) (globalThis as Record<string, unknown>)[cacheKey] = { ts: Date.now(), data: ebayListings };
      else delete (globalThis as Record<string, unknown>)[cacheKey];
    }

    try {

      // DB importieren
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });

      // App-DB Produkte laden (für Match)
      const dbProducts = await db.select({
        id: schema.products.id,
        ebayListingId: schema.products.ebayListingId,
        buyPrice: schema.products.buyPrice,
        sellPrice: schema.products.sellPrice,
        asin: schema.products.asin,
        sourceUrl: schema.products.sourceUrl,
        generatedTitle: schema.products.generatedTitle,
        adRate: schema.products.adRate,
        lastPriceCheck: schema.products.lastPriceCheck,
        shipsFrom: schema.products.shipsFrom,
        // A-016: für "Ziel · Erwartet" + Stufen-Knöpfe im Listings-Tab (gleiche Anzeige wie im Produkte-Tab)
        targetMarginEur: schema.products.targetMarginEur,
        variantPrices: schema.products.variantPrices,
        variants: schema.products.variants,
        variantSellPrices: schema.products.variantSellPrices,
        aliCheckoutFactor: schema.products.aliCheckoutFactor,     // K-005: "Erwartet" im Listings-Tab mit Kassen-Faktor
        aliCheckoutFactorAt: schema.products.aliCheckoutFactorAt, // K-005
        ebayCategory: schema.products.ebayCategory,               // Bündel A+B: Provision je Kategorie für "Erwartet"
        htmlDescription: schema.products.htmlDescription,
      }).from(schema.products).all();

      // Index: ebayListingId → DB-Produkt. Paket 4: hasForeignContact wird hier berechnet (reine
      // Anzeige-Markierung für laufende Live-Angebote, mit findForeignEmails() — der Nachzieh-Weg
      // selbst prüft seit der eBay-Verstoßserie 2026-09-28 mit dem strengeren
      // description-compliance.ts-Validator, s. description-refresh.ts) und ersetzt htmlDescription
      // im Response (nur das Flag, nicht der Rohtext — Antwort bleibt schlank, s. Kommentar oben).
      const dbByListingId = new Map(
        dbProducts.filter(p => p.ebayListingId).map(p => {
          const { htmlDescription, ...rest } = p;
          return [p.ebayListingId!, { ...rest, hasForeignContact: findForeignEmails(htmlDescription ?? '').length > 0 }];
        })
      );

      // Match zusammenführen — Response schlank halten (nur 1 Bild pro Listing)
      const listings = ebayListings as import('./ebay').EbaySellerListing[];
      const merged = listings.map(listing => ({
        ...listing,
        appProduct: dbByListingId.get(listing.itemId) ?? null,
      }));

      // Paginierung via Query-Param ?page=1&limit=100
      const pageParam = parseInt(c.req.query('page') ?? '1');
      const limitParam = Math.min(parseInt(c.req.query('limit') ?? '335'), 335);
      const start = (pageParam - 1) * limitParam;
      const paginated = merged.slice(start, start + limitParam);

      return c.json({ listings: paginated, total: merged.length, page: pageParam, pages: Math.ceil(merged.length / limitParam) }, 200);
    } catch (e) {
      console.error('[eBay listings]', e);
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── eBay Listing Preis aktualisieren ────────────────────────────────────────
  .patch('/ebay/listings/:itemId/price', async (c) => {
    const itemId = c.req.param('itemId');
    const body = await c.req.json<{ price: number }>();
    if (!body.price || body.price <= 0) return c.json({ error: 'Ungültiger Preis' }, 400);

    try {
      // P-89-Fix: Trading-API ReviseInventoryStatus mit bloßer ItemID (ohne SKU) schlägt bei
      // Varianten-Listings immer mit eBays Fehler "Bestandseinheiten ... müssen zur Verfügung
      // gestellt werden" fehl. Erst Inventory API (mit korrekten Einzel-SKUs, auch für Varianten)
      // versuchen, Trading API nur als Fallback für Nicht-Varianten-Listings — gleiches Muster
      // wie bereits in updateEbayPriceInventory()/updateEbayPriceTrading() und recalculate-apply.
      const { updateEbayPriceInventory, updateEbayPriceTrading } = await import('./price-monitor');
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const dbProduct = await db.select().from(schema.products)
        .where(eq(schema.products.ebayListingId, itemId)).get();

      let ok = false;
      let error: string | undefined;
      if (dbProduct) {
        ok = await updateEbayPriceInventory(dbProduct.id, body.price);
      }
      if (!ok) {
        const tradingResult = await updateEbayPriceTrading(itemId, body.price);
        ok = tradingResult.ok;
        error = tradingResult.error;
      }

      if (!ok) {
        return c.json({ error: error ?? 'Preis-Update fehlgeschlagen (Inventory + Trading API)' }, 400);
      }

      // Auch in DB aktualisieren wenn Produkt verknüpft
      if (dbProduct) {
        await db.update(schema.products).set({ sellPrice: body.price, lastPriceCheck: new Date().toISOString() }).where(eq(schema.products.ebayListingId, itemId));
      }

      return c.json({ ok: true, newPrice: body.price }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── eBay Listing pausieren/beenden (via itemId direkt) ──────────────────────
  .delete('/ebay/listings/:itemId', async (c) => {
    const itemId = c.req.param('itemId');
    try {
      const { getAccessToken, endListing } = await import('./ebay');
      const token = await getAccessToken();
      const { ok, error } = await endListing(itemId, token);

      // DB-Produkt auch updaten wenn verknüpft
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      // OFFEN 013 Regel 6a: Verknüpfung NUR lösen, wenn eBay das Ende bestätigt hat (oder das Angebot
      // nachweislich schon beendet war). Vorher wurde auch bei eBay-Fehler entknüpft ("warning").
      const { shouldUnlinkAfterEnd } = await import('../shared/listing-guard');
      if (!shouldUnlinkAfterEnd({ ok, error })) {
        console.warn('[eBay EndItem] nicht bestätigt, Verknüpfung bleibt', itemId, error);
        return c.json({ error: `eBay hat das Beenden nicht bestätigt: ${error ?? 'Fehler'} — in der App wurde nichts geändert.` }, 502);
      }
      const dbProduct = await db.select().from(schema.products)
        .where(eq(schema.products.ebayListingId, itemId)).get();
      if (dbProduct) {
        await db.update(schema.products).set({
          ebayListingId: null, ebayStatus: 'none', ebayError: null
        }).where(eq(schema.products.ebayListingId, itemId));
      }
      delete (globalThis as Record<string, unknown>)['ebay_listings']; // OFFEN 013: Listings-Cache sofort verwerfen
      console.log('[eBay EndItem] beendet', itemId, dbProduct ? `entknüpft stele-${dbProduct.id}` : 'ohne App-Produkt', ok ? '' : `(war schon beendet: ${error})`);
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Bestellungen (Grundgerüst — nur Anzeige, P13) ───────────────────────────
  .get('/ebay/orders', async (c) => {
    const CACHE_TTL = 5 * 60 * 1000; // 5 Minuten
    const cacheKey = 'ebay_orders';
    const cached = (globalThis as Record<string, unknown>)[cacheKey] as { ts: number; data: unknown } | undefined;
    const forceRefresh = c.req.query('refresh') === '1';

    let orders;
    if (!forceRefresh && cached && (Date.now() - cached.ts) < CACHE_TTL) {
      orders = cached.data;
    } else {
      try {
        orders = await getAllOrders();
        (globalThis as Record<string, unknown>)[cacheKey] = { ts: Date.now(), data: orders };
      } catch (e) {
        return c.json({ error: String(e) }, 500);
      }
    }

    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      // Lokale Zusatzinfos (Tracking, Notizen) mit eBay-Bestellungen zusammenführen
      const notes = await db.select().from(schema.orderNotes).all();
      const notesByOrderId = new Map(notes.map(n => [n.ebayOrderId, n]));

      // Einkaufspreise für Netto-Berechnung laden
      // Match über: 1) SKU-Präfix "stele-{productId}" (neue Listings) 2) ASIN direkt 3) Base64-dekodierte ASIN (alte Ecomsniper-Listings)
      const allProducts = await db.select({
        id: schema.products.id,
        asin: schema.products.asin,
        buyPrice: schema.products.buyPrice,
        shipsFrom: schema.products.shipsFrom,
        sourceUrl: schema.products.sourceUrl,
        ebayListingId: schema.products.ebayListingId,
        variantPrices: schema.products.variantPrices,
        variants: schema.products.variants,
        adRate: schema.products.adRate,
        aliCheckoutFactor: schema.products.aliCheckoutFactor,     // K-005
        aliCheckoutFactorAt: schema.products.aliCheckoutFactorAt, // K-005
        ebayCategory: schema.products.ebayCategory,               // Bündel A+B: Provision je Kategorie im Bestellungs-Gewinn
      }).from(schema.products).all();
      // Teil 3B (2026-09-13): Matching-Regeln nach src/api/order-matching.ts ausgelagert (reiner
      // Extract, identische Logik), damit das Verkaufszahlen-Berichtsskript dieselbe Zuordnung nutzt.
      const productLookups = buildProductLookups(allProducts);
      const findProductForSku = (sku: string | null) => findProductForSkuShared(sku, productLookups);
      // A-014: der Rückfall-Einkauf rechnet nach Preisformel v2 (computeAliCosts), s. order-matching.ts.

      const merged = (orders as import('./ebay').EbayOrder[]).map(order => {
        const note = notesByOrderId.get(order.orderId) ?? null;

        // Quell-Links (AliExpress-Artikel, eBay-Listing) — erstes Line-Item mit bekanntem
        // Produkt-Match liefert die jeweilige Referenz; unabhängig voneinander gesucht,
        // damit ein teilweise bekanntes Multi-Artikel-Order trotzdem beide Links zeigen kann.
        let aliexpressUrl: string | null = null;
        let ebayListingUrl: string | null = null;
        for (const li of order.lineItems) {
          // eBay-Link zuerst PRIMÄR aus der eigenen legacyItemId der Bestellung bauen (P-90) —
          // robuster als der SKU→Produkt-DB-Abgleich, der fehlschlägt, sobald das Produkt nicht
          // (mehr) in unserer DB steht. DB-Abgleich bleibt Fallback für den Fall, dass eBay das
          // Feld einmal nicht liefert.
          if (!ebayListingUrl && li.legacyItemId) ebayListingUrl = `https://www.ebay.de/itm/${li.legacyItemId}`;

          const product = findProductForSku(li.sku);
          if (!product) continue;
          if (!ebayListingUrl && product.ebayListingId) ebayListingUrl = `https://www.ebay.de/itm/${product.ebayListingId}`;
          if (aliexpressUrl || !product.sourceUrl) continue;

          // Varianten-spezifischer AliExpress-Link (P-90/P-83-Ansatz): nur verlinken, wenn die
          // bestellte Varianten-SKU sich EXAKT einem einzelnen variantPrices-Eintrag zuordnen
          // lässt (gleiche slugify()-Kodierung wie beim Listing-Erstellen) — sonst lieber der
          // allgemeine Produktlink als eine geratene, möglicherweise falsche Variante.
          let matchedSkuId: string | null = null;
          if (li.sku?.startsWith(`stele-${product.id}-`) && product.variantPrices) {
            const suffix = li.sku.slice(`stele-${product.id}-`.length);
            try {
              const variants = JSON.parse(product.variantPrices) as Array<{ skuId: string; attrs?: Record<string, string> }>;
              const candidates = variants.filter(v => {
                const computedSuffix = Object.values(v.attrs ?? {}).map(slugify).filter(Boolean).join('-');
                return computedSuffix === suffix;
              });
              if (candidates.length === 1) matchedSkuId = candidates[0].skuId;
            } catch { /* ignore */ }
          }

          aliexpressUrl = matchedSkuId
            ? `${product.sourceUrl}${product.sourceUrl.includes('?') ? '&' : '?'}sku_id=${matchedSkuId}`
            : product.sourceUrl;
        }

        // PRIO-1-PAKET (2026-09-24): EINE Rechenstelle für beide Zweige (manuell/automatisch),
        // inkl. eBay-Gebühren (Punkt "ERGEBNIS") und der pflegbaren Zollpauschale (Punkt "ZOLL") —
        // s. computeOrderNettoErgebnis() in order-matching.ts.
        const netto = computeOrderNettoErgebnis({
          orderTotal: order.total,
          // K-017: Anzeigengebühr nach eBay-Kennzeichen „Verkauft über Anzeigen“ statt nach dem heutigen adRate.
          lineItems: order.lineItems.map(li => ({ sku: li.sku, quantity: li.quantity, soldViaAd: li.soldViaAdCampaign, lineItemCost: li.lineItemCost })),
          manualBuyPrice: note?.manualBuyPrice,
          orderDate: order.orderDate,
          findProduct: (sku) => {
            const product = findProductForSku(sku);
            // K-004 Varianten/Anzeigensatz, K-005 Kassen-Faktor — Umwandlung an EINER Stelle (order-matching.ts).
            return product ? orderProductInfoFromRow(product) : null;
          },
        });
        // OFFEN 007: Packmenge je Position → "bei AliExpress N Stück bestellen" (nur wenn ≠ eBay-Menge, d. h. Packmenge > 1).
        const aliQuantities: Record<string, number> = {};
        for (const li of order.lineItems) {
          const product = findProductForSku(li.sku);
          if (!product?.variantPrices || !li.sku) continue;
          try {
            const entries = JSON.parse(product.variantPrices) as Array<{ attrs?: Record<string, string>; packQty?: number }>;
            const suffix = li.sku.startsWith(`stele-${product.id}-`) ? li.sku.slice(`stele-${product.id}-`.length) : '';
            const hits = entries.filter(v => (Object.values(v.attrs ?? {}).map(slugify).filter(Boolean).join('-')) === suffix);
            const pack = hits.length === 1 ? normalizePackQty(hits[0].packQty) : 1;
            if (pack > 1) aliQuantities[li.lineItemId] = aliOrderQuantity(li.quantity, pack);
          } catch { /* ignore */ }
        }
        return {
          ...order,
          aliQuantities,
          localNote: note,
          nettoEinkauf: netto.nettoEinkauf,
          nettoErgebnis: netto.nettoErgebnis,
          nettoGebuehren: netto.nettoGebuehren,
          nettoQuelle: netto.nettoQuelle,
          nettoAnzeige: netto.nettoAnzeige ?? null,
          aliexpressUrl,
          ebayListingUrl,
        };
      });

      // Automatische Rechnungs-Generierung für neue Bestellungen ohne bisherige Rechnung
      // Läuft im Hintergrund, blockiert die Response nicht
      const newOrders = (orders as import('./ebay').EbayOrder[]).filter(o => !notesByOrderId.get(o.orderId)?.invoiceGeneratedAt);
      if (newOrders.length > 0) {
        (async () => {
          const { generateInvoicePdf } = await import('./invoice');
          const invoicesDir = `${import.meta.dir}/../../dist/invoices`;
          for (const order of newOrders.slice(0, 10)) { // Sicherheitslimit pro Durchlauf
            try {
              const pdf = await generateInvoicePdf({
                orderId: order.orderId,
                orderDate: order.orderDate,
                buyerName: order.shippingAddress?.fullName ?? order.buyerUsername,
                buyerAddress: {
                  city: order.shippingAddress?.city,
                  postalCode: order.shippingAddress?.postalCode,
                  countryCode: order.shippingAddress?.countryCode,
                },
                lineItems: order.lineItems.map(li => ({
                  title: li.title,
                  quantity: li.quantity,
                  unitPrice: order.total / Math.max(1, order.lineItems.reduce((a, l) => a + l.quantity, 0)),
                })),
                total: order.total,
                currency: order.currency,
              });
              const fileName = `Rechnung-${order.orderId}.pdf`;
              await Bun.write(`${invoicesDir}/${fileName}`, pdf);
              let invoicePath = `/invoices/${fileName}`;

              // Zusaetzlich (bevorzugt) auf Google Drive sichern - lokaler Server-Speicher ist ephemeral (geht bei Deploy verloren)
              try {
                const { isDriveConnected, findOrCreatePath, uploadToDrive } = await import('./drive');
                if (await isDriveConnected()) {
                  const folderId = await findOrCreatePath(['RECHNUNG', 'E-Commerce-Plattform', 'stele-e-transfer']);
                  const uploaded = await uploadToDrive(pdf, fileName, 'application/pdf', folderId);
                  invoicePath = uploaded.webViewLink;
                }
              } catch (driveErr) {
                console.error(`[Rechnung Auto-Gen] Drive-Upload fehlgeschlagen fuer ${order.orderId}, lokaler Pfad bleibt:`, driveErr);
              }

              await db.insert(schema.orderNotes).values({
                ebayOrderId: order.orderId,
                invoiceGeneratedAt: new Date().toISOString(),
                invoicePath,
              }).onConflictDoUpdate({
                target: schema.orderNotes.ebayOrderId,
                set: { invoiceGeneratedAt: new Date().toISOString(), invoicePath },
              });
            } catch (e) {
              console.error(`[Rechnung Auto-Gen] Fehler bei ${order.orderId}:`, e);
            }
          }
        })();
      }

      return c.json({ orders: merged, total: merged.length }, 200);
    } catch (e) {
      // Falls DB nicht verfügbar: trotzdem eBay-Daten ohne lokale Notizen zurückgeben
      return c.json({ orders, total: (orders as unknown[]).length }, 200);
    }
  })

  // ─── Rechnung/Quittung PDF (Ein-Klick-Download, on-demand generiert) ─────────
  .get('/ebay/orders/:orderId/invoice', async (c) => {
    const orderId = c.req.param('orderId');
    try {
      const allOrders = await getAllOrders();
      const order = allOrders.find(o => o.orderId === orderId);
      if (!order) return c.json({ error: 'Bestellung nicht gefunden' }, 404);

      Sentry.setContext('order_processing', { ebayOrderId: orderId, total: order.total });

      const { generateInvoicePdf } = await import('./invoice');
      const pdf = await generateInvoicePdf({
        orderId: order.orderId,
        orderDate: order.orderDate,
        buyerName: order.shippingAddress?.fullName ?? order.buyerUsername,
        buyerAddress: {
          city: order.shippingAddress?.city,
          postalCode: order.shippingAddress?.postalCode,
          countryCode: order.shippingAddress?.countryCode,
        },
        lineItems: order.lineItems.map(li => ({
          title: li.title,
          quantity: li.quantity,
          unitPrice: order.total / Math.max(1, order.lineItems.reduce((a, l) => a + l.quantity, 0)),
        })),
        total: order.total,
        currency: order.currency,
      });

      return new Response(new Uint8Array(pdf), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="Rechnung-${orderId}.pdf"`,
        },
      });
    } catch (e) {
      Sentry.captureException(e);
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Neue-Bestellung-Benachrichtigung auslösen (GitHub Actions Cron, siehe order-notifier.ts) ────
  .get('/orders/check', async (c) => {
    try {
      const { checkAndNotifyNewOrders } = await import('./order-notifier');
      const force = c.req.query('force') === '1';
      const result = await checkAndNotifyNewOrders({ force });
      return c.json({ ok: true, ...result }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })

  // ─── Bestellungs-Zusatzinfos speichern (AliExpress-Bestellnummer, Rechnung-URL, manuell versendet) ──
  // Sendungsnummer bei eBay prüfen (18.10.2026): liest bei eBay (NUR LESEN), ob die App-Nummer dort schon hinterlegt ist.
  // Treffer → tracking_ebay_submitted = true (gelber Hinweis verschwindet). Kein Treffer → Hinweis bleibt, mit Grund.
  // Ohne orderIds: alle Bestellungen mit Sendungsnummer, die noch nicht als übermittelt gelten (höchstens 40 je Aufruf).
  .post('/order-notes/verify-tracking', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as { orderIds?: unknown };
      const ids = Array.isArray(body.orderIds) ? body.orderIds.filter((x): x is string => typeof x === 'string' && /^[\w-]+$/.test(x)) : null;
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const { getShippingFulfillments } = await import('./ebay');
      const { compareTracking } = await import('../shared/tracking-verify');
      const notes = (await db.select().from(schema.orderNotes).all())
        .filter(n => n.trackingNumber?.trim() && n.trackingEbaySubmitted !== true && (!ids || ids.includes(n.ebayOrderId)))
        .slice(0, 40);
      const results: Array<{ orderId: string; result: string; onEbay?: string[]; error?: string }> = [];
      for (const n of notes) {
        try {
          const onEbay = await getShippingFulfillments(n.ebayOrderId);
          const result = compareTracking(n.trackingNumber!, onEbay, n.carrier);
          const now = new Date().toISOString();
          const day = now.slice(0, 10);
          if (result === 'match') {
            // OFFEN 009 Punkt 2: Versanddienst von eBay übernehmen, wenn in der App leer (reines DB-Update, löst nichts bei eBay aus).
            const { decideCarrier } = await import('../shared/carrier-guess');
            const carrier = n.carrier?.trim() ? undefined : (decideCarrier({ local: n.trackingNumber, ebayCodes: onEbay.map(f => f.carrier) })?.carrier ?? undefined);
            await db.update(schema.orderNotes).set({ trackingEbaySubmitted: true, trackingEbaySubmittedError: null, updatedAt: now, ...(carrier ? { carrier } : {}) })
              .where(eq(schema.orderNotes.ebayOrderId, n.ebayOrderId));
          } else {
            const msg = result === 'missing'
              ? `Geprüft ${day}: eBay hat für diese Bestellung noch KEINE Sendungsnummer.`
              : `Geprüft ${day}: eBay hat eine ANDERE Sendungsnummer: ${onEbay.map(f => f.trackingNumber).join(', ')}`;
            await db.update(schema.orderNotes).set({ trackingEbaySubmittedError: msg, updatedAt: now })
              .where(eq(schema.orderNotes.ebayOrderId, n.ebayOrderId));
          }
          results.push({ orderId: n.ebayOrderId, result, onEbay: onEbay.map(f => f.trackingNumber) });
        } catch (e) {
          results.push({ orderId: n.ebayOrderId, result: 'error', error: String(e).slice(0, 300) });
        }
      }
      console.log(`[Sendung prüfen] ${results.length} geprüft: ${results.filter(r => r.result === 'match').length} bei eBay vorhanden, ${results.filter(r => r.result === 'missing').length} fehlen, ${results.filter(r => r.result === 'different').length} abweichend, ${results.filter(r => r.result === 'error').length} Fehler`);
      return c.json({ ok: true, results }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  .patch('/order-notes/:ebayOrderId', async (c) => {
    const ebayOrderId = c.req.param('ebayOrderId');
    try {
      const body = await c.req.json() as {
        aliexpressOrderId?: string;
        aliexpressInvoiceUrl?: string;
        markShipped?: boolean; // true = jetzt als versendet markieren (lokal, manuell)
        internalNote?: string;
        manualBuyPrice?: number | null; // tatsaechlicher Einkaufspreis laut Rechnung
        trackingNumber?: string;
        carrier?: string;
        markCustomerNotified?: boolean; // P-85: Bewertungsbitte wurde manuell verschickt
        markThankYouSent?: boolean; // P-86: Danke+Sendungsnummer-Entwurf wurde manuell verschickt
      };
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const existingNote = await db.select().from(schema.orderNotes).where(eq(schema.orderNotes.ebayOrderId, ebayOrderId)).get();

      // A-038 (AH-02): eine AliExpress-Bestellnummer ist nie eine Sendungsnummer — weder speichern
      // noch an eBay schicken. Verglichen wird mit der Nummer dieser Bestellung (neu oder gespeichert)
      // UND mit jeder aliexpress_order_id in order_notes.
      if (body.trackingNumber?.trim()) {
        const allAliIds = (await db.select({ id: schema.orderNotes.aliexpressOrderId }).from(schema.orderNotes).all()).map(r => r.id);
        if (isAliOrderIdNotTracking(body.trackingNumber, [...allAliIds, existingNote?.aliexpressOrderId, body.aliexpressOrderId])) {
          return c.json({ error: ALI_ORDER_ID_AS_TRACKING_ERROR }, 400);
        }
      }

      const update: Partial<typeof schema.orderNotes.$inferInsert> = { updatedAt: new Date().toISOString() };
      if (body.aliexpressOrderId !== undefined) update.aliexpressOrderId = body.aliexpressOrderId || null;
      if (body.aliexpressInvoiceUrl !== undefined) update.aliexpressInvoiceUrl = body.aliexpressInvoiceUrl || null;
      if (body.internalNote !== undefined) update.internalNote = body.internalNote || null;
      if (body.markShipped) {
        update.shippedAt = new Date().toISOString();
      } else if (body.trackingNumber?.trim() && !existingNote?.shippedAt) {
        // P-100: eine gespeicherte Sendungsnummer zählt ebenfalls als "versendet" — vorher wurde
        // shippedAt NUR beim expliziten "Als verschickt markieren"-Klick gesetzt, wodurch
        // Bestellungen, bei denen nur die Sendungsnummer eingetragen wurde (normaler Flow, z.B.
        // aus einem P-84-Gmail-Vorschlag übernommen), nie einen shippedAt-Wert bekamen — der
        // komplette P-97/P-99-Zeitfallback lief für sie nie an (Live-Fund: Caner San u.a., seit
        // 21 Tagen unterwegs, von eBay längst als "Zugestellt" bestätigt, aber nie ein
        // Vorschlag/Warnung). Nur setzen wenn noch nicht vorhanden, damit ein späteres Korrigieren
        // der Sendungsnummer den Countdown nicht zurücksetzt.
        update.shippedAt = new Date().toISOString();
      }
      if (body.manualBuyPrice !== undefined) update.manualBuyPrice = body.manualBuyPrice;
      if (body.trackingNumber !== undefined) update.trackingNumber = body.trackingNumber || null;
      if (body.carrier !== undefined) update.carrier = body.carrier || null;
      if (body.markCustomerNotified) update.customerNotifiedAt = new Date().toISOString();
      if (body.markThankYouSent) update.thankYouSentAt = new Date().toISOString();

      Sentry.setContext('order_processing', {
        ebayOrderId,
        manualBuyPrice: body.manualBuyPrice ?? null,
      });

      await db.insert(schema.orderNotes).values({ ebayOrderId, ...update })
        .onConflictDoUpdate({ target: schema.orderNotes.ebayOrderId, set: update });

      // K-005: neuer Rechnungsbetrag → Kassen-Faktoren nachjustieren. Im Hintergrund (eBay-Bestellabruf dauert), Fehler nur loggen —
      // die Antwort dieses Endpunkts bleibt unverändert.
      if (body.manualBuyPrice != null) {
        void import('./checkout-factor-sync')
          .then(m => m.syncCheckoutFactors())
          .then(r => console.log(`[K-005] Faktor-Abgleich nach Rechnung ${ebayOrderId}: ${r.geschrieben} geschrieben, ${r.übersprungen.length} übersprungen`))
          .catch(e => console.warn(`[K-005] Faktor-Abgleich nach Rechnung ${ebayOrderId} fehlgeschlagen:`, e));
      }

      // eBay-Übermittlung NUR bei explizitem gemeinsamem Speichern von Sendungsnummer + Carrier
      // durch den Nutzer — kein Auto-Trigger. Lokal ist zu diesem Zeitpunkt bereits gespeichert,
      // ein eBay-Fehler hier darf das nicht als Erfolg überdecken (P-36-Prinzip).
      //
      // P-98: das Ergebnis (Erfolg/Fehler) wird jetzt zusätzlich PERSISTENT in
      // tracking_ebay_submitted/tracking_ebay_submitted_error gespeichert — vorher gab es dafür
      // nur einen 4-Sekunden-Toast im Frontend, danach sah eine fehlgeschlagene Übermittlung in
      // der DB exakt so aus wie eine erfolgreiche (trackingNumber war so oder so gesetzt). Das
      // führte dazu, dass P-86 ("Danke-Nachricht, Sendungsnummer übermittelt") einen Erfolg
      // vortäuschte, obwohl eBay den Call abgelehnt hatte (Live-Fund: Bestellung Engel).
      let ebayResult: { submitted: boolean; error?: string } | undefined;
      if (body.trackingNumber?.trim() && body.carrier?.trim()) {
        try {
          await createShippingFulfillment(ebayOrderId, body.trackingNumber.trim(), body.carrier.trim());
          ebayResult = { submitted: true };
        } catch (e) {
          ebayResult = { submitted: false, error: String(e) };
        }
        await db.update(schema.orderNotes).set({
          trackingEbaySubmitted: ebayResult.submitted,
          trackingEbaySubmittedError: ebayResult.error ?? null,
          updatedAt: new Date().toISOString(),
        }).where(eq(schema.orderNotes.ebayOrderId, ebayOrderId));
      }

      return c.json({ ok: true, ...(ebayResult ? { ebay: ebayResult } : {}) }, 200);
    } catch (e) {
      Sentry.captureException(e);
      return c.json({ error: String(e) }, 500);
    }
  })
  // ─── P-86: Danke+Sendungsnummer-Entwurf für gerade versandte Bestellungen ────
  // V1: reiner Entwurf, KEIN Versand-Mechanismus (wie P-85) — der einmalige Live-Test von
  // AddMemberMessageAAQToPartner wird separat besprochen, bevor hier automatisch gesendet wird.
  // Kein Gmail nötig: der Auslöser ist rein, dass P-80 bereits erfolgreich eine trackingNumber
  // gespeichert hat — läuft daher live bei jedem Aufruf, unabhängig vom Gmail-Verbindungsstatus.
  //
  // P-98: zusätzlich ausgeschlossen, wenn tracking_ebay_submitted bekanntermaßen false ist (eBay
  // hat den letzten Übermittlungsversuch abgelehnt) — vorher wurde hier fälschlich "erfolgreich
  // übermittelt" suggeriert, obwohl eBay die Sendungsnummer nie erhalten hatte (Live-Fund
  // Bestellung Engel). Bewusst NICHT ausgeschlossen bei NULL (unbekannt/Altbestand von vor
  // diesem Fix) — sonst würden alle bisherigen, tatsächlich erfolgreichen Übermittlungen
  // plötzlich fälschlich als fehlgeschlagen behandelt.
  .get('/thank-you-suggestions', async (c) => {
    try {
      const orders = await getAllOrders();
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const notes = await db.select().from(schema.orderNotes).all();
      const noteByOrderId = new Map(notes.map(n => [n.ebayOrderId, n]));

      const suggestions: Array<{ orderId: string; draftText: string }> = [];
      for (const o of orders) {
        const note = noteByOrderId.get(o.orderId);
        if (!note?.trackingNumber || note.thankYouSentAt || note.trackingEbaySubmitted === false) continue;

        const buyerName = o.shippingAddress?.fullName || o.buyerUsername;
        const itemTitle = o.lineItems.length === 1 ? o.lineItems[0].title : null;
        const orderPhrase = itemTitle ? `Ihre Bestellung "${itemTitle}"` : 'Ihre Bestellung bei uns';
        const draftText = `Hallo ${buyerName}, vielen Dank für ${orderPhrase}! Ihre Sendung ist unterwegs — Sendungsnummer: ${note.trackingNumber} (${note.carrier ?? 'Sonstige'}). Bei Fragen sind wir jederzeit für Sie da.\n\nViele Grüße, Stele E-Transfer`;

        suggestions.push({ orderId: o.orderId, draftText });
      }

      return c.json({ suggestions }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 503);
    }
  })

  // ─── Paket 3: Einzel-Nachzieh-Weg für EIN laufendes Angebot (KEIN Bulk) ─────────────────────
  // Bereinigt die gespeicherte Beschreibung (GPSR-Tab: Rohtext mit Kontakten Dritter → neutraler
  // Hinweis) und lädt sie für dieses eine Angebot hoch (Inventory-API, P71-C Teil 2: im selben PUT auch `regulatory`, kein Trading-Fallback).
  // Standard ist ein reiner Probelauf (nichts wird geschrieben); nur `{ "confirm": true }` schreibt.
  // Bleibt nach der Bereinigung noch eine fremde E-Mail-Adresse im Text, wird NICHT hochgeladen (422).
  // Fehlen GPSR-Pflichtangaben, wird nichts gesendet (422).
  // Paket 4: Logik nach description-refresh.ts ausgelagert — dieselbe Funktion, die auch die
  // Stapel-Route (weiter unten) nutzt. Kein zweiter Weg, keine Kopie (GRUNDGESETZ Regel 8).
  .post('/ebay/products/:productId/refresh-description', async (c) => {
    try {
      const productId = Number(c.req.param('productId'));
      const body = await c.req.json().catch(() => ({})) as { confirm?: boolean; version?: string };
      // Inhaber-Ja 22.11.2026: v4 je Produkt (nur Einzel-Route; ohne Angabe gilt der Schalter DESCRIPTION_VERSION)
      const version = body.version === 'v4' ? 'v4' as const : body.version === 'v3' ? 'v3' as const : undefined;
      const { refreshOneProductDescription } = await import('./description-refresh');
      const { db, schema } = await import('../db/index').then(async m => {
        const sc = await import('../db/schema');
        return { db: m.db, schema: sc };
      });
      const outcome = await refreshOneProductDescription(productId, { confirm: body.confirm, version }, {
        getProduct: async (id) => db.select().from(schema.products).where(eq(schema.products.id, id)).get(),
        reviseListingContent: reviseListingDescriptionVerified, // Rücklesen: ok nur, wenn eBay den Text zeigt (Fund 243)
        updateProductDescription: async (id, htmlDescription) => {
          await db.update(schema.products).set({ htmlDescription, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, id));
        },
        getReturnTerms: async () => (await import('./ebay')).fetchReturnTerms(), // OFFEN 029
        getDeliveryTimes: loadDeliveryTimes, // OFFEN 030
        getWeeeRegNr: async () => (await getElectricSettings()).weeeRegNr, // Beschreibung v4 (nur bei Schalter v4 sichtbar)
      });
      if (!outcome.ok) {
        return c.json({ error: outcome.error, ...(outcome.violations ? { violations: outcome.violations } : {}) }, outcome.httpStatus);
      }
      return c.json(outcome, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  // ─── Paket 4: Stapel-Nachzieh-Weg für mehrere laufende Angebote ────────────────────────────
  // Harte Obergrenze MAX_DESCRIPTION_REFRESH_BATCH Produkte je Aufruf (Ablehnung mit Klartext bei
  // mehr). Ohne confirm ist es ein Trockenlauf — es wird NICHTS hochgeladen. Nutzt exakt dieselbe
  // refreshOneProductDescription()-Logik wie die Einzel-Route oben, inkl. derselben 422-Sperre.
  // Bricht ein Produkt ab, läuft der Rest weiter; der Fehler steht im Wortlaut im Ergebnis.
  .post('/ebay/descriptions/refresh-batch', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as { productIds?: unknown; confirm?: boolean };
      const productIds = body.productIds;
      if (!Array.isArray(productIds) || productIds.length === 0 || !productIds.every(id => typeof id === 'number' && Number.isFinite(id))) {
        return c.json({ error: 'productIds (nicht-leeres Array von Zahlen) erforderlich' }, 400);
      }
      const { checkBatchSize, refreshDescriptionsBatch } = await import('./description-refresh');
      const sizeError = checkBatchSize(productIds);
      if (sizeError) return c.json({ error: sizeError }, 400);
      const { db, schema } = await import('../db/index').then(async m => {
        const sc = await import('../db/schema');
        return { db: m.db, schema: sc };
      });
      const { results } = await refreshDescriptionsBatch(productIds, { confirm: body.confirm }, {
        getProduct: async (id) => db.select().from(schema.products).where(eq(schema.products.id, id)).get(),
        reviseListingContent: reviseListingDescriptionVerified, // Rücklesen: ok nur, wenn eBay den Text zeigt (Fund 243)
        updateProductDescription: async (id, htmlDescription) => {
          await db.update(schema.products).set({ htmlDescription, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, id));
        },
        getReturnTerms: async () => (await import('./ebay')).fetchReturnTerms(), // OFFEN 029
        getDeliveryTimes: loadDeliveryTimes, // OFFEN 030
        getWeeeRegNr: async () => (await getElectricSettings()).weeeRegNr, // Beschreibung v4 (nur bei Schalter v4 sichtbar)
      });
      return c.json({ results }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── eBay Listing Titel/Beschreibung live ändern (Sync-Funktion, von Listings- UND Produkte-Tab genutzt) ──
  .patch('/ebay/listings/:itemId/content', async (c) => {
    const itemId = c.req.param('itemId');
    try {
      const body = await c.req.json() as { title?: string; htmlDescription?: string };
      if (body.title === undefined && body.htmlDescription === undefined) {
        return c.json({ error: 'title oder htmlDescription erforderlich' }, 400);
      }
      // eBay-Verstoßserie 2026-09-28: diese Route wird u.a. vom manuellen Beschreibungs-Editor
      // (Produkte-Tab) direkt mit clientseitig gebautem HTML aufgerufen — dieselbe zentrale
      // Sperre (checkOutgoingListingText, P71-B Teil 2: Titel UND Beschreibung, alle Dauerregeln)
      // wie /ebay/list und der Nachzieh-Weg (GRUNDGESETZ Regel 8).
      const violations = checkOutgoingListingText({ title: body.title, description: body.htmlDescription });
      if (violations.length > 0) {
        return c.json({ error: `Titel/Beschreibung verstößt gegen die Dauerregeln (E-Mail, Link/Domain, GPSR-Rohtext, Versandangaben): ${formatComplianceViolations(violations)}`, violations }, 400);
      }
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const dbProduct = await db.select().from(schema.products)
        .where(eq(schema.products.ebayListingId, itemId)).get();
      // P71-B Teil 2: Beschreibung bei verknüpftem Produkt über reviseListingDescription() (Inventory-API
      // zuerst, Trading-API als Rückfall) — die reine Trading-API scheitert bei Inventory-Angeboten.
      // Reiner Titel-Edit oder unverknüpftes Angebot: unverändert Trading-API (kein productId → keine SKU).
      const result = body.htmlDescription !== undefined && dbProduct
        ? await reviseListingDescriptionVerified(dbProduct.id, itemId, { htmlDescription: body.htmlDescription, title: body.title }) // Rücklesen (Fund 243)
        : await reviseListingContent(itemId, body);
      if (!result.ok) return c.json({ error: result.error }, 400);

      // DB auch aktualisieren wenn Produkt verknüpft
      if (dbProduct) {
        const update: Partial<typeof schema.products.$inferInsert> = { updatedAt: new Date().toISOString() };
        if (body.title !== undefined) update.generatedTitle = body.title;
        if (body.htmlDescription !== undefined) update.htmlDescription = body.htmlDescription;
        await db.update(schema.products).set(update).where(eq(schema.products.ebayListingId, itemId));
      }
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Massenaktionen: Preis / Beenden / Anzeige-Rate / Kategorie für mehrere Listings ──
  .post('/ebay/listings/bulk/price', async (c) => {
    try {
      const body = await c.req.json() as { itemIds: string[]; mode: 'percent' | 'fixed' | 'set'; value: number };
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      // P-15: Trading-API-Update über updateEbayPriceTrading() statt eigener Inline-Implementierung —
      // die Funktion prüft per hasVariations() vorher, ob das Listing Varianten hat (P-14), sonst
      // schlägt ReviseInventoryStatus dort garantiert fehl.
      const { updateEbayPriceTrading } = await import('./price-monitor');
      const results: Array<{ itemId: string; ok: boolean; oldPrice?: number; newPrice?: number; error?: string }> = [];
      const listings = await getAllSellerListings();
      const byId = new Map(listings.map(l => [l.itemId, l]));

      for (const itemId of body.itemIds) {
        const listing = byId.get(itemId);
        if (!listing) { results.push({ itemId, ok: false, error: 'Listing nicht gefunden' }); continue; }
        let newPrice = listing.currentPrice;
        if (body.mode === 'percent') newPrice = listing.currentPrice * (1 + body.value / 100);
        else if (body.mode === 'fixed') newPrice = listing.currentPrice + body.value;
        else if (body.mode === 'set') newPrice = body.value;
        newPrice = Math.max(0.01, Math.round(newPrice * 100) / 100);

        const tradingResult = await updateEbayPriceTrading(itemId, newPrice);
        if (tradingResult.ok) {
          await db.update(schema.products).set({ sellPrice: newPrice, lastPriceCheck: new Date().toISOString() }).where(eq(schema.products.ebayListingId, itemId));
          results.push({ itemId, ok: true, oldPrice: listing.currentPrice, newPrice });
        } else {
          results.push({ itemId, ok: false, oldPrice: listing.currentPrice, error: tradingResult.error ?? 'Fehler' });
        }
        await new Promise(r => setTimeout(r, 400)); // eBay Rate-Limit schonen
      }
      return c.json({ results }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Preise mit korrigierter Formel neu berechnen (P-8, P-27/P-28) — nur Vorschau ───────
  // Varianten-Produkte (früher per P-13/P-14 komplett ausgeschlossen) erscheinen jetzt mit
  // eigener Zeile pro Variante (isVariant:true, variantBreakdown) — Anforderung 1 + 3.
  .get('/ebay/listings/recalculate-preview', async (c) => {
    try {
      const { isChinaShipping, computeVariantPriceRows, safeUniformVariantPrice } = await import('./price-monitor');
      const { computeMinSellPrice, applyDecreaseCap, DEFAULT_PRICING_CONFIG, defaultEbayFeeRateGross, ebayLocationFactorFor, ebayFeeRatePercentFor, aliShippingOverride } = await import('../shared/pricing');
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });

      const listings = await getAllSellerListings();
      const dbProducts = await db.select({
        id: schema.products.id,
        ebayListingId: schema.products.ebayListingId,
        ebayStatus: schema.products.ebayStatus,
        isElectric: schema.products.isElectric, // A-029
        buyPrice: schema.products.buyPrice,
        shippingCost: schema.products.shippingCost,
        adRate: schema.products.adRate,
        shipsFrom: schema.products.shipsFrom,
        targetMarginEur: schema.products.targetMarginEur,
        generatedTitle: schema.products.generatedTitle,
        variantPrices: schema.products.variantPrices,
        variants: schema.products.variants,
        aliCheckoutFactor: schema.products.aliCheckoutFactor,     // K-005
        aliCheckoutFactorAt: schema.products.aliCheckoutFactorAt, // K-005
        ebayCategory: schema.products.ebayCategory,               // Bündel A+B: Provision je Kategorie
      }).from(schema.products).all();
      const dbByListingId = new Map(dbProducts.filter(p => p.ebayListingId).map(p => [p.ebayListingId!, p]));

      // Mindest-Differenz, unter der ein Preis-Update keinen Sinn ergibt (P-11)
      const DIFF_THRESHOLD = 0.50;

      type PreviewRow = {
        itemId: string; title: string; oldPrice: number; newPrice: number; diff: number;
        isVariant: boolean;
        // Teil 2D ("Senkungsbremse"): newPrice ist ggf. bereits gedeckelt (max. MAX_PRICE_DECREASE_PERCENT
        // Absenkung ggü. oldPrice pro Lauf). uncappedNewPrice zeigt, was OHNE Deckel herausgekommen
        // wäre — bei wasCapped:true sinkt der Preis bei einem erneuten Lauf weiter, bis er den
        // unabgedeckelten Wert erreicht.
        uncappedNewPrice: number; wasCapped: boolean;
        variantBreakdown?: Array<{ attrs: Record<string, string>; buyPrice: number; correctSellPrice: number }>;
        // Diagnose (2026-09-08, Root-Cause-Suche für unplausible Preissprünge in "Preise neu
        // berechnen"): zeigt alle Formel-Eingaben pro Zeile, damit sich ein konkreter Sprung
        // (z.B. Alufolie +23€, Backpapier -6€) Schritt für Schritt nachrechnen lässt, statt raten
        // zu müssen. Reine Zusatzinfo — verändert keinen berechneten Preis.
        debug: {
          buyPrice: number | null; versand: number | null; zoll: number; adRate: number; adRateWasNull: boolean;
          feeRate: number; locationFactor: number; minGewinn: number; safetyBuffer: number; shipsFrom: string | null;
        };
      };
      const preview: PreviewRow[] = [];
      for (const listing of listings) {
        const product = dbByListingId.get(listing.itemId);
        if (!product || product.ebayStatus !== 'listed') continue;

        const isVariant = isVariantProduct(product.variants, product.variantPrices); // A-019: eine Definition

        if (isVariant) {
          // adRate-Default vereinheitlicht auf 5 (P-27/P-28-Konsolidierung, 2026-09-08) — gilt
          // jetzt gleichermaßen hier wie in computeVariantPriceRows() und im Einzelartikel-Zweig
          // unten.
          const variantAdRate = product.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent;
          const variantZoll = isChinaShipping(product.shipsFrom) ? aliEinfuhrEur() : 0;
          const rows = computeVariantPriceRows(product.variantPrices, product.shippingCost, product.shipsFrom, product.adRate, product.targetMarginEur, activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), product.ebayCategory); // K-005, Bündel A+B
          const rawNewPrice = safeUniformVariantPrice(rows);
          if (rawNewPrice == null) continue;
          const oldPrice = listing.currentPrice;
          // Teil 2D: newPrice ist hier weiterhin nur das informative Maximum (s.u.) — der Deckel
          // wirkt trotzdem auf diesen Wert, damit Vorschau/Diff-Schwelle nicht einen Preissturz
          // zeigen, der so nie geschrieben würde (der tatsächliche Schreibvorgang bei "Übernehmen"
          // nutzt ohnehin pro SKU deren eigenen, hier nicht gedeckelten correctSellPrice).
          const { price: newPrice, wasCapped } = applyDecreaseCap(oldPrice, rawNewPrice, MAX_PRICE_DECREASE_PERCENT);
          const diff = Math.round((newPrice - oldPrice) * 100) / 100;
          if (Math.abs(diff) < DIFF_THRESHOLD) continue;

          preview.push({
            itemId: listing.itemId,
            title: product.generatedTitle || listing.title,
            oldPrice, newPrice, diff, isVariant: true, uncappedNewPrice: rawNewPrice, wasCapped,
            variantBreakdown: rows.map(r => ({ attrs: r.attrs, buyPrice: r.buyPrice, correctSellPrice: r.correctSellPrice })),
            debug: {
              // PLAN 7 Punkt 9: Versand hängt seit A-014 je Variante an der Ware (computeAliCosts) — das Produktfeld shippingCost
              // fließt in keine Formel mehr ein, die Diagnose zeigte es trotzdem als "versand" → null (Details: variantBreakdown).
              // feeRate jetzt inkl. Formel je Standort (#291), S auf Produkt-Herkunft wie variantZoll.
              buyPrice: null, versand: null, zoll: variantZoll,
              adRate: variantAdRate, adRateWasNull: product.adRate == null,
              feeRate: defaultEbayFeeRateGross(variantAdRate, isChinaShipping(product.shipsFrom), product.ebayCategory), // Bündel A+B
              locationFactor: ebayLocationFactorFor(isChinaShipping(product.shipsFrom)),
              minGewinn: product.targetMarginEur ?? MIN_GEWINN_EUR, safetyBuffer: 0, shipsFrom: product.shipsFrom,
            },
          });
          continue;
        }

        if (product.buyPrice == null) continue;
        // adRate-Default vereinheitlicht auf 5 (P-27/P-28-Konsolidierung, 2026-09-08).
        // adRateWasNull im debug-Feld zeigt weiterhin an, ob der Default hier gerade greift.
        const adRate = product.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent;
        const calc = computeMinSellPrice({
          earUmlageEur: earUmlageFor(product), buyPrice: product.buyPrice, isChinaOrigin: isChinaShipping(product.shipsFrom),
          ebayFeeRatePercent: ebayFeeRatePercentFor(product.ebayCategory), // Bündel A+B
          vatFactor: DEFAULT_PRICING_CONFIG.vatFactor, adRatePercent: adRate,
          targetMarginEur: product.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur, safetyBufferEur: DEFAULT_PRICING_CONFIG.safetyBufferEur,
          rounding: 'floor95', checkoutFactor: activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), // K-005
          aliShippingEur: aliShippingOverride(product.shippingCost), // K1 (Nr 173)
        });
        const rawNewPrice = calc.minSellPrice;
        // PLAN 7 Punkt 9: Diagnose zeigt die Werte, mit denen die Formel WIRKLICH rechnet (Versand/Einfuhr aus computeAliCosts,
        // Gebührensatz inkl. S) — vorher shippingCost-Feld und Satz ohne S, beides nicht die gerechneten Werte.
        const versand = calc.shipping;
        const zoll = calc.customs;
        const oldPrice = listing.currentPrice;
        // Teil 2D ("Senkungsbremse"): computeMinSellPrice() liefert eine Untergrenze, keinen
        // Zielpreis — ohne Deckel würde "Preise neu berechnen" ein laufendes Angebot direkt auf
        // diese Untergrenze vorschlagen (real beobachtet: stele-141 23,95€→10,95€). Anheben bleibt
        // uneingeschränkt.
        const { price: newPrice, wasCapped } = applyDecreaseCap(oldPrice, rawNewPrice, MAX_PRICE_DECREASE_PERCENT);
        const diff = Math.round((newPrice - oldPrice) * 100) / 100;

        if (Math.abs(diff) < DIFF_THRESHOLD) continue;

        preview.push({
          itemId: listing.itemId, title: product.generatedTitle || listing.title, oldPrice, newPrice, diff, isVariant: false,
          uncappedNewPrice: rawNewPrice, wasCapped,
          debug: {
            buyPrice: product.buyPrice, versand, zoll, adRate, adRateWasNull: product.adRate == null,
            feeRate: calc.totalFeeRateGross, locationFactor: ebayLocationFactorFor(isChinaShipping(product.shipsFrom)),
            minGewinn: product.targetMarginEur ?? MIN_GEWINN_EUR, safetyBuffer: 0, shipsFrom: product.shipsFrom,
          },
        });
      }
      preview.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));

      return c.json({
        preview,
        total: preview.length,
        note: `Bei Varianten-Produkten (isVariant:true) ist newPrice hier nur INFORMATIV das Maximum aller Varianten-Mindestpreise (variantBreakdown zeigt die Details je Variante). Der tatsächliche eBay-Schreibvorgang bei "Übernehmen" setzt seit P-27/P-28 jede echte Varianten-SKU auf ihren EIGENEN korrekten Preis (updateEbayVariantPricesIndividually) — der Einheitspreis wird nur noch als Fallback für eine einzelne SKU verwendet, deren Zuordnung fehlschlägt. Senkungsbremse (Teil 2D): newPrice sinkt pro Lauf max. ${MAX_PRICE_DECREASE_PERCENT}% unter oldPrice — wasCapped:true zeigt, dass uncappedNewPrice niedriger ist und der Preis bei einem erneuten Lauf weiter fällt, bis er dort ankommt. Anheben ist nie gedeckelt.`,
      }, 200);
    } catch (e) {
      console.error('[recalculate-preview]', e);
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Vom Nutzer bestätigte Preise anwenden (P-8, P-27/P-28) ──────────────────────────────
  .post('/ebay/listings/recalculate-apply', async (c) => {
    try {
      const body = await c.req.json() as { itemIds: string[] };
      if (!Array.isArray(body.itemIds) || body.itemIds.length === 0) {
        return c.json({ error: 'Keine itemIds übergeben' }, 400);
      }

      const {
        isChinaShipping, computeVariantPriceRows, safeUniformVariantPrice,
        updateEbayVariantPricesIndividually, updateEbayPriceInventory, updateEbayPriceTrading,
        parseVariantGroupsJson,
      } = await import('./price-monitor');
      const { computeMinSellPrice, applyDecreaseCap, DEFAULT_PRICING_CONFIG, ebayFeeRatePercentFor, aliShippingOverride } = await import('../shared/pricing');
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });

      const dbProducts = await db.select().from(schema.products).all();
      const byListingId = new Map(dbProducts.filter(p => p.ebayListingId).map(p => [p.ebayListingId!, p]));

      const results: Array<{ itemId: string; ok: boolean; oldPrice?: number; newPrice?: number; error?: string }> = [];

      for (const itemId of body.itemIds) {
        const product = byListingId.get(itemId);
        if (!product) {
          results.push({ itemId, ok: false, error: 'Produkt nicht gefunden' });
          continue;
        }

        const isVariant = isVariantProduct(product.variants, product.variantPrices); // A-019: eine Definition

        let newPrice: number | null;
        let variantRows: ReturnType<typeof computeVariantPriceRows> = [];
        if (isVariant) {
          variantRows = computeVariantPriceRows(product.variantPrices, product.shippingCost, product.shipsFrom, product.adRate, product.targetMarginEur, activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), product.ebayCategory); // K-005, Bündel A+B
          // newPrice bleibt informativ das Maximum (für DB-Speicherung/UI) — der tatsächliche
          // eBay-Schreibvorgang unten nutzt für jede Variante ihren EIGENEN Preis (P-27/P-28-Fix,
          // Live-Fund stele-138: vorher schrieb dieser Zweig denselben Einheitspreis auf jede SKU).
          // Teil 2D: die Senkungsbremse wirkt hier nur auf diesen informativen Wert (für die
          // DB-Speicherung) — die echten Varianten-SKU-Preise unten (variantRows) sind pro SKU
          // bereits ihr eigener Mindestpreis, für den es keinen einzelnen "aktuellen Preis" je SKU
          // gibt, gegen den gedeckelt werden könnte (kein Verlustrisiko, da Mindestpreise).
          const rawUniform = safeUniformVariantPrice(variantRows);
          newPrice = rawUniform == null ? null : applyDecreaseCap(product.sellPrice, rawUniform, MAX_PRICE_DECREASE_PERCENT).price;
        } else {
          const rawNewPrice = product.buyPrice != null
            ? computeMinSellPrice({
                earUmlageEur: earUmlageFor(product), buyPrice: product.buyPrice, isChinaOrigin: isChinaShipping(product.shipsFrom),
                ebayFeeRatePercent: ebayFeeRatePercentFor(product.ebayCategory), // Bündel A+B
                vatFactor: DEFAULT_PRICING_CONFIG.vatFactor, adRatePercent: product.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent,
                targetMarginEur: product.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur, safetyBufferEur: DEFAULT_PRICING_CONFIG.safetyBufferEur,
                rounding: 'floor95', checkoutFactor: activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), // K-005
                aliShippingEur: aliShippingOverride(product.shippingCost), // K1 (Nr 173)
              }).minSellPrice
            : null;
          // Teil 2D ("Senkungsbremse"): dies ist der tatsächliche eBay-Schreibvorgang (unten,
          // updateEbayPriceInventory/-Trading) — der Deckel wirkt hier also real, nicht nur in der
          // Vorschau. Konsistent mit recalculate-preview (dieselbe Funktion, derselbe Bezugspreis).
          newPrice = rawNewPrice == null ? null : applyDecreaseCap(product.sellPrice, rawNewPrice, MAX_PRICE_DECREASE_PERCENT).price;
        }
        if (newPrice == null) {
          results.push({ itemId, ok: false, error: 'Kein Einkaufspreis vorhanden' });
          continue;
        }
        const oldPrice = product.sellPrice ?? undefined;
        Sentry.setContext('price_calculation', { productId: product.id, calculatedPrice: newPrice });

        let ok: boolean;
        let tradingError: string | undefined;
        if (isVariant) {
          const result = await updateEbayVariantPricesIndividually(product.id, parseVariantGroupsJson(product.variants), variantRows);
          ok = result.ok;
          if (!ok) tradingError = result.errors.length > 0 ? result.errors.join(' | ') : 'Keine der Varianten-SKUs konnte aktualisiert werden';
        } else {
          // Einzelartikel: NUR über die Inventory API, mit Trading-API-Fallback falls das
          // Listing (noch) über die ältere Trading API läuft.
          ok = await updateEbayPriceInventory(product.id, newPrice);
          if (!ok) {
            const tradingResult = await updateEbayPriceTrading(itemId, newPrice);
            ok = tradingResult.ok;
            tradingError = tradingResult.error;
          }
        }

        if (ok) {
          await db.update(schema.products).set({
            sellPrice: newPrice,
            lastPriceCheck: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }).where(eq(schema.products.id, product.id));
          results.push({ itemId, ok: true, oldPrice, newPrice });
        } else {
          results.push({ itemId, ok: false, oldPrice, error: tradingError ?? (isVariant ? 'eBay-Update fehlgeschlagen (Inventory API, pro Variante)' : 'eBay-Update fehlgeschlagen (Inventory API + Trading API)') });
        }
        await new Promise(r => setTimeout(r, 400)); // eBay Rate-Limit schonen
      }

      return c.json({ results }, 200);
    } catch (e) {
      console.error('[recalculate-apply]', e);
      Sentry.captureException(e);
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── P-27/P-28 PR 3: einmalige Reparatur bereits live falsch bepreister Varianten-Listings ──
  // PR #77 hat den Code-Bug behoben (siehe updateEbayVariantPricesIndividually), aber bereits
  // betroffene Listings NICHT rückwirkend repariert — recalculate-preview zeigt sie gar nicht
  // erst an, weil der informative Vorschlagspreis (weiterhin das Maximum) identisch mit dem
  // aktuellen, falschen Einheitspreis ist (kein Diff > DIFF_THRESHOLD). Dieser Endpunkt läuft
  // deshalb OHNE Schwellenwert-Prüfung über die live gelisteten Varianten-Produkte — bewusst eine
  // einmalige, gezielte Aktion (kein Ersatz für den regulären "Preise neu berechnen"-Weg).
  //
  // PR 4 (2026-09-09, Live-Fund): bei ~15-20 Varianten-Produkten in EINEM Request kappte Render
  // die Verbindung, bevor alle durch waren — Frontend bekam eine HTML-Fehlerseite statt JSON.
  // Erster Fix: feste Anzahl PRODUKTE pro Charge (offset/limit).
  //
  // PR 5 (2026-09-09, Live-Fund): reichte nicht — ein Produkt mit 11 Varianten allein sprengte
  // schon das Zeitbudget einer 5-Produkte-Charge (15 SKU-Updates, 39s). Jetzt varianten-/
  // SKU-basiert statt produkt-basiert (computeRepairBatchRange nimmt die Varianten-Anzahl pro
  // Produkt entgegen) — kein Preis-Logik-Unterschied, reines Chunking.
  // `limit` bleibt der Query-Parameter-Name (Frontend unverändert), bedeutet jetzt aber
  // "maximale Varianten-Summe pro Charge" statt "Anzahl Produkte pro Charge".
  //
  // PR 6 (2026-09-09, Live-Fund): der Render-Prozess restartet in mehreren beobachteten Läufen
  // konsistent kurz nach dem schwersten Batch (Produkt mit 10+ Varianten) — vermutlich ein
  // Memory-/Health-Check-Neustart, unabhängig vom Chunking-Fix aus PR 5. Jeder Klick begann
  // danach wieder bei offset=0, weil der Fortschritt nur im Client-Modal (React-State) lebte.
  // Fortschritt jetzt in app_settings (bestehender Key-Value-Store, KEINE Schema-Änderung nötig)
  // persistiert: ohne explizites ?offset= wird beim persistierten Wert fortgesetzt, ein
  // Server-Neustart verliert den Lauf also nicht mehr. ?offset=0 setzt explizit zurück.
  .post('/ebay/listings/repair-variant-prices', async (c) => {
    try {
      const { repairVariantPricesForProduct, computeRepairBatchRange, computeVariantPriceRows } = await import('./price-monitor');
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });

      const REPAIR_OFFSET_KEY = 'repair_variant_prices_offset';
      const offsetParam = c.req.query('offset');
      let offset: number;
      if (offsetParam != null) {
        offset = Math.max(0, parseInt(offsetParam, 10) || 0);
      } else {
        const [persisted] = await db.select().from(schema.appSettings).where(eq(schema.appSettings.key, REPAIR_OFFSET_KEY));
        offset = persisted ? Math.max(0, parseInt(persisted.value, 10) || 0) : 0;
      }
      const maxVariantsPerBatch = Math.max(1, parseInt(c.req.query('limit') ?? '6', 10) || 6);

      const listedProducts = await db.select().from(schema.products).where(eq(schema.products.ebayStatus, 'listed'));

      const variantProducts = listedProducts.filter(product => isVariantProduct(product.variants, product.variantPrices)); // A-019: eine Definition

      // Tatsächliche Varianten-/SKU-Anzahl je Produkt — dieselbe Funktion, die auch
      // repairVariantPricesForProduct() intern nutzt, damit die Charge-Gewichtung exakt der
      // Anzahl SKUs entspricht, die gleich wirklich an eBay geschrieben werden.
      const variantCounts = variantProducts.map(p =>
        computeVariantPriceRows(p.variantPrices, p.shippingCost, p.shipsFrom, p.adRate).length
      );

      const { start, end, done } = computeRepairBatchRange(variantCounts, offset, maxVariantsPerBatch);
      const batch = variantProducts.slice(start, end);

      const results: Array<{ productId: number; title: string; ok: boolean; updatedSkuCount: number; error?: string }> = [];
      for (let i = 0; i < batch.length; i++) {
        const product = batch[i];
        const title = product.generatedTitle || product.title;
        try {
          const { ok, updatedSkuCount, error } = await repairVariantPricesForProduct(product);
          results.push({ productId: product.id, title, ok, updatedSkuCount, error });
        } catch (e) {
          results.push({ productId: product.id, title, ok: false, updatedSkuCount: 0, error: String(e) });
        }
        // Fortschritt NACH JEDEM Produkt persistieren (nicht erst am Batch-Ende) — bricht der
        // Server-Prozess mitten in einer Charge ab, geht dadurch höchstens das eine gerade
        // laufende Produkt verloren, nicht die ganze Charge.
        const processedOffset = start + i + 1;
        const isLastProduct = processedOffset >= variantProducts.length;
        await db.insert(schema.appSettings)
          .values({ key: REPAIR_OFFSET_KEY, value: isLastProduct ? '0' : String(processedOffset), updatedAt: new Date().toISOString() })
          .onConflictDoUpdate({ target: schema.appSettings.key, set: { value: isLastProduct ? '0' : String(processedOffset), updatedAt: new Date().toISOString() } });
        await new Promise(r => setTimeout(r, 400)); // eBay Rate-Limit schonen
      }

      return c.json({ results, offset, limit: maxVariantsPerBatch, totalVariantProducts: variantProducts.length, done }, 200);
    } catch (e) {
      console.error('[repair-variant-prices]', e);
      return c.json({ error: String(e) }, 500);
    }
  })

  .post('/ebay/listings/bulk/end', async (c) => {
    try {
      const body = await c.req.json() as { itemIds: string[] };
      const { getAccessToken, endListing } = await import('./ebay');
      const token = await getAccessToken();
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const results: Array<{ itemId: string; ok: boolean; error?: string }> = [];
      for (const itemId of body.itemIds) {
        try {
          const { ok, error } = await endListing(itemId, token);
          const { shouldUnlinkAfterEnd } = await import('../shared/listing-guard');
          if (!shouldUnlinkAfterEnd({ ok, error })) {
            results.push({ itemId, ok: false, error });
          } else {
            await db.update(schema.products).set({ ebayListingId: null, ebayStatus: 'none', ebayError: null })
              .where(eq(schema.products.ebayListingId, itemId));
            results.push({ itemId, ok: true });
          }
        } catch (e) {
          results.push({ itemId, ok: false, error: String(e) });
        }
        await new Promise(r => setTimeout(r, 400));
      }
      delete (globalThis as Record<string, unknown>)['ebay_listings']; // OFFEN 013: Listings-Cache sofort verwerfen
      return c.json({ results }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // K-017 Punkt 3 (Kalkulator 05.11.2026, Vorgabe Inhaber „App führend“): der alte Weg (#181) setzte bei 0 % NUR den App-Wert und bei
  // 2/3/5 % den Trading-Weg ohne Zurücklesen. Die Oberfläche nutzt ihn seit #257/#263 nicht mehr — einziger Weg ist
  // POST /ebay/listings/ad-switch (Kampagne bei eBay ändern, zurücklesen, App-Wert nur bei Erfolg). Der alte Weg ist gesperrt,
  // damit kein Skript/Aufruf die App wieder vom eBay-Stand löst.
  .post('/ebay/listings/bulk/adrate', (c) => c.json({
    error: 'Weg abgeschaltet (K-017): Anzeige-Rate nur noch über POST /api/ebay/listings/ad-switch — ändert die Kampagne bei eBay, liest zurück und setzt den App-Wert nur bei Erfolg.',
  }, 410))

  // OFFEN 024 NACHTRAG (Inhaber 03.11.2026): Anzeige-Rate 5 % ↔ 0 % — Kampagne bei eBay + Preise je Variante (× 0,762 / 0,8215, ,95 aufgerundet).
  // Ohne confirm: nur Vorschau. Reihenfolge und Sperren: api/ad-switch.ts. K-011-gesperrte Produkte werden nicht angefasst.
  .post('/ebay/listings/ad-switch', async (c) => {
    let body: { itemIds?: unknown; toRate?: unknown; confirm?: unknown; expected?: unknown; retryFromRate?: unknown } = {};
    try { body = await c.req.json(); } catch { body = {}; }
    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(String).filter(x => /^\d+$/.test(x)) : [];
    const { AD_RATE_OPTIONS } = await import('../shared/ad-rate-options');
    // Inhaber 03.11.2026 13:14: alle Sätze 0/2/3/5/8/10 % über denselben Weg (Kampagne bei eBay + Preise).
    const toRate = typeof body.toRate === 'number' && AD_RATE_OPTIONS.includes(body.toRate) ? body.toRate : null;
    if (itemIds.length === 0) return c.json({ error: 'itemIds fehlen' }, 400);
    if (toRate == null) return c.json({ error: `toRate muss einer von ${AD_RATE_OPTIONS.join('/')} sein` }, 400);
    const expected = body.expected && typeof body.expected === 'object' ? body.expected as Record<string, number> : undefined;
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const rows = await db.select().from(schema.products).where(inArray(schema.products.ebayListingId, itemIds));
      const { isVariantProduct } = await import('../shared/variant-product');
      const { parseVariantSellPrices, isChinaShipping } = await import('../shared/pricing');
      const { activeCheckoutFactor } = await import('../shared/checkout-factor');
      const { parseVariantGroupsJson, updateEbayVariantPricesIndividually, updateEbayPriceInventory, updateEbayPriceTrading } = await import('./price-monitor');
      const { isProductPriceLocked } = await import('./price-locks');
      const { runAdSwitch } = await import('./ad-switch');
      const { removeCampaignAds, sendCampaignAds } = await import('./campaign-ads');
      // Inhaber 03.11. Frage 3: eBay-Werbestatus lesen. Nicht lesbar → Vorschau zeigt Sperre, Ausführen sendet nichts.
      let promo: Map<string, { kind: string; ratePercent?: number }> | null = null;
      try { promo = (await (await import('./ebay')).fetchPromotionStatus()).promo as Map<string, { kind: string; ratePercent?: number }>; } catch (e) { console.warn('[ad-switch] Werbestatus nicht lesbar', e); }
      const ebayRateOf = (itemId: string): number | null | undefined => {
        if (!promo) return undefined;
        const pr = promo.get(itemId);
        if (!pr || pr.kind === 'NONE') return 0;
        return pr.kind === 'CPS' && typeof pr.ratePercent === 'number' ? pr.ratePercent : null;
      };
      const products: import('./ad-switch').AdSwitchProduct[] = [];
      const skipped: Array<{ itemId: string; error: string }> = [];
      for (const itemId of itemIds) {
        const p = rows.find(r => r.ebayListingId === itemId);
        if (!p || p.ebayStatus !== 'listed') { skipped.push({ itemId, error: 'kein gelistetes App-Produkt zu diesem Angebot' }); continue; }
        if (body.confirm === true && await isProductPriceLocked(p.id)) { skipped.push({ itemId, error: `stele-${p.id}: K-011 Sperre (eBay-Preise uneinheitlich) — erst "eBay-Preise prüfen"` }); continue; }
        const isVariant = isVariantProduct(p.variants, p.variantPrices);
        let entries: Array<{ skuId: string; attrs?: Record<string, string>; displayValues?: Record<string, string>; price: number }> = [];
        try { const pv = p.variantPrices ? JSON.parse(p.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
        const vsp = parseVariantSellPrices(p.variantSellPrices);
        const prodRows = isVariant
          ? entries.filter(e => vsp[e.skuId] != null).map(e => ({ skuId: e.skuId, label: Object.values(e.displayValues ?? e.attrs ?? {}).join(' / ') || e.skuId, attrs: e.attrs ?? {}, displayValues: e.displayValues, buyPrice: e.price, sellPrice: vsp[e.skuId] }))
          : [{ skuId: 'einzel', label: 'Einzelartikel', attrs: {}, buyPrice: p.buyPrice ?? 0, sellPrice: p.sellPrice ?? 0 }];
        products.push({
          id: p.id, title: (p.generatedTitle || p.title || '').slice(0, 80), ebayListingId: itemId, adRate: p.adRate, targetMarginEur: p.targetMarginEur,
          isChinaOrigin: isChinaShipping(p.shipsFrom), checkoutFactor: activeCheckoutFactor(p.aliCheckoutFactor, p.aliCheckoutFactorAt), isVariant,
          groups: parseVariantGroupsJson(p.variants), rows: prodRows, ebayRate: ebayRateOf(itemId),
          ebayCategory: p.ebayCategory, // Bündel A+B
        });
      }
      const cookie = c.req.header('Cookie') ?? '';
      // OFFEN 025: Nachholen nur mit freigegebener Vorschau (expected) — sonst würde ein schon gesenkter Preis erneut gesenkt.
      const retryFromRate = typeof body.retryFromRate === 'number' && AD_RATE_OPTIONS.includes(body.retryFromRate) ? body.retryFromRate : undefined;
      if (retryFromRate != null && !expected) return c.json({ error: 'Nachholen nur mit expected (freigegebene Preise je SKU)' }, 400);
      const results = await runAdSwitch(products, { toRate, confirm: body.confirm === true, expected, retryFromRate }, {
        removeAds: ids => removeCampaignAds(ids),
        addAds: (ids, pct) => sendCampaignAds(ids, pct),
        sendVariants: (id, groups, vrows) => updateEbayVariantPricesIndividually(id, groups, vrows),
        sendSingle: async (id, listingId, price) => {
          if (await updateEbayPriceInventory(id, price)) return { ok: true };
          const t = await updateEbayPriceTrading(listingId, price);
          return { ok: t.ok, error: t.error };
        },
        storeAdRate: async (id, rate) => { await db.update(schema.products).set({ adRate: rate, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, id)); },
        // App-Preise = eBay: dieselbe Route wie der Knopf "eBay-Preise prüfen → übernehmen" (eine Stelle, Grundgesetz 8).
        readback: async id => {
          const r = await app.request(`/api/products/${id}/sell-prices-from-ebay`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ apply: true, confirm: true }) });
          const d = await r.json().catch(() => ({})) as { written?: boolean; error?: string };
          return { ok: r.ok && d.written !== false, error: d.error };
        },
      });
      if (body.confirm === true) {
        delete (globalThis as Record<string, unknown>)['ebay_listings'];
        for (const r of results) console.log(`[Anzeige-Umschaltung] stele-${r.productId} ${r.fromRate}→${r.toRate} %: ${r.status}${r.error ? ' – ' + r.error : ''} · ${r.rows.filter(x => x.send).map(x => `${x.label} ${x.oldVk}→${x.newVk}`).join(', ')}`);
      }
      return c.json({ toRate, confirm: body.confirm === true, results, skipped }, 200);
    } catch (e) {
      console.error('[ad-switch]', e);
      return c.json({ error: String(e) }, 500);
    }
  })

  .post('/ebay/listings/bulk/category', async (c) => {
    try {
      const body = await c.req.json() as { itemIds: string[]; categoryId: string };
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const results: Array<{ itemId: string; ok: boolean; error?: string }> = [];
      for (const itemId of body.itemIds) {
        const r = await reviseCategory(itemId, body.categoryId);
        if (r.ok) {
          await db.update(schema.products).set({ ebayCategory: body.categoryId }).where(eq(schema.products.ebayListingId, itemId));
        }
        results.push({ itemId, ok: r.ok, error: r.error });
        await new Promise(res => setTimeout(res, 400));
      }
      return c.json({ results }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── AliExpress OAuth ────────────────────────────────────────────────────────
  .get('/aliexpress/auth', (c) => {
    const baseUrl = process.env.WEBSITE_URL || process.env.RENDER_EXTERNAL_URL || 'https://stele-e-transfer.onrender.com';
    const redirectUri = `${baseUrl.replace(/\/$/, '')}/api/aliexpress/callback`;
    const state = Math.random().toString(36).slice(2);
    const url = getAliExpressOAuthUrl(redirectUri, state);
    console.log('[AliExpress OAuth] Redirect URI:', redirectUri);
    return c.redirect(url);
  })
  .get('/aliexpress/callback', async (c) => {
    const code = c.req.query('code');
    if (!code) return c.json({ error: 'Kein Code von AliExpress' }, 400);
    const baseUrl = process.env.WEBSITE_URL || process.env.RENDER_EXTERNAL_URL || 'https://stele-e-transfer.onrender.com';
    const redirectUri = `${baseUrl.replace(/\/$/, '')}/api/aliexpress/callback`;
    const tokens = await exchangeAliCodeForToken(code, redirectUri);
    if (!tokens) return c.json({ error: 'Token-Exchange fehlgeschlagen' }, 500);
    console.log('[AliExpress OAuth] Access token erhalten (Wert wird nicht geloggt, K-012)');
    // Token automatisch in DB speichern
    const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;  // Aktueller Timestamp (Sekunden) + expires_in (Sekunden)
    await saveAliTokens(tokens.access_token, tokens.refresh_token, expiresAt);
    return c.html(`
      <html><body style="font-family:sans-serif;padding:40px;background:#111;color:#fff;font-family:Montserrat,sans-serif">
        <h2 style="color:#C9A227">✅ AliExpress erfolgreich verbunden!</h2>
        <p>Token wurde automatisch gespeichert. Die App nutzt ab sofort die offizielle AliExpress API für alle Produktdaten inkl. Varianten-Preise.</p>
        <hr style="border-color:#333;margin:20px 0">
        <p style="color:#888;font-size:12px">Falls nötig, kannst du den Token auch manuell in Render hinterlegen:</p>
        <p style="font-size:11px"><b>ALIEXPRESS_ACCESS_TOKEN=</b><code style="color:#C9A227;word-break:break-all">${tokens.access_token}</code></p>
        <p style="font-size:11px"><b>ALIEXPRESS_REFRESH_TOKEN=</b><code style="color:#C9A227;word-break:break-all">${tokens.refresh_token}</code></p>
        <br>
        <a href="/" style="color:#C9A227;font-weight:bold">→ Zurück zur App</a>
      </body></html>
    `);
  })

  // ─── Google Drive OAuth ──────────────────────────────────────────────────────
  .get('/drive/auth', (c) => {
    const state = Math.random().toString(36).slice(2);
    const url = getDriveOAuthUrl(state);
    return c.redirect(url);
  })
  .get('/drive/status', async (c) => {
    const connected = await isDriveConnected();
    return c.json({ connected }, 200);
  })
  .get('/gmail/auth', (c) => {
    const state = Math.random().toString(36).slice(2);
    const url = getGmailOAuthUrl(state);
    return c.redirect(url);
  })
  .get('/gmail/status', async (c) => {
    const connected = await isGmailConnected();
    return c.json({ connected }, 200);
  })
  // ─── P-94: Editierbare Vorlage für den "Workflow kopieren"-Text (Bestellungen-Tab) ─────
  // Gespeichert in app_settings (Key "workflow_template", bestehende Key-Value-Tabelle,
  // sonst für OAuth-Tokens genutzt). Ohne gespeicherten Eintrag greift der Startinhalt aus
  // shared/workflow-template.ts.
  .get('/settings/workflow-template', async (c) => {
    try {
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const row = await db.select().from(appSettings).where(eq(appSettings.key, 'workflow_template')).get();
      const { DEFAULT_WORKFLOW_TEMPLATE } = await import('../shared/workflow-template');
      return c.json({ template: row?.value ?? DEFAULT_WORKFLOW_TEMPLATE }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/workflow-template', async (c) => {
    try {
      const body = await c.req.json() as { template?: string };
      if (typeof body.template !== 'string' || !body.template.trim()) {
        return c.json({ error: 'template darf nicht leer sein' }, 400);
      }
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const now = new Date().toISOString();
      await db.insert(appSettings).values({ key: 'workflow_template', value: body.template, updatedAt: now })
        .onConflictDoUpdate({ target: appSettings.key, set: { value: body.template, updatedAt: now } });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // ─── OFFEN 021: Editierbare Vorlage für "Retoure-Workflow kopieren" (Bestellungen-/Retouren-Tab) ─
  // Gleiches Muster wie workflow_template: app_settings, Key "return_workflow_template" (KEINE Migration).
  // Ohne gespeicherten Eintrag greift der Startinhalt aus shared/return-workflow-template.ts.
  .get('/settings/return-workflow-template', async (c) => {
    try {
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const row = await db.select().from(appSettings).where(eq(appSettings.key, 'return_workflow_template')).get();
      const { DEFAULT_RETURN_WORKFLOW_TEMPLATE } = await import('../shared/return-workflow-template');
      return c.json({ template: row?.value ?? DEFAULT_RETURN_WORKFLOW_TEMPLATE }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/return-workflow-template', async (c) => {
    try {
      const body = await c.req.json() as { template?: string };
      if (typeof body.template !== 'string' || !body.template.trim()) {
        return c.json({ error: 'template darf nicht leer sein' }, 400);
      }
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const now = new Date().toISOString();
      await db.insert(appSettings).values({ key: 'return_workflow_template', value: body.template, updatedAt: now })
        .onConflictDoUpdate({ target: appSettings.key, set: { value: body.template, updatedAt: now } });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // ─── P-88 Schritt 1c: nutzerpflegbare Default-Werte für eBay-Pflichtmerkmale ────────────
  // Gespeichert in app_settings (Key "aspect_defaults"), gleiches Muster wie "workflow_template".
  // Ergänzen die hartcodierten ASPECT_DEFAULTS*-Konstanten in ebay.ts (getEffectiveAspectDefaults),
  // ersetzen sie nicht.
  .get('/settings/aspect-defaults', async (c) => {
    try {
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const row = await db.select().from(appSettings).where(eq(appSettings.key, 'aspect_defaults')).get();
      const parsed = row?.value ? JSON.parse(row.value) as { global?: Record<string, string>; byCategory?: Record<string, Record<string, string>> } : {};
      return c.json({ global: parsed.global ?? {}, byCategory: parsed.byCategory ?? {} }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/aspect-defaults', async (c) => {
    try {
      const body = await c.req.json() as { global?: unknown; byCategory?: unknown };
      // Nacharbeit Punkt 4: nur Objekte mit reinen String-Werten annehmen — sonst landet z.B. eine
      // Zahl/ein Array/verschachteltes Objekt roh in app_settings und bricht getAspectDefaultWithSource()
      // (ebay.ts), das hier Record<string,string> erwartet, erst beim nächsten Listing-Versuch.
      if (body.global !== undefined && !isStringRecord(body.global)) {
        return c.json({ error: '"global" muss ein Objekt mit reinen String-Werten sein' }, 400);
      }
      if (body.byCategory !== undefined) {
        if (typeof body.byCategory !== 'object' || body.byCategory === null || Array.isArray(body.byCategory)) {
          return c.json({ error: '"byCategory" muss ein Objekt sein' }, 400);
        }
        for (const [catId, defaults] of Object.entries(body.byCategory as Record<string, unknown>)) {
          if (!isStringRecord(defaults)) {
            return c.json({ error: `"byCategory.${catId}" muss ein Objekt mit reinen String-Werten sein` }, 400);
          }
        }
      }
      const global = (body.global ?? {}) as Record<string, string>;
      const byCategory = (body.byCategory ?? {}) as Record<string, Record<string, string>>;
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const now = new Date().toISOString();
      const value = JSON.stringify({ global, byCategory });
      await db.insert(appSettings).values({ key: 'aspect_defaults', value, updatedAt: now })
        .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // Paket 2 / F2: Mengen-Obergrenze pro Variante (app_settings, Key "max_variant_quantity").
  .get('/settings/max-variant-quantity', async (c) => {
    try {
      const { getMaxVariantQuantity } = await import('./ebay');
      return c.json({ value: await getMaxVariantQuantity() }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/max-variant-quantity', async (c) => {
    try {
      const body = await c.req.json() as { value?: unknown };
      if (typeof body.value !== 'number' || !Number.isInteger(body.value) || body.value < 1) {
        return c.json({ ok: false, error: '"value" muss eine ganze Zahl ≥ 1 sein' }, 400);
      }
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const now = new Date().toISOString();
      const value = String(body.value);
      await db.insert(appSettings).values({ key: 'max_variant_quantity', value, updatedAt: now })
        .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // A-029 (P-E01): Elektro Kat. 5 — Einstellungen (WEEE-Reg.-Nr. wird NIE vorbelegt; Batterie-Registrierung ist fest AUS und hier nur lesbar).
  .get('/settings/electric', async (c) => {
    try {
      const s = await getElectricSettings();
      return c.json({ weeeRegNr: s.weeeRegNr, registeredDeviceTypes: s.registeredDeviceTypes, batteryRegistration: BATTERY_REGISTRATION_PRESENT, earUmlageEur: EAR_UMLAGE_EUR }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/electric', async (c) => {
    try {
      const parsed = parseElectricSettingsBody(await c.req.json().catch(() => null));
      if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);
      await setElectricSettings({ weeeRegNr: parsed.weeeRegNr, registeredDeviceTypes: parsed.registeredDeviceTypes });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // A-029 Punkt 6: CSV "Elektro-Verkäufe je Geräteart und Monat" — nur lesen, keine Meldung an die stiftung ear. Optional ?from=YYYY-MM-DD&to=YYYY-MM-DD.
  .get('/electric/sales-export.csv', async (c) => {
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const orders = await getAllOrders();
      const products = await db.select({ id: schema.products.id, asin: schema.products.asin, isElectric: schema.products.isElectric, deviceType: schema.products.deviceType }).from(schema.products);
      const csv = electricSalesCsv(orders, products, c.req.query('from') || undefined, c.req.query('to') || undefined);
      return c.body(csv, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="elektro-verkaeufe.csv"' });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  // PRIO-1-PAKET (2026-09-24) / Punkt "ZOLL": Zollpauschale für den Bestellungs-Einkauf
  // (app_settings, Key "order_china_zoll_eur"), gleiches Muster wie max-variant-quantity oben.
  // Seit 01.07.2026 gilt eine Pauschale je Warenposition, real gemessen 3,58€ inkl.
  // Einfuhrumsatzsteuer darauf (Standard). Betrifft NUR den Bestellungs-Gewinn (Bestellungen-Tab),
  // NICHT die Verkaufspreis-Formel (CHINA_ZOLL_EUR/DEFAULT_PRICING_CONFIG.chinaCustomsFlatEur).
  // Angebot verknüpfen (Inhaber 19.10.2026 "228 verknüpfen"): außerhalb der App eingestelltes Angebot dem Produkt zuordnen.
  // Prüft per GetItem (nur lesen): aktiv + Bestandseinheit gehört zu stele-<id>. Schreibt NUR die App-DB (ebayListingId/Status),
  // danach Multi-Rabatt wie beim ersten Listen (Gesetz "Multi-Rabatt überall").
  .post('/products/:id/link-listing', async (c) => {
    try {
      const id = Number(c.req.param('id'));
      const body = await c.req.json().catch(() => null) as { listingId?: unknown; multiRabatt?: unknown } | null;
      const listingId = typeof body?.listingId === 'string' && /^\d{9,15}$/.test(body.listingId) ? body.listingId : null;
      if (!Number.isInteger(id) || id <= 0 || !listingId) return c.json({ ok: false, error: 'Produkt-ID und listingId (eBay-Artikelnummer) sind Pflicht' }, 400);
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const [product] = await db.select({ id: schema.products.id, ebayListingId: schema.products.ebayListingId }).from(schema.products).where(eq(schema.products.id, id));
      if (!product) return c.json({ ok: false, error: 'Produkt nicht gefunden' }, 404);
      if (product.ebayListingId && product.ebayListingId !== listingId) return c.json({ ok: false, error: `Produkt ist schon mit ${product.ebayListingId} verknüpft` }, 409);
      const other = await db.select({ id: schema.products.id }).from(schema.products).where(eq(schema.products.ebayListingId, listingId)).get();
      if (other && other.id !== id) return c.json({ ok: false, error: `Angebot ${listingId} gehört schon zu stele-${other.id}` }, 409);
      // Volle GetItem-Antwort (SKU + Variationen). getItemStatusXml liefert per OutputSelector nur Status — damit fehlte die SKU (Live 19.10.: 228 abgelehnt "Angebot: keine").
      const { getItemBuyerPricesXml } = await import('./ebay');
      const { checkListingLink } = await import('../shared/listing-link');
      const { httpStatus, xml } = await getItemBuyerPricesXml(listingId);
      const check = checkListingLink(xml, id, httpStatus);
      if (!check.ok) return c.json({ ok: false, error: check.reason, check }, 422);
      await db.update(schema.products).set({ ebayListingId: listingId, ebayStatus: 'listed', ebayError: null, ebayMissingAspect: null, updatedAt: new Date().toISOString() })
        .where(eq(schema.products.id, id));
      console.log(`[Verknüpfen] stele-${id} ↔ eBay ${listingId} (SKU ${check.itemSku}, Varianten ${check.variantSkus.join(', ') || '–'})`);
      // OFFEN 017: Wiederverknüpfen derselben eBay-Nr (App-Status war nur verloren) oder ausdrücklich multiRabatt:false → nichts an eBay senden.
      if (product.ebayListingId === listingId || body?.multiRabatt === false) {
        console.log(`[Verknüpfen] stele-${id}: ohne Multi-Rabatt (${product.ebayListingId === listingId ? 'Wiederverknüpfen derselben Nr' : 'multiRabatt:false'})`);
        return c.json({ ok: true, check, multiRabatt: null }, 200);
      }
      const multiRabatt = await import('./multi-rabatt').then(m => m.sendMultiRabattForNewListing(id));
      return c.json({ ok: true, check, multiRabatt }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // Multi-Rabatt (Inhaber 18.10.2026): Euro-Regel (app_settings "multi_rabatt_regel"), Vorschau je Produkt, Senden NUR per Knopf.
  // OFFEN 006: Import-Regeln (Sterne-Sperre, höchstens Varianten) — app_settings, im Einstellungen-Tab änderbar.
  .get('/settings/import-rules', async (c) => {
    try {
      const { getImportRules } = await import('./import-rules');
      return c.json({ value: await getImportRules(), default: { minRating: 4.2, maxVariants: 5 } }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/import-rules', async (c) => {
    try {
      const v = ((await c.req.json().catch(() => null)) as { value?: { minRating?: unknown; maxVariants?: unknown } } | null)?.value;
      const minRating = v?.minRating, maxVariants = v?.maxVariants;
      if (typeof minRating !== 'number' || !(minRating > 0 && minRating <= 5)) return c.json({ ok: false, error: 'minRating muss zwischen 0 und 5 liegen' }, 400);
      if (typeof maxVariants !== 'number' || !Number.isInteger(maxVariants) || maxVariants < 1 || maxVariants > 50) return c.json({ ok: false, error: 'maxVariants muss eine ganze Zahl 1–50 sein' }, 400);
      const { setImportRules } = await import('./import-rules');
      await setImportRules({ minRating, maxVariants });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  .get('/settings/multi-rabatt', async (c) => {
    try {
      const { getVolumeDiscountRule } = await import('./multi-rabatt');
      const { DEFAULT_VOLUME_DISCOUNT_RULE } = await import('../shared/volume-discount');
      return c.json({ value: await getVolumeDiscountRule(), default: DEFAULT_VOLUME_DISCOUNT_RULE }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/multi-rabatt', async (c) => {
    try {
      const { validateVolumeDiscountRule } = await import('../shared/volume-discount');
      const v = validateVolumeDiscountRule((await c.req.json().catch(() => null) as { value?: unknown } | null)?.value);
      if (!v.ok) return c.json({ ok: false, error: v.error }, 400);
      const { setVolumeDiscountRule } = await import('./multi-rabatt');
      await setVolumeDiscountRule(v.rule);
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  .get('/products/:id/multi-rabatt', async (c) => {
    try {
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'ungültige Produkt-ID' }, 400);
      const { previewMultiRabatt } = await import('./multi-rabatt');
      const r = await previewMultiRabatt(id);
      return r ? c.json(r, 200) : c.json({ error: 'Produkt nicht gefunden' }, 404);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .post('/products/:id/multi-rabatt/send', async (c) => {
    try {
      const id = Number(c.req.param('id'));
      const body = await c.req.json().catch(() => null) as { percents?: { 2?: unknown; 3?: unknown } } | null;
      const p2 = body?.percents?.[2], p3 = body?.percents?.[3];
      if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(p2) || !Number.isInteger(p3)) {
        return c.json({ ok: false, error: 'Produkt-ID und die Prozent aus der Vorschau (percents) sind Pflicht' }, 400);
      }
      const { sendMultiRabatt } = await import('./multi-rabatt');
      const r = await sendMultiRabatt(id, { 2: p2 as number, 3: p3 as number });
      console.log(`[Multi-Rabatt] stele-${id}: ${r.ok ? `gesendet ${r.percents[2]} %/${r.percents[3]} %, Aktion ${r.promotionId}, geprüft=${r.verified}` : `nicht gesendet: ${r.error}`}`);
      return c.json(r, r.status as 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  .get('/settings/order-china-zoll', async (c) => {
    try {
      return c.json({ value: await getOrderChinaZollEur(), default: DEFAULT_ORDER_CHINA_ZOLL_EUR }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })
  .put('/settings/order-china-zoll', async (c) => {
    try {
      const body = await c.req.json() as { value?: unknown };
      if (typeof body.value !== 'number' || !Number.isFinite(body.value) || body.value < 0) {
        return c.json({ ok: false, error: '"value" muss eine Zahl ≥ 0 sein' }, 400);
      }
      const { db } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const now = new Date().toISOString();
      const value = String(body.value);
      await db.insert(appSettings).values({ key: 'order_china_zoll_eur', value, updatedAt: now })
        .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // ─── P-84: Sendungsnummer-Vorschläge aus AliExpress-Logistik-Mails ───────────
  // Liest live (kein Hintergrund-Job, keine gespeicherten Vorschläge) — nur Ergebnis bei
  // GENAU EINEM eindeutigen Adress-Treffer unter den offenen Bestellungen. Kein Auto-Save,
  // die Werte werden im Frontend nur in die bestehenden P-80-Felder vorausgefüllt.
  .get('/gmail/tracking-suggestions', async (c) => {
    try {
      const emails = await searchRecentTrackingEmails(14);
      if (emails.length === 0) return c.json({ suggestions: [] }, 200);

      const orders = await getAllOrders();
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const notes = await db.select().from(schema.orderNotes).all();
      const trackingByOrderId = new Map(notes.map(n => [n.ebayOrderId, n.trackingNumber]));
      const openOrders = orders.filter(o => o.shippingAddress && !trackingByOrderId.get(o.orderId));
      const knownAliIds = notes.map(n => n.aliexpressOrderId); // A-038: nie eine AliExpress-Bestellnummer vorschlagen

      const suggestions: Array<{ orderId: string; trackingNumber: string; carrier: string }> = [];
      for (const email of emails) {
        if (isAliOrderIdNotTracking(email.trackingNumber, knownAliIds)) continue;
        let matches = openOrders.filter(o => addressMatchesEmail(o.shippingAddress!, email));
        // P-84-Nachbesserung: strikter Abgleich (inkl. Ort) liefert bei manchen Gemeinden 0
        // Treffer, weil AliExpress dort den Landkreis statt der Gemeinde meldet (siehe Kommentar
        // bei addressMatchesEmailByStreetOnly() in gmail.ts) — dann als Fallback nur Straße
        // (+Hausnummer/Telefon) prüfen, weiterhin nur bei genau einem eindeutigen Treffer nutzen.
        if (matches.length === 0) {
          matches = openOrders.filter(o => addressMatchesEmailByStreetOnly(o.shippingAddress!, email));
        }

        // Nur bei GENAU EINEM eindeutigen Treffer einen Vorschlag liefern — bei 0 oder
        // mehreren Treffern bewusst nichts vorschlagen (P-84-Sicherheitsprinzip).
        if (matches.length === 1) {
          suggestions.push({ orderId: matches[0].orderId, trackingNumber: email.trackingNumber, carrier: 'Sonstige / AliExpress Standard' });
        }
      }

      return c.json({ suggestions }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 503);
    }
  })
  // ─── P-85/P-96: Bewertungsbitte-Entwürfe aus Zustellungs-Signalen ───────────
  // V1: reiner Entwurf, KEIN Versand-Mechanismus. Matching primär exakt über die
  // bereits gespeicherte trackingNumber (P-80/P-84), Adressabgleich (P-84) nur als
  // Fallback falls keine/keine eindeutige trackingNumber vorliegt. 3 Tage Verzögerung
  // nach dem E-Mail-Datum, max. 1 Vorschlag pro Käufer innerhalb 30 Tagen
  // (customerNotifiedAt — bisher ungenutzte Spalte, wird erst gesetzt wenn der Nutzer
  // "Erledigt" bestätigt, nicht schon beim bloßen Anzeigen/Kopieren).
  //
  // P-96: eBay liefert keinen Zustellstatus per API (recherchiert, siehe gmail.ts-Kommentar) —
  // Erkennung bleibt bei AliExpress-Zustellmails (jetzt breiter erkannt, siehe
  // parseDeliveryEmail()), ERGÄNZT um einen Zeit-Fallback: wenn (P-97: 11+) Tage nach dem lokal
  // per "Als verschickt markieren" gesetzten shippedAt noch keine Mail gefunden + noch keine
  // Bewertungsbitte verschickt wurde, wird trotzdem ein Vorschlag erzeugt (source:
  // "zeit-schaetzung" statt "email") — damit Zustellungen, für die AliExpress keine (erkennbare)
  // Mail schickt, nicht mehr komplett unsichtbar bleiben. Reiner Vorschlag, keine Automatik.
  //
  // P-99: zusätzliches `warnings`-Array in der Response — Bestellungen, die sehr lange (siehe
  // POSSIBLY_LOST_MS unten) ohne jede Zustellmail unterwegs sind, bekommen STATT eines
  // Bewertungsbitte-Vorschlags einen Hinweis zum manuellen Prüfen (evtl. verlorene Sendung).
  .get('/gmail/review-request-suggestions', async (c) => {
    try {
      const orders = await getAllOrders();
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const notes = await db.select().from(schema.orderNotes).all();
      const noteByOrderId = new Map(notes.map(n => [n.ebayOrderId, n]));

      // Letzter customerNotifiedAt-Zeitpunkt je Käufer, über alle seine Bestellungen hinweg
      const lastNotifiedByBuyer = new Map<string, number>();
      for (const o of orders) {
        const notifiedAt = noteByOrderId.get(o.orderId)?.customerNotifiedAt;
        if (!notifiedAt) continue;
        const ts = new Date(notifiedAt).getTime();
        const prev = lastNotifiedByBuyer.get(o.buyerUsername);
        if (!prev || ts > prev) lastNotifiedByBuyer.set(o.buyerUsername, ts);
      }

      const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
      // P-97: von 21 auf 11 Tage gesenkt — Live-Fund zeigte 8 tatsächlich zugestellte Bestellungen
      // (laut eBay Seller Hub 2-8 Tage nach Zustellung), für die der alte 21-Tage-Zeitfallback
      // noch Wochen zu spät gegriffen hätte. eBay bietet keinen Zustellstatus per API (siehe P-96)
      // und Seller-Hub-Scraping wurde bewusst NICHT umgesetzt (Login-Session mit vollem
      // Kontozugriff + eBay-ToS-Risiko + Wartungsaufwand, siehe P-97-Diskussion) — 11 Tage ist ein
      // risikofreier Kompromiss, deckt die beobachteten Fälle ab, bleibt aber vorsichtig genug für
      // die längeren AliExpress-Versandzeiten (siehe P-99-Schutz gegen nie-zugestellte Sendungen).
      const ELEVEN_DAYS_MS = 11 * 24 * 60 * 60 * 1000;
      // P-99: Live-Fund zeigte 2 Bestellungen, die laut eBay seit Juni (~3 Monate) durchgehend
      // NUR "Etikett erstellt"/"Scan - Versanddienstleister" zeigen, nie "Zugestellt" — der
      // 11-Tage-Zeitfallback hätte dafür trotzdem eine Bewertungsbitte vorgeschlagen, unpassend
      // bei einer möglicherweise verlorenen Sendung. Da wir eBays echten Zustellstatus nicht
      // abfragen können (siehe P-96/P-97), nutzen wir ein Ersatzsignal: deutlich länger als die
      // normale Lieferzeit unterwegs (Nutzer-Feedback: bisher war jede Sendung nach 10-12 Tagen
      // da) UND nie eine Zustellmail gefunden → statt eines Bewertungsbitte-Vorschlags einen
      // Warnhinweis zum manuellen Prüfen zeigen. 25 Tage = gut das Doppelte der beobachteten
      // Normal-Zeit, lässt also Luft für einzelne legitim langsamere Sendungen, schlägt aber lange
      // vor den ~3 Monaten der beiden Live-Fälle an. Bei Bedarf leicht nachjustierbar.
      const POSSIBLY_LOST_MS = 25 * 24 * 60 * 60 * 1000;
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
      const now = Date.now();

      const buildDraft = (matched: typeof orders[number]): string => {
        const itemTitle = matched.lineItems.length === 1 ? matched.lineItems[0].title : null;
        const orderPhrase = itemTitle ? `Ihre Bestellung "${itemTitle}"` : 'Ihre Bestellung bei uns';
        return `Hallo, wir hoffen, dass ${orderPhrase} gut bei Ihnen angekommen ist und Ihren Erwartungen entspricht. Über eine kurze Bewertung würden wir uns sehr freuen — das hilft uns und anderen Käufern weiter. Sollte etwas nicht in Ordnung sein, melden Sie sich gerne direkt bei uns, wir kümmern uns umgehend darum. Vielen Dank für Ihren Einkauf!\n\nViele Grüße, Stele E-Transfer`;
      };
      // P-105: einmal die zuletzt erhaltenen Käufer-Bewertungen holen (Trading API GetFeedback,
      // best effort — bei einem Fehler wird einfach nicht danach gefiltert, statt die ganze Route
      // scheitern zu lassen) und pro Bestellung client-seitig gegen Käufername + ItemID prüfen,
      // ob der Käufer bereits bewertet hat. Falls ja: keine Bewertungsbitte mehr vorschlagen, um
      // Käufer nicht doppelt anzufragen.
      const receivedFeedback = await getAccessToken()
        .then(token => getRecentlyReceivedFeedback(token))
        .catch(() => []);
      const canSuggest = (matched: typeof orders[number]): boolean => {
        if (noteByOrderId.get(matched.orderId)?.customerNotifiedAt) return false; // schon erledigt
        const lastNotified = lastNotifiedByBuyer.get(matched.buyerUsername);
        if (lastNotified && now - lastNotified < THIRTY_DAYS_MS) return false; // Käufer erst kürzlich angefragt
        const itemId = matched.lineItems[0]?.legacyItemId ?? null;
        if (hasAlreadyLeftFeedback(receivedFeedback, matched.buyerUsername, itemId)) return false; // P-105: hat schon bewertet
        return true;
      };

      const suggestions: Array<{ orderId: string; buyerUsername: string; draftText: string; source: 'email' | 'zeit-schaetzung' }> = [];
      const warnings: Array<{ orderId: string; buyerUsername: string; daysSinceShipped: number }> = [];
      const suggestedOrderIds = new Set<string>();

      // 1) Primär: AliExpress-Zustellmail gefunden (siehe parseDeliveryEmail() für P-96-Verbreiterung)
      // Eigener try/catch: falls Gmail nicht verbunden/erreichbar ist, soll der Zeit-Fallback
      // (Schritt 2) trotzdem laufen — das ist ja gerade der Sinn dieses Fallbacks.
      const emails = await searchRecentDeliveryEmails().catch(() => []);
      for (const email of emails) {
        if (!email.emailDate) continue;
        if (now - new Date(email.emailDate).getTime() < THREE_DAYS_MS) continue; // noch nicht 3 Tage her

        const byTracking = orders.filter(o => {
          const tn = noteByOrderId.get(o.orderId)?.trackingNumber;
          return tn && tn.trim().toLowerCase() === email.trackingNumber.trim().toLowerCase();
        });
        let matched: typeof orders[number] | null = null;
        if (byTracking.length === 1) {
          matched = byTracking[0];
        } else if (byTracking.length === 0) {
          let byAddress = orders.filter(o => o.shippingAddress && addressMatchesEmail(o.shippingAddress, email));
          // P-84-Nachbesserung (siehe /gmail/tracking-suggestions oben): Ort-Feld kann bei
          // AliExpress der Landkreis statt der Gemeinde sein — Straße-only-Fallback bei 0 Treffern.
          if (byAddress.length === 0) {
            byAddress = orders.filter(o => o.shippingAddress && addressMatchesEmailByStreetOnly(o.shippingAddress, email));
          }
          if (byAddress.length === 1) matched = byAddress[0];
        }
        if (!matched || !canSuggest(matched)) continue;

        suggestions.push({ orderId: matched.orderId, buyerUsername: matched.buyerUsername, draftText: buildDraft(matched), source: 'email' });
        suggestedOrderIds.add(matched.orderId);
      }

      // 2) Zeit-Fallback (P-96/P-97): kein Mail-Treffer, aber lange genug seit "Als verschickt
      // markieren". P-99: bei sehr langer Wartezeit ohne jede Zustellmail (POSSIBLY_LOST_MS)
      // stattdessen eine Warnung statt eines Bewertungsbitte-Vorschlags — siehe Kommentar oben.
      // P-100: shippedAt fehlt bei Bestellungen, die nur per normalem Sendungsnummer-Flow (nicht
      // per explizitem "Als verschickt markieren") getrackt wurden (siehe Fix in
      // PATCH /order-notes/:id oben — greift ab jetzt für NEUE Sendungsnummer-Eintragungen).
      // Für bereits BESTEHENDE Bestellungen mit trackingNumber, aber weiterhin ohne shippedAt
      // (vor diesem Fix gespeichert), braucht es eine Näherung statt sie komplett zu ignorieren.
      //
      // P-104-Korrektur: nutzte hierfür ursprünglich `note.updatedAt` — das ist aber KEIN stabiler
      // Zeitstempel, sondern wird bei JEDER PATCH /order-notes/:id-Änderung neu gesetzt, auch bei
      // völlig unabhängigen Bearbeitungen (interne Notiz, Kaufpreis-Korrektur, bloßes Anzeigen
      // von Vorschlägen). Live-Fund: mehrere längst überfällige Bestellungen (Caner San u.a.)
      // bekamen dadurch nie einen Vorschlag/eine P-99-Warnung, weil `updatedAt` durch normale
      // Bearbeitung immer wieder auf "jetzt" zurückgesetzt wurde — der Tage-Zähler startete
      // faktisch nie. Jetzt stattdessen `order.orderDate` (von eBay, unveränderlich) — eine
      // Bestellung kann nicht vor ihrem Bestelldatum verschickt worden sein, das ist also eine
      // sichere untere Schranke, die durch keine spätere Bearbeitung mehr verschoben wird. Kein
      // DB-Backfill nötig, reine Leselogik.
      for (const order of orders) {
        if (suggestedOrderIds.has(order.orderId)) continue;
        const note = noteByOrderId.get(order.orderId);
        const shippedAt = note?.shippedAt ?? (note?.trackingNumber ? order.orderDate : null);
        if (!shippedAt) continue; // ohne bekannten Versandzeitpunkt keine verlässliche Schätzung
        const elapsedMs = now - new Date(shippedAt).getTime();
        if (elapsedMs < ELEVEN_DAYS_MS) continue;
        if (!canSuggest(order)) continue;

        if (elapsedMs >= POSSIBLY_LOST_MS) {
          warnings.push({ orderId: order.orderId, buyerUsername: order.buyerUsername, daysSinceShipped: Math.floor(elapsedMs / (24 * 60 * 60 * 1000)) });
        } else {
          suggestions.push({ orderId: order.orderId, buyerUsername: order.buyerUsername, draftText: buildDraft(order), source: 'zeit-schaetzung' });
        }
        suggestedOrderIds.add(order.orderId);
      }

      return c.json({ suggestions, warnings }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 503);
    }
  })
  // Beliebiges Text-/Markdown-Dokument nach Drive sichern (z.B. P-UEBERSICHT.md) → Ordner APP/STELE-DS-APP/Backups
  .post('/drive/upload-doc', async (c) => {
    try {
      const body = await c.req.json() as { filename?: string; content?: string };
      if (!body.filename || !body.content) return c.json({ error: 'filename und content erforderlich' }, 400);
      const { findOrCreatePath, uploadToDrive } = await import('./drive');
      const folderId = await findOrCreatePath(['APP', 'STELE-DS-APP', 'Backups']);
      const buffer = Buffer.from(body.content, 'utf8');
      const result = await uploadToDrive(buffer, body.filename, 'text/markdown', folderId);
      return c.json({ ok: true, fileId: result.id, webViewLink: result.webViewLink }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  // TEMPORÄRER TEST-ENDPUNKT (P14): prüft ob uploadPublicImage() wirklich eine direkt ladbare Bild-URL liefert.
  // Wird wieder entfernt, sobald der GPSR-Upload-Endpoint umgestellt oder die Idee verworfen ist.
  .get('/drive/test-image', async (c) => {
    try {
      const { findOrCreatePath, uploadPublicImage } = await import('./drive');
      // 1x1 rotes PNG-Pixel als Testbild
      const pngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      const buffer = Buffer.from(pngBase64, 'base64');
      const folderId = await findOrCreatePath(['APP', 'STELE-DS-APP', 'Bilder']);
      const result = await uploadPublicImage(buffer, `test-${Date.now()}.png`, 'image/png', folderId);
      return c.json({ ok: true, directUrl: result.directUrl, proxyUrl: result.proxyUrl, fileId: result.id }, 200);
    } catch (e) {
      return c.json({ ok: false, error: String(e) }, 500);
    }
  })
  .get('/aliexpress/status', async (c) => {
    const token = await getAliAccessToken();
    const hasToken = !!token;
    const source = process.env.ALIEXPRESS_ACCESS_TOKEN ? 'env' : hasToken ? 'db' : 'none';
    // Token-Ablauf aus DB lesen
    let expiresAt: number | null = null;
    let refreshToken: string | null = null;
    try {
      const { db: database } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const expRow = await database.select().from(appSettings).where(eq(appSettings.key, 'aliexpress_token_expires')).get();
      const refRow = await database.select().from(appSettings).where(eq(appSettings.key, 'aliexpress_refresh_token')).get();
      if (expRow?.value) expiresAt = Number(expRow.value);
      if (refRow?.value) refreshToken = refRow.value;
    } catch { /* ignore */ }
    return c.json({ connected: hasToken, appKey: '535690', source, expiresAt, hasRefreshToken: !!refreshToken });
  })

  .post('/aliexpress/refresh', async (c) => {
    // Refresh Token aus DB holen und neuen Access Token besorgen
    try {
      const { db: database } = await import('../db/index');
      const { appSettings } = await import('../db/schema');
      const refRow = await database.select().from(appSettings).where(eq(appSettings.key, 'aliexpress_refresh_token')).get();
      if (!refRow?.value) return c.json({ error: 'Kein Refresh Token in DB — bitte neu verbinden' }, 400);
      const tokens = await refreshAliToken(refRow.value);
      if (!tokens) return c.json({ error: 'Refresh fehlgeschlagen — Token möglicherweise abgelaufen. Bitte neu verbinden.' }, 502);
      const expiresAt = Math.floor(Date.now() / 1000) + tokens.expires_in;  // Sekunden-Format wie in OAuth-Callback
      await saveAliTokens(tokens.access_token, tokens.refresh_token, expiresAt); // AliExpress rotiert den Refresh-Token bei jedem Refresh
      return c.json({ ok: true, expiresAt });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Produkt speichern ───────────────────────────────────────────────────────
  .post('/products', async (c) => {
    let db;
    try {
      const { db: database, schema } = await import('../db/index').then(async m => {
        const schema = await import('../db/schema');
        return { db: m.db, schema };
      });
      db = database;
      const body = await c.req.json() as {
        asin: string;
        amazonUrl: string;
        title: string;
        generatedTitle: string;
        htmlDescription: string;
        bullets: string[];
        variants: string[];
        variantPrices?: Array<{ skuId: string; attrs: Record<string, string>; price: number; originalPrice?: number; stock?: number; imageUrl?: string; ebayPrice?: number }>;
        description?: string;
        images?: string[];
        buyPrice?: number | null;
        sellPrice?: number | null;
        targetMarginEur?: number | null;
        adRate?: number;
        sourceUrl?: string;
        specs?: Record<string, string>;
        variantContents?: Record<string, string>;
        gpsrRaw?: string;
        // A-010: Einzelfelder aus dem Import-Tab (Feldwerte haben Vorrang vor dem Parser, leer = Parser-Fallback)
        gpsrName?: string; gpsrAddress?: string; gpsrCity?: string; gpsrCountry?: string; gpsrEmail?: string; gpsrPhone?: string;
        gpsrMfrName?: string; gpsrMfrAddress?: string; gpsrMfrCity?: string; gpsrMfrCountry?: string; gpsrMfrEmail?: string; gpsrMfrPhone?: string; gpsrMfrUrl?: string;
        gpsrHtml?: string; // Paket 3b: wird nicht mehr gespeichert (Kontakte Dritter gehören nicht in gpsr_html)
        shipsFrom?: string;
        shippingCost?: number;
        storeCategoryId?: string;
        storeCategoryName?: string;
        complianceOverride?: boolean;
        complianceOverrideReason?: string;
        complianceOverrideReasonText?: string | null;
        complianceOverrideCategory?: string;
        complianceOverrideKeyword?: string;
        complianceOverrideField?: string;
      };

      // P-66 Schritt 3: SKU früh berechnen (wird für Insert UND für das Override-Log gebraucht) —
      // body.asin ist nur eine synthetische ID (ali_<timestamp>), NICHT die echte AliExpress-ID.
      const aliexpressItemId = (body.sourceUrl ?? body.amazonUrl ?? '').match(/\/item\/(\d+)\.html/)?.[1] ?? null;
      if (body.complianceOverride) {
        console.log(`[Compliance-Override] SKU=${aliexpressItemId ?? '(unbekannt)'} Kategorie=${body.complianceOverrideCategory ?? '-'} Stichwort="${body.complianceOverrideKeyword ?? '-'}" Feld=${body.complianceOverrideField ?? '-'} Grund=${body.complianceOverrideReason ?? '-'}`);
      }

      const existing = await db.select().from(schema.products).where(eq(schema.products.asin, body.asin)).limit(1);

      // A-010: Einzelfelder aus dem Import-Tab — Formatfehler (PLZ-Format, ISO-Land, E-Mail, Längen, EU-Person-als-Hersteller) → 400, bevor irgendetwas generiert/gespeichert wird.
      const gpsrBody: GpsrFlatFields = {
        gpsrName: body.gpsrName, gpsrAddress: body.gpsrAddress, gpsrCity: body.gpsrCity, gpsrCountry: body.gpsrCountry, gpsrEmail: body.gpsrEmail, gpsrPhone: body.gpsrPhone,
        gpsrMfrName: body.gpsrMfrName, gpsrMfrAddress: body.gpsrMfrAddress, gpsrMfrCity: body.gpsrMfrCity, gpsrMfrCountry: body.gpsrMfrCountry,
        gpsrMfrEmail: body.gpsrMfrEmail, gpsrMfrPhone: body.gpsrMfrPhone, gpsrMfrUrl: body.gpsrMfrUrl,
      };
      for (const [k, v] of Object.entries(gpsrBody)) if (v != null && typeof v !== 'string') return c.json({ error: `"${k}" muss ein Text sein` }, 400);
      const gpsrFormatErrors = validateGpsrFlat(gpsrBody);
      if (gpsrFormatErrors.length > 0) return c.json({ error: `GPSR-Angaben ungültig: ${gpsrFormatErrors.join('; ')}` }, 400);
      // Endwerte EINMAL auflösen (Feldwerte > Parser > bestehende DB-Werte) und auf diesen prüfen: EU-Person nie als Hersteller.
      const euImportFields = resolveEuImportFields(gpsrFieldsFromRaw(body.gpsrRaw, existing.length > 0) as GpsrFlatFields, gpsrBody);
      const mfrImportFields = existing.length > 0 ? resolveMfrUpdateFields(existing[0], body.gpsrRaw, gpsrBody) : resolveMfrImportFields(body.gpsrRaw, gpsrBody);
      const partyConflict = crossCheckParties(
        { name: euImportFields.gpsrName ?? existing[0]?.gpsrName },
        { name: mfrImportFields.gpsrMfrName ?? existing[0]?.gpsrMfrName, country: mfrImportFields.gpsrMfrCountry ?? existing[0]?.gpsrMfrCountry },
      );
      if (partyConflict) return c.json({ error: `GPSR-Angaben ungültig: ${partyConflict}` }, 400);

      // A-040 (Inhaber 06.10.2026): Hersteller UND EU-Person müssen auf den ENDWERTEN vollständig sein (Ampel GRÜN),
      // sonst wird nichts gespeichert und nichts generiert — auch nicht per Compliance-Override.
      const gpsrFinal = gpsrFinalFields(existing[0], body.gpsrRaw, euImportFields, mfrImportFields);
      const gpsrGate = gpsrCompleteGate(gpsrFinal);
      if (!gpsrGate.ok) return c.json({ error: gpsrGateMessage(GPSR_IMPORT_BLOCKED_PREFIX, gpsrGate), missing: gpsrGate.missing }, 422);

      // Höchstens 5 Varianten (Inhaber 18.10.2026): neue bzw. noch nicht gelistete Produkte mit mehr als 5 Varianten werden nicht
      // gespeichert — im Import-Tab die übrigen löschen. Schon gelistete Produkte bleiben unberührt.
      if (!existing[0]?.ebayListingId) {
        const { getImportRules } = await import('./import-rules');
        const rules = await getImportRules();
        const groupsForLimit = (Array.isArray(body.variants) ? body.variants as unknown as VariantGroup[] : [])
          .filter(g => g && typeof g === 'object' && !NON_VARIATION_ASPECTS.has(g.name));
        const tooMany = maxVariantsError(groupsForLimit, rules.maxVariants);
        if (tooMany) return c.json({ error: tooMany }, 422);
        // OFFEN 009 Punkt 3: gleiche Merkmale in mehreren AliExpress-SKUs (stele-242) → ein Eintrag je Kombination (höchster EK, SKU mit
        // größtem Lager), sonst wären mehr Einträge als Varianten gespeichert und das Listen scheitert mit "Mehrdeutig".
        // P-3011-27A: erst nach gewählter Herkunft filtern (nur SKUs aus diesem Lager), dann Dubletten zusammenführen.
        if (Array.isArray(body.variantPrices)) {
          const { filterEntriesByShipsFrom } = await import('../shared/variant-dedupe');
          const { countryIso } = await import('../shared/origin-shipping');
          const sf = typeof (body as { shipsFrom?: unknown }).shipsFrom === 'string' ? (body as { shipsFrom?: string }).shipsFrom : null;
          const f = filterEntriesByShipsFrom(body.variantPrices as unknown as Array<{ skuId: string; attrs?: Record<string, string> }>, sf, countryIso);
          if (f.removed.length > 0) {
            console.log(`[Import] Herkunft ${sf}: ${f.removed.length} Varianten aus anderen Lagern entfernt (${f.removed.map(x => x.skuId).join(', ')})`);
            (body as { variantPrices?: unknown }).variantPrices = f.entries;
          } else if (f.reason) console.log(`[Import] ${f.reason}`);
        }
        if (Array.isArray(body.variantPrices) && groupsForLimit.length > 0) {
          const { mergeImportDuplicates } = await import('../shared/variant-dedupe');
          const m = mergeImportDuplicates(groupsForLimit, body.variantPrices as unknown as Parameters<typeof mergeImportDuplicates>[1]);
          if (m.merged.length > 0) {
            console.log(`[Import] Varianten-Dubletten zusammengeführt: ${m.merged.map(x => `${x.label} → SKU ${x.keptSkuId}, EK ${x.price.toFixed(2)} (entfernt ${x.removedSkuIds.join(', ')})`).join(' | ')}`);
            (body as { variantPrices?: unknown }).variantPrices = m.entries;
          }
        }
        // R1 Sterne-Sperre (BESCHLUSS 18.10.2026, OFFEN 006): nur ab rules.minRating Sternen (Standard 4,2). Fehlt die Bewertung → gesperrt.
        const { ratingGate } = await import('../shared/rating-gate');
        const rb = body as unknown as { rating?: unknown; reviewCount?: unknown };
        const rg = ratingGate(typeof rb.rating === 'number' ? rb.rating : null, typeof rb.reviewCount === 'number' ? rb.reviewCount : null, rules.minRating);
        if (!rg.ok) return c.json({ error: `Import gesperrt: ${rg.reason}` }, 422);
      }

      // Titel + Beschreibung parallel generieren (schneller)
      const specs = body.specs ?? {};
      const rawTitle = body.generatedTitle ?? body.title;

      // OFFEN 009: Ein im Import-Tab bereits erzeugter/bearbeiteter Titel wird NICHT erneut von der KI umgeschrieben (sonst konnte eine
      // Handkorrektur verloren gehen bzw. Fremdtext entstehen) — nur bereinigt. Live-Fund 28.10. (stele-245 englisch): das gilt NUR mit
      // titleFinal (Titel im Import-Tab bearbeitet oder per KI erzeugt); der unberührte AliExpress-Rohtitel geht wie vor #225 an die KI.
      const [germanTitle, generatedDescription] = await Promise.all([
        keepImportTitle(body as { generatedTitle?: unknown; titleFinal?: unknown }) ? Promise.resolve(cleanGeneratedTitle(body.generatedTitle as string)) : generateGermanTitle(rawTitle, specs),
        generateDescriptionWithGemini(rawTitle, specs, body.description ?? '', 3, body.variantContents),
      ]);
      console.log(`[Import] Titel: "${germanTitle}" | Beschreibung generiert`);

      if (existing.length > 0) {
        await db.update(schema.products).set({
          generatedTitle: germanTitle,
          generatedDescription,
          htmlDescription: body.htmlDescription,
          bullets: JSON.stringify(body.bullets),
          variants: JSON.stringify(body.variants),
          variantPrices: body.variantPrices ? JSON.stringify(body.variantPrices) : undefined,
          variantContents: body.variantContents ? JSON.stringify(body.variantContents) : undefined,
          images: body.images ? JSON.stringify(body.images) : undefined,
          buyPrice: body.buyPrice ?? undefined,
          sellPrice: body.sellPrice ?? undefined,
          targetMarginEur: body.targetMarginEur ?? undefined,
          adRate: body.adRate ?? undefined,
          specs: body.specs ? JSON.stringify(body.specs) : undefined,
          gpsrRaw: body.gpsrRaw ?? undefined,
          // A-010: EU-Person — Feldwerte aus dem Import-Tab vor dem Parser (Parser nur bei vollständigem Block, wie bisher).
          ...euImportFields,
          // A-008/A-010: Hersteller — Feldwerte vor dem Parser; der Parser füllt nur LEERE Felder und nie einen anderen Hersteller dazu.
          ...mfrImportFields,
          shipsFrom: body.shipsFrom ?? undefined,
          shippingCost: body.shippingCost ?? undefined,
          storeCategoryId: body.storeCategoryId ?? undefined,
          storeCategoryName: body.storeCategoryName ?? undefined,
          ...(body.complianceOverride ? {
            complianceOverride: true,
            complianceOverrideAt: new Date().toISOString(),
            complianceOverrideReason: body.complianceOverrideReason ?? undefined,
            complianceOverrideReasonText: body.complianceOverrideReasonText ?? undefined,
            complianceOverrideCategory: body.complianceOverrideCategory ?? undefined,
            complianceOverrideKeyword: body.complianceOverrideKeyword ?? undefined,
            complianceOverrideField: body.complianceOverrideField ?? undefined,
          } : {}),
          updatedAt: new Date().toISOString(),
        }).where(eq(schema.products.asin, body.asin));
        return c.json({ id: existing[0].id, updated: true }, 200);
      }
      const result = await db.insert(schema.products).values({
        asin: body.asin,
        amazonUrl: body.amazonUrl,
        sourceUrl: body.sourceUrl ?? body.amazonUrl,
        title: body.title,
        generatedTitle: germanTitle,
        generatedDescription,
        htmlDescription: body.htmlDescription,
        bullets: JSON.stringify(body.bullets),
        variants: JSON.stringify(body.variants),
        variantPrices: body.variantPrices ? JSON.stringify(body.variantPrices) : null,
        description: body.description ?? '',
        images: body.images ? JSON.stringify(body.images) : '[]',
        buyPrice: body.buyPrice ?? null,
        sellPrice: body.sellPrice ?? null,
        targetMarginEur: body.targetMarginEur ?? null,
        adRate: body.adRate ?? 5,
        specs: body.specs ? JSON.stringify(body.specs) : null,
        variantContents: body.variantContents ? JSON.stringify(body.variantContents) : null,
        gpsrRaw: body.gpsrRaw ?? null,
        ...euImportFields,
        ...mfrImportFields,
        shipsFrom: body.shipsFrom ?? null,
        shippingCost: body.shippingCost ?? 0,
        storeCategoryId: body.storeCategoryId ?? null,
        storeCategoryName: body.storeCategoryName ?? null,
        ebayStatus: 'none',
        // A-029 (P-E01): Elektro beim Import nur VORSCHLAGEN (gelb "Elektro?"), nie setzen — der Inhaber bestätigt ja/nein; unbestätigt sperrt das Listen.
        electricSuggested: suggestElectric([body.title, germanTitle, body.description, ...(body.bullets ?? []), ...Object.values(body.specs ?? {})]).suggested ? 1 : 0,
        aliexpressItemId,
        complianceOverride: body.complianceOverride ?? false,
        complianceOverrideAt: body.complianceOverride ? new Date().toISOString() : null,
        complianceOverrideReason: body.complianceOverrideReason ?? null,
        complianceOverrideReasonText: body.complianceOverrideReasonText ?? null,
        complianceOverrideCategory: body.complianceOverrideCategory ?? null,
        complianceOverrideKeyword: body.complianceOverrideKeyword ?? null,
        complianceOverrideField: body.complianceOverrideField ?? null,
        // Design-Sprint S2: Pflicht-Daten beim Import NUR aus Quelle a (Variantenauswahl) / b (Spezifikationen); fehlt etwas → leer (GELB).
        // Nur beim Neuanlegen — ein erneuter Import eines bestehenden Produkts (Zweig oben) schreibt keine Pflicht-Daten.
        pflichtDaten: pflichtDatenForImport({
          title: germanTitle, // Titel-Abgleich (= generatedTitle, wie Vorschau/Listen) der Produktart-Liste (DESIGN 09.11. 12:41)
          specs: body.specs ?? null,
          variants: Array.isArray(body.variants) ? body.variants as unknown as VariantGroup[] : null,
          variantPrices: Array.isArray(body.variantPrices) ? body.variantPrices as unknown as Array<{ skuId?: string; attrs?: Record<string, string> }> : null,
        }),
      }).returning({ id: schema.products.id });
      // OFFEN 007: Packmenge eines Einzelartikels merken (Preis-Lauf rechnet den AliExpress-Stückpreis × N).
      const packQtyBody = (body as unknown as { packQty?: unknown }).packQty;
      const hasVariantEntries = Array.isArray(body.variantPrices) && body.variantPrices.length > 0;
      if (!hasVariantEntries && packQtyBody != null) {
        const { setSinglePackQty } = await import('./pack-settings');
        await setSinglePackQty(result[0].id, packQtyBody);
      }
      return c.json({ id: result[0].id, created: true }, 201);
    } catch (e) {
      console.error('DB error:', e);
      return c.json({ error: 'DB nicht verfügbar' }, 503);
    }
  })

  // A-010 Nachtrag: gespeicherte, VOLLSTÄNDIGE (Ampel grün) EU-Personen und Hersteller ohne Dubletten — nur lesen.
  .get('/gpsr/parties', async (c) => {
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const p = schema.products;
      const rows = await db.select({
        gpsrRaw: p.gpsrRaw, gpsrName: p.gpsrName, gpsrAddress: p.gpsrAddress, gpsrCity: p.gpsrCity, gpsrEmail: p.gpsrEmail, gpsrPhone: p.gpsrPhone, gpsrCountry: p.gpsrCountry,
        gpsrMfrName: p.gpsrMfrName, gpsrMfrAddress: p.gpsrMfrAddress, gpsrMfrCity: p.gpsrMfrCity, gpsrMfrCountry: p.gpsrMfrCountry,
        gpsrMfrEmail: p.gpsrMfrEmail, gpsrMfrPhone: p.gpsrMfrPhone, gpsrMfrUrl: p.gpsrMfrUrl,
      }).from(p);
      return c.json(buildPartyOptions(rows), 200);
    } catch (e) {
      return c.json({ error: 'DB nicht verfügbar' }, 503);
    }
  })

  .get('/products', async (c) => {
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const schema = await import('../db/schema');
        return { db: m.db, schema };
      });
      const all = await db.select().from(schema.products).orderBy(schema.products.createdAt);
      return c.json(all.map(p => ({
        ...p,
        bullets: JSON.parse(p.bullets),
        variants: JSON.parse(p.variants),
        variantContents: p.variantContents ? JSON.parse(p.variantContents) : null,
      })), 200);
    } catch (e) {
      return c.json({ error: 'DB nicht verfügbar' }, 503);
    }
  })

  // ─── eBay Listing ────────────────────────────────────────────────────────────
  .post('/ebay/list', async (c) => {
    const body = await c.req.json() as { productId?: number; confirmUnknownStock?: boolean };

    if (!body.productId) {
      return c.json({ error: 'productId fehlt' }, 400);
    }

    // Produkt aus DB laden
    const { db, schema } = await import('../db/index').then(async m => {
      const s = await import('../db/schema');
      return { db: m.db, schema: s };
    });

    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, body.productId));
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);

    // Duplikat-Schutz: Nicht doppelt listen wenn bereits aktiv auf eBay
    if (product.ebayStatus === 'listed' && product.ebayListingId) {
      return c.json({ error: `Artikel ist bereits auf eBay gelistet (Listing-ID: ${product.ebayListingId}). Zuerst beenden oder Status zurücksetzen.` }, 409);
    }

    // A-029 (P-E01): Elektro-Sperre VOR eBay (wie die GPSR-Sperre: Klartext im Fehlerfeld, nichts wird gesendet). Nicht-Elektro-Produkte
    // (nie markiert, kein Vorschlag) laufen unverändert durch. Live gelistete Produkte erreichen diese Stelle nicht (Duplikat-Schutz oben).
    const electricSettings = await getElectricSettings();
    const electricGate = evaluateElectricGate(product, electricSettings);
    if (electricGate.blocked) {
      await db.update(schema.products).set({ ebayStatus: 'error', ebayError: electricGate.message, ebayMissingAspect: null, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
      return c.json({ error: electricGate.message }, 400);
    }

    // Bestands-Gate: Varianten ohne bekannten Lagerbestand würden sonst stillschweigend mit der
    // festen Fallback-Menge (siehe unten, quantity: 3) gelistet — das ist Geld-/Bestandslogik und
    // erfordert laut Standing-Regel eine explizite Bestätigung statt Automatismus. Nur bei echten
    // Varianten-Produkten relevant (>1 Eintrag); ein einzelner Eintrag ohne stock ist meist ein
    // Produkt ohne Varianten und nutzt ohnehin nur die feste quantity.
    if (!body.confirmUnknownStock) {
      const variantsForGate: Array<{ skuId?: string; attrs?: Record<string, string>; stock?: number }> = (() => {
        try {
          const parsed = JSON.parse(product.variantPrices ?? '[]');
          return Array.isArray(parsed) ? parsed : [];
        } catch { return []; }
      })();
      if (variantsForGate.length > 1) {
        const unknownStockVariants = variantsForGate
          .filter(v => typeof v.stock !== 'number')
          .map(v => Object.values(v.attrs ?? {}).filter(Boolean).join(' / ') || v.skuId || 'Variante');
        if (unknownStockVariants.length > 0) {
          return c.json({
            needsStockConfirmation: true,
            unknownStockVariants,
            fallbackQuantity: 3,
            error: `${unknownStockVariants.length} von ${variantsForGate.length} Varianten haben keinen bekannten Lagerbestand — würden mit fester Menge 3 gelistet`,
          }, 409);
        }
      }
    }

    // P-27/P-28-Konsolidierung (2026-09-08): Preis wird unmittelbar vor dem eBay-Call FRISCH aus
    // dem aktuellen Einkaufspreis über die zentrale Formel berechnet (Erst-Listing UND Re-Listing
    // nach Delisting) — statt einen möglicherweise veralteten oder nie korrekt gesetzten
    // product.sellPrice ungeprüft zu übernehmen. Nur wenn kein buyPrice bekannt ist (z.B. manuell
    // angelegtes Produkt ohne AliExpress-Quelle), bleibt der gespeicherte sellPrice die Quelle.
    const { isChinaShipping: isChinaShippingForListing } = await import('./price-monitor');
    const { computeMinSellPrice, DEFAULT_PRICING_CONFIG, ebayFeeRatePercentFor, aliShippingOverride, parseVariantSellPrices } = await import('../shared/pricing');
    const adRateForListing = product.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent;
    const calcSellPriceForListing = (buyPrice: number) => computeMinSellPrice({
      earUmlageEur: earUmlageFor(product), // A-029: nur Elektro = ja, sonst 0 → Formel unverändert
      buyPrice, isChinaOrigin: isChinaShippingForListing(product.shipsFrom),
      ebayFeeRatePercent: ebayFeeRatePercentFor(product.ebayCategory), // Bündel A+B (Kategorie fehlt → 15 %)
      vatFactor: DEFAULT_PRICING_CONFIG.vatFactor, adRatePercent: adRateForListing,
      targetMarginEur: product.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur, safetyBufferEur: DEFAULT_PRICING_CONFIG.safetyBufferEur,
      rounding: 'floor95', checkoutFactor: activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), // K-005
      aliShippingEur: aliShippingOverride(product.shippingCost), // K1 (Nr 173)
    }).minSellPrice;

    // P-0812-32 C: ein gespeicherter (z. B. von Hand gesetzter) VK bleibt stehen, solange er ≥ Mindestpreis ist.
    const { keepHandPrice, handPriceForVariant } = await import('../shared/listing-hand-price');
    let effectiveSellPrice: number | null = product.buyPrice != null
      ? keepHandPrice(calcSellPriceForListing(product.buyPrice), product.sellPrice)
      : product.sellPrice;
    if (!effectiveSellPrice) {
      try {
        const varPrices = JSON.parse(product.variantPrices ?? '[]') as Array<{ price?: number }>;
        const computed = varPrices
          .map(v => typeof v.price === 'number' && v.price > 0
            ? calcSellPriceForListing(v.price)
            : 0)
          .filter(p => p > 0);
        if (computed.length > 0) effectiveSellPrice = Math.min(...computed);
      } catch { /* ignore */ }
    }
    if (!effectiveSellPrice) return c.json({ error: 'Kein Verkaufspreis gesetzt — bitte VK Preis eintragen' }, 400);

    // Alten Fehler-Status zurücksetzen
    await db.update(schema.products).set({ ebayStatus: 'none', ebayError: null, ebayMissingAspect: null }).where(eq(schema.products.id, body.productId));

    // Bilder parsen
    const images: string[] = (() => { try { return JSON.parse(product.images ?? '[]') as string[]; } catch { return []; } })();
    if (images.length === 0) {
      return c.json({ error: 'Keine Bilder gespeichert — bitte Produkt neu importieren' }, 400);
    }

    // Beschreibung: gespeicherte Vorlage aus der DB bevorzugen, aber nur wenn sie die Dauerregeln
    // einhält (eBay-Verstoßserie 2026-09-28: keine Kontaktdaten/Links/Domains im Text). Hat sie
    // Verstöße (z. B. alte Vorlage mit E-Mail), wird sie über buildProductDescriptionForEbay()
    // neu gebaut (P71-C Teil 2) — Fehler nur, wenn auch der Neubau verstößt. Dieselbe Rechenstelle
    // wie der Beschreibungs-Nachzieh-Weg (GRUNDGESETZ Regel 8).
    const { fetchReturnTerms } = await import('./ebay');
    const listingDescription = resolveListingDescription(product, product.htmlDescription, { returnTerms: await fetchReturnTerms(), deliveryTimes: await loadDeliveryTimes(), weeeRegNr: electricSettings.weeeRegNr }); // OFFEN 029/030; v4: WEEE-Zeile in der Vorlage
    // OFFEN 030 Punkt 1c / Gesetzbuch Nr 114: ein Angebot = ein Versandort. Gemischte Herkunft → nicht listen.
    const { mixedOriginError } = await import('../shared/listing-origin');
    const originError = listingDescription.origin ? mixedOriginError(listingDescription.origin) : null;
    if (originError) {
      await db.update(schema.products).set({ ebayStatus: 'error', ebayError: originError, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
      return c.json({ error: originError }, 422);
    }
    // A-029: bei bestätigtem Elektro (Sperre oben bestanden) die WEEE-Reg.-Nr. als reine Textzeile — ohne Link/URL/E-Mail.
    const weeeLine = weeeLineForListing(product, electricSettings.weeeRegNr);
    // v4 trägt die WEEE-Zeile schon in der Vorlage → nicht doppelt anhängen (v3: unverändert angehängt).
    const fullDescription = weeeLine && !listingDescription.html.includes(weeeLine) ? `${listingDescription.html}<p>${weeeLine}</p>` : listingDescription.html;
    let complianceViolations: DescriptionComplianceViolation[] = listingDescription.violations;
    // Code-Review-Fund (eBay-Verstoßserie 2026-09-28): der Titel geht genauso an eBay wie die
    // Beschreibung (<Title>/Item-Titel) und lief bisher NICHT durch den Compliance-Validator —
    // ein alter, verunreinigter AliExpress-Titel (Quelle desselben Verstoßmusters) hätte den
    // ganzen Fix umgangen. Titel und Beschreibung werden deshalb gemeinsam geprüft.
    const titleForListing = (product.generatedTitle ?? product.title).slice(0, 80);
    complianceViolations = [...complianceViolations, ...findDescriptionComplianceViolations(titleForListing)];
    if (complianceViolations.length > 0) {
      const found = complianceViolations.map(v => v.match).join(', ');
      const msg = `Titel oder Beschreibung verstößt gegen eBays "Handel außerhalb von eBay"-Regel (E-Mail-Adresse(n), Link(s) oder Domain(s) im Text): ${found} — bitte bereinigen.`;
      await db.update(schema.products).set({ ebayStatus: 'error', ebayError: msg, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
      return c.json({ error: msg }, 400);
    }

    try {
      // OFFEN 020: keine feste Ersatz-Kategorie (früher 79720) — ohne eigene Kategorie und ohne Vorschlag wird blockiert.
      const { resolveListingCategory } = await import('../shared/listing-category');
      const cat = resolveListingCategory(product.ebayCategory, product.ebayCategory ? null : await suggestCategory(product.generatedTitle ?? product.title).catch(() => null));
      if (!cat.ok) {
        await db.update(schema.products).set({ ebayStatus: 'error', ebayError: cat.error, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
        return c.json({ error: cat.error }, 400);
      }
      const categoryId = cat.categoryId;

      // Varianten parsen
      // Pflichtmerkmal-Knopf: Parsing an EINER Stelle (shared/aspect-precheck-input.ts), gleiche Eingaben wie GET /products/:id/aspect-precheck.
      const { parseVariantGroupsForListing, parseSpecsForListing, parseManualAspects, titleSourcesFor } = await import('../shared/aspect-precheck-input');
      const variantGroups: Array<{ name: string; values: string[] }> = parseVariantGroupsForListing(product.variants);

      // Specs parsen für dynamische eBay Aspekte
      const specs: Record<string, string> = parseSpecsForListing(product.specs);

      // variantPrices für pro-Variante Preise — ebayPrice wird hier (Punkt 3, P-27/P-28-
      // Konsolidierung) für jede Variante mit bekanntem Einkaufspreis frisch über die zentrale
      // Formel neu berechnet, statt einen evtl. veralteten gespeicherten Wert zu übernehmen.
      // ebay.ts:1249 hat zusätzlich einen eigenen Fallback für den Fall, dass hier trotzdem kein
      // ebayPrice ankommt (Verteidigung in der Tiefe).
      const variantPricesForListing: Array<{ sku?: string; skuId?: string; name?: string; ebayPrice?: number; price?: number; attrs?: Record<string, string>; imageUrl?: string; displayValues?: Record<string, string> }> = (() => {
        try {
          const parsed = JSON.parse(product.variantPrices ?? '[]');
          if (!Array.isArray(parsed)) return [];
          // P-0812-32 C: gespeicherter Varianten-VK (variant_sell_prices, bei genau einer Variante ersatzweise der Artikel-VK)
          // bleibt stehen, solange er ≥ frisch gerechnetem Mindestpreis ist; sonst Mindestpreis wie bisher.
          const storedVsp = parseVariantSellPrices(product.variantSellPrices);
          const offeredCount = variantGroups.length > 0 ? variantGroups.reduce((n, g) => n * Math.max(1, g.values.length), 1) : 1;
          return (parsed as Array<{ sku?: string; skuId?: string; name?: string; ebayPrice?: number; price?: number; attrs?: Record<string, string>; imageUrl?: string; displayValues?: Record<string, string> }>).map(v => ({
            ...v,
            ebayPrice: typeof v.price === 'number' && v.price > 0
              ? keepHandPrice(calcSellPriceForListing(v.price), handPriceForVariant(v.skuId, storedVsp, product.sellPrice, offeredCount))
              : v.ebayPrice,
          }));
        } catch { /* ignore */ }
        return [];
      })();

      // Paket 3: GPSR aus den strukturierten Feldern, leere aus gpsrRaw ergänzt (nur im Speicher).
      // Kein Stele-/Hersteller-Ersatz mehr — fehlt eine Pflichtangabe, wird oben blockiert.
      const gpsrResolved = resolveGpsrForListing(product);
      if (!gpsrResolved.eu) {
        const msg = `GPSR-Pflichtangaben fehlen (strukturierte eBay-Felder): ${gpsrResolved.missing.join('; ')}. Bitte im Produkt nachtragen — es wird nichts ersatzweise in den Text geschrieben.`;
        await db.update(schema.products).set({ ebayStatus: 'error', ebayError: msg, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
        return c.json({ error: msg }, 400);
      }
      // A-040: auch der Hersteller muss vollständig sein — ein neues Angebot geht nie ohne Hersteller raus.
      const gpsrListGate = gpsrCompleteGate(product);
      if (!gpsrListGate.ok) {
        const msg = gpsrGateMessage(GPSR_LISTING_BLOCKED_PREFIX, gpsrListGate);
        await db.update(schema.products).set({ ebayStatus: 'error', ebayError: msg, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
        return c.json({ error: msg, missing: gpsrListGate.missing }, 400);
      }
      const gpsrFromProduct = gpsrResolved;

      // P-88: manuell nachgetragene Pflichtfelder (aus einem vorherigen fehlgeschlagenen Versuch)
      const manualAspects: Record<string, string> | undefined = (() => {
        const parsed = parseManualAspects(product.manualAspects);
        return Object.keys(parsed).length > 0 ? parsed : undefined;
      })();

      // P-88 1b Korrektur: title UND generatedTitle unabhängig als Farb-Quelle für die
      // Pflichtmerkmal-Befüllung — ein Farbwort kann in nur einer der beiden Fassungen stehen.
      const titleSources = titleSourcesFor(product);

      // P-88 Schritt 1e — Korrektur (20.09.2026): Vorab-Prüfung ALLER Pflichtmerkmale der Kategorie
      // VOR jedem eBay-Aufruf. Zwei getrennte Blockier-Fälle: (1) ein Pflichtmerkmal hat wirklich
      // keinen vertrauenswürdigen Wert (AliExpress/Kategorie-/globaler Default/manuell) — namentlich
      // genannt; (2) die Pflichtmerkmale der Kategorie konnten gar nicht erst abgerufen werden — das
      // ist "wir wissen es nicht", kein "lückenlos", eigene Fehlermeldung.
      if (categoryId) {
        const precheck = await findUnresolvedRequiredAspects(
          specs,
          categoryId,
          manualAspects ?? {},
          (variantPricesForListing ?? []).map(v => v.attrs ?? {}),
          variantGroups,
          titleSources,
        );
        if (precheck.fetchFailed) {
          // Nacharbeit Punkt 3: den echten eBay-Grund (Statuscode + Meldung, wörtlich) mit
          // ausgeben statt nur "konnte nicht abgerufen werden" — Beispiel stele-158: errorId 62005
          // "category ID does not belong to specified category tree".
          const fetchError = getLastAspectFetchError(categoryId);
          const msg = `eBay-Pflichtmerkmale für diese Kategorie konnten nicht abgerufen werden${fetchError ? ` (${fetchError})` : ''} — Listing-Versuch abgebrochen, bitte erneut versuchen.`;
          await db.update(schema.products).set({
            ebayStatus: 'error',
            ebayError: msg,
            ebayMissingAspect: null,
            updatedAt: new Date().toISOString(),
          }).where(eq(schema.products.id, body.productId));
          return c.json({ error: msg }, 502);
        }
        if (precheck.unresolved.length > 0) {
          const msg = `eBay-Pflichtfeld "${precheck.unresolved.join('", "')}" fehlt weiterhin und konnte nicht automatisch befüllt werden — bitte im Produkte-Tab manuell ergänzen.`;
          // Nacharbeit Punkt 2: ALLE fehlenden Felder speichern, nicht nur das erste — sonst musste
          // der Nutzer nach jedem einzeln ausgefüllten Feld erneut auf "Listen" klicken, um das
          // nächste zu sehen. Nur namentliche Pflichtfelder sind über ein manuelles Freitextfeld
          // überhaupt behebbar (s. filterEditableAspectNames).
          const editableMissing = filterEditableAspectNames(precheck.unresolved);
          await db.update(schema.products).set({
            ebayStatus: 'error',
            ebayError: msg,
            ebayMissingAspect: editableMissing.length > 0 ? editableMissing.join(', ') : null,
            updatedAt: new Date().toISOString(),
          }).where(eq(schema.products.id, body.productId));
          return c.json({ error: msg }, 400);
        }
      }

      // P-85 Schritt 2b (20.09.2026): Vorab-Prüfung der Varianten-SKU/Preis-Zuordnung VOR jedem
      // eBay-Aufruf, analog zu 1e oben — mehrdeutige/fehlende Zuordnungen (s. variant-resolver.ts)
      // blockieren den Listing-Versuch mit Klartext statt sie erst beim Preis-Write in ebay.ts
      // als generischen "Kein Preis ermittelbar"-Fehler auffliegen zu lassen.
      // P-85 Schritt 2c (20.09.2026): nur Kombinationsfehler blockieren; verwaiste Einträge sind
      // Warnungen (Server-Log + `warnings` im Erfolgs-JSON), s. shared/variant-gate.ts.
      let variantWarnings: string[] = [];
      // Höchstens 5 Varianten (Inhaber 18.10.2026): Erst-Listing mit mehr als 5 Varianten wird blockiert. Schon gelistete bleiben unberührt.
      if (!product.ebayListingId) {
        const { getImportRules } = await import('./import-rules');
        const tooMany = maxVariantsError(variantGroups, (await getImportRules()).maxVariants);
        if (tooMany) return c.json({ error: tooMany }, 400);
      }
      if (variantGroups.length > 0) {
        const gate = evaluateVariantGate(product.id, variantGroups, variantPricesForListing as VariantPriceEntry[]);
        variantWarnings = gate.warnings;
        if (gate.blockError) {
          await db.update(schema.products).set({
            ebayStatus: 'error',
            ebayError: gate.blockError,
            updatedAt: new Date().toISOString(),
          }).where(eq(schema.products.id, body.productId));
          return c.json({ error: gate.blockError }, 400);
        }
        for (const w of variantWarnings) console.warn(`[ebay/list] Produkt ${product.id}: ${w}`);
      }

      // OFFEN 030 Teil 2: Lagerort + Versandrichtlinie je Herkunft. Rot (keine/gemischte Herkunft, kein Lagerort, Richtlinie fehlt
      // oder Konto nicht lesbar) → nicht listen. Die Richtlinie wird nur GELESEN, nie angelegt.
      let originShipping: import('./ebay').OriginShipping;
      {
        const { originAmpel } = await import('../shared/origin-shipping');
        const { fetchFulfillmentPolicies } = await import('./ebay');
        const policies = await fetchFulfillmentPolicies().catch((e) => { console.warn('[ebay/list] OFFEN 030 Richtlinien nicht lesbar:', e instanceof Error ? e.message : String(e)); return null; });
        const ampel = originAmpel({ origin: listingDescription.origin ?? originOfProduct(product), locations: await loadOriginLocations(), policies, deliveryTimes: await loadDeliveryTimes() });
        if (ampel.blockError || !ampel.location || !ampel.policy) {
          const msg = ampel.blockError ?? ampel.standortText;
          await db.update(schema.products).set({ ebayStatus: 'error', ebayError: msg, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, body.productId));
          return c.json({ error: msg, ampel: { standort: ampel.standort, text: ampel.standortText } }, 422);
        }
        originShipping = { location: ampel.location, fulfillmentPolicyId: ampel.policy.id };
      }

      // OFFEN 013 Regel 6b: auch ohne App-Verknüpfung nicht doppelt listen — frisch bei eBay nachsehen, ob für
      // stele-<id>… oder dieselbe AliExpress-Nr schon ein aktives Angebot läuft. Ist eBay nicht lesbar: abbrechen.
      // Steht bewusst direkt vor listOnEbay: alle lokalen Sperren (Elektro, Bestand, Bilder, GPSR, Varianten) kommen zuerst, ohne eBay-Aufruf.
      {
        const { findActiveListingConflict } = await import('../shared/listing-guard');
        let active: import('./ebay').EbaySellerListing[];
        try {
          active = await getAllSellerListings();
          (globalThis as Record<string, unknown>)['ebay_listings'] = { ts: Date.now(), data: active };
        } catch (e) {
          return c.json({ error: `Aktive eBay-Angebote nicht lesbar (${e instanceof Error ? e.message : String(e)}) — zur Sicherheit nicht gelistet, bitte erneut versuchen.` }, 502);
        }
        const others = await db.select({ id: schema.products.id, ebayListingId: schema.products.ebayListingId, ebayStatus: schema.products.ebayStatus, sourceUrl: schema.products.sourceUrl }).from(schema.products).all();
        const conflict = findActiveListingConflict({ id: product.id, sourceUrl: product.sourceUrl }, active, others);
        if (conflict) {
          console.warn('[eBay list] abgebrochen, aktives Angebot vorhanden', product.id, conflict.itemId, conflict.reason);
          return c.json({ error: conflict.message, conflictItemId: conflict.itemId }, 409);
        }
      }

      // A-021: die an eBay gesendeten Preise einsammeln (OUT-Array, von ebay.ts beim Anlegen der Offers gefüllt) — gespeichert wird erst nach
      // erfolgreichem listOnEbay (s. unten), nie vorher.
      const sentPrices: SentListingPrice[] = [];
      const listingId = await listOnEbay({
        sku: `stele-${product.id}`,
        title: titleForListing,
        description: fullDescription,
        price: effectiveSellPrice,
        earUmlageEur: earUmlageFor(product), // A-029
        checkoutFactor: activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), // K-005: Fallback-Preis einer Variante ohne ebayPrice
        sentPrices,
        activeListingId: product.ebayStatus === 'listed' ? (product.ebayListingId ?? null) : null, // Fix 208
        quantity: 3,
        condition: 'NEW',
        imageUrls: images.filter(u => u.startsWith('http')).slice(0, 8),
        categoryId: categoryId ?? undefined,
        variantGroups: variantGroups.length > 0 ? variantGroups : undefined,
        variantPrices: variantPricesForListing.length > 0 ? variantPricesForListing : undefined,
        specs,
        // MPN wird NICHT mehr aus der AliExpress-Produkt-ID der sourceUrl abgeleitet — das war eine
        // öffentlich sichtbare Partner-/Lieferanten-ID (Live-Fund 2026-09-28). Ohne echte
        // Herstellernummer bleibt der eBay-Aspekt leer; ASPECT_DEFAULTS['MPN'] (ebay.ts) liefert bei
        // Bedarf den Fallback "Nicht zutreffend" — analog zu 'Herstellernummer'.
        ean: product.ean ?? undefined,
        sourceUrl: product.sourceUrl ?? undefined, // nur für den MPN-Guard (ebay.ts safeMpn)
        adRate: product.adRate ?? 5,
        shippingCost: product.shippingCost ?? undefined,
        shipsFrom: product.shipsFrom ?? undefined,
        targetMarginEur: product.targetMarginEur ?? undefined,
        handlingTimeDays: product.handlingTimeDays ?? undefined,
        gpsr: gpsrFromProduct,
        manualAspects,
        // Design-Sprint S2: Produktart/Material/Farbe aus den Pflicht-Daten (EINE Lesestelle resolvePflichtDaten, wie Beschreibung v4)
        pflichtAspects: pflichtAspects(resolvePflichtDaten({
          productId: product.id, title: product.generatedTitle ?? product.title, specs, variants: variantGroups, variantPrices: variantPricesForListing ?? [],
          material: product.material, materialSource: (() => { try { return product.materialSource ? JSON.parse(product.materialSource) : null; } catch { return null; } })(),
          usePurpose: product.usePurpose, usageNote: product.usageNote, variantDetails: readVariantDetails(product.variantDetails),
          manualAspects: manualAspects ?? null, pflichtDaten: readPflichtDaten(product.pflichtDaten),
        })),
        titleSources,
        // P-82 Aufgabe 4/5: nur mitgeben, wenn am Produkt hinterlegt — buildStoreCategoryBlock()
        // (ebay.ts) sendet storeCategoryNames dann komplett gar nicht mit, kein "Sonstiges"-Fallback.
        storeCategoryName: product.storeCategoryName ?? undefined,
        originShipping, // OFFEN 030 Teil 2
      });

      // A-021: frischen Stand von variant_sell_prices lesen (das Listing dauert; Preisprüfung/Stufenwechsel könnten inzwischen geschrieben haben)
      const [freshRow] = await db.select({ v: schema.products.variantSellPrices }).from(schema.products).where(eq(schema.products.id, body.productId));
      await db.update(schema.products).set({
        ebayListingId: listingId,
        ebayStatus: 'listed',
        ebayError: null,
        ebayMissingAspect: null,
        // A-021: genau die gesendeten Preise in der App festhalten (Varianten → variant_sell_prices, Einzelartikel → sellPrice) — keine Neuberechnung
        ...sentPricesToPatch(sentPrices, freshRow?.v),
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, body.productId));

      // Multi-Rabatt automatisch beim ERSTEN Listen (Inhaber 18.10.2026 22:48). Schon gelistete (Re-Listing/Revise) nicht —
      // dort gibt es den Knopf. Fehler hier lassen das Listen erfolgreich; Ergebnis steht im Log und in der Antwort.
      const multiRabatt = !product.ebayListingId
        ? await import('./multi-rabatt').then(m => m.sendMultiRabattForNewListing(body.productId))
        : null;

      // ENTSCHEIDUNG 018 (Inhaber „W5“, 30.10.2026): neues Angebot mit App-Anzeigensatz > 0 sofort in die Kampagne (je Anzeige genau dieser Satz).
      // Fehler brechen das Listen nie ab; die Marketing API kennt neue Angebote oft erst nach Minuten → Nachholen (5/10/20/40 Min.).
      const kampagne = (product.adRate ?? 0) > 0
        ? await import('./campaign-ads').then(m => m.sendCampaignAdForNewListing(product.id, listingId, product.adRate as number))
        : null;
      delete (globalThis as Record<string, unknown>)['ebay_listings']; // OFFEN 013: Listings-Cache sofort verwerfen (sonst bis 10 Min. altes Bild)
      // OFFEN 030 NACHTRAG Punkt 2: eBays Lieferschätzung nach dem Listen zurücklesen und mit der Fußzeile vergleichen (nur lesen).
      // Rot sperrt dieses schon gelistete Angebot nicht nachträglich — es steht in der Antwort und im Produkte-Tab (Ampel).
      const deliveryCheck = await import('./ebay').then(m => m.readDeliveryEstimate(listingId)).catch(() => null)
        .then(async est => (await import('../shared/origin-shipping')).compareDeliveryEstimate(deliveryTimeFor(listingDescription.origin ?? originOfProduct(product), await loadDeliveryTimes()), est, new Date().toISOString()));
      if (deliveryCheck.color !== 'green') console.warn(`[ebay/list] OFFEN 030 Lieferzeit stele-${product.id}: ${deliveryCheck.color} — ${deliveryCheck.text}`);
      return c.json({ listingId, success: true, warnings: variantWarnings, deliveryCheck, ...(multiRabatt ? { multiRabatt } : {}), ...(kampagne ? { kampagne } : {}) }, 200);
    } catch (e) {
      const rawMsg = e instanceof Error ? e.message : String(e);
      // P-91: lesbare Meldung fürs Frontend statt des rohen eBay-JSON-Blobs
      const msg = prettifyEbayError(rawMsg);
      // P-88: exakter Feldname (falls 25002/Aspekt-Fehler) fürs manuelle Eingabefeld im Frontend
      const missingAspect = extractMissingAspectName(rawMsg);

      await db.update(schema.products).set({
        ebayStatus: 'error',
        ebayError: msg,
        ebayMissingAspect: missingAspect,
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, body.productId));

      return c.json({ error: msg }, 500);
    }
  })

  // ─── P-88: erlaubte Werte für ein fehlendes Pflichtfeld (für Dropdown im manuellen Eingabefeld) ──
  .get('/ebay/aspect-options/:id', async (c) => {
    const id = parseInt(c.req.param('id'));
    const aspectName = c.req.query('aspect');
    if (isNaN(id) || !aspectName) return c.json({ error: 'id/aspect fehlt' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
      if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);

      const { resolveListingCategory } = await import('../shared/listing-category');
      const cat = resolveListingCategory(product.ebayCategory, product.ebayCategory ? null : await suggestCategory(product.generatedTitle ?? product.title).catch(() => null));
      if (!cat.ok) return c.json({ error: cat.error }, 400); // OFFEN 020: keine geratene Kategorie (früher 79720)
      const values = await getAspectAllowedValues(cat.categoryId, aspectName);
      return c.json({ values }, 200);
    } catch (e) {
      return c.json({ error: 'eBay-Anfrage fehlgeschlagen' }, 503);
    }
  })

  // ─── AliExpress URL Scraper ───────────────────────────────────────────────────
  .post('/aliexpress/scrape', async (c) => {
    const body = await c.req.json() as { url?: string };
    const url = body?.url?.trim();
    if (!url) return c.json({ error: 'url fehlt' }, 400);
    if (!url.includes('aliexpress')) return c.json({ error: 'Keine AliExpress-URL' }, 400);

    // Extract product ID from URL
    const productIdMatch = url.match(/\/item\/(\d+)\.html/) || url.match(/[?&]id=(\d+)/);
    const productId = productIdMatch?.[1];

    // Try AliExpress DS API first (official, reliable) if access_token available
    await ensureFreshAliToken();
    const accessToken = await getAliAccessToken();
    if (accessToken && productId) {
      console.log(`[AliExpress] Using DS API for product ${productId}`);
      const apiData = await getAliProductByApi(productId, accessToken);
      if (apiData) {
        const aiDesc = await generateDescriptionWithGemini(apiData.title, apiData.specs ?? {}, apiData.description ?? '');
        if (aiDesc) apiData.description = aiDesc;
        // DS-API liefert keine zuverlässigen Varianten-Bilder — von der echten Produktseite nachladen
        apiData.variantPrices = await backfillVariantImages(url, apiData.variantPrices ?? []);
        // Rückgabe als ScrapedProduct-kompatibles Objekt (variantPrices + variants inkludiert)
        return c.json({
          title: apiData.title,
          images: apiData.images,
          price: apiData.price,
          description: apiData.description,
          specs: apiData.specs,
          shipsFrom: apiData.shipsFrom,
          shipsFromDE: apiData.shipsFromDE,
          variants: apiData.variants ?? [],
          variantPrices: apiData.variantPrices ?? [],
          seller: apiData.seller ?? '',
          gpsr: apiData.gpsr ?? null,
          reviewCount: apiData.reviewCount ?? null,
          rating: apiData.rating ?? null,
          shippingCost: apiData.shippingCost ?? null,
          skuPriceFields: apiData.skuPriceFields ?? [], // K-005: Rohpreisfelder je SKU (nur Diagnose, wird beim Speichern nicht übernommen)
          // K-005: Seitenpreise je SKU nur auf Wunsch (?seitenpreise=1), da ein zusätzlicher Seitenabruf nötig ist — reine Diagnose
          pageVariantPrices: c.req.query('seitenpreise') === '1' ? await fetchPageVariantPrices(url) : undefined,
          _source: 'ds-api',
        }, 200);
      }
      console.log('[AliExpress] DS API failed, falling back to scraper...');
    }

    // Fallback: scraper
    const data = await scrapeAliExpressUrl(url);
    if (!data) return c.json({ error: 'AliExpress-Seite konnte nicht geladen werden. Bitte direkte Produkt-URL verwenden (z.B. https://de.aliexpress.com/item/XXXX.html). Für bessere Ergebnisse AliExpress-Verbindung in den Einstellungen aktivieren.' }, 503);

    // Gemini Beschreibung automatisch generieren
    const aiDescription = await generateDescriptionWithGemini(data.title, data.specs, data.description);
    if (aiDescription) {
      console.log('[Gemini] Beschreibung generiert:', aiDescription.slice(0, 80));
      data.description = aiDescription;
    }

    return c.json(data, 200);
  })

  // ─── Preis-Update für einzelnes Produkt ──────────────────────────────────────
  .patch('/products/:id/price', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    const body = await c.req.json() as { buyPrice?: number };
    if (!body.buyPrice || body.buyPrice <= 0) return c.json({ error: 'buyPrice fehlt' }, 400);

    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });

      // Alten Preis holen
      const existing = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
      if (existing.length === 0) return c.json({ error: 'Produkt nicht gefunden' }, 404);
      const old = existing[0];
      // Fix "Preisalarm nur unter Mindestpreis" (2026-09-13): dieser Endpunkt ist das manuelle
      // Gegenstück zu price-monitor.ts checkOne() (produkte.tsx-Button "Preis erneut prüfen") und
      // schrieb bisher priceChanged rein aus der Einkaufspreis-Differenz — dieselbe falsche
      // Bedeutung wie im automatischen Pfad, hier korrigiert nach demselben Muster
      // (evaluatePriceAlarm() in shared/pricing.ts). Dieser Endpunkt setzt weiterhin NIE
      // eigenständig einen neuen Verkaufspreis — nur die priceChanged-Bedeutung wird korrigiert.
      const { isChinaShipping } = await import('./price-monitor');
      const { evaluatePriceAlarm, DEFAULT_PRICING_CONFIG, ebayFeeRatePercentFor, aliShippingOverride } = await import('../shared/pricing');
      // K-008: gehaltener Preis (Gewinn ≥ 0,90 €) löst keinen Alarm aus (gleiche Regel wie die Preisprüfung).
      const { getPriceHolds } = await import('./price-holds');
      const { resolvePriceHolds } = await import('../shared/price-hold');
      const holdHere = resolvePriceHolds({ ...old, buyPrice: body.buyPrice }, (await getPriceHolds().catch((): Awaited<ReturnType<typeof getPriceHolds>> => ({})))[String(id)]);
      // K-014 Schritt 2: Varianten-Produkte → Alarm nur über gelistete Varianten mit eigenem VK (wie Anzeige und Preisprüfung).
      const { variantPriceAlarm } = await import('../shared/target-margin-bulk');
      const { isVariantProduct } = await import('../shared/variant-product');
      const priceChanged = isVariantProduct(old.variants, old.variantPrices) ? variantPriceAlarm(old, holdHere.heldKeys).isAlarm : !holdHere.allHeld && evaluatePriceAlarm({
        currentSellPrice: old.sellPrice,
        variants: [{ buyPrice: body.buyPrice }],
        isChinaOrigin: isChinaShipping(old.shipsFrom),
        ebayFeeRatePercent: ebayFeeRatePercentFor(old.ebayCategory), // Bündel A+B
        vatFactor: DEFAULT_PRICING_CONFIG.vatFactor, adRatePercent: old.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent,
        targetMarginEur: old.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur,
        checkoutFactor: activeCheckoutFactor(old.aliCheckoutFactor, old.aliCheckoutFactorAt), // K-005
        aliShippingEur: aliShippingOverride(old.shippingCost), // K1
      }).isAlarm;

      // Preis-Historie speichern
      await db.insert(schema.priceHistory).values({
        productId: id,
        price: body.buyPrice,
        source: 'aliexpress',
      });

      // Produkt aktualisieren
      await db.update(schema.products).set({
        buyPrice: body.buyPrice,
        lastPriceCheck: new Date().toISOString(),
        priceChanged: priceChanged,
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));

      return c.json({ ok: true, priceChanged, oldPrice: old.buyPrice, newPrice: body.buyPrice }, 200);
    } catch (e) {
      console.error('Price update error:', e);
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── Lagerbestand pro Variante aktualisieren ──────────────────────────────────
  // Bewusst getrennt von /products/:id/price: reine Tatsachen-Synchronisation (Bestand),
  // fasst keine Preise/Geldlogik an — nur der stock-Wert pro Variante wird per skuId gemerged,
  // alle anderen Felder (price, ebayPrice, imageUrl, attrs) bleiben unangetastet. DS-API zuerst
  // (liefert sku_available_stock zuverlässig, siehe aliexpress-api.ts), HTML-Scraper als Fallback.
  // Ehrliches Ergebnis (P-36-Prinzip): meldet exakt wie viele Varianten einen Bestandswert
  // bekommen haben, statt "ok" vorzutäuschen wenn nur ein Teil geklappt hat.
  .post('/products/:id/refresh-stock', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);

    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });

      const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
      if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
      if (!product.sourceUrl || !product.sourceUrl.includes('aliexpress')) {
        return c.json({ error: 'Kein AliExpress-Quelllink gespeichert — Bestand kann nicht automatisch geprüft werden' }, 400);
      }

      let currentVariants: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(product.variantPrices ?? '[]');
        if (Array.isArray(parsed)) currentVariants = parsed;
      } catch { /* ignore */ }
      if (currentVariants.length === 0) {
        return c.json({ error: 'Produkt hat keine gespeicherten Varianten' }, 400);
      }

      const productIdMatch = product.sourceUrl.match(/\/item\/(\d+)\.html/) || product.sourceUrl.match(/[?&]id=(\d+)/);
      const aliProductId = productIdMatch?.[1];

      let freshStockBySku: Record<string, number | undefined> = {};
      let source: 'ds-api' | 'scraper' | null = null;

      await ensureFreshAliToken();
      const accessToken = await getAliAccessToken();
      if (accessToken && aliProductId) {
        const apiData = await getAliProductByApi(aliProductId, accessToken);
        if (apiData) {
          source = 'ds-api';
          for (const v of apiData.variantPrices) freshStockBySku[v.skuId] = v.stock;
        }
      }
      if (!source) {
        try {
          const scraped = await scrapeAliExpressUrl(product.sourceUrl);
          if (scraped) {
            source = 'scraper';
            for (const v of scraped.variantPrices) freshStockBySku[v.skuId] = v.stock;
          }
        } catch { /* ignore, wird unten als Fehler behandelt */ }
      }

      if (!source) {
        return c.json({ ok: false, error: 'Bestand konnte weder über die DS-API noch per Scraping abgerufen werden' }, 502);
      }

      let variantsWithStock = 0;
      const merged = currentVariants.map(v => {
        const skuId = String((v as { skuId?: string }).skuId ?? '');
        const freshStock = freshStockBySku[skuId];
        if (typeof freshStock === 'number') {
          variantsWithStock++;
          return applyAliUnitValues(v as PackFields, undefined, freshStock); // OFFEN 007: bei Packs Bestand ÷ Packmenge
        }
        return v; // kein frischer Wert gefunden — bestehenden Wert (inkl. evtl. vorhandenem "–") unangetastet lassen
      });

      await db.update(schema.products).set({
        variantPrices: JSON.stringify(merged),
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));

      return c.json({
        ok: true,
        source,
        variantsTotal: currentVariants.length,
        variantsWithStock,
      }, 200);
    } catch (e) {
      console.error('Refresh-stock error:', e);
      return c.json({ ok: false, error: 'DB/API Fehler: ' + String(e) }, 503);
    }
  })

  // ─── VK Preis setzen ─────────────────────────────────────────────────────────
  .patch('/products/:id/title', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    const body = await c.req.json() as { generatedTitle?: string };
    if (!body.generatedTitle?.trim()) return c.json({ error: 'generatedTitle fehlt' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      await db.update(schema.products).set({
        generatedTitle: body.generatedTitle.trim().slice(0, 80),
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  .patch('/products/:id/sellprice', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    const body = await c.req.json() as { sellPrice?: number };
    if (!body.sellPrice || body.sellPrice <= 0) return c.json({ error: 'sellPrice fehlt' }, 400);

    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      // OFFEN 014: Bei NICHT gelisteten Varianten-Produkten den Artikel-VK auf die bei eBay angebotenen Varianten übernehmen
      // (nie unter deren Formel-Mindestpreis), sonst rechnet die Karte mit altem ebayPrice weiter (234/235 "Erwartet −1,12 / −0,50").
      const [prod] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
      if (!prod) return c.json({ error: 'Produkt nicht gefunden' }, 404);
      const patch: Partial<typeof schema.products.$inferInsert> = { sellPrice: body.sellPrice, updatedAt: new Date().toISOString() };
      let variantsSet: Array<{ skuId: string; label: string; from: number | null; to: number }> = [];
      let variantsBelowMin: Array<{ skuId: string; label: string; minSell: number }> = [];
      const { isVariantProduct } = await import('../shared/variant-product');
      if (prod.ebayStatus !== 'listed' && isVariantProduct(prod.variants, prod.variantPrices)) {
        const { planArticleVkToVariants } = await import('../shared/article-vk-variants');
        const { parseVariantGroupsJson } = await import('./price-monitor');
        const { serializeVariantSellPrices, DEFAULT_PRICING_CONFIG } = await import('../shared/pricing');
        const { activeCheckoutFactor } = await import('../shared/checkout-factor');
        let entries: Array<{ skuId: string; attrs?: Record<string, string>; displayValues?: Record<string, string>; price: number }> = [];
        try { const pv = prod.variantPrices ? JSON.parse(prod.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
        const plan = planArticleVkToVariants({
          sellPrice: body.sellPrice, groups: parseVariantGroupsJson(prod.variants), entries, variantSellPricesJson: prod.variantSellPrices,
          shipsFrom: prod.shipsFrom, adRatePercent: prod.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent,
          targetMarginEur: prod.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur,
          checkoutFactor: activeCheckoutFactor(prod.aliCheckoutFactor, prod.aliCheckoutFactorAt),
          ebayCategory: prod.ebayCategory, // Bündel A+B: Provision je Kategorie
        });
        if (plan.set.length > 0) {
          patch.variantSellPrices = serializeVariantSellPrices(Object.entries(plan.variantSellPrices).map(([skuId, sellPrice]) => ({ skuId, sellPrice })));
        }
        variantsSet = plan.set;
        variantsBelowMin = plan.belowMin;
      }
      await db.update(schema.products).set(patch).where(eq(schema.products.id, id));
      if (variantsSet.length > 0 || variantsBelowMin.length > 0) {
        console.log(`[Artikel-VK→Varianten] stele-${id}: ${variantsSet.map(v => `${v.label} ${v.from ?? '–'}→${v.to}`).join(', ') || '–'}${variantsBelowMin.length ? ` · unter Mindestpreis, nicht gesetzt: ${variantsBelowMin.map(v => `${v.label} (min ${v.minSell})`).join(', ')}` : ''}`);
      }
      return c.json({ ok: true, variantsSet, variantsBelowMin }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── Produkt aus DB löschen ──────────────────────────────────────────────────
  // ─── Anzeigentarif (adRate) pro Produkt setzen ──────────────────────────────
  .patch('/products/:id/adRate', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const body = await c.req.json() as { adRate?: number };
      const adRate = typeof body.adRate === 'number' ? body.adRate : parseFloat(String(body.adRate));
      if (isNaN(adRate) || adRate < 0 || adRate > 5) return c.json({ error: 'Ungültiger Wert (0–5 %, Gesetz 72)' }, 400);
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      await db.update(schema.products).set({ adRate, updatedAt: new Date().toISOString() })
        .where(eq(schema.products.id, id));
      return c.json({ ok: true, adRate }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  .patch('/products/:id/shipping-origin', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const body = await c.req.json() as { shipsFrom?: string };
      if (body.shipsFrom !== 'China' && body.shipsFrom !== 'EU') {
        return c.json({ error: 'shipsFrom muss "China" oder "EU" sein' }, 400);
      }
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      await db.update(schema.products).set({ shipsFrom: body.shipsFrom, updatedAt: new Date().toISOString() })
        .where(eq(schema.products.id, id));
      return c.json({ ok: true, shipsFrom: body.shipsFrom }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // OFFEN 022 (02.11.2026): "Ausgewählte löschen (n)". confirm fehlt → nur Vorschau (nichts geschrieben).
  // Sperre: Produkte mit eBay-Angebotsnummer oder Status "listed" werden nie gelöscht. Vorher Sicherung (JSON) nach
  // Drive APP/STELE-DS-APP/Backups — schlägt die Sicherung fehl, wird NICHTS gelöscht. Kein eBay-Aufruf.
  .post('/products/bulk-delete', async (c) => {
    let body: { ids?: unknown; confirm?: unknown } = {};
    try { body = await c.req.json(); } catch { body = {}; }
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is number => Number.isInteger(x) && (x as number) > 0) : [];
    if (ids.length === 0) return c.json({ error: 'ids fehlen' }, 400);
    if (ids.length > 200) return c.json({ error: 'höchstens 200 Produkte je Aufruf' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const { planBulkDelete, bulkDeleteBackupName } = await import('../shared/bulk-delete');
      const rows = await db.select().from(schema.products).where(inArray(schema.products.id, ids));
      const plan = planBulkDelete(ids, rows);
      const titleOf = (id: number) => { const r = rows.find(x => x.id === id); return (r?.generatedTitle || r?.title || '').slice(0, 80); };
      const preview = {
        deletable: plan.deletable.map(id => ({ id, title: titleOf(id) })),
        blocked: plan.blocked.map(b => ({ ...b, title: titleOf(b.id) })),
        missing: plan.missing,
      };
      if (body.confirm !== true) return c.json({ mode: 'preview', ...preview }, 200);
      if (plan.deletable.length === 0) return c.json({ mode: 'apply', ...preview, results: [], backup: null }, 200);

      // Sicherung zuerst — ohne Sicherung kein Löschen.
      const delRows = rows.filter(r => plan.deletable.includes(r.id));
      const history = await db.select().from(schema.priceHistory).where(inArray(schema.priceHistory.productId, plan.deletable));
      let backup: { fileId: string; name: string };
      try {
        const { findOrCreatePath, uploadToDrive } = await import('./drive');
        const folderId = await findOrCreatePath(['APP', 'STELE-DS-APP', 'Backups']);
        const name = bulkDeleteBackupName(new Date(), plan.deletable);
        const json = JSON.stringify({ deletedAt: new Date().toISOString(), reason: 'OFFEN 022 Ausgewählte löschen', products: delRows, priceHistory: history }, null, 2);
        const up = await uploadToDrive(Buffer.from(json, 'utf8'), name, 'application/json', folderId);
        backup = { fileId: up.id, name };
      } catch (e) {
        return c.json({ mode: 'apply', ...preview, results: [], backup: null, error: `Sicherung fehlgeschlagen — nichts gelöscht: ${e instanceof Error ? e.message : String(e)}` }, 502);
      }

      const results: Array<{ id: number; ok: boolean; error?: string }> = [];
      for (const id of plan.deletable) {
        try {
          await db.delete(schema.priceHistory).where(eq(schema.priceHistory.productId, id));
          await db.delete(schema.products).where(eq(schema.products.id, id));
          results.push({ id, ok: true });
        } catch (e) {
          results.push({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      console.log(`[bulk-delete] gelöscht ${results.filter(r => r.ok).map(r => r.id).join(', ')} · gesperrt ${plan.blocked.map(b => b.id).join(', ') || '–'} · Sicherung ${backup.name}`);
      return c.json({ mode: 'apply', ...preview, results, backup }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'DB Fehler' }, 503);
    }
  })
  .delete('/products/:id', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      await db.delete(schema.priceHistory).where(eq(schema.priceHistory.productId, id));
      await db.delete(schema.products).where(eq(schema.products.id, id));
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── eBay Listing beenden ────────────────────────────────────────────────────
  .delete('/products/:id/ebay-listing', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
      if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
      if (!product.ebayListingId) return c.json({ error: 'Kein aktives eBay Listing' }, 400);

      // eBay Listing beenden via Trading API
      const { getAccessToken, endListing } = await import('./ebay');
      const token = await getAccessToken();
      const { ok, error } = await endListing(product.ebayListingId, token);

      // OFFEN 013 Regel 6a: nur bei bestätigtem Ende (oder nachweislich schon beendet) zurücksetzen.
      const { shouldUnlinkAfterEnd } = await import('../shared/listing-guard');
      if (!shouldUnlinkAfterEnd({ ok, error })) {
        console.warn('[eBay EndItem] nicht bestätigt, Verknüpfung bleibt', product.ebayListingId, error);
        return c.json({ error: `eBay hat das Beenden nicht bestätigt: ${error ?? 'Fehler'} — in der App wurde nichts geändert.` }, 502);
      }
      await db.update(schema.products).set({
        ebayListingId: null,
        ebayStatus: 'none',
        ebayError: null,
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));
      delete (globalThis as Record<string, unknown>)['ebay_listings']; // OFFEN 013: Listings-Cache sofort verwerfen

      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'Fehler' }, 500);
    }
  })

  // ─── Varianten speichern ─────────────────────────────────────────────────────
  .patch('/products/:id/variants', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    const body = await c.req.json() as { variants?: Array<{ name: string; values: string[] }> };
    if (!Array.isArray(body.variants)) return c.json({ error: 'variants fehlt' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const { parseVariantGroupsJson } = await import('./price-monitor');
      // P-85 Schritt 2b: beim Umbenennen eines Anzeigewerts die explizite displayValues-Zuordnung
      // in variantPrices mitschreiben (s. syncDisplayValuesOnRename, variant-resolver.ts) — sonst
      // verliert die spätere Preis-/SKU-Zuordnung (ebay.ts, price-monitor.ts) die Verbindung
      // zwischen umbenanntem Anzeigewert und dem ursprünglichen AliExpress-Eintrag.
      const [current] = await db.select({ variants: schema.products.variants, variantPrices: schema.products.variantPrices })
        .from(schema.products).where(eq(schema.products.id, id));
      const oldVariants = parseVariantGroupsJson(current?.variants ?? null);
      const currentVariantPrices: VariantPriceEntry[] = (() => {
        try { const p = current?.variantPrices ? JSON.parse(current.variantPrices) : []; return Array.isArray(p) ? p : []; } catch { return []; }
      })();
      // Fix 238 (18.10.2026): Einträge, deren Kombination durch das Entfernen von Werten weggefallen ist, mit entfernen
      // (vorher blieben sie in variantPrices und zählten weiter in Gewinn, Preis-Lauf und Stufen). Schon vorher verwaiste bleiben.
      const pruned = pruneRemovedVariantEntries(oldVariants, body.variants, currentVariantPrices);
      if (pruned.removed.length > 0) console.log(`[Varianten] stele-${id}: ${pruned.removed.length} Eintrag/Einträge entfernt (Wert gelöscht): ${pruned.removed.map(r => r.skuId).join(', ')}`);
      const syncedVariantPrices = syncDisplayValuesOnRename(id, oldVariants, body.variants, pruned.kept);

      await db.update(schema.products).set({
        variants: JSON.stringify(body.variants),
        variantPrices: JSON.stringify(syncedVariantPrices),
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));
      // OFFEN 006 Teil 1: entfernte Einträge auch in der Antwort nennen.
      return c.json({ ok: true, removedVariantEntries: pruned.removed.map(r => ({ skuId: r.skuId, attrs: r.attrs })), renamedAndRemoved: pruned.renamedAndRemoved }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── Fehler zurücksetzen ─────────────────────────────────────────────────────
  // ─── Bild-Upload (Base64 → öffentliche URL) ────────────────────────────────
  .post('/upload-image', async (c) => {
    try {
      const { dataUrl, filename } = await c.req.json() as { dataUrl: string; filename?: string };
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        return c.json({ error: 'Kein gültiges Bild' }, 400);
      }
      const base64 = dataUrl.split(',')[1];
      const ext = dataUrl.match(/data:image\/(\w+);/)?.[1] ?? 'jpg';
      const name = (filename ?? `img-${Date.now()}`).replace(/[^a-z0-9_-]/gi, '_') + '.' + ext;
      const uploadsDir = `${import.meta.dir}/../../dist/uploads`;
      await Bun.write(`${uploadsDir}/${name}`, Buffer.from(base64, 'base64'));
      const baseUrl = process.env.PUBLIC_URL ?? 'https://stele-e-transfer.onrender.com';
      return c.json({ url: `${baseUrl}/uploads/${name}` }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Datei-Upload allgemein (PDF/Bild) — z.B. AliExpress-Rechnung hochladen ──
  // ─── Datei-Upload allgemein (aktuell: AliExpress-Rechnung im Bestellungen-Tab) ──
  // Laedt zu Google Drive hoch (RECHNUNG/E-Commerce-Plattform/AliExpress) wenn verbunden,
  // sonst Fallback auf lokalen Server-Speicher (dist/uploads)
  .post('/upload-file', async (c) => {
    try {
      const { dataUrl, filename } = await c.req.json() as { dataUrl: string; filename?: string };
      const match = dataUrl?.match(/^data:([\w/+.-]+);base64,/);
      if (!dataUrl || !match) return c.json({ error: 'Keine gültige Datei' }, 400);
      const mime = match[1];
      const extFromMime: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
      const ext = extFromMime[mime] ?? mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') ?? 'bin';
      const base64 = dataUrl.slice(match[0].length);
      // P-93: Leerzeichen im Dateinamen bewusst erlaubt (z.B. "Aliexpress {Nr} Ebay {Nr}") —
      // vorher wurden sie zu "_" — betrifft nur diesen einen gemeinsamen Upload-Endpunkt, kein
      // Sicherheitsrisiko (Dateiname landet nie in einem Pfad-/Shell-Kontext, nur im Dateisystem).
      const name = (filename ?? `file-${Date.now()}`).replace(/[^a-z0-9_ -]/gi, '_').trim() + '.' + ext;
      const buffer = Buffer.from(base64, 'base64');

      try {
        const { isDriveConnected, findOrCreatePath, uploadToDrive } = await import('./drive');
        if (await isDriveConnected()) {
          const folderId = await findOrCreatePath(['RECHNUNG', 'E-Commerce-Plattform', 'AliExpress']);
          const uploaded = await uploadToDrive(buffer, name, mime, folderId);
          return c.json({ url: uploaded.webViewLink }, 200);
        }
      } catch (driveErr) {
        console.error('[Upload] Drive fehlgeschlagen, Fallback auf lokalen Speicher:', driveErr);
      }

      // Fallback: lokaler Speicher (falls Drive nicht verbunden/Fehler)
      const uploadsDir = `${import.meta.dir}/../../dist/uploads`;
      await Bun.write(`${uploadsDir}/${name}`, buffer);
      const baseUrl = process.env.PUBLIC_URL ?? 'https://stele-e-transfer.onrender.com';
      // Datei bleibt lesbar mit Leerzeichen benannt — nur die URL selbst muss kodiert werden
      // (Leerzeichen sind dort ungültig), der Static-File-Server dekodiert beim Ausliefern zurück.
      return c.json({ url: `${baseUrl}/uploads/${encodeURIComponent(name)}` }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── Produkt-Felder patchen (ebayCategory etc.) ──────────────────────────────
  // ─── Sync-Korrektur: Produkt als "nicht mehr gelistet" markieren, ohne eBay-Call ──
  // Nützlich wenn eBay und DB auseinanderlaufen (z.B. Listing wurde bei eBay beendet, DB-Update ist vorher gecrasht)
  .post('/products/:id/unlink-ebay', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      await db.update(schema.products).set({
        ebayListingId: null, ebayStatus: 'none', ebayError: null, updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  // A-016: Margen-Stufe für mehrere Produkte auf einmal (Listings-Tab "Stufe für alle angezeigten setzen"). Ändert NUR
  // products.target_margin_eur — kein eBay-Aufruf, kein Preis-Schreibvorgang. Muss VOR '/products/:id' stehen, sonst fängt
  // die :id-Route "target-margin" ab. Validierung (nur Stufen A–D, confirm:true, Obergrenze) in shared/target-margin-bulk.ts.
  .patch('/products/target-margin', async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
    const parsed = parseBulkTargetMarginBody(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const existing = await db.select({ id: schema.products.id }).from(schema.products)
        .where(inArray(schema.products.id, parsed.productIds)).all();
      const found = new Set(existing.map(r => r.id));
      const results: Array<{ id: number; ok: boolean; error?: string }> = [];
      for (const id of parsed.productIds) {
        if (!found.has(id)) { results.push({ id, ok: false, error: 'Produkt nicht gefunden' }); continue; }
        try {
          await db.update(schema.products)
            .set({ targetMarginEur: parsed.targetMarginEur, updatedAt: new Date().toISOString() })
            .where(eq(schema.products.id, id));
          results.push({ id, ok: true });
        } catch {
          results.push({ id, ok: false, error: 'DB Fehler' });
        }
      }
      return c.json({ ok: results.every(r => r.ok), targetMarginEur: parsed.targetMarginEur, results }, 200);
    } catch {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // A-017: Stufenwechsel → neue VK je Variante/Einzelartikel nach Formel v2. mode:'preview' schreibt/sendet NICHTS. mode:'apply'
  // braucht confirm:true; nicht live gelistet → Preise nur in der App speichern (variant_sell_prices bzw. sellPrice); live gelistet →
  // nur mit sendToEbay:true, dann ERST eBay (updateOfferPriceBySku: GET→PUT volles Offer, je Variante; Einzelartikel Inventory-API
  // mit Trading-Fallback), die App-Preise nur bei vollem Erfolg. Max. 10 Produkte je Aufruf. Entscheidung: shared/tier-reprice.ts.
  .post('/products/tier-reprice', async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
    const parsed = parseTierRepriceBody(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const p = schema.products;
      const rows = await db.select({
        id: p.id, generatedTitle: p.generatedTitle, buyPrice: p.buyPrice, sellPrice: p.sellPrice, shipsFrom: p.shipsFrom, adRate: p.adRate,
        variantPrices: p.variantPrices, variantSellPrices: p.variantSellPrices, variants: p.variants,
        ebayStatus: p.ebayStatus, ebayListingId: p.ebayListingId, isElectric: p.isElectric,
        aliCheckoutFactor: p.aliCheckoutFactor, aliCheckoutFactorAt: p.aliCheckoutFactorAt, // K-005: Kassen-Faktor in planTierReprice
        ebayCategory: p.ebayCategory, // Bündel A+B: Provision je Kategorie in planTierReprice
      }).from(p).where(inArray(p.id, parsed.productIds)).all();
      const byId = new Map<number, TierRepriceProductRow>(rows.map(r => [r.id, { ...r, ebayStatus: r.ebayStatus ?? 'none' }]));
      const { updateEbayVariantPricesIndividually, updateEbayPriceInventory, updateEbayPriceTrading } = await import('./price-monitor');
      const results = await runTierReprice(byId, parsed, {
        sendVariants: (id, groups, vrows) => updateEbayVariantPricesIndividually(id, groups, vrows),
        sendSingle: async (id, listingId, price) => {
          if (await updateEbayPriceInventory(id, price)) return { ok: true };
          const t = await updateEbayPriceTrading(listingId, price);
          return { ok: t.ok, error: t.error };
        },
        store: async (id, patch) => {
          await db.update(p).set({ ...patch, updatedAt: new Date().toISOString() }).where(eq(p.id, id));
        },
      });
      return c.json({ mode: parsed.mode, targetMarginEur: parsed.targetMarginEur, results }, 200);
    } catch (e) {
      console.error('[tier-reprice]', e);
      return c.json({ error: 'Fehler beim Stufenwechsel: ' + String(e) }, 500);
    }
  })

  // ─── OFFEN 033/034: "Auswahl senken" (direction 'down', Standard) bzw. "Auswahl anheben" (direction 'up', OFFEN 034) — nur die genannten Varianten; down: nur senken, Bremse 8 %, ohne Kassen-Faktor (K-018 c1); up: nur anheben, Sprung > 15 % abgelehnt; Gewinn ≥ max(1,00; Ziel), "Preis halten" bleibt ──────
  // mode:'preview' schreibt/sendet NICHTS. mode:'apply' braucht confirm:true; live gelistet nur mit sendToEbay:true. Erst eBay (je Variante
  // GET→PUT volles Offer, nie anheben), App-Preise nur bei vollem Erfolg, danach Käuferpreis zurücklesen. Regeln: shared/variant-reprice.ts.
  .post('/products/variant-reprice', async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
    const { parseVariantRepriceBody } = await import('../shared/variant-reprice');
    const parsed = parseVariantRepriceBody(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const p = schema.products;
      const [product] = await db.select().from(p).where(eq(p.id, parsed.productId)).limit(1);
      const { runVariantReprice } = await import('./variant-reprice');
      const row = product ? { ...product, generatedTitle: product.generatedTitle ?? product.title ?? '', ebayStatus: product.ebayStatus ?? 'none' } : undefined;
      const { buildVariantRepriceDeps } = await import('./variant-reprice-deps');
      const result = await runVariantReprice(row, parsed, buildVariantRepriceDeps(product as never));
      for (const r of result.rows) {
        if (r.ergebnis === 'gesetzt') console.log(`[${parsed.direction === 'up' ? 'Anheben' : 'Senken'}] stele-${result.productId} ${r.label} ${r.alt?.toFixed(2)} → ${r.neu.toFixed(2)} Gewinn ${r.gewinnAlt?.toFixed(2)} → ${r.gewinnNeu?.toFixed(2)}${r.ebayGleichApp === false ? ' (eBay ≠ App!)' : ''}`);
      }
      return c.json(result, result.status === 'not_found' ? 404 : 200);
    } catch (e) {
      console.error('[variant-reprice]', e);
      return c.json({ error: 'Fehler bei "Auswahl senken": ' + String(e) + ' — nichts gespeichert.' }, 500);
    }
  })

  // ─── K-005 Punkt 3: Senk-Kandidaten (NUR LESEN — nichts schreiben, nichts senden) ───────────────────────────
  // K-018 PR B: letzte Vorschau/Ergebnis von „automatisch senken“ (aus dem Tages-Preislauf, app_settings auto_lower_last_preview) — nur lesen.
  .get('/reports/auto-lower', async (c) => {
    const { readAutoLowerPreview, autoLowerEnabled } = await import('./auto-lower');
    return c.json({ schalter: autoLowerEnabled() ? 'AN' : 'AUS', letzterLauf: await readAutoLowerPreview() });
  })
  .get('/reports/senk-kandidaten', async (c) => {
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const p = schema.products;
      const rows = await db.select({
        id: p.id, generatedTitle: p.generatedTitle, title: p.title, buyPrice: p.buyPrice, sellPrice: p.sellPrice, shipsFrom: p.shipsFrom,
        adRate: p.adRate, targetMarginEur: p.targetMarginEur, variantPrices: p.variantPrices, variantSellPrices: p.variantSellPrices,
        variants: p.variants, ebayStatus: p.ebayStatus, ebayListingId: p.ebayListingId, isElectric: p.isElectric,
        aliCheckoutFactor: p.aliCheckoutFactor, aliCheckoutFactorAt: p.aliCheckoutFactorAt, // K-005: Kassen-Faktor in planTierReprice
        ebayCategory: p.ebayCategory, // Bündel A+B: Provision je Kategorie in planTierReprice
      }).from(p).where(eq(p.ebayStatus, 'listed')).all();
      const { buildSenkBericht, SENK_SCHWELLE_EUR, SENK_BREMSE_PROZENT } = await import('../shared/senk-kandidaten');
      const { parseGroups } = await import('./tier-reprice');
      const { kandidaten, ohneVariantenVk, nichtBeiEbay } = buildSenkBericht(rows.map(r => ({ ...r, title: r.generatedTitle ?? r.title, groups: parseGroups(r.variants) })));
      return c.json({ schwelleEur: SENK_SCHWELLE_EUR, bremseProzent: SENK_BREMSE_PROZENT, geprueft: rows.length, anzahl: kandidaten.length, kandidaten, ohneVariantenVk, nichtBeiEbay }, 200);
    } catch (e) {
      console.error('[senk-kandidaten]', e);
      return c.json({ error: String(e) }, 500);
    }
  })

  // ─── K-005 Punkt 2: Bewerbung je Angebot von eBay lesen und mit products.adRate abgleichen ─────────────────
  // GET = nur lesen. POST .../apply schreibt NUR products.adRate (eBay-Satz bzw. 0 = nicht beworben), nur mit confirm: true,
  // nur für Zeilen mit Abweichung; CPC-Kampagnen werden nicht umgerechnet. An eBay wird nichts gesendet.
  .get('/ebay/promoted-status', async (c) => {
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const p = schema.products;
      const products = await db.select({ id: p.id, ebayListingId: p.ebayListingId, adRate: p.adRate }).from(p).where(eq(p.ebayStatus, 'listed')).all();
      const { fetchPromotionStatus } = await import('./ebay');
      const { compareAdRates } = await import('../shared/promoted-status');
      const { campaigns, promo } = await fetchPromotionStatus();
      const rows = compareAdRates(products, promo);
      return c.json({ campaigns, geprueft: rows.length, abweichend: rows.filter(r => r.differs).length, rows }, 200);
    } catch (e) {
      console.error('[promoted-status]', e);
      return c.json({ error: String(e) }, 502);
    }
  })

  // K-017 Punkt 5: letzter täglicher Anzeige-Abgleich (Kachel im Produkte-Tab); POST startet ihn sofort (nur lesen bei eBay).
  .get('/ebay/ad-rate-check', async (c) => {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const { AD_RATE_CHECK_KEY, parseAdRateCheck } = await import('../shared/ad-rate-check');
    const row = await db.select().from(schema.appSettings).where(eq(schema.appSettings.key, AD_RATE_CHECK_KEY)).get();
    return c.json({ report: parseAdRateCheck(row?.value) }, 200);
  })
  .post('/ebay/ad-rate-check', async (c) => {
    const { runAdRateCheck } = await import('./ad-rate-check');
    return c.json({ report: await runAdRateCheck() }, 200);
  })

  .post('/ebay/promoted-status/apply', async (c) => {
    let body: { confirm?: unknown; productIds?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
    if (body.confirm !== true) return c.json({ error: 'confirm: true fehlt — es wird nichts geschrieben' }, 400);
    const only = Array.isArray(body.productIds) ? new Set(body.productIds.filter((x): x is number => Number.isInteger(x))) : null;
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const p = schema.products;
      const products = await db.select({ id: p.id, ebayListingId: p.ebayListingId, adRate: p.adRate }).from(p).where(eq(p.ebayStatus, 'listed')).all();
      const { fetchPromotionStatus } = await import('./ebay');
      const { compareAdRates } = await import('../shared/promoted-status');
      const { promo } = await fetchPromotionStatus();
      const rows = compareAdRates(products, promo)
        .filter(r => r.differs && r.ebayAdRate != null && (!only || only.has(r.productId)));
      for (const r of rows) {
        await db.update(p).set({ adRate: r.ebayAdRate as number, updatedAt: new Date().toISOString() }).where(eq(p.id, r.productId));
      }
      return c.json({ geschrieben: rows.length, rows }, 200);
    } catch (e) {
      console.error('[promoted-status/apply]', e);
      return c.json({ error: String(e) }, 502);
    }
  })

  .patch('/products/:id', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const body = await c.req.json() as Record<string, unknown>;
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const allowed: Partial<typeof schema.products.$inferInsert> = {};
      if ('ebayCategory' in body) allowed.ebayCategory = body.ebayCategory as string | null;
      if ('ean'          in body) allowed.ean          = body.ean          as string | null;
      // EAN-Schutz (Inhaber 20.10.2026, stele-228): nur echte EAN (Prüfziffer) oder „Nicht zutreffend“ speichern.
      {
        const { isValidIdentifierValue } = await import('../shared/identifier-aspect');
        const eanIn = typeof body.ean === 'string' ? body.ean.trim() : '';
        const manIn = (body.manualAspects && typeof body.manualAspects === 'object') ? body.manualAspects as Record<string, unknown> : {};
        const bad = [
          ...(eanIn && !isValidIdentifierValue(eanIn) ? [`EAN „${eanIn}“`] : []),
          ...['EAN', 'GTIN', 'UPC', 'ISBN'].filter(k => typeof manIn[k] === 'string' && (manIn[k] as string).trim() && !isValidIdentifierValue(manIn[k] as string)).map(k => `${k} „${String(manIn[k]).trim()}“`),
        ];
        if (bad.length > 0) return c.json({ error: `${bad.join(', ')} ist keine gültige Nummer (8/12/13/14 Ziffern mit Prüfziffer). Ohne echte Nummer bitte „Nicht zutreffend“ eintragen.` }, 400);
      }
      if ('gpsrName'    in body) allowed.gpsrName    = body.gpsrName    as string | null;
      if ('gpsrAddress' in body) allowed.gpsrAddress = body.gpsrAddress as string | null;
      if ('gpsrCity'    in body) allowed.gpsrCity    = body.gpsrCity    as string | null;
      if ('gpsrEmail'   in body) allowed.gpsrEmail   = body.gpsrEmail   as string | null;
      if ('gpsrPhone'   in body) allowed.gpsrPhone   = body.gpsrPhone   as string | null;
      if ('gpsrCountry' in body) {
        const rawCountry = body.gpsrCountry as unknown;
        if (rawCountry != null && typeof rawCountry !== 'string') return c.json({ error: '"gpsrCountry" muss ein Text oder null sein' }, 400);
        const code = rawCountry == null || rawCountry === '' ? null : normalizeCountryCode(rawCountry);
        if (rawCountry && !code) return c.json({ error: '"gpsrCountry" muss ein zweistelliger Ländercode sein (z. B. DE)' }, 400);
        allowed.gpsrCountry = code;
      }
      // A-008: Herstellerfelder (eigener Block, nie die EU-Person) — Validierung in shared/gpsr-mfr-patch.ts.
      const mfrPatch = parseMfrPatch(body);
      if (!mfrPatch.ok) return c.json({ error: mfrPatch.error }, 400);
      Object.assign(allowed, mfrPatch.fields);
      // A-045: Produktdaten für die Beschreibung v2 (Material, Verwendung, Einsatzzweck, Maße je Variante) — Validierung in shared/product-data-patch.ts.
      const productDataPatch = parseProductDataPatch(body);
      if (!productDataPatch.ok) return c.json({ error: productDataPatch.error }, 400);
      Object.assign(allowed, productDataPatch.fields);
      // Design-Sprint S2: Pflicht-Daten P1–P7 mit Quelle/Fundstelle/Wortlaut (Handeingabe im Produkte-Tab) — Validierung in shared/pflicht-daten.ts.
      if ('pflichtDaten' in body) {
        const pd = parsePflichtDatenPatch(body.pflichtDaten, parseMeasure);
        if (!pd.ok) return c.json({ error: pd.error }, 400);
        allowed.pflichtDaten = pd.json;
      }
      if ('manualPdfUrl'      in body) allowed.manualPdfUrl      = body.manualPdfUrl      as string | null;
      if ('certificationNote' in body) allowed.certificationNote = body.certificationNote as string | null;
      if ('handlingTimeDays' in body) allowed.handlingTimeDays = (body.handlingTimeDays as number | null);
      // A-029 (P-E01): Elektro-Felder (Elektro ja/nein/offen, Geräteart nur aus den registrierten, Batterie, Nachweise)
      if (['isElectric', 'hasBattery', 'deviceType', 'electricProofs'].some(k => k in body)) {
        // Live-Angebote werden nicht angefasst: bei einem live gelisteten Produkt sind die Elektro-Felder gesperrt (auch per API / älterem Tab).
        const [cur] = await db.select({ st: schema.products.ebayStatus, lid: schema.products.ebayListingId }).from(schema.products).where(eq(schema.products.id, id));
        if (cur?.st === 'listed' || cur?.lid) return c.json({ error: 'Produkt ist live gelistet — Elektro-Felder sind gesperrt (Live-Angebote werden nicht angefasst)' }, 409);
        const electricPatch = parseElectricPatch(body, (await getElectricSettings()).registeredDeviceTypes);
        if (!electricPatch.ok) return c.json({ error: electricPatch.error }, 400);
        Object.assign(allowed, electricPatch.fields);
      }
      // A-014: Zielgewinn des Produkts nur als Margen-Stufe A–D (Inhaber-Entscheid 04.10.2026); die ausgeblendete
      // 4,50-Stufe bleibt für Bestandsprodukte erhalten, ist aber nicht neu setzbar.
      if ('targetMarginEur' in body) {
        const t = body.targetMarginEur;
        if (typeof t !== 'number' || !MARGIN_TIERS.some(x => Math.abs(x.targetEur - t) < 0.005)) {
          return c.json({ error: '"targetMarginEur" muss eine Margen-Stufe sein (1,00 / 1,50 / 2,00 / 3,00)' }, 400);
        }
        allowed.targetMarginEur = t;
      }
      if ('manualAspects' in body) {
        const val = body.manualAspects as Record<string, string> | null;
        allowed.manualAspects = val && Object.keys(val).length > 0 ? JSON.stringify(val) : null;
        // P-88 Schritt 1d / Nacharbeit Punkt 2: eBay hatte ein oder mehrere konkrete Pflichtfelder
        // als fehlend gemeldet (ebayMissingAspect, kommagetrennt bei mehreren) — deckt der neu
        // gespeicherte manuelle Wert ALLE davon ab, gilt der letzte Fehlschlag als behoben; deckt
        // er nur einen Teil ab, bleiben die restlichen Namen stehen. Vorher blieb ebayMissingAspect/
        // ebayError nach dem Speichern stehen, bis der Nutzer separat auf "Fehler zurücksetzen"
        // klickte (wirkte wie eine Attrappe, s. task.md P-88).
        const [current] = await db.select({ ebayMissingAspect: schema.products.ebayMissingAspect, ebayStatus: schema.products.ebayStatus, ebayListingId: schema.products.ebayListingId })
          .from(schema.products).where(eq(schema.products.id, id));
        const missingNames = parseMissingAspectNames(current?.ebayMissingAspect);
        if (missingNames.length > 0) {
          const stillMissing = stillMissingAspectNames(current?.ebayMissingAspect, val);
          if (stillMissing.length === 0) {
            allowed.ebayMissingAspect = null;
            allowed.ebayError = null;
            // OFFEN 017: mit eBay-Nr bleibt 'listed' (nie blind 'none').
            const { statusAfterErrorCleared } = await import('../shared/listing-status-guard');
            allowed.ebayStatus = current ? statusAfterErrorCleared(current) : 'none';
          } else if (stillMissing.length < missingNames.length) {
            allowed.ebayMissingAspect = stillMissing.join(', ');
          }
        }
      }
      if (Object.keys(allowed).length === 0) return c.json({ error: 'Keine bekannten Felder' }, 400);
      allowed.updatedAt = new Date().toISOString();
      await db.update(schema.products).set(allowed).where(eq(schema.products.id, id));
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── Beschreibung bearbeiten (Titel + Bullets + HTML) ───────────────────────
  .patch('/products/:id/description', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const body = await c.req.json() as { generatedTitle?: string; bullets?: string[]; htmlDescription?: string; generatedDescription?: string };
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const update: Partial<typeof schema.products.$inferInsert> = { updatedAt: new Date().toISOString() };
      if (body.generatedTitle !== undefined) update.generatedTitle = body.generatedTitle;
      if (body.bullets !== undefined) update.bullets = JSON.stringify(body.bullets);
      if (body.htmlDescription !== undefined) update.htmlDescription = body.htmlDescription;
      // Fix 208: Beschreibungstext, aus dem v3/v4 beim Listen gebaut wird (resolveListingDescription), war bisher nicht änderbar.
      if (typeof body.generatedDescription === 'string') update.generatedDescription = body.generatedDescription;
      await db.update(schema.products).set(update).where(eq(schema.products.id, id));
      return c.json({ ok: true }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler: ' + String(e) }, 503);
    }
  })

  .post('/products/:id/reset-error', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      // OFFEN 017: ein Produkt mit eBay-Nr bleibt 'listed' (vorher blind 'none' → stele-243 "Nicht gelistet" trotz aktivem Angebot).
      const [cur] = await db.select({ ebayStatus: schema.products.ebayStatus, ebayListingId: schema.products.ebayListingId }).from(schema.products).where(eq(schema.products.id, id));
      if (!cur) return c.json({ error: 'Produkt nicht gefunden' }, 404);
      const { statusAfterErrorCleared } = await import('../shared/listing-status-guard');
      const ebayStatus = statusAfterErrorCleared(cur);
      await db.update(schema.products).set({
        ebayStatus,
        ebayError: null,
        ebayMissingAspect: null,
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));
      return c.json({ ok: true, ebayStatus }, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── Preis-Historie abrufen ──────────────────────────────────────────────────
  .get('/products/:id/price-history', async (c) => {
    const id = parseInt(c.req.param('id'));
    if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const history = await db.select().from(schema.priceHistory)
        .where(eq(schema.priceHistory.productId, id))
        .orderBy(schema.priceHistory.checkedAt);
      return c.json(history, 200);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // ─── eBay Retouren ───────────────────────────────────────────────────────────
  .get('/ebay/returns', async (c) => {
    try {
      const returns = await searchReturns();
      return c.json(returns, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 503);
    }
  })
  // Löst bewusst KEINEN echten eBay-Refund aus (Post-Order issue_refund bewegt echtes Geld).
  // Schreibfunktionen bleiben vorerst rein lokal — Client markiert den Return im
  // localStorage als erstattet, dieser Endpoint bestätigt das nur.
  .post('/ebay/returns/:returnId/refund', (c) => {
    return c.json({ success: true, local: true, message: 'Nur lokal markiert — wirkt sich nicht auf eBay aus' }, 200);
  })

  // ─── Alle Preise aktualisieren (Batch) ───────────────────────────────────────
  // eBay Kategorie-Suche via Taxonomy API (EBAY_DE tree_id=77)
  .get('/ebay/categories', async (c) => {
    const q = c.req.query('q')?.trim();
    if (!q) return c.json({ error: 'q fehlt' }, 400);
    try {
      const { getAppToken } = await import('./ebay');
      const token = await getAppToken();
      const BASE_URL = process.env.EBAY_SANDBOX === 'true' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
      const res = await fetch(
        `${BASE_URL}/commerce/taxonomy/v1/category_tree/77/get_category_suggestions?q=${encodeURIComponent(q)}`,
        { headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' } }
      );
      if (!res.ok) {
        const txt = await res.text();
        return c.json({ error: `eBay API ${res.status}`, detail: txt }, 502);
      }
      const data = await res.json() as {
        categorySuggestions?: Array<{
          category: { categoryId: string; categoryName: string };
          categoryTreeNodeAncestors?: Array<{ categoryName: string }>;
        }>;
      };
      const results = (data.categorySuggestions ?? []).slice(0, 10).map(s => ({
        id: s.category.categoryId,
        name: s.category.categoryName,
        path: (s.categoryTreeNodeAncestors ?? []).map(a => a.categoryName).reverse().join(' > '),
      }));
      return c.json({ results });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  .get('/ebay/policies', async (c) => {
    try {
      const { getAccessToken } = await import('./ebay');
      const token = await getAccessToken();
      const BASE_URL = process.env.EBAY_SANDBOX === 'true' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';

      const [fp, pp, rp] = await Promise.all([
        fetch(`${BASE_URL}/sell/account/v1/fulfillment_policy?marketplace_id=EBAY_DE`, { headers: { 'Authorization': `Bearer ${token}` } }).then(r => r.json()),
        fetch(`${BASE_URL}/sell/account/v1/payment_policy?marketplace_id=EBAY_DE`, { headers: { 'Authorization': `Bearer ${token}` } }).then(r => r.json()),
        fetch(`${BASE_URL}/sell/account/v1/return_policy?marketplace_id=EBAY_DE`, { headers: { 'Authorization': `Bearer ${token}` } }).then(r => r.json()),
      ]);

      return c.json({ fulfillment: fp, payment: pp, return: rp }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  .post('/ebay/setup-location', async (c) => {
    try {
      const { getAccessToken } = await import('./ebay');
      const token = await getAccessToken();
      const BASE_URL = process.env.EBAY_SANDBOX === 'true' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';

      const body = {
        location: {
          address: {
            addressLine1: 'Am Hochfeld 47',
            city: 'Wiesbaden',
            stateOrProvince: 'Hessen',
            postalCode: '65205',
            country: 'DE',
          },
        },
        locationTypes: ['WAREHOUSE'],
        name: 'Stele E-Transfer Lager',
        merchantLocationStatus: 'ENABLED',
      };

      const res = await fetch(`${BASE_URL}/sell/inventory/v1/location/default`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Language': 'de-DE',
        },
        body: JSON.stringify(body),
      });

      const resText = await res.text();
      // 409 = already exists, 400 mit "already exists" = auch ok
      const alreadyExists = res.status === 409 || resText.includes('already exists');
      if (!res.ok && !alreadyExists) {
        return c.json({ error: `Location setup failed: ${res.status} ${resText}` }, 500);
      }
      return c.json({ ok: true, status: alreadyExists ? 'already_exists' : 'created' }, 200);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  })

  .post('/products/check-all-prices', async (c) => {
    // Sofort antworten — Job läuft async im Hintergrund (kein Render-Timeout)
    try {
      const { db, schema } = await import('../db/index').then(async m => {
        const s = await import('../db/schema');
        return { db: m.db, schema: s };
      });
      const all = await db.select().from(schema.products);
      const jobId = Date.now().toString();

      // Globaler Job-Status (in-memory, reicht für Single-Instance Render)
      const g = globalThis as Record<string, unknown>;
      g.__priceJobs = g.__priceJobs || {};
      (g.__priceJobs as Record<string, unknown>)[jobId] = { status: 'running', total: all.length, done: 0, results: [] };

      // Background-Funktion — läuft weiter nach dem Response
      (async () => {
        const { isChinaShipping } = await import('./price-monitor');
        const { computeMinSellPrice, applyRaiseOnly, evaluatePriceAlarm, DEFAULT_PRICING_CONFIG, AUTO_PRICE_WRITE_ENABLED, ebayFeeRatePercentFor, aliShippingOverride } = await import('../shared/pricing');
        const job = (g.__priceJobs as Record<string, { status: string; done: number; results: unknown[] }>)[jobId];
        // K-008: "Preis halten" (app_settings) einmal je Lauf laden; Fehler → ohne Halten (Verhalten wie bisher).
        const { getPriceHolds, releasePriceHolds } = await import('./price-holds');
        const { resolvePriceHolds } = await import('../shared/price-hold');
        const priceHolds = await getPriceHolds().catch((): Awaited<ReturnType<typeof getPriceHolds>> => ({}));
        // OFFEN 010: Ausnahmeliste wie der automatische Lauf; nicht lesbar → kein Produkt bei eBay ändern (alle überspringen).
        const exclusions = await (await import('./auto-price-exclusions')).getAutoPriceExclusions().catch(() => null);
        const { isPriceJump, priceJumpMessage } = await import('../shared/price-jump');
        for (const product of all) {
          if (!exclusions || exclusions[String(product.id)]) {
            job.results.push({ id: product.id, title: product.generatedTitle, status: 'skipped' });
            job.done++;
            continue;
          }
          const url = product.sourceUrl || product.amazonUrl;
          if (!url || url === 'manual' || !url.includes('aliexpress')) {
            job.results.push({ id: product.id, title: product.generatedTitle, status: 'skipped' });
            job.done++;
            continue;
          }
          try {
            await ensureFreshAliToken();
            const accessToken = await getAliAccessToken();
            const productIdMatch = url.match(/\/item\/(\d+)\.html/) || url.match(/[?&]id=(\d+)/);
            const productId = productIdMatch?.[1];
            let scraped = null;
            if (accessToken && productId) scraped = await getAliProductByApi(productId, accessToken);
            if (!scraped) scraped = await scrapeAliExpressUrl(url);
            if (!scraped?.price) {
              job.results.push({ id: product.id, title: product.generatedTitle, status: 'no_price' });
              job.done++;
              continue;
            }
            const newPrice = parseFloat(scraped.price.replace(/[^0-9.]/g, ''));
            if (isNaN(newPrice) || newPrice <= 0) {
              job.results.push({ id: product.id, title: product.generatedTitle, status: 'parse_error' });
              job.done++;
              continue;
            }
            // P-27/P-28-Konsolidierung (2026-09-08): vorher eine eigene, abweichende Formel hier
            // (fester 18%-Satz statt (13+adRate)%×1.19, kein Sicherheitspuffer, keine Bestell-
            // gebühr, Cent- statt ,95-Rundung) — jetzt dieselbe zentrale Funktion wie überall sonst.
            // Teil 2A: nur der Aufruf selbst ersetzt (strikte Vorgabe), sonst keine Änderung an
            // diesem Endpunkt.
            const rawNewSellPrice = computeMinSellPrice({
              earUmlageEur: earUmlageFor(product), buyPrice: newPrice, isChinaOrigin: isChinaShipping(product.shipsFrom),
              ebayFeeRatePercent: ebayFeeRatePercentFor(product.ebayCategory), // Bündel A+B
              vatFactor: DEFAULT_PRICING_CONFIG.vatFactor, adRatePercent: product.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent,
              targetMarginEur: product.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur, safetyBufferEur: DEFAULT_PRICING_CONFIG.safetyBufferEur,
              rounding: 'floor95', checkoutFactor: activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt), // K-005
              aliShippingEur: aliShippingOverride(product.shippingCost), // K1 (Nr 173)
            }).minSellPrice;
            // Teil 4/5 (2026-09-13): dieser Job ist komplett unbeaufsichtigt und darf
            // AUSSCHLIESSLICH anheben, nie senken — applyDecreaseCap() (Senkungsbremse) wird hier
            // bewusst NICHT mehr aufgerufen, sie bleibt für recalculate-preview/-apply gültig.
            // applyRaiseOnly() ist das alleinige Gate: computedMinPrice <= aktueller Preis →
            // 'none', kein Schreibvorgang, kein eBay-Call.
            // A-014 (Preisformel v2): nur anheben, wenn der Gewinn beim aktuellen Preis unter dem Boden liegt.
            const checkoutFactor = activeCheckoutFactor(product.aliCheckoutFactor, product.aliCheckoutFactorAt); // K-005
            // K-008: alles gehalten (Gewinn ≥ 0,90 €) → kein Alarm, kein Anheben; < 0,90 € → Halten aufheben (Hinweis), wie bisher.
            const hold = resolvePriceHolds({ ...product, buyPrice: newPrice }, priceHolds[String(product.id)]);
            if (hold.releaseKeys.length > 0) await releasePriceHolds(product.id, hold.rows.filter(r => r.state === 'release'));
            // K-014 Schritt 2: Varianten-Produkte → Alarm nur über gelistete Varianten mit eigenem VK (gespeicherte variantPrices).
            const { variantPriceAlarm } = await import('../shared/target-margin-bulk');
            const { isVariantProduct } = await import('../shared/variant-product');
            const alarmRes = isVariantProduct(product.variants, product.variantPrices) ? variantPriceAlarm(product, hold.heldKeys) : evaluatePriceAlarm({
              currentSellPrice: product.sellPrice,
              variants: [{ buyPrice: newPrice }],
              isChinaOrigin: isChinaShipping(product.shipsFrom),
              ebayFeeRatePercent: ebayFeeRatePercentFor(product.ebayCategory), // Bündel A+B
              vatFactor: DEFAULT_PRICING_CONFIG.vatFactor, adRatePercent: product.adRate ?? DEFAULT_PRICING_CONFIG.defaultAdRatePercent,
              targetMarginEur: product.targetMarginEur ?? DEFAULT_PRICING_CONFIG.targetMarginEur,
              checkoutFactor,
              aliShippingEur: aliShippingOverride(product.shippingCost), // K1
            });
            if (alarmRes.lossWithoutFactor) console.warn(`[K-005] ⚠️ stele-${product.id}: ohne Kassen-Faktor (${checkoutFactor}) läge der Gewinn bei ${alarmRes.worstProfitWithoutFactor?.toFixed(2)} € (unter 0) — Kassenpreis prüfen`);
            const alarm = !hold.allHeld && alarmRes.isAlarm;
            // P-MINDESTGEWINN: anheben nur über raiseAlarm (0,50-Regel ohne Rabatt nur mit Schalter AN) — Preisalarm (alarm) zeigt sie immer.
            const decision = applyRaiseOnly(product.sellPrice, rawNewSellPrice, !hold.allHeld && alarmRes.raiseAlarm);
            const jump = decision.action === 'raise' && isPriceJump(product.sellPrice, decision.price); // OFFEN 010: > 15 % nie automatisch
            if (jump) console.warn(`[check-all-prices] ⚠️ ${priceJumpMessage(product.id, `stele-${product.id}`, product.sellPrice as number, decision.price)}`);
            const willWrite = AUTO_PRICE_WRITE_ENABLED && decision.action === 'raise' && !jump;
            // Fix "Preisalarm nur unter Mindestpreis" (2026-09-13): vorher hier eine reine
            // Quellpreis-Diff (Math.abs(alter EK − neuer EK) > 0,01€) — feuerte bei JEDER
            // AliExpress-Preisschwankung, unabhängig davon, ob die Marge betroffen war (Root
            // Cause für den Grossteil der 50/53 gemeldeten "Preisalarme"). Jetzt derselbe exakte
            // Gewinn-unter-Zielmarge-Vergleich wie in price-monitor.ts checkOne() — siehe
            // evaluatePriceAlarm() in shared/pricing.ts.
            await db.insert(schema.priceHistory).values({ productId: product.id, price: newPrice, source: 'aliexpress' });

            if (decision.action === 'raise') {
              // Pflicht-Log (Auftragspunkt 4+5): SKU, alter Preis, neuer Preis, auslösender
              // Einkaufspreis, ob der Preis vorher unter Break-Even/Zielmarge lag.
              console.log(`[check-all-prices] stele-${product.id}: ANGEHOBEN ${product.sellPrice != null ? product.sellPrice.toFixed(2) + '€' : '–'} → ${decision.price.toFixed(2)}€ (auslösender Einkaufspreis: ${newPrice.toFixed(2)}€)${decision.wasBelowBreakEven ? ' ⚠️ lag vorher UNTER Zielmarge/Break-Even' : decision.isInitialPrice ? ' (kein bisheriger Preis — initial gesetzt)' : ''}${willWrite ? '' : ' (AUTO_PRICE_WRITE_ENABLED=false — nur beobachtet, nicht geschrieben)'}`);
            }

            await db.update(schema.products).set({
              buyPrice: newPrice,
              ...(willWrite ? { sellPrice: decision.price } : {}),
              lastPriceCheck: new Date().toISOString(),
              priceChanged: alarm,
              updatedAt: new Date().toISOString(),
            }).where(eq(schema.products.id, product.id));

            // eBay Listing Preis automatisch aktualisieren — nur bei einer tatsächlichen
            // Anhebung (nie bei 'none'). Inventory API (neue Listings) zuerst, dann Trading API
            // Fallback.
            let ebayUpdated = false;
            if (willWrite && product.ebayListingId && product.ebayStatus === 'listed') {
              try {
                const { getAccessToken } = await import('./ebay');
                const ebayToken = await getAccessToken();

                // 1. Inventory API: Offer per SKU suchen + updaten
                const invSku = `stele-${product.id}`;
                const skusToTry = [invSku, `${invSku}-GROUP`];
                let invOk = false;
                // A-005: eine Prüfstelle — updateOfferPriceBySku() holt das volle Offer und ersetzt nur den
                // Preis (ein eigener Teil-PUT würde regulatory/Beschreibung/categoryId löschen, s. A-003/A-004).
                const { updateOfferPriceBySku } = await import('./price-monitor');
                for (const trySku of skusToTry) {
                  if ((await updateOfferPriceBySku(trySku, decision.price, ebayToken)).ok) {
                    invOk = true;
                    break;
                  }
                }

                if (invOk) {
                  ebayUpdated = true;
                } else if (await (await import('./price-locks')).isProductPriceLocked(product.id)) {
                  console.warn(`[check-all-prices] stele-${product.id}: K-011 Sperre — Trading-Fallback nicht gesendet`);
                } else {
                  // 2. Fallback: Trading API (alte Listings)
                  const reviseXml = `<?xml version="1.0" encoding="utf-8"?><ReviseInventoryStatusRequest xmlns="urn:ebay:apis:eBLBaseComponents"><RequesterCredentials><eBayAuthToken>${ebayToken}</eBayAuthToken></RequesterCredentials><InventoryStatus><ItemID>${product.ebayListingId}</ItemID><StartPrice>${decision.price.toFixed(2)}</StartPrice></InventoryStatus></ReviseInventoryStatusRequest>`;
                  const ebayRes = await fetch('https://api.ebay.com/ws/api.dll', {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/xml', 'X-EBAY-API-SITEID': '77', 'X-EBAY-API-COMPATIBILITY-LEVEL': '967', 'X-EBAY-API-CALL-NAME': 'ReviseInventoryStatus', 'X-EBAY-API-APP-NAME': process.env.EBAY_CLIENT_ID ?? '' },
                    body: reviseXml,
                  });
                  const ebayText = await ebayRes.text();
                  ebayUpdated = !ebayText.includes('<Ack>Failure</Ack>');
                }
              } catch { /* eBay Update fehlgeschlagen, nicht kritisch */ }
            }

            job.results.push({ id: product.id, title: product.generatedTitle, status: decision.action === 'raise' ? 'changed' : 'unchanged', oldPrice: product.buyPrice, newPrice, newSellPrice: decision.action === 'raise' ? decision.price : undefined, ebayUpdated });
          } catch {
            job.results.push({ id: product.id, title: product.generatedTitle, status: 'error' });
          }
          job.done++;
          await new Promise(r => setTimeout(r, 1200));
        }
        job.status = 'done';
      })();

      return c.json({ jobId, total: all.length, message: 'Preischeck gestartet — Status per /api/products/price-job/:jobId abrufen' }, 202);
    } catch (e) {
      return c.json({ error: 'DB Fehler' }, 503);
    }
  })

  // Job-Status abrufen
  .get('/products/price-job/:jobId', (c) => {
    const jobId = c.req.param('jobId');
    const g = globalThis as Record<string, unknown>;
    const jobs = g.__priceJobs as Record<string, { status: string; total: number; done: number; results: unknown[] }> | undefined;
    const job = jobs?.[jobId];
    if (!job) return c.json({ error: 'Job nicht gefunden' }, 404);
    return c.json({
      jobId,
      status: job.status,
      total: job.total,
      done: job.done,
      progress: Math.round((job.done / (job.total || 1)) * 100),
      results: job.status === 'done' ? job.results : undefined,
      changed: (job.results as Array<{ status: string }>).filter(r => r.status === 'changed').length,
    });
  });

// ─── AliExpress DS Produkt-Suche ─────────────────────────────────────────────
// P-37: offizielle DS-API (aliexpress.ds.text.search), kein Scraping mehr. Immer HTTP 200.
  // Punkt C (25.10.2026): AliExpress-Merkmale nachladen. Standard Trockenlauf; {apply:true} schreibt NUR leere products.specs.
  // Design-Sprint S2: Pflicht-Daten-Vorschau — NUR LESEN, schreibt nichts. Zeigt je Feld Wert + Quelle + Fundstelle + Wortlaut,
  // den Vorschlag aus den AliExpress-Daten (a/b) und die Ampel (GELB, wenn P1–P4 fehlen oder eine Farbe unbekannt ist).
// AUFSICHT 045 Teil A (09.11.2026): Mindest-VK je gelisteter Variante alt (Fix 0,30) ↔ neu (Fix gestaffelt 0,35/0,45). NUR LESEN.
app.get('/reports/fixgebuehr-vorschau', async (c) => {
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const p = schema.products;
    const rows = await db.select({
      id: p.id, generatedTitle: p.generatedTitle, title: p.title, buyPrice: p.buyPrice, sellPrice: p.sellPrice, shipsFrom: p.shipsFrom,
      adRate: p.adRate, targetMarginEur: p.targetMarginEur, variantPrices: p.variantPrices, variantSellPrices: p.variantSellPrices,
      variants: p.variants, ebayStatus: p.ebayStatus, aliCheckoutFactor: p.aliCheckoutFactor, aliCheckoutFactorAt: p.aliCheckoutFactorAt,
      ebayCategory: p.ebayCategory, isElectric: p.isElectric, // Bündel A+B: Satz je Kategorie für "neu"; EAR-Umlage wie im Betrieb
    }).from(p).where(eq(p.ebayStatus, 'listed')).all();
    const { buildFixgebuehrVorschau } = await import('../shared/fixgebuehr-vorschau');
    return c.json(buildFixgebuehrVorschau(rows.map(r => ({ ...r, title: r.generatedTitle ?? r.title }))), 200);
  } catch (e) {
    console.error('[fixgebuehr-vorschau]', e);
    return c.json({ error: String(e) }, 500);
  }
});

app.get('/products/:id/pflichtdaten-preview', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: 'Ungültige Produkt-ID' }, 400);
    try {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const [p] = await db.select().from(schema.products).where(eq(schema.products.id, id));
      if (!p) return c.json({ error: 'Produkt nicht gefunden' }, 404);
      const j = <T,>(s: string | null | undefined, fb: T): T => { try { const v = JSON.parse(s ?? 'null'); return (v ?? fb) as T; } catch { return fb; } };
      const input = {
        productId: id,
        title: p.generatedTitle ?? p.title,
        specs: j<Record<string, string>>(p.specs, {}),
        variants: (() => { const v = j<unknown[]>(p.variants, []); return Array.isArray(v) && v.length > 0 && typeof v[0] === 'object' ? v as VariantGroup[] : []; })(),
        variantPrices: (() => { const v = j<unknown>(p.variantPrices, []); return Array.isArray(v) ? v as Array<{ skuId?: string; attrs?: Record<string, string> }> : []; })(),
        material: p.material, materialSource: j<{ source?: string; location?: string } | null>(p.materialSource, null),
        usePurpose: p.usePurpose, usageNote: p.usageNote, variantDetails: readVariantDetails(p.variantDetails),
        manualAspects: j<Record<string, string> | null>(p.manualAspects, null), pflichtDaten: readPflichtDaten(p.pflichtDaten),
      };
      const resolved = resolvePflichtDaten(input);
      return c.json({
        productId: id, readOnly: true,
        gespeichert: input.pflichtDaten,
        vorschlagAusAliExpress: extractPflichtProposal(input),
        ergebnis: resolved,
        merkmale: pflichtAspects(resolved),
        ampel: resolved.ampel,
      }, 200);
    } catch (e) {
      return c.json({ error: 'DB nicht verfügbar' }, 503);
    }
  });

app.post('/products/specs-backfill', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { apply?: unknown; productIds?: unknown; limit?: unknown };
    const productIds = Array.isArray(body.productIds) ? body.productIds.filter((x): x is number => Number.isInteger(x) && (x as number) > 0) : undefined;
    const { db } = await import('../db/index');
    const schema = await import('../db/schema');
    const { runSpecsBackfill, hasSpecs } = await import('./specs-backfill');
    await ensureFreshAliToken();
    const token = await getAliAccessToken();
    if (!token) return c.json({ ok: false, error: 'AliExpress nicht verbunden (kein Token)' }, 400);
    const r = await runSpecsBackfill({ apply: body.apply === true, productIds, limit: typeof body.limit === 'number' ? body.limit : undefined }, {
      listProducts: async () => (await db.select({ id: schema.products.id, sourceUrl: schema.products.sourceUrl, specs: schema.products.specs, ebayListingId: schema.products.ebayListingId }).from(schema.products)),
      fetchSpecs: async (aliId) => { const d = await getAliProductByApi(aliId, token); return d ? (d.specs ?? {}) : null; },
      // nie überschreiben: nur wenn specs weiterhin leer ist
      saveSpecs: async (id, json) => {
        const cur = await db.select({ specs: schema.products.specs }).from(schema.products).where(eq(schema.products.id, id)).get();
        if (hasSpecs(cur?.specs ?? null)) return; // inzwischen befüllt → nicht überschreiben
        await db.update(schema.products).set({ specs: json }).where(eq(schema.products.id, id));
      },
    });
    console.log(`[Merkmale nachladen] ${r.dryRun ? 'Trockenlauf' : 'GESPEICHERT'}: ${r.rows.map(x => `stele-${x.productId}=${x.status}(${x.count})`).join(', ')} | offen gesamt ${r.offenGesamt}, Rest ${r.rest}`);
    return c.json({ ok: true, ...r }, 200);
  } catch (e) {
    return c.json({ ok: false, error: String(e) }, 500);
  }
});

// Inhaber 25.10.2026: Multi-Rabatt nach Regeländerung für ALLE gelisteten Angebote neu senden. Standard Trockenlauf; {apply:true} sendet höchstens 15 je Aufruf.
app.post('/multi-rabatt/send-all', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { apply?: unknown; limit?: unknown };
    const { sendAllMultiRabatt } = await import('./multi-rabatt');
    const r = await sendAllMultiRabatt({ apply: body.apply === true, limit: typeof body.limit === 'number' ? body.limit : undefined });
    return c.json({ ok: true, ...r }, 200);
  } catch (e) {
    return c.json({ ok: false, error: String(e) }, 500);
  }
});

// OFFEN 009 Punkt 2 + Meldung 27.10. 18:25: Versanddienst für vorhandene Sendungen nachtragen, wo er leer ist. Quellen: Nummernformat,
// dann Gegencheck eBay-Bestellung (Versanddaten, auch bei schon übermittelten) und AliExpress-Bestellung (Sendungsnummer). Nur eindeutige
// Ergebnisse (shared/carrier-guess.ts decideCarrier). Standard Vorschau; {apply:true} schreibt nur order_notes.carrier (kein eBay-Schreibaufruf).
app.post('/order-notes/fill-carrier', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { apply?: unknown };
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const { decideCarrier, carrierFromTrackingNumber } = await import('../shared/carrier-guess');
    const { getShippingFulfillments } = await import('./ebay');
    const { getAliOrderTracking } = await import('./aliexpress-api');
    const notes = (await db.select().from(schema.orderNotes).all()).filter(n => n.trackingNumber?.trim() && !n.carrier?.trim()).slice(0, 25);
    let aliToken: string | null | undefined;
    const rows: Array<{ orderId: string; carrier: string | null; source: string | null; error?: string }> = [];
    for (const n of notes) {
      try {
        let d = decideCarrier({ local: n.trackingNumber });
        if (!d) {
          const onEbay = await getShippingFulfillments(n.ebayOrderId).catch(() => []);
          d = decideCarrier({ local: n.trackingNumber, ebayCodes: onEbay.map(f => f.carrier) });
          if (!d && n.aliexpressOrderId) {
            if (aliToken === undefined) { await ensureFreshAliToken(); aliToken = await getAliAccessToken(); }
            const ali = aliToken ? await getAliOrderTracking(n.aliexpressOrderId, aliToken) : null;
            d = decideCarrier({ local: n.trackingNumber, aliTracking: ali?.trackingNumber ?? null });
          }
        }
        rows.push({ orderId: n.ebayOrderId, carrier: d?.carrier ?? null, source: d?.source ?? null });
      } catch (e) {
        rows.push({ orderId: n.ebayOrderId, carrier: carrierFromTrackingNumber(n.trackingNumber), source: null, error: String(e).slice(0, 200) });
      }
    }
    if (body.apply === true) {
      for (const r of rows) if (r.carrier) await db.update(schema.orderNotes).set({ carrier: r.carrier, updatedAt: new Date().toISOString() }).where(eq(schema.orderNotes.ebayOrderId, r.orderId));
    }
    console.log(`[Versanddienst nachtragen] ${body.apply === true ? 'apply' : 'Vorschau'}: ${rows.map(r => `${r.orderId}=${r.carrier ?? '—'}(${r.source ?? 'unklar'})`).join(', ')}`);
    return c.json({ ok: true, apply: body.apply === true, ohneVersanddienst: rows.length, ableitbar: rows.filter(r => r.carrier).length, rows }, 200);
  } catch (e) {
    return c.json({ ok: false, error: String(e) }, 500);
  }
});

app.get('/aliexpress/search', async (c) => {
  const keyword = c.req.query('keyword') || '';
  const page = Math.max(1, parseInt(c.req.query('page') || '1') || 1);
  const shipFrom = c.req.query('ship_from') || 'DE';
  const sort = c.req.query('sort') || 'LAST_VOLUME_DESC';

  if (!keyword.trim()) return c.json({ error: 'keyword fehlt' }, 400);

  const { searchAliProductsByApi } = await import('./aliexpress-api');
  const r = await searchAliProductsByApi(keyword.trim(), page, shipFrom, sort);
  return c.json({ status: r.status, results: r.results, total: r.total, page, keyword, message: r.message }, 200);
});
// ─── Bildsuche "gleiche Ware günstiger?" (nur Anzeige, ändert nichts) ─────────────
app.get('/aliexpress/image-search', async (c) => {
  const imageUrl = c.req.query('imageUrl') || '';
  if (!imageUrl.trim()) return c.json({ error: 'imageUrl fehlt' }, 400);
  const { searchAliByImageApi } = await import('./aliexpress-api');
  const r = await searchAliByImageApi(imageUrl.trim());
  return c.json({ status: r.status, results: r.results, total: r.total, message: r.message }, 200);
});
app.get('/backup/test', async (c) => {
  const { runBackup } = await import('./backup');
  const result = await runBackup();
  if (!result.ok) return c.json({ success: false, error: result.error }, 500);
  return c.json({ success: true, message: `Backup gesendet — ${result.productCount} Produkte` }, 200);
});

// Alias für GitHub Actions Workflow
app.get('/backup/run', async (c) => {
  const { runBackup } = await import('./backup');
  const result = await runBackup();
  if (!result.ok) return c.json({ success: false, error: result.error }, 500);
  return c.json({ success: true, message: `Backup gesendet — ${result.productCount} Produkte` }, 200);
});

// ─── Fallback: Beschreibung aus Rohtext ohne KI generieren ───────────────────
function generateFallbackFromRawText(rawText: string, title?: string): string {
  const cleanText = rawText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const productTitle = (title ?? '').trim();

  // Intro
  const intro = productTitle
    ? `${productTitle} – praktisches Produkt für den täglichen Einsatz.`
    : '';  // v3: kein Füllsatz ohne Titel

  // Sätze/Zeilen aus Rohtext extrahieren
  const lines = cleanText
    .split(/[\n;.]+/)
    .map(s => s.trim())
    .filter(s => s.length > 15 && s.length < 130)
    .filter(s => !/aliexpress|amazon|china|free ship|click|buy|order|seller|store|shop|feedback|rating/i.test(s))
    .slice(0, 6);

  // v3 (06.11.2026): nur echte Zeilen aus dem Rohtext, keine Versand-/Rückgabe-Füllsätze (Grundgesetz 4).
  const bullets = lines;

  const outro = 'Solide Verarbeitung und einfache Handhabung – geeignet für den täglichen Einsatz.';

  return [
    '###INTRO###',
    intro,
    '###BULLETS###',
    ...bullets.map(b => `- ${b}`),
    '###OUTRO###',
    outro,
  ].join('\n');
}

// ─── Deutschen eBay-Titel generieren (Endpoint für Frontend) ─────────────────
app.post('/generate-german-title', async (c) => {
  try {
    const { title, specs } = await c.req.json<{ title: string; specs?: Record<string, string> }>();
    if (!title?.trim()) return c.json({ error: 'Kein Titel übergeben' }, 400);
    const germanTitle = await generateGermanTitle(title, specs ?? {});
    return c.json({ title: germanTitle });
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

// ─── KI-Beschreibung aus Rohtext generieren ───────────────────────────────────
app.post('/generate-description-from-raw', async (c) => {
  try {
    const { rawText, title } = await c.req.json<{ rawText: string; title?: string }>();
    if (!rawText || rawText.trim().length < 10) {
      return c.json({ error: 'Kein Rohtext übergeben' }, 400);
    }

    const key = process.env.GEMINI_API_KEY;
    const productTitle = title?.trim() || '';

    // Ohne Key direkt Fallback
    if (!key) {
      console.log('[RawDesc] Kein API Key – nutze Text-Fallback');
      const fallback = generateFallbackFromRawText(rawText, productTitle);
      return c.json({ description: fallback, _fallback: true });
    }

    const prompt = `Du bist ein Top-eBay-Produkttexter für den deutschen Markt. Deine Aufgabe: Aus dem folgenden rohen AliExpress-Produkttext eine strukturierte, überzeugende eBay-Beschreibung auf Deutsch erstellen.

${productTitle ? `PRODUKTTITEL: ${productTitle}\n` : ''}
ROHER PRODUKTTEXT VON ALIEXPRESS:
${rawText.slice(0, 3000)}

AUFGABE: Erstelle eine strukturierte eBay-Beschreibung auf Deutsch. Nutze NUR Infos aus dem Text oben — keine erfundenen Angaben.

FORMAT (exakt so zurückgeben, mit den Trennzeichen):
###INTRO###
[1 starker Einleitungssatz: Was ist das Produkt, für wen, welcher Hauptnutzen – max. 25 Wörter]
###BULLETS###
${v3BulletsPromptBlock(false)}
###OUTRO###
[1 Abschlusssatz: Qualität + Einsatzbereich – max. 20 Wörter]

REGELN:
- Nur echte Infos aus dem Rohtext – KEIN generisches "hochwertig", "perfekt" ohne Beleg
- Keine Emojis, kein Markdown (kein **, kein #)
- NICHT erwähnen: AliExpress, China, Amazon, Händlername
- EU-Maße: cm statt inch, ml statt oz, Komma als Dezimalzeichen (z.B. 2,5 cm)
- Sprache: sachlich, direkt, kein Marketingsprech
${V3_BULLET_RULES}`;

    for (const modelName of GEMINI_MODELS) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const genAI = new GoogleGenerativeAI(key);
          const model = genAI.getGenerativeModel({ model: modelName });
          const result = await model.generateContent(prompt);
          const text = result.response.text().trim();
          console.log(`[Gemini/RawDesc] Beschreibung generiert (${modelName})`);
          return c.json({ description: text });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const is503 = msg.includes('503') || msg.includes('overloaded');
          const isQuota = msg.includes('429') || msg.includes('quota');
          console.error(`[Gemini/RawDesc] ${modelName} Versuch ${attempt} fehlgeschlagen:`, msg.slice(0, 100));
          if (attempt < 3) await new Promise(r => setTimeout(r, (is503 || isQuota) ? 5000 * attempt : 2000 * attempt));
          else if (is503 || isQuota) break;
        }
      }
    }

    // Alle Modelle fehlgeschlagen → Text-Fallback statt 503
    console.log('[RawDesc] Gemini nicht verfügbar – nutze Text-Fallback');
    const fallback = generateFallbackFromRawText(rawText, productTitle);
    return c.json({ description: fallback, _fallback: true });
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

// ─── Vertrauenswürdige Lieferanten ───────────────────────────────────────────
app.get('/trusted-suppliers', async (c) => {
  try {
    const { db, schema } = await import('../db/index').then(async m => {
      const s = await import('../db/schema');
      return { db: m.db, schema: s };
    });
    const suppliers = await db.select().from(schema.trustedSuppliers).orderBy(schema.trustedSuppliers.createdAt);
    return c.json(suppliers);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

app.post('/trusted-suppliers', async (c) => {
  try {
    const body = await c.req.json() as { shopName: string; shopUrl: string; aliStoreId?: string; euConfirmed?: boolean; category?: string };
    if (!body.shopName || !body.shopUrl) return c.json({ error: 'shopName und shopUrl erforderlich' }, 400);
    const { db, schema } = await import('../db/index').then(async m => {
      const s = await import('../db/schema');
      return { db: m.db, schema: s };
    });
    const result = await db.insert(schema.trustedSuppliers).values({
      shopName: body.shopName,
      shopUrl: body.shopUrl,
      aliStoreId: body.aliStoreId ?? null,
      euConfirmed: body.euConfirmed ?? true,
      category: body.category ?? null,
    }).returning();
    return c.json(result[0], 201);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

app.patch('/trusted-suppliers/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const body = await c.req.json() as {
      complianceStatus?: 'ungeprueft' | 'geprueft' | 'abgelehnt';
      complianceDocsVerifiedAt?: string | null;
      complianceNotes?: string | null;
    };
    const ALLOWED_STATUS = ['ungeprueft', 'geprueft', 'abgelehnt'];
    if (body.complianceStatus !== undefined && !ALLOWED_STATUS.includes(body.complianceStatus)) {
      return c.json({ error: 'Ungültiger compliance_status' }, 400);
    }
    const { db, schema } = await import('../db/index').then(async m => {
      const s = await import('../db/schema');
      return { db: m.db, schema: s };
    });
    const updates: Record<string, unknown> = {};
    if (body.complianceStatus !== undefined) updates.complianceStatus = body.complianceStatus;
    if (body.complianceDocsVerifiedAt !== undefined) updates.complianceDocsVerifiedAt = body.complianceDocsVerifiedAt;
    if (body.complianceNotes !== undefined) updates.complianceNotes = body.complianceNotes;
    if (Object.keys(updates).length === 0) return c.json({ error: 'Keine Felder zum Aktualisieren' }, 400);
    const result = await db.update(schema.trustedSuppliers).set(updates).where(eq(schema.trustedSuppliers.id, id)).returning();
    if (result.length === 0) return c.json({ error: 'Lieferant nicht gefunden' }, 404);
    return c.json(result[0]);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

app.delete('/trusted-suppliers/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => {
      const s = await import('../db/schema');
      return { db: m.db, schema: s };
    });
    await db.delete(schema.trustedSuppliers).where(eq(schema.trustedSuppliers.id, id));
    return c.json({ ok: true });
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

// ─── Duplikat-Check vor dem Import (P-31) ────────────────────────────────────
// Extrahiert die AliExpress-Produkt-ID aus der URL (Tracking-Parameter ignorieren)
// und prüft, ob bereits ein Produkt mit dieser ID gespeichert ist.
app.get('/products/check-duplicate', async (c) => {
  try {
    const url = c.req.query('url') ?? '';
    const productId = url.match(/\/item\/(\d+)\.html/)?.[1] ?? url.match(/[?&]id=(\d+)/)?.[1] ?? null;
    if (!productId) return c.json({ exists: false, productId: null });

    const { db, schema } = await import('../db/index').then(async m => {
      const s = await import('../db/schema');
      return { db: m.db, schema: s };
    });

    const existing = await db.select({
      id: schema.products.id,
      title: schema.products.title,
      generatedTitle: schema.products.generatedTitle,
      ebayStatus: schema.products.ebayStatus,
      ebayListingId: schema.products.ebayListingId,
      createdAt: schema.products.createdAt,
    }).from(schema.products)
      .where(or(
        eq(schema.products.aliexpressItemId, productId),
        like(schema.products.sourceUrl, `%/item/${productId}.html%`)
      ))
      .limit(1);

    if (existing.length === 0) return c.json({ exists: false, productId });
    return c.json({ exists: true, productId, product: existing[0] });
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

// ─── K-005: Kassen-Faktoren aus erfassten AliExpress-Rechnungen nachjustieren (manuell) ─────────────────────
// Liest order_notes + eBay-Bestellungen (nur Lesen) + Produkte; schreibt NUR products.ali_checkout_factor/_at/_order.
// Kein eBay-Schreibaufruf, keine Preisänderung. Logik: api/checkout-factor-sync.ts.
// Bewusst AUSSERHALB der Hono-Kette registriert: eine weitere verkettete Route sprengt die RPC-Typtiefe von AppType
// (tsconfig.app.json: TS2589 "Type instantiation is excessively deep" in web/lib/api.ts) — Laufzeitverhalten identisch.
app.post('/products/checkout-factor/sync', async (c) => {
  try {
    const { syncCheckoutFactors } = await import('./checkout-factor-sync');
    return c.json(await syncCheckoutFactors(), 200);
  } catch (e) {
    console.error('[checkout-factor/sync]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// Mengen-Fix (Inhaber 15.10.2026 "Ja Mengen-Fix A+B"): Mengen je Variante JETZT auf das App-Ziel setzen (MIN(AliExpress-Lager, Obergrenze)),
// im Lager UND in der Offer-Menge (setInventoryItemQuantity zieht die Offer-Menge mit). Ohne confirm: nur Vorschau (quantity-check).
// Mit {confirm:true}: NUR auf Inhaber-Klick. Danach zurücklesen. Sperre (K-011b) gilt.
// EAN-Merkmal korrigieren (Inhaber 19.10.2026 "Nicht zutreffend" für stele-228): ungültige EAN/GTIN/UPC/ISBN-Merkmale im LIVE-Angebot
// (Gruppe + Varianten-Items) durch „Nicht zutreffend" ersetzen. Ohne {confirm:true} nur Vorschau. Nur Merkmale, kein Preis, keine Menge.
app.post('/products/:id/fix-ean-aspect', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: { confirm?: unknown } = {};
  try { body = await c.req.json(); } catch { body = {}; }
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (product.ebayStatus !== 'listed' || !product.ebayListingId) return c.json({ error: 'Produkt ist nicht live bei eBay gelistet' }, 422);
    const { getAccessToken, getInventoryItemGroupSkus, EBAY_API_BASE_URL, sanitizeItemProductForPut, stripZeroWeight } = await import('./ebay');
    const { fixListingIdentifierAspects } = await import('./identifier-aspect-fix');
    const token = await getAccessToken();
    const itemSkus = await getInventoryItemGroupSkus(`stele-${id}-GROUP`, token).catch(() => [] as string[]);
    const r = await fixListingIdentifierAspects({ productId: id, token, baseUrl: EBAY_API_BASE_URL, confirm: body.confirm === true, itemSkus, sourceUrl: product.sourceUrl,
      prepareItem: (item) => { if (item.product) item.product = sanitizeItemProductForPut(item.product as Record<string, unknown>); stripZeroWeight(item); } });
    console.log(`[EAN-Merkmal] stele-${id} ${body.confirm === true ? 'apply' : 'preview'}: ${JSON.stringify(r.rows)}`);
    return c.json({ mode: body.confirm === true ? 'apply' : 'preview', ...r }, 200);
  } catch (e) {
    console.error('[fix-ean-aspect]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// C2 (Inhaber 25.10.2026 "Punkt C ja"): fehlende Artikelmerkmale aus products.specs in die LIVE-Angebote ergänzen (Gruppe + Items bzw.
// Einzel-Item). Nur fehlende Merkmale, geprüft/übersetzt (shared/spec-aspects.ts). Ohne {confirm:true} nur Vorschau. Kein Preis, keine Menge.
async function merkmaleLiveForProduct(id: number, confirm: boolean, replace?: Record<string, string>) {
  const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
  const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
  if (!product) return { productId: id, error: 'Produkt nicht gefunden' };
  if (product.ebayStatus !== 'listed' || !product.ebayListingId) return { productId: id, error: 'nicht live gelistet' };
  let specs: Record<string, string> = {};
  try { specs = JSON.parse(product.specs ?? '{}') ?? {}; } catch { specs = {}; }
  if (Object.keys(specs).length === 0) return { productId: id, error: 'keine Merkmale gespeichert (erst "Merkmale nachladen")' };
  const { getAccessToken, getInventoryItemGroupSkus, EBAY_API_BASE_URL, sanitizeItemProductForPut, stripZeroWeight, getRawAspectsForCategory } = await import('./ebay');
  const { applySpecAspectsToListing } = await import('./live-aspects');
  const token = await getAccessToken();
  const itemSkus = await getInventoryItemGroupSkus(`stele-${id}-GROUP`, token).catch(() => [] as string[]);
  const r = await applySpecAspectsToListing({ productId: id, specs, token, baseUrl: EBAY_API_BASE_URL, confirm, itemSkus, replace,
    getCategoryAspects: (cat) => getRawAspectsForCategory(cat),
    getFallbackCategoryId: async () => {
      const { getItemBuyerPricesXml } = await import('./ebay');
      const { parsePrimaryCategoryId } = await import('./live-aspects');
      const g = await getItemBuyerPricesXml(product.ebayListingId as string);
      return g.httpStatus === 200 ? parsePrimaryCategoryId(g.xml) : null;
    },
    prepareItem: (item) => { if (item.product) item.product = sanitizeItemProductForPut(item.product as Record<string, unknown>); stripZeroWeight(item); } });
  console.log(`[Merkmale live] stele-${id} ${confirm ? 'apply' : 'preview'}: Kat ${r.categoryId} ${r.error ?? ''} ${JSON.stringify(r.rows)}`);
  return { productId: id, ...r };
}

app.post('/products/:id/merkmale-live', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { confirm?: unknown };
  try { return c.json({ mode: body.confirm === true ? 'apply' : 'preview', ...(await merkmaleLiveForProduct(id, body.confirm === true)) }, 200); }
  catch (e) { return c.json({ error: String(e) }, 500); }
});

// Merkmal ERSETZEN (AUFSICHT 21.11.2026 12:10, stele-259 „Material: Fleece“): ein vorhandenes Merkmal in Gruppe + allen Varianten-Items
// auf einen neuen Wert setzen. Body { aspect, value?, confirm? }. value fehlt + aspect=Material → erster Teil von product.material
// („Wolle (Futter), PU …“ → „Wolle“). Ohne confirm nur Vorschau. Kein Seller Hub (würde das Angebot von der Inventory-API abkoppeln).
app.post('/products/:id/merkmal-ersetzen', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { aspect?: unknown; value?: unknown; confirm?: unknown };
  const aspect = typeof body.aspect === 'string' ? body.aspect.trim() : '';
  if (!aspect) return c.json({ error: 'aspect fehlt' }, 400);
  try {
    let value = typeof body.value === 'string' ? body.value.trim() : '';
    if (!value && aspect.toLowerCase() === 'material') {
      const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
      const [p] = await db.select({ material: schema.products.material }).from(schema.products).where(eq(schema.products.id, id)).limit(1);
      const { shortMaterial } = await import('../shared/material-short');
      value = shortMaterial(p?.material ?? null) ?? '';
    }
    if (!value) return c.json({ error: 'kein Wert (value fehlt und product.material leer)' }, 400);
    if (value.length > 65) return c.json({ error: 'Wert länger als 65 Zeichen (eBay-Grenze)' }, 400);
    return c.json({ mode: body.confirm === true ? 'apply' : 'preview', aspect, value, ...(await merkmaleLiveForProduct(id, body.confirm === true, { [aspect]: value })) }, 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

// D4 Schritt A (Inhaber 21.11.2026 Y, Aufsicht 12:10): Achsen-NAMEN eines Varianten-Angebots bei eBay umbenennen. Body { renames: {alt: neu}, confirm? }.
// Werte bleiben. Erst an EINEM Angebot ohne Verkäufe testen (Aufsicht). Ohne confirm nur Vorschau.
app.post('/products/:id/achsen-umbenennen', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { renames?: unknown; confirm?: unknown };
  const renames = body.renames && typeof body.renames === 'object' && !Array.isArray(body.renames)
    ? Object.fromEntries(Object.entries(body.renames as Record<string, unknown>).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, (v as string).trim()]))
    : {};
  if (Object.keys(renames).length === 0) return c.json({ error: 'renames fehlt, z. B. {"Varianten":"Farbe"}' }, 400);
  if (Object.values(renames).some(v => v.length > 65)) return c.json({ error: 'Name länger als 65 Zeichen' }, 400);
  try {
    const { getAccessToken, EBAY_API_BASE_URL, sanitizeItemProductForPut, stripZeroWeight } = await import('./ebay');
    const { renameListingAxes } = await import('./axis-rename');
    const r = await renameListingAxes({ productId: id, renames, confirm: body.confirm === true, token: await getAccessToken(), baseUrl: EBAY_API_BASE_URL,
      prepareItem: (item) => { if (item.product) item.product = sanitizeItemProductForPut(item.product as Record<string, unknown>); stripZeroWeight(item); } });
    console.log(`[Achsen umbenennen] stele-${id} ${r.mode}: ${JSON.stringify(r.renames)} ${r.error ?? ''} verified=${r.verified}`);
    return c.json(r, r.error ? 400 : 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

// Variantenwerte umbenennen (Inhaber 07.12.2026 17:03, stele-299 „3-layer“ → „3 Ebenen“). Body { achse, renames: {alt: neu}, confirm? }.
// Nur Werte ohne Verkäufe (eBay lehnt verkaufte ab). Ohne confirm nur Vorschau. Preis, Menge, Offer, SKU bleiben.
app.post('/products/:id/werte-umbenennen', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { achse?: unknown; renames?: unknown; confirm?: unknown };
  const achse = typeof body.achse === 'string' ? body.achse.trim() : '';
  if (!achse) return c.json({ error: 'achse fehlt, z. B. "Ausführung"' }, 400);
  const renames = body.renames && typeof body.renames === 'object' && !Array.isArray(body.renames)
    ? Object.fromEntries(Object.entries(body.renames as Record<string, unknown>).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, (v as string).trim()]))
    : {};
  if (Object.keys(renames).length === 0) return c.json({ error: 'renames fehlt, z. B. {"3-layer":"3 Ebenen"}' }, 400);
  try {
    const { getAccessToken, EBAY_API_BASE_URL, sanitizeItemProductForPut, stripZeroWeight } = await import('./ebay');
    const { renameListingValues } = await import('./axis-rename');
    const r = await renameListingValues({ productId: id, achse, renames, confirm: body.confirm === true, token: await getAccessToken(), baseUrl: EBAY_API_BASE_URL,
      prepareItem: (item) => { if (item.product) item.product = sanitizeItemProductForPut(item.product as Record<string, unknown>); stripZeroWeight(item); } });
    console.log(`[Werte umbenennen] stele-${id} ${r.mode}: ${r.achse} ${JSON.stringify(r.renames)} ${r.error ?? ''} verified=${r.verified}`);
    return c.json(r, r.error ? 400 : 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

// Sammel-Weg: alle gelisteten Produkte mit Merkmalen, je Aufruf höchstens 10 (Render-Zeitlimit). productIds optional.
app.post('/products/merkmale-live-all', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { confirm?: unknown; productIds?: unknown; offset?: unknown };
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const wanted = Array.isArray(body.productIds) ? new Set(body.productIds.filter((x): x is number => Number.isInteger(x))) : null;
    const ids = (await db.select({ id: schema.products.id, l: schema.products.ebayListingId, s: schema.products.specs }).from(schema.products))
      .filter(p => !!p.l && !!p.s && p.s !== '{}' && (!wanted || wanted.has(p.id))).map(p => p.id).sort((a, b) => a - b);
    const offset = typeof body.offset === 'number' && body.offset > 0 ? Math.floor(body.offset) : 0;
    const batch = ids.slice(offset, offset + 10);
    const results = [];
    for (const id of batch) {
      try { results.push(await merkmaleLiveForProduct(id, body.confirm === true)); } catch (e) { results.push({ productId: id, error: String(e).slice(0, 300) }); }
    }
    return c.json({ mode: body.confirm === true ? 'apply' : 'preview', gesamt: ids.length, offset, naechsterOffset: offset + batch.length < ids.length ? offset + batch.length : null, results }, 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

// „ja MPN" (Inhaber 27.10.2026): Kennungen (EAN + MPN/Herstellernummer = AliExpress-ID) in ALLEN Live-Angeboten prüfen. Standard Vorschau;
// {confirm:true, productIds:[…]} schreibt nur die genannten (Ablauf: erst Vorschau, dann genau diese IDs). Je Aufruf höchstens 10.
app.post('/products/fix-identifier-all', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { confirm?: unknown; productIds?: unknown; offset?: unknown };
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const wanted = Array.isArray(body.productIds) ? new Set(body.productIds.filter((x): x is number => Number.isInteger(x))) : null;
    const confirm = body.confirm === true;
    if (confirm && !wanted) return c.json({ error: 'Schreiben nur mit productIds aus der Vorschau' }, 400);
    const live = (await db.select().from(schema.products)).filter(p => p.ebayStatus === 'listed' && !!p.ebayListingId && (!wanted || wanted.has(p.id))).sort((a, b) => a.id - b.id);
    const offset = typeof body.offset === 'number' && body.offset > 0 ? Math.floor(body.offset) : 0;
    const batch = live.slice(offset, offset + 10);
    const { getAccessToken, getInventoryItemGroupSkus, EBAY_API_BASE_URL, sanitizeItemProductForPut, stripZeroWeight } = await import('./ebay');
    const { fixListingIdentifierAspects } = await import('./identifier-aspect-fix');
    const token = await getAccessToken();
    const results = [];
    for (const p of batch) {
      try {
        const itemSkus = await getInventoryItemGroupSkus(`stele-${p.id}-GROUP`, token).catch(() => [] as string[]);
        const r = await fixListingIdentifierAspects({ productId: p.id, token, baseUrl: EBAY_API_BASE_URL, confirm, itemSkus, sourceUrl: p.sourceUrl,
          prepareItem: (item) => { if (item.product) item.product = sanitizeItemProductForPut(item.product as Record<string, unknown>); stripZeroWeight(item); } });
        results.push({ productId: p.id, rows: r.rows });
      } catch (e) { results.push({ productId: p.id, error: String(e).slice(0, 300) }); }
    }
    console.log(`[Kennungen alle] ${confirm ? 'apply' : 'Vorschau'}: ${results.map(r => `stele-${r.productId}=${'rows' in r && r.rows ? r.rows.filter(x => x.changed.length).length : 'Fehler'}`).join(', ')}`);
    return c.json({ mode: confirm ? 'apply' : 'preview', gesamt: live.length, offset, naechsterOffset: offset + batch.length < live.length ? offset + batch.length : null, results }, 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

app.post('/products/:id/sync-quantities', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: { confirm?: unknown } = {};
  try { body = await c.req.json(); } catch { body = {}; }
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (product.ebayStatus !== 'listed' || !product.ebayListingId) return c.json({ error: 'Produkt ist nicht live bei eBay gelistet' }, 422);
    const { getAccessToken, getItemBuyerPricesXml, getMaxVariantQuantity, slugify, setInventoryItemQuantity } = await import('./ebay');
    const { runQuantityCheck } = await import('./quantity-check');
    let entries: Array<{ attrs?: Record<string, string>; stock?: number }> = [];
    try { const pv = product.variantPrices ? JSON.parse(product.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
    const token = await getAccessToken();
    const maxQty = await getMaxVariantQuantity();
    const check = () => runQuantityCheck({ productId: id, ebayListingId: product.ebayListingId as string, variantEntries: entries, variantGroups: (() => { try { const g = product.variants ? JSON.parse(product.variants) : []; return Array.isArray(g) ? g : []; } catch { return []; } })(), maxQty, token,
      getItemXml: () => getItemBuyerPricesXml(product.ebayListingId as string) });
    const before = await check();
    if (body.confirm !== true) return c.json({ mode: 'preview', maxQty, ...before }, 200);
    // 051c: ohne Lager-Zuordnung (oder GetItem nicht lesbar) nichts an eBay senden und den Grund als Fehler melden.
    if (before.error) return c.json({ mode: 'apply', maxQty, results: [], after: before.rows, error: before.error }, 422);
    // Kalkulator #183: Käuferpreise einmal lesen — ohne Käuferpreis bzw. bei Abweichung kein Offer-PUT (Sperre statt stillem Preis-Rücksprung).
    const { parseGetItemBuyerPrices } = await import('../shared/ebay-buyer-price');
    const g = await getItemBuyerPricesXml(product.ebayListingId as string);
    const buyerPriceBySku = new Map<string, number>(g.httpStatus === 200 ? parseGetItemBuyerPrices(g.xml).rows.map(b => [b.sku, b.price] as [string, number]) : []);
    const results: Array<{ sku: string; to: number; ok: boolean }> = [];
    for (const r of before.rows) {
      if (r.targetQty == null) continue; // AliExpress-Lager unbekannt → nichts setzen (nichts geraten)
      const ok = await setInventoryItemQuantity(r.sku, r.targetQty, token, fetch, buyerPriceBySku.get(r.sku) ?? null);
      results.push({ sku: r.sku, to: r.targetQty, ok });
      console.log(`[Mengen] stele-${id} ${r.sku}: Ziel ${r.targetQty} (Lager vorher ${r.inventoryQty}, Offer vorher ${r.offerQty}) ${ok ? 'OK' : 'FEHLER'}`);
    }
    const after = await check();
    return c.json({ mode: 'apply', maxQty, results, after: after.rows, error: after.error }, 200);
  } catch (e) {
    console.error('[sync-quantities]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// Plan F (Inhaber 15.10.2026): Restmenge bei eBay je verkaufter Variante für den Bestellungen-Tab. NUR LESEN (Trading GetItem).
// Ein GetItem je Angebot, 10 Min zwischengespeichert; höchstens 40 Angebote je Aufruf. Unbekannt bleibt null (nichts geraten).
const REMAINING_CACHE_MS = 10 * 60 * 1000;
const remainingCache = new Map<string, { at: number; bySku: Map<string, number | null> }>();
app.get('/ebay/remaining-qty', async (c) => {
  try {
    const skus = [...new Set((c.req.query('skus') ?? '').split(',').map(s => s.trim()).filter(s => /^stele-\d+/.test(s)))].slice(0, 200);
    const { productIdFromSku } = await import('../shared/ebay-buyer-price');
    const { remainingBySkuFromGetItem } = await import('../shared/remaining-qty');
    const { getItemBuyerPricesXml } = await import('./ebay');
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const pids = [...new Set(skus.map(productIdFromSku).filter((n): n is number => n != null))].slice(0, 40);
    const rows = pids.length === 0 ? [] : await db.select({ id: schema.products.id, ebayListingId: schema.products.ebayListingId }).from(schema.products);
    const listingByPid = new Map(rows.filter(r => pids.includes(r.id) && r.ebayListingId).map(r => [r.id, r.ebayListingId as string]));
    const remaining: Record<string, number | null> = {};
    const errors: string[] = [];
    for (const pid of pids) {
      const listing = listingByPid.get(pid);
      if (!listing) continue;
      let hit = remainingCache.get(listing);
      if (!hit || Date.now() - hit.at > REMAINING_CACHE_MS) {
        try {
          const g = await getItemBuyerPricesXml(listing);
          if (g.httpStatus !== 200) { errors.push(`stele-${pid}: GetItem HTTP ${g.httpStatus}`); continue; }
          hit = { at: Date.now(), bySku: remainingBySkuFromGetItem(g.xml, pid) };
          remainingCache.set(listing, hit);
        } catch (e) { errors.push(`stele-${pid}: ${String(e).slice(0, 120)}`); continue; }
      }
      for (const s of skus) if (productIdFromSku(s) === pid && hit.bySku.has(s)) remaining[s] = hit.bySku.get(s) ?? null;
    }
    return c.json({ remaining, errors }, 200);
  } catch (e) {
    console.error('[remaining-qty]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// K-010 Schritt 1 (Kalkulator 15.10.2026): NUR LESEN — Beträge einer AliExpress-Bestellung roh (aliexpress.trade.ds.order.get),
// um zu klären, welches Feld dem Beleg-"Insgesamt" entspricht. Schreibt nichts, sendet nichts.
app.get('/aliexpress/orders/:aliOrderId/amounts', async (c) => {
  const aliOrderId = c.req.param('aliOrderId');
  if (!/^\d{10,20}$/.test(aliOrderId)) return c.json({ error: 'Ungültige AliExpress-Bestellnummer' }, 400);
  try {
    const { ensureFreshAliToken, getAliAccessToken, getAliOrderRaw } = await import('./aliexpress-api');
    await ensureFreshAliToken();
    const token = await getAliAccessToken();
    if (!token) return c.json({ error: 'AliExpress nicht verbunden' }, 503);
    const raw = await getAliOrderRaw(aliOrderId, token);
    if (!raw) return c.json({ error: 'AliExpress lieferte keine Bestellung' }, 502);
    const pick = (k: string) => (raw as Record<string, unknown>)[k] ?? null;
    return c.json({
      aliOrderId, order_amount: pick('order_amount'), user_order_amount: pick('user_order_amount'), order_status: pick('order_status'),
      child_order_list: pick('child_order_list'), keys: Object.keys(raw),
    }, 200);
  } catch (e) {
    console.error('[aliexpress/orders/amounts]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// App-Preise aus eBay übernehmen (Inhaber 15.10.2026 "Ja App-Preise 220 = eBay"): eBay je Variante NUR LESEN (GET offer?sku=),
// Vorschau ohne Schreiben; mit {apply:true, confirm:true} werden NUR variant_sell_prices (Varianten) bzw. sellPrice (Einzelartikel) der
// App gesetzt. Kein eBay-Schreibaufruf. Logik: api/ebay-price-readback.ts. Außerhalb der Hono-Kette (TS2589), hinter der Login-Middleware.
// Mengen-Lese-Prüfung (Inhaber 15.10.2026): je Variante Lager / Offer-Menge / Käuferseite / AliExpress-Lager. eBay NUR LESEN, schreibt nichts.
app.get('/products/:id/quantity-check', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (!product.ebayListingId) return c.json({ error: 'Kein eBay-Angebot' }, 422);
    const { getAccessToken, getItemBuyerPricesXml, getMaxVariantQuantity, slugify } = await import('./ebay');
    const { runQuantityCheck } = await import('./quantity-check');
    let entries: Array<{ attrs?: Record<string, string>; stock?: number }> = [];
    try { const pv = product.variantPrices ? JSON.parse(product.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
    const token = await getAccessToken();
    const maxQty = await getMaxVariantQuantity();
    const r = await runQuantityCheck({ productId: id, ebayListingId: product.ebayListingId, variantEntries: entries, variantGroups: (() => { try { const g = product.variants ? JSON.parse(product.variants) : []; return Array.isArray(g) ? g : []; } catch { return []; } })(), maxQty, token,
      getItemXml: () => getItemBuyerPricesXml(product.ebayListingId as string) });
    return c.json({ productId: id, maxQty, ...r }, 200);
  } catch (e) {
    console.error('[quantity-check]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// Dubletten-Bereinigung als Knopf (Inhaber 16.10.2026 "Ja 189 bereinigen"): dieselbe Logik wie scripts/variant-dedupe.ts
// (shared/variant-dedupe.ts, Grundgesetz 8). GET = Vorschau, schreibt nichts. POST {confirm:true} = schreibt NUR products.variantPrices,
// mit Sicherheitsnetz (Resolver darf danach nichts "Mehrdeutig" melden) und optimistischer Sperre (variantPrices seit dem Lesen unverändert).
// Kein eBay-Aufruf. stele-214 ruht.
async function variantDedupePlan(id: number) {
  const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
  const [row] = await db.select({ id: schema.products.id, variants: schema.products.variants, variantPrices: schema.products.variantPrices, variantSellPrices: schema.products.variantSellPrices })
    .from(schema.products).where(eq(schema.products.id, id)).limit(1);
  if (!row) return null;
  const { planVariantDedupe, staleSellPriceNotes, dedupeStillAmbiguous, DEDUPE_MAX_EK_SPREAD } = await import('../shared/variant-dedupe');
  const { parseVariantGroupsJson } = await import('./price-monitor');
  const { parseVariantSellPrices } = await import('../shared/pricing');
  const groups = parseVariantGroupsJson(row.variants);
  let entries: Array<{ skuId: string; attrs?: Record<string, string>; price: number; stock?: number }> = [];
  try { const pv = row.variantPrices ? JSON.parse(row.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
  const plan = planVariantDedupe(groups, entries, { maxEkSpread: DEDUPE_MAX_EK_SPREAD }); // Fund 08.11. (107/161): Knopf legt stark abweichende EK nicht zusammen
  return {
    db, schema, row, plan, before: entries.length,
    staleNotes: staleSellPriceNotes(plan.changes, parseVariantSellPrices(row.variantSellPrices)),
    stillAmbiguous: dedupeStillAmbiguous(id, groups, plan),
  };
}
app.get('/products/:id/variant-dedupe', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { DEDUPE_RESTING_PRODUCT_IDS } = await import('../shared/variant-dedupe');
    if (DEDUPE_RESTING_PRODUCT_IDS.has(id)) return c.json({ error: `stele-${id} ruht (Inhaber) — nicht angefasst` }, 422);
    const r = await variantDedupePlan(id);
    if (!r) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    return c.json({ mode: 'preview', productId: id, before: r.before, after: r.plan.newEntries.length, changes: r.plan.changes,
      unchangedCombos: r.plan.unchangedCombos, orphans: r.plan.orphans, ambiguous: r.plan.ambiguous, staleNotes: r.staleNotes, stillAmbiguous: r.stillAmbiguous }, 200);
  } catch (e) {
    console.error('[variant-dedupe]', e);
    return c.json({ error: String(e) }, 500);
  }
});
app.post('/products/:id/variant-dedupe', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: { confirm?: unknown } = {};
  try { body = await c.req.json(); } catch { body = {}; }
  if (body.confirm !== true) return c.json({ error: 'confirm: true fehlt — es wird nichts geschrieben' }, 400);
  try {
    const { DEDUPE_RESTING_PRODUCT_IDS } = await import('../shared/variant-dedupe');
    if (DEDUPE_RESTING_PRODUCT_IDS.has(id)) return c.json({ error: `stele-${id} ruht (Inhaber) — nicht angefasst` }, 422);
    const r = await variantDedupePlan(id);
    if (!r) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (r.plan.changes.length === 0) return c.json({ mode: 'apply', written: false, reason: 'Nichts zu bereinigen' }, 200);
    if (r.stillAmbiguous.length > 0) return c.json({ mode: 'apply', written: false, error: `Nach der Bereinigung wären noch ${r.stillAmbiguous.length} Kombination(en) mehrdeutig — nichts geschrieben`, stillAmbiguous: r.stillAmbiguous }, 422);
    const { and } = await import('drizzle-orm');
    const res = await r.db.update(r.schema.products)
      .set({ variantPrices: JSON.stringify(r.plan.newEntries), updatedAt: new Date().toISOString() })
      .where(and(eq(r.schema.products.id, id), eq(r.schema.products.variantPrices, r.row.variantPrices ?? '')));
    if ((res as { rowsAffected?: number }).rowsAffected !== 1) {
      return c.json({ mode: 'apply', written: false, error: 'variantPrices hat sich seit dem Lesen geändert (Preisprüfung lief parallel) — nichts geschrieben, bitte erneut prüfen' }, 409);
    }
    console.log(`[Dubletten] stele-${id}: ${r.before} → ${r.plan.newEntries.length} Einträge; ${r.plan.changes.map(ch => `${ch.label}: ${ch.keeperOldSkuId}→${ch.keeperNewSkuId} EK ${ch.oldPrice}→${ch.newPrice}, entfernt ${ch.removedSkuIds.join('/')}`).join(' | ')}`);
    const after = await variantDedupePlan(id);
    return c.json({ mode: 'apply', written: true, before: r.before, after: r.plan.newEntries.length, changes: r.plan.changes, recheckChanges: after?.plan.changes.length ?? null, staleNotes: r.staleNotes }, 200);
  } catch (e) {
    console.error('[variant-dedupe apply]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// OFFEN 023: Varianten-Texte auf Deutsch (shared/variant-text-de.ts). GET = Vorschau (schreibt nichts). POST {confirm:true, groups,
// expectedVariants} = speichert NUR in der App (products.variants + variantPrices[].displayValues, bei gelisteten Produkten zusätzlich
// der SKU-Anker ebaySku) — nichts an eBay. Ein eBay-Sendeweg ist bewusst NICHT gebaut: laut eBay-Doku lässt sich der Text eines
// Variantenwerts in einem laufenden Angebot nicht ändern (nur Variante löschen + neu anlegen; mit Verkäufen nicht löschbar), s. PR.
const VARIANT_TEXT_EBAY_NOTE = 'Nur App: bei eBay bleiben die bisherigen Variantenwerte, bis das Angebot neu gelistet wird (eBay erlaubt kein Umbenennen von Variantenwerten in laufenden Angeboten). Die eBay-SKU bleibt gleich.';
async function variantTextLoad(id: number) {
  const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
  const [row] = await db.select({ id: schema.products.id, variants: schema.products.variants, variantPrices: schema.products.variantPrices, ebayListingId: schema.products.ebayListingId })
    .from(schema.products).where(eq(schema.products.id, id)).limit(1);
  if (!row) return null;
  const { parseVariantGroupsJson } = await import('./price-monitor');
  const groups = parseVariantGroupsJson(row.variants);
  let entries: VariantPriceEntry[] = [];
  try { const pv = row.variantPrices ? JSON.parse(row.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
  return { db, schema, row, groups, entries, listed: !!row.ebayListingId };
}
app.get('/products/:id/variant-texts', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const r = await variantTextLoad(id);
    if (!r) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { planVariantTexts, applyVariantRename } = await import('../shared/variant-text-de');
    const { resolveVariantEntries } = await import('../shared/variant-resolver');
    const plan = planVariantTexts(r.groups);
    const proposed = plan.groups.map(g => ({ name: g.name.value, values: g.values.map(v => v.value) }));
    const before = resolveVariantEntries(id, r.groups, r.entries);
    const applied = applyVariantRename(id, r.groups, proposed, r.entries, { pinSku: r.listed });
    const after = applied.ok ? resolveVariantEntries(id, applied.variants, applied.entries) : [];
    const skuPreview = before.map((b, i) => ({ before: b.displayValues, after: after[i]?.displayValues ?? null, skuBefore: b.sku, skuAfter: after[i]?.sku ?? null, skuIdBefore: b.entry?.skuId ?? null, skuIdAfter: after[i]?.entry?.skuId ?? null }));
    return c.json({ mode: 'preview', productId: id, listed: r.listed, expectedVariants: r.row.variants, ...plan, applyError: applied.ok ? null : applied.error, skuPreview, ebaySend: { built: false, note: VARIANT_TEXT_EBAY_NOTE } }, 200);
  } catch (e) {
    console.error('[variant-texts]', e);
    return c.json({ error: String(e) }, 500);
  }
});
app.post('/products/:id/variant-texts', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { confirm?: unknown; groups?: unknown; expectedVariants?: unknown };
  if (body.confirm !== true) return c.json({ error: 'confirm: true fehlt — es wird nichts geschrieben' }, 400);
  const groupsOk = Array.isArray(body.groups) && (body.groups as unknown[]).every(g => g && typeof (g as { name?: unknown }).name === 'string'
    && Array.isArray((g as { values?: unknown }).values) && ((g as { values: unknown[] }).values).every(v => typeof v === 'string'));
  if (!groupsOk) return c.json({ error: 'groups fehlt oder ungültig' }, 400);
  try {
    const r = await variantTextLoad(id);
    if (!r) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (typeof body.expectedVariants !== 'string' || body.expectedVariants !== (r.row.variants ?? '')) {
      return c.json({ written: false, error: 'Varianten wurden seit der Vorschau geändert — nichts geschrieben, bitte erneut prüfen' }, 409);
    }
    const { applyVariantRename } = await import('../shared/variant-text-de');
    const applied = applyVariantRename(id, r.groups, body.groups as Array<{ name: string; values: string[] }>, r.entries, { pinSku: r.listed });
    if (!applied.ok) return c.json({ written: false, error: applied.error }, 422);
    const { and } = await import('drizzle-orm');
    const res = await r.db.update(r.schema.products)
      .set({ variants: JSON.stringify(applied.variants), variantPrices: JSON.stringify(applied.entries), updatedAt: new Date().toISOString() })
      .where(and(eq(r.schema.products.id, id), eq(r.schema.products.variants, r.row.variants ?? ''), eq(r.schema.products.variantPrices, r.row.variantPrices ?? '')));
    if ((res as { rowsAffected?: number }).rowsAffected !== 1) {
      return c.json({ written: false, error: 'Produkt hat sich seit dem Lesen geändert (z. B. Preisprüfung lief parallel) — nichts geschrieben, bitte erneut prüfen' }, 409);
    }
    console.log(`[OFFEN 023] stele-${id}: Varianten-Texte übernommen (nur App). Anker: ${applied.pinned.map(p => `${p.skuId}=${p.sku}`).join(', ') || '—'}; unverändert: ${applied.untouched.join(', ') || '—'}`);
    return c.json({ written: true, listed: r.listed, pinned: applied.pinned, untouched: applied.untouched, ebayNote: r.listed ? VARIANT_TEXT_EBAY_NOTE : null }, 200);
  } catch (e) {
    console.error('[variant-texts apply]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// OFFEN 010 Schritt 1: Ausnahmeliste "Preisprüfung ändert bei eBay nichts" (app_settings, kein eBay-Aufruf).
app.get('/auto-price-excluded', async (c) => {
  try { const { getAutoPriceExclusions } = await import('./auto-price-exclusions'); return c.json({ excluded: await getAutoPriceExclusions() }, 200); }
  catch (e) { return c.json({ error: String(e) }, 500); }
});
app.post('/auto-price-excluded', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { productId?: unknown; excluded?: unknown; note?: unknown };
  if (!Number.isInteger(body.productId) || typeof body.excluded !== 'boolean') return c.json({ error: 'productId (Zahl) und excluded (true/false) nötig' }, 400);
  try {
    const { setAutoPriceExclusion } = await import('./auto-price-exclusions');
    const all = await setAutoPriceExclusion(body.productId as number, body.excluded, typeof body.note === 'string' ? body.note.slice(0, 200) : null);
    console.log(`[OFFEN 010] Ausnahmeliste: stele-${body.productId} ${body.excluded ? 'AUSGENOMMEN' : 'wieder frei'}`);
    return c.json({ ok: true, excluded: all }, 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

// OFFEN 010 Schritt 2: Varianten-Namen (attrs) je skuId aus AliExpress (DS-API) übernehmen. Standard Vorschau; {confirm:true} schreibt NUR
// attrs in variantPrices (EK, Lager, Verkaufspreise unverändert), nichts an eBay.
app.post('/products/:id/ali-attrs-sync', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { confirm?: unknown };
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const aliId = product.sourceUrl?.match(/\/item\/(\d+)\.html/)?.[1] ?? product.aliexpressItemId ?? null;
    if (!aliId) return c.json({ error: 'keine AliExpress-Artikelnummer' }, 422);
    await ensureFreshAliToken();
    const token = await getAliAccessToken();
    if (!token) return c.json({ error: 'AliExpress nicht verbunden' }, 503);
    const ali = await getAliProductByApi(aliId, token);
    if (!ali || !Array.isArray(ali.variantPrices) || ali.variantPrices.length === 0) return c.json({ error: 'AliExpress-Varianten nicht lesbar' }, 502);
    let stored: Array<{ skuId?: string; attrs?: Record<string, string>; displayValues?: unknown }> = [];
    try { const p = product.variantPrices ? JSON.parse(product.variantPrices) : []; stored = Array.isArray(p) ? p : []; } catch { stored = []; }
    const { planAliAttrsSync, applyAliAttrsSync } = await import('../shared/ali-attrs-sync');
    const plan = planAliAttrsSync(stored, ali.variantPrices as Array<{ skuId?: string; attrs?: Record<string, string> }>);
    if (body.confirm !== true || plan.changes.length === 0) return c.json({ mode: 'preview', ...plan }, 200);
    const next = applyAliAttrsSync(stored, plan);
    await db.update(schema.products).set({ variantPrices: JSON.stringify(next), updatedAt: new Date().toISOString() }).where(eq(schema.products.id, id));
    console.log(`[OFFEN 010] stele-${id} Namen aus AliExpress übernommen: ${plan.changes.map(x => `${x.skuId} ${JSON.stringify(x.before)} → ${JSON.stringify(x.after)}`).join(' | ')}`);
    return c.json({ mode: 'apply', ...plan }, 200);
  } catch (e) { return c.json({ error: String(e) }, 500); }
});

// ENTSCHEIDUNG INHABER 08.11. (Weg B) Schritt 1: NUR LESEN — Käuferpreis (GetItem StartPrice) und Angebotsdaten (Offer pricingSummary)
// je SKU nebeneinander, OHNE Sperre zu setzen/aufzuheben und ohne Schreiben (anders als POST sell-prices-from-ebay). Zweck: prüfen, ob
// eBay nach Standort China den StartPrice brutto (×1,19) oder netto liefert.
// Beschreibung v4 (PR 292): Vorschau je Produkt, NUR LESEN — baut v3 oder v4 aus den aktuellen Produktfeldern,
// schreibt nichts, ruft eBay nicht auf (Rücknahme-Richtlinie wie beim Listen nur gelesen). Für Aufsicht/Design-Abnahme.
app.get('/products/:id/description-preview', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const version = c.req.query('version') === 'v4' ? 'v4' : 'v3';
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { fetchReturnTerms } = await import('./ebay');
    const { buildProductDescriptionForEbay } = await import('./ebay-description-builder');
    const electricSettings = await getElectricSettings();
    const built = buildProductDescriptionForEbay(product, { returnTerms: await fetchReturnTerms(), deliveryTimes: await loadDeliveryTimes(), weeeRegNr: electricSettings.weeeRegNr, version });
    if (c.req.query('format') === 'json') return c.json({ productId: id, version, nurLesen: true, violations: built.violations, origin: built.origin, html: built.html }, 200);
    return c.html(built.html);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

app.get('/products/:id/buyer-offer-prices', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (!product.ebayListingId) return c.json({ error: 'Produkt ist nicht bei eBay gelistet' }, 422);
    const { readEbaySellPrices } = await import('./ebay-price-readback');
    const { parseVariantGroupsJson } = await import('./price-monitor');
    const { getAccessToken, getInventoryItemGroupSkus, getItemBuyerPricesXml } = await import('./ebay');
    const { parseGetItemBuyerPrices, priceMismatches } = await import('../shared/ebay-buyer-price');
    const { isVariantProduct } = await import('../shared/variant-product');
    const { parseVariantSellPrices } = await import('../shared/pricing');
    let entries: Array<{ skuId: string; attrs?: Record<string, string>; price: number }> = [];
    try { const pv = product.variantPrices ? JSON.parse(product.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
    const token = await getAccessToken();
    const rb = await readEbaySellPrices({
      productId: id, groups: parseVariantGroupsJson(product.variants), entries: entries as never,
      isVariant: isVariantProduct(product.variants, product.variantPrices), appSellPrices: parseVariantSellPrices(product.variantSellPrices), appSellPrice: product.sellPrice,
      token, getGroupSkus: (g) => getInventoryItemGroupSkus(g, token),
      getBuyerPrices: async () => {
        const r = await getItemBuyerPricesXml(product.ebayListingId as string);
        if (r.httpStatus !== 200) return { isVariation: false, rows: [], error: `GetItem HTTP ${r.httpStatus}` };
        return parseGetItemBuyerPrices(r.xml);
      },
    });
    const mism = priceMismatches(rb.rows.map(r => ({ ...r, buyerPrice: r.ebayPrice, offerPrice: r.offerPrice ?? null })));
    return c.json({ productId: id, itemId: product.ebayListingId, nurLesen: true, ok: rb.ok,
      rows: rb.rows.map(r => ({ sku: r.sku, label: r.label, kaeuferpreisGetItem: r.ebayPrice, angebotsdatenOffer: r.offerPrice ?? null })),
      abweichungen: mism.length }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

app.post('/products/:id/sell-prices-from-ebay', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: { apply?: unknown; confirm?: unknown } = {};
  try { body = await c.req.json(); } catch { body = {}; }
  const apply = body.apply === true;
  if (apply && body.confirm !== true) return c.json({ error: 'confirm: true fehlt — es wird nichts geschrieben' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (product.ebayStatus !== 'listed' || !product.ebayListingId) return c.json({ error: 'Produkt ist nicht live bei eBay gelistet' }, 422);
    const { readEbaySellPrices, applyEbayPrices } = await import('./ebay-price-readback');
    const { parseVariantGroupsJson } = await import('./price-monitor');
    const { getAccessToken, getInventoryItemGroupSkus, getItemBuyerPricesXml } = await import('./ebay');
    const { parseGetItemBuyerPrices, priceMismatches } = await import('../shared/ebay-buyer-price');
    const { setPriceLock } = await import('./price-locks');
    const { isVariantProduct } = await import('../shared/variant-product');
    const { parseVariantSellPrices, serializeVariantSellPrices } = await import('../shared/pricing');
    let entries: Array<{ skuId: string; attrs?: Record<string, string>; price: number }> = [];
    try { const pv = product.variantPrices ? JSON.parse(product.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
    const appSellPrices = parseVariantSellPrices(product.variantSellPrices);
    const token = await getAccessToken();
    const rb = await readEbaySellPrices({
      productId: id, groups: parseVariantGroupsJson(product.variants), entries: entries as never,
      isVariant: isVariantProduct(product.variants, product.variantPrices), appSellPrices, appSellPrice: product.sellPrice,
      token, getGroupSkus: (g) => getInventoryItemGroupSkus(g, token),
      getBuyerPrices: async () => {
        const r = await getItemBuyerPricesXml(product.ebayListingId as string);
        if (r.httpStatus !== 200) return { isVariation: false, rows: [], error: `GetItem HTTP ${r.httpStatus}` };
        return parseGetItemBuyerPrices(r.xml);
      },
    });
    // K-011: Abweichung Käuferpreis ↔ Angebotsdaten → Sperre setzen; keine Abweichung (alles gelesen) → Sperre aufheben.
    const mism = priceMismatches(rb.rows.map(r => ({ ...r, buyerPrice: r.ebayPrice, offerPrice: r.offerPrice ?? null })));
    if (mism.length > 0) {
      await setPriceLock(id, { at: new Date().toISOString(), rows: mism.map(m => ({ sku: m.sku, label: m.label, buyerPrice: m.buyerPrice as number, offerPrice: m.offerPrice as number })) });
    } else if (rb.ok && rb.rows.every(r => r.offerPrice != null)) {
      await setPriceLock(id, null);
    }
    const lock = { locked: mism.length > 0, mismatches: mism.map(m => ({ sku: m.sku, label: m.label, buyerPrice: m.buyerPrice, offerPrice: m.offerPrice })) };
    if (!apply) return c.json({ mode: 'preview', ...rb, ...lock }, 200);
    if (!rb.ok) return c.json({ mode: 'apply', written: false, error: rb.reason ?? 'eBay-Preise nicht vollständig lesbar — nichts geschrieben', ...rb }, 422);
    if (rb.isVariant) {
      const next = applyEbayPrices(appSellPrices, rb.rows);
      await db.update(schema.products).set({
        variantSellPrices: serializeVariantSellPrices(Object.entries(next.variantSellPrices).map(([skuId, sellPrice]) => ({ skuId, sellPrice }))),
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.products.id, id));
      console.log(`[App-Preise←eBay] stele-${id}: ${next.changed.map(x => `${x.skuId} ${x.from ?? '–'}→${x.to}`).join(', ') || 'keine Änderung'}`);
      return c.json({ mode: 'apply', written: true, changed: next.changed, rows: rb.rows, ...lock }, 200);
    }
    const price = rb.rows[0].ebayPrice as number;
    await db.update(schema.products).set({ sellPrice: price, updatedAt: new Date().toISOString() }).where(eq(schema.products.id, id));
    console.log(`[App-Preise←eBay] stele-${id}: sellPrice ${product.sellPrice ?? '–'}→${price}`);
    return c.json({ mode: 'apply', written: true, changed: [{ skuId: null, from: product.sellPrice, to: price }], rows: rb.rows, ...lock }, 200);
  } catch (e) {
    console.error('[sell-prices-from-ebay]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// OFFEN 015 Schritt 6 / Inhaber 29.10. „Extra-Knopf“: Pflichtmerkmale VOR dem Listen prüfen — NUR LESEN (eBay-Taxonomie), nichts wird
// gespeichert oder an eBay gesendet. Gleiche Prüfung wie POST /ebay/list (findUnresolvedRequiredAspects, gleiche Eingaben aus
// shared/aspect-precheck-input.ts).
app.get('/products/:id/aspect-precheck', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { resolveListingCategory } = await import('../shared/listing-category');
    const cat = resolveListingCategory(product.ebayCategory, product.ebayCategory ? null : await suggestCategory(product.generatedTitle ?? product.title).catch(() => null));
    if (!cat.ok) return c.json({ ok: false, categoryId: null, categoryFromProduct: false, missing: [], editable: [], error: cat.error }, 200); // OFFEN 020
    const categoryId = cat.categoryId;
    const { aspectPrecheckInput } = await import('../shared/aspect-precheck-input');
    const inp = aspectPrecheckInput(product);
    const precheck = await findUnresolvedRequiredAspects(inp.specs, categoryId, inp.manualAspects, inp.variantAttrsList, inp.variantGroups, inp.titleSources);
    if (precheck.fetchFailed) {
      const fetchError = getLastAspectFetchError(categoryId);
      return c.json({ ok: false, categoryId, fetchFailed: true, error: `eBay-Pflichtmerkmale nicht abrufbar${fetchError ? ` (${fetchError})` : ''}` }, 502);
    }
    return c.json({ ok: precheck.unresolved.length === 0, categoryId, categoryFromProduct: !!product.ebayCategory, missing: precheck.unresolved, editable: filterEditableAspectNames(precheck.unresolved) }, 200);
  } catch (e) {
    console.error('[aspect-precheck]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// ─── OFFEN 030: Lieferzeiten je Herkunft (app_settings "delivery_times", KEINE Migration) ───────────
// Nur China hat einen Startwert (7–12 Werktage, Inhaber 09:00). EU/Deutschland bleiben leer, bis ein echter Wert
// eingetragen ist — dann zeigt die Fußzeile den neutralen Satz (Inhaber 17:45: keine geratene Zahl).
app.get('/settings/delivery-times', async (c) => {
  try {
    return c.json({ times: await loadDeliveryTimes() }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});
app.put('/settings/delivery-times', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { times?: Record<string, unknown> };
    const { parseDeliveryTimes } = await import('../shared/listing-origin');
    const raw = JSON.stringify(body.times ?? {});
    const parsed = parseDeliveryTimes(raw);
    const { db } = await import('../db/index');
    const { appSettings } = await import('../db/schema');
    const now = new Date().toISOString();
    const value = JSON.stringify(parsed);
    await db.insert(appSettings).values({ key: 'delivery_times', value, updatedAt: now })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
    return c.json({ ok: true, times: parsed }, 200);
  } catch (e) {
    return c.json({ ok: false, error: String(e) }, 500);
  }
});

// ─── OFFEN 030 Teil 2: Lagerorte je Herkunft (app_settings "origin_locations", KEINE Migration) ─────────────
// Nur Orte, die der Lieferant wirklich nennt. China ohne Eintrag → Standardort Shenzhen, Guangdong ("Ort geschätzt", OFFEN 030 1b).
app.get('/settings/origin-locations', async (c) => {
  try {
    return c.json({ locations: await loadOriginLocations() }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});
app.put('/settings/origin-locations', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { locations?: Record<string, unknown> };
    const { parseOriginLocations } = await import('../shared/origin-shipping');
    const parsed = parseOriginLocations(JSON.stringify(body.locations ?? {}));
    const { db } = await import('../db/index');
    const { appSettings } = await import('../db/schema');
    const now = new Date().toISOString();
    const value = JSON.stringify(parsed);
    await db.insert(appSettings).values({ key: 'origin_locations', value, updatedAt: now })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
    return c.json({ ok: true, locations: parsed }, 200);
  } catch (e) {
    return c.json({ ok: false, error: String(e) }, 500);
  }
});

// OFFEN 030 Teil 2 + ANTWORT AUFSICHT 21:30 Punkt 3b: NUR LESEN — Versandrichtlinien des Kontos und welche je Herkunft zugeordnet würde.
app.get('/ebay/fulfillment-policies', async (c) => {
  try {
    const { fetchFulfillmentPolicies } = await import('./ebay');
    const { resolveFulfillmentPolicy, POLICY_NAME_CN, POLICY_NAME_DE, POLICY_NAME_EU } = await import('../shared/origin-shipping');
    const policies = await fetchFulfillmentPolicies();
    const cn = resolveFulfillmentPolicy({ kind: 'CN', label: 'China', mixed: false, perVariant: [] }, policies);
    const de = resolveFulfillmentPolicy({ kind: 'DE', label: 'Germany', mixed: false, perVariant: [] }, policies);
    const eu = resolveFulfillmentPolicy({ kind: 'EU', label: 'Poland', mixed: false, perVariant: [] }, policies);
    return c.json({
      policies,
      mapping: {
        CN: cn.ok ? { name: POLICY_NAME_CN, id: cn.value.id } : { name: POLICY_NAME_CN, error: cn.error },
        DE: de.ok ? { name: POLICY_NAME_DE, id: de.value.id } : { name: POLICY_NAME_DE, error: de.error },
        EU: eu.ok ? { name: POLICY_NAME_EU, id: eu.value.id } : { name: POLICY_NAME_EU, error: eu.error },
      },
    }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 502);
  }
});

// OFFEN 030 Punkt 5 + NACHTRAG Punkt 3: Ampel Standort/Lieferzeit für EIN Produkt. NUR LESEN (Offer, Richtlinien, Browse-Schätzung).
app.get('/ebay/origin-check/:id', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'id fehlt' }, 400);
  try {
    const { db } = await import('../db/index');
    const schema = await import('../db/schema');
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { originAmpel, compareDeliveryEstimate } = await import('../shared/origin-shipping');
    const { fetchFulfillmentPolicies, readOfferShipping, readDeliveryEstimate } = await import('./ebay');
    const origin = originOfProduct(product);
    const deliveryTimes = await loadDeliveryTimes();
    const policies = await fetchFulfillmentPolicies().catch(() => null);
    const listed = !!product.ebayListingId;
    const live = listed ? await readOfferShipping(product.variants && product.variants !== '[]' ? `stele-${id}-GROUP` : `stele-${id}`, fetch, undefined, product.ebayListingId).catch(() => null) : null;
    const ampel = originAmpel({ origin, locations: await loadOriginLocations(), policies, deliveryTimes, live });
    const estimate = listed ? await readDeliveryEstimate(product.ebayListingId!).catch(() => null) : null;
    const lieferzeit = listed
      ? compareDeliveryEstimate(deliveryTimeFor(origin, deliveryTimes), estimate, new Date().toISOString())
      : { color: 'grey' as const, footer: null, ebay: null, text: 'noch nicht gelistet — eBay-Schätzung erst nach dem Listen' };
    return c.json({ productId: id, herkunft: origin.mixed ? 'gemischt' : (origin.label || 'unbekannt'), live, standort: ampel.standort, standortText: ampel.standortText, blockError: ampel.blockError, deliveryTime: ampel.deliveryTime, lieferzeit }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 500);
  }
});

// OFFEN 030 Punkt 4a: Bestandsliste der Live-Angebote — stele-Nr · heutiger Lagerort/Richtlinie (gelesen) · Herkunft · neuer Lagerort/Richtlinie.
// NUR LESEN. Umgestellt wird hier nichts (erst nach "ja Standort Bestand").
app.get('/ebay/origin-inventory', async (c) => {
  try {
    const { db } = await import('../db/index');
    const schema = await import('../db/schema');
    const { inventoryRow } = await import('../shared/origin-shipping');
    const { fetchFulfillmentPolicies, readOfferShipping, getAllSellerListings } = await import('./ebay');
    const [listings, policies, locations] = await Promise.all([getAllSellerListings(), fetchFulfillmentPolicies(), loadOriginLocations()]);
    const products = await db.select({ id: schema.products.id, ebayListingId: schema.products.ebayListingId, shipsFrom: schema.products.shipsFrom, variantPrices: schema.products.variantPrices }).from(schema.products).all();
    const byItem = new Map(products.filter(p => p.ebayListingId).map(p => [p.ebayListingId!, p]));
    // Fund 05.11.: nacheinander > 10 s (Bun idleTimeout) → Render 502. Darum Lesungen gleichzeitig (shared/map-limit.ts).
    const { mapLimit } = await import('../shared/map-limit');
    const { getAccessToken } = await import('./ebay');
    const token = await getAccessToken();
    // 05.11. 21:01 live: 10,9 s bei 8 parallel (knapp über Bun-idleTimeout 10 s) → 12 parallel.
    const rows = await mapLimit(listings, 12, async (l) => {
      const p = byItem.get(l.itemId);
      if (!p) return { steleNr: '–', itemId: l.itemId, herkunft: 'nicht in der App', heuteLagerort: 'nicht gelesen', neuerLagerort: '–', heuteRichtlinie: 'nicht gelesen', neueRichtlinie: '–', umstellungNoetig: null };
      const live = await readOfferShipping(l.sku || `stele-${p.id}`, fetch, token, l.itemId).catch(() => null);
      return inventoryRow({ productId: p.id, itemId: l.itemId, origin: originOfProduct(p), locations, policies, live });
    });
    return c.json({ total: rows.length, rows }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 502);
  }
});

// ─── OFFEN 030 Punkt 4b: Bestand umstellen („ja Standort Bestand“) ────────────────────────────────────────────
// POST {confirm?, freigabe?, itemIds?}: läuft im HINTERGRUND (44 Angebote > 10 s Bun-idleTimeout, Fund #270), Ergebnis in app_settings
// "origin_switch_last", lesbar mit GET. Ohne confirm: nur Vorschau. Schreiben NUR mit confirm: true UND freigabe: "ja Standort Bestand".
// Geändert werden je Offer NUR Lagerort + Versandrichtlinie (Menge folgt dem Lager); keine Preise, kein Titel, keine Beschreibung.
const ORIGIN_SWITCH_KEY = 'origin_switch_last';
let originSwitchRunning = false;
app.get('/ebay/origin-inventory/switch', async (c) => {
  const { db } = await import('../db/index');
  const { appSettings } = await import('../db/schema');
  const row = await db.select().from(appSettings).where(eq(appSettings.key, ORIGIN_SWITCH_KEY)).get();
  let last: unknown = null;
  try { last = row?.value ? JSON.parse(row.value) : null; } catch { last = null; }
  return c.json({ laeuft: originSwitchRunning, letzterLauf: last }, 200);
});
app.post('/ebay/origin-inventory/switch', async (c) => {
  let body: { confirm?: unknown; freigabe?: unknown; itemIds?: unknown } = {};
  try { body = await c.req.json(); } catch { body = {}; }
  const confirm = body.confirm === true;
  if (confirm && body.freigabe !== 'ja Standort Bestand') return c.json({ error: 'Schreiben nur mit freigabe: "ja Standort Bestand" (Inhaber) — nichts gestartet' }, 400);
  if (body.itemIds !== undefined && !(Array.isArray(body.itemIds) && body.itemIds.every(x => typeof x === 'string' && /^\d{9,15}$/.test(x)))) return c.json({ error: '"itemIds" muss eine Liste von eBay-Nummern sein' }, 400);
  if (originSwitchRunning) return c.json({ error: 'Umstellung läuft schon — Ergebnis mit GET abwarten' }, 409);
  originSwitchRunning = true;
  const only = Array.isArray(body.itemIds) ? new Set(body.itemIds as string[]) : null;
  void (async () => {
    const startedAt = new Date().toISOString();
    let result: unknown;
    try {
      const { db } = await import('../db/index');
      const schema = await import('../db/schema');
      const ebay = await import('./ebay');
      const { applyOfferQuantity } = await import('../shared/offer-quantity');
      const { runOriginSwitch } = await import('./origin-switch');
      const token = await ebay.getAccessToken();
      const BASE = process.env.EBAY_SANDBOX === 'true' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
      const auth = { 'Authorization': `Bearer ${token}` };
      const [listings, policies, locations] = await Promise.all([ebay.getAllSellerListings(), ebay.fetchFulfillmentPolicies(), loadOriginLocations()]);
      const products = await db.select({ id: schema.products.id, ebayListingId: schema.products.ebayListingId, shipsFrom: schema.products.shipsFrom, variantPrices: schema.products.variantPrices }).from(schema.products).all();
      const byItem = new Map(products.filter(p => p.ebayListingId).map(p => [p.ebayListingId!, p]));
      const input = listings.filter(l => !only || only.has(l.itemId)).map(l => {
        const p = byItem.get(l.itemId);
        return { itemId: l.itemId, sku: l.sku || (p ? `stele-${p.id}` : ''), productId: p?.id ?? null, origin: p ? originOfProduct(p) : null };
      });
      const rows = await runOriginSwitch(input, { confirm }, {
        policies, locations,
        readLive: (l) => ebay.readOfferShipping(l.sku, fetch, token, l.itemId),
        skusOf: async (sku) => sku.endsWith('-GROUP') ? ebay.getInventoryItemGroupSkus(sku, token) : [sku],
        offersOf: async (sku) => {
          const r = await fetch(`${BASE}/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}&marketplace_id=EBAY_DE`, { headers: auth });
          return r.ok ? ((await r.json()) as { offers?: never[] }).offers ?? [] : [];
        },
        getOffer: async (id) => {
          const r = await fetch(`${BASE}/sell/inventory/v1/offer/${id}`, { headers: auth });
          if (!r.ok) throw new Error(`GET offer/${id}: ${r.status} ${(await r.text()).slice(0, 200)}`);
          return await r.json() as Record<string, unknown>;
        },
        quantityOf: (sku) => ebay.getInventoryItemQuantity(sku, token),
        applyQuantity: (o, q) => { applyOfferQuantity(o, q); },
        putOffer: async (id, b) => {
          const r = await fetch(`${BASE}/sell/inventory/v1/offer/${id}`, { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json', 'Content-Language': 'de-DE' }, body: JSON.stringify(b) });
          return r.ok || r.status === 204 ? { ok: true } : { ok: false, error: `PUT offer/${id}: ${r.status} ${(await r.text()).slice(0, 300)}` };
        },
        ensureLocation: (spec) => ebay.ensureInventoryLocation(spec, fetch, token),
        // Befund 1 (Aufsicht PR 285): Käuferpreise je Angebot (GetItem) + K-011b-Sperre + Sperre setzen — wie setOfferAvailableQuantity.
        buyerPrices: async (itemId) => {
          const g = await ebay.getItemBuyerPricesXml(itemId);
          if (g.httpStatus !== 200) return null;
          const { parseGetItemBuyerPrices } = await import('../shared/ebay-buyer-price');
          const b = parseGetItemBuyerPrices(g.xml);
          if (b.error) return null;
          return b.isVariation ? { bySku: new Map(b.rows.map(r => [r.sku, r.price])), single: null } : { bySku: new Map(), single: b.rows[0]?.price ?? null };
        },
        priceLocked: (sku) => ebay.priceLockError(sku, 'Standort umstellen (PUT Offer)'),
        setLock: async (pid, row) => { const { setPriceLock } = await import('./price-locks'); await setPriceLock(pid, { at: new Date().toISOString(), rows: [{ sku: row.sku, label: row.sku, buyerPrice: row.buyerPrice, offerPrice: row.offerPrice }] }); },
      });
      for (const r of rows) if (r.status === 'umgestellt' || r.status === 'fehler') console.log(`[Standort Bestand] ${r.steleNr} ${r.itemId}: ${r.status} ${r.vorher.lagerort ?? '–'} → ${r.ziel?.locationKey ?? '–'}${r.nachher ? ` (zurückgelesen: ${r.nachher.stimmt ? 'stimmt' : 'STIMMT NICHT'})` : ''}${r.grund ? ` — ${r.grund}` : ''}`);
      const count = (s: string) => rows.filter(r => r.status === s).length;
      result = { modus: confirm ? 'umstellen' : 'vorschau', startedAt, finishedAt: new Date().toISOString(), total: rows.length,
        umgestellt: count('umgestellt'), schonRichtig: count('schon richtig'), vorschau: count('vorschau'), uebersprungen: count('übersprungen'), fehler: count('fehler'), rows };
    } catch (e) {
      result = { modus: confirm ? 'umstellen' : 'vorschau', startedAt, finishedAt: new Date().toISOString(), error: String(e) };
      console.error('[Standort Bestand]', e);
    } finally {
      try {
        const { db } = await import('../db/index');
        const { appSettings } = await import('../db/schema');
        const value = JSON.stringify(result ?? null); const now = new Date().toISOString();
        await db.insert(appSettings).values({ key: ORIGIN_SWITCH_KEY, value, updatedAt: now }).onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: now } });
      } catch (e) { console.warn('[Standort Bestand] Ergebnis nicht gespeichert:', e); }
      originSwitchRunning = false;
    }
  })();
  return c.json({ gestartet: true, modus: confirm ? 'umstellen' : 'vorschau', hinweis: 'Ergebnis mit GET /api/ebay/origin-inventory/switch lesen' }, 202);
});

// ─── OFFEN 030 Weg B (ENTSCHEIDUNG Inhaber 04.11.2026 21:56): 2 Versandrichtlinien je Herkunft per Knopf ──────────
// GET = nur lesen (gibt es "Versand aus China" / "Versand aus EU-Lager" schon?). POST = SCHREIBT ins eBay-Konto, nur mit
// confirm: true, Bearbeitungszeit Pflicht (kein Standard), Service aus der erlaubten Liste, nie doppelt, nie überschreiben.
app.get('/ebay/origin-policies', async (c) => {
  try {
    const { fetchFulfillmentPolicies } = await import('./ebay');
    const fp = await import('../shared/fulfillment-policy');
    const policies = await fetchFulfillmentPolicies();
    const status = (['CN', 'EU'] as const).map(origin => {
      const hits = fp.policiesNamed(fp.policyName(origin), policies);
      return { origin, name: fp.policyName(origin), existing: hits, services: fp.servicesFor(origin) };
    });
    return c.json({ status, allowedHandlingDays: fp.ALLOWED_HANDLING_DAYS }, 200);
  } catch (e) {
    return c.json({ error: String(e) }, 502);
  }
});
app.post('/ebay/origin-policies/create', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    if (body.confirm !== true) return c.json({ ok: false, error: 'Nicht bestätigt (confirm: true fehlt) — nichts angelegt.' }, 400);
    const { fetchFulfillmentPolicies, createFulfillmentPolicy } = await import('./ebay');
    const { checkCreatePolicyRequest } = await import('../shared/fulfillment-policy');
    // Frisch lesen, damit ein zweiter Klick / ein paralleler Klick nie eine Dublette anlegt.
    const existing = await fetchFulfillmentPolicies();
    const checked = checkCreatePolicyRequest(body, existing);
    if (!checked.ok) return c.json({ ok: false, error: checked.error }, 400);
    const created = await createFulfillmentPolicy(checked.value);
    return c.json({ ok: true, ...created, handlingDays: checked.value.handlingDays, serviceCode: checked.value.serviceCode }, 200);
  } catch (e) {
    return c.json({ ok: false, error: String(e instanceof Error ? e.message : e) }, 502);
  }
});

// OFFEN 026: NUR LESEN (eBay-Taxonomie) — Merkmale einer Kategorie, die für Variantenachsen zählen (Pflicht, Größe/Size, Farbe),
// mit Modus, Variation-fähig und erlaubten Werten. Ohne Kategorie-ID mit ?title=… über eBays Kategorievorschlag. Nichts wird gespeichert.
app.get('/ebay/category-axis-aspects', async (c) => {
  try {
    let categoryId = (c.req.query('categoryId') ?? '').trim();
    const title = (c.req.query('title') ?? '').trim();
    if (!/^\d+$/.test(categoryId)) {
      if (!title) return c.json({ error: 'categoryId (Zahl) oder title fehlt' }, 400);
      const s = await suggestCategory(title).catch(() => null);
      if (!s) return c.json({ error: 'eBay-Kategorievorschlag leer' }, 502);
      categoryId = s;
    }
    const { getCategoryAxisAspects } = await import('./ebay');
    const map = await getCategoryAxisAspects(categoryId);
    if (!map) return c.json({ ok: false, categoryId, error: `eBay-Merkmale nicht abrufbar${getLastAspectFetchError(categoryId) ? ` (${getLastAspectFetchError(categoryId)})` : ''}` }, 502);
    const aspects = Object.entries(map)
      .filter(([n, a]) => a.required || /größe|size|farbe/i.test(n))
      .map(([name, a]) => ({ name, required: !!a.required, mode: a.mode ?? null, variationEnabled: a.variationEnabled ?? null, values: a.allowedValues }));
    return c.json({ ok: true, categoryId, aspects }, 200);
  } catch (e) {
    console.error('[category-axis-aspects]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// OFFEN 018 / ENTSCHEIDUNG 018 (Inhaber „W5“): gelistete Produkte je Anzeige mit festem Satz (Standard 5 %) in die laufende
// Kosten-pro-Verkauf-Kampagne (Marketing API). Ohne confirm: Vorschau. Mit {confirm:true}: senden, danach products.adRate = Satz
// NUR für erfolgreich aufgenommene Angebote. Preise werden NICHT geändert.
app.post('/ebay/campaign-ads', async (c) => {
  let body: { productIds?: unknown; bidPercentage?: unknown; campaignId?: unknown; confirm?: unknown } = {};
  try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
  const ids = Array.isArray(body.productIds) ? body.productIds.filter((x): x is number => Number.isInteger(x) && (x as number) > 0) : [];
  if (ids.length === 0 || ids.length > 30) return c.json({ error: '"productIds" (1–30) fehlt' }, 400);
  const pct = typeof body.bidPercentage === 'number' ? body.bidPercentage : 5;
  try {
    const { bidText } = await import('../shared/campaign-ads');
    bidText(pct);
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const p = schema.products;
    const rows = await db.select({ id: p.id, ebayListingId: p.ebayListingId, ebayStatus: p.ebayStatus, adRate: p.adRate }).from(p).where(inArray(p.id, ids)).all();
    const listed = rows.filter(r => r.ebayStatus === 'listed' && r.ebayListingId);
    const skipped = ids.filter(id => !listed.some(r => r.id === id));
    if (body.confirm !== true) return c.json({ mode: 'preview', bidPercentage: pct, send: listed.map(r => ({ productId: r.id, listingId: r.ebayListingId, appAdRate: r.adRate })), skipped }, 200);
    const { sendCampaignAds } = await import('./campaign-ads');
    const res = await sendCampaignAds(listed.map(r => r.ebayListingId as string), pct, typeof body.campaignId === 'string' ? body.campaignId : null);
    const okIds = new Set(res.results.filter(r => r.ok).map(r => r.listingId));
    for (const r of listed) if (okIds.has(r.ebayListingId as string)) {
      await db.update(p).set({ adRate: pct, updatedAt: new Date().toISOString() }).where(eq(p.id, r.id));
    }
    return c.json({ mode: 'sent', bidPercentage: pct, campaignId: res.campaignId, ok: res.ok, error: res.error, results: res.results.map(x => ({ ...x, productId: listed.find(r => r.ebayListingId === x.listingId)?.id ?? null })), skipped }, res.ok ? 200 : 207);
  } catch (e) {
    console.error('[campaign-ads]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// K-011: Sperren lesen (für die Warnung "eBay-Preise uneinheitlich" in Listings/Produkte).
app.get('/ebay-price-locks', async (c) => {
  try { const { getPriceLocks } = await import('./price-locks'); return c.json({ locks: await getPriceLocks() }, 200); }
  catch (e) { console.error('[ebay-price-locks]', e); return c.json({ error: String(e) }, 500); }
});

// K-011 Punkt 4: "Angebotsdaten an Käuferpreis angleichen" — NUR auf Inhaber-Klick ({confirm:true}). Schreibt je abweichender Variante den
// gelesenen KÄUFERPREIS in die Inventory-Angebotsdaten (updateOfferPriceBySku: GET → Preis ersetzen → PUT volles Offer). Für Käufer ändert
// sich nichts (gleicher Preis). Danach zurücklesen: beide gleich → Sperre aufgehoben. Ohne confirm: nur Vorschau.
app.post('/products/:id/align-offers-to-buyer-price', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: { confirm?: unknown } = {};
  try { body = await c.req.json(); } catch { body = {}; }
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (product.ebayStatus !== 'listed' || !product.ebayListingId) return c.json({ error: 'Produkt ist nicht live bei eBay gelistet' }, 422);
    const { getAccessToken, getItemBuyerPricesXml } = await import('./ebay');
    const { parseGetItemBuyerPrices, PRICE_MISMATCH_TOLERANCE_EUR } = await import('../shared/ebay-buyer-price');
    const { readOfferPrice } = await import('./ebay-price-readback');
    const { updateOfferPriceBySku } = await import('./price-monitor');
    const { setPriceLock } = await import('./price-locks');
    const token = await getAccessToken();
    const readAll = async () => {
      const g = await getItemBuyerPricesXml(product.ebayListingId as string);
      const buyer = parseGetItemBuyerPrices(g.xml);
      if (g.httpStatus !== 200 || buyer.error) throw new Error(`Käuferpreis nicht lesbar: ${buyer.error ?? 'HTTP ' + g.httpStatus}`);
      const rows: Array<{ sku: string; buyerPrice: number; offerPrice: number | null; error?: string }> = [];
      for (const b of buyer.rows) {
        const sku = b.sku || `stele-${id}`;
        const o = await readOfferPrice(sku, token);
        rows.push({ sku, buyerPrice: b.price, offerPrice: o.price, error: o.error });
      }
      return rows;
    };
    const before = await readAll();
    const todo = before.filter(r => r.offerPrice != null && Math.abs(r.buyerPrice - r.offerPrice) > PRICE_MISMATCH_TOLERANCE_EUR + 1e-9);
    if (body.confirm !== true) return c.json({ mode: 'preview', rows: before, willAlign: todo }, 200);
    const results: Array<{ sku: string; to: number; ok: boolean; error?: string }> = [];
    for (const r of todo) {
      const res = await updateOfferPriceBySku(r.sku, r.buyerPrice, token, fetch, false, { bypassPriceLock: true });
      results.push({ sku: r.sku, to: r.buyerPrice, ok: res.ok, error: res.error });
      console.log(`[K-011] stele-${id} ${r.sku}: Angebotsdaten ${r.offerPrice} → ${r.buyerPrice} (Käuferpreis) ${res.ok ? 'OK' : 'FEHLER ' + (res.error ?? '')}`);
    }
    const after = await readAll();
    const still = after.filter(r => r.offerPrice == null || Math.abs(r.buyerPrice - r.offerPrice) > PRICE_MISMATCH_TOLERANCE_EUR + 1e-9);
    if (still.length === 0) await setPriceLock(id, null);
    else await setPriceLock(id, { at: new Date().toISOString(), rows: still.filter(r => r.offerPrice != null).map(r => ({ sku: r.sku, label: r.sku, buyerPrice: r.buyerPrice, offerPrice: r.offerPrice as number })) });
    return c.json({ mode: 'apply', results, after, locked: still.length > 0 }, 200);
  } catch (e) {
    console.error('[align-offers-to-buyer-price]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// AUFTRAG Kalkulator an 7 App – 162/208 (09.11.2026 07:00): "Käuferpreis auf Angebotsdaten heben" — Gegenstück zu "Angleichen".
// GET = NUR LESEN (Plan je SKU mit Grund). POST = SCHREIBT den sichtbaren Käuferpreis bei eBay (Trading ReviseInventoryStatus), NUR mit
// {confirm:true}; ohne confirm passiert nichts. Regeln (a) Offer > Käufer, (b) Offer == Zielpreis der App ± 0,01, (c) Sprung ≤ 15 %:
// shared/kaeuferpreis-heben.ts. Danach GetItem zurücklesen; nur bestätigte SKUs → variant_sell_prices / sellPrice; Sperre nur aufheben,
// wenn alle gleich. Keine Migration, normaler Preislauf unverändert.
async function raiseBuyerPriceContext(id: number) {
  const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
  const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
  if (!product) return { error: 'Produkt nicht gefunden', status: 404 as const };
  if (product.ebayStatus !== 'listed' || !product.ebayListingId) return { error: 'Produkt ist nicht live bei eBay gelistet', status: 422 as const };
  const { readEbaySellPrices } = await import('./ebay-price-readback');
  const { parseVariantGroupsJson } = await import('./price-monitor');
  const { getAccessToken, getInventoryItemGroupSkus, getItemBuyerPricesXml } = await import('./ebay');
  const { parseGetItemBuyerPrices } = await import('../shared/ebay-buyer-price');
  const { isVariantProduct } = await import('../shared/variant-product');
  const { parseVariantSellPrices } = await import('../shared/pricing');
  const { planTierReprice } = await import('../shared/tier-reprice');
  const { productTarget } = await import('../shared/target-margin-bulk');
  const { resolvePriceHolds, SINGLE_ITEM_HOLD_KEY } = await import('../shared/price-hold');
  const { getPriceHolds } = await import('./price-holds');
  const { targetVkFor } = await import('../shared/kaeuferpreis-heben');
  const groups = parseVariantGroupsJson(product.variants);
  // Zielpreis der App: DIESELBE Rechnung wie Stufenwechsel/"Erwartet" (planTierReprice, Ziel des Produkts, Dubletten zusammengelegt).
  const tierPlan = planTierReprice(product, productTarget(product), groups);
  const held = resolvePriceHolds(product, (await getPriceHolds().catch((): Awaited<ReturnType<typeof getPriceHolds>> => ({})))[String(id)]).heldKeys;
  let entries: Array<{ skuId: string; attrs?: Record<string, string>; price: number }> = [];
  try { const pv = product.variantPrices ? JSON.parse(product.variantPrices) : []; entries = Array.isArray(pv) ? pv : []; } catch { entries = []; }
  const token = await getAccessToken();
  const readRows = async () => {
    const rb = await readEbaySellPrices({
      productId: id, groups, entries: entries as never,
      isVariant: isVariantProduct(product.variants, product.variantPrices), appSellPrices: parseVariantSellPrices(product.variantSellPrices), appSellPrice: product.sellPrice,
      token, getGroupSkus: (g) => getInventoryItemGroupSkus(g, token),
      getBuyerPrices: async () => {
        const r = await getItemBuyerPricesXml(product.ebayListingId as string);
        if (r.httpStatus !== 200) return { isVariation: false, rows: [], error: `GetItem HTTP ${r.httpStatus}` };
        return parseGetItemBuyerPrices(r.xml);
      },
    });
    if (!rb.ok && rb.rows.length === 0) throw new Error(rb.reason ?? 'eBay-Preise nicht lesbar');
    return rb.rows.map(r => ({
      skuId: r.skuId, sku: r.sku, label: r.label, buyerPrice: r.ebayPrice, offerPrice: r.offerPrice ?? null,
      targetVk: targetVkFor(tierPlan, r.skuId), held: held.has(r.skuId ?? SINGLE_ITEM_HOLD_KEY),
    }));
  };
  return { product, readRows, db, schema };
}

// AUFTRAG 048 (Inhaber-Ja 12.11.2026 11:54, stele-208): Varianten-Angebot mit publish_by_inventory_item_group neu übernehmen, damit der
// Artikelstandort dem Lagerort der Offers folgt. GET = Vorschau (nur lesen), POST {confirm:true} = publish + Rücklesen. Prüfregeln in
// shared/republish-group.ts (gleicher Lagerort an allen Offers, kein Preis-Unterschied Käufer ↔ Angebotsdaten).
async function republishContext(id: number) {
  const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
  const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id)).limit(1);
  if (!product) return { error: 'Produkt nicht gefunden', status: 404 as const };
  const { isVariantProduct } = await import('../shared/variant-product');
  const { planRepublish } = await import('../shared/republish-group');
  const { getAccessToken, getInventoryItemGroupSkus, getItemBuyerPricesXml, EBAY_API_BASE_URL } = await import('./ebay');
  const { parseGetItemBuyerPrices } = await import('../shared/ebay-buyer-price');
  const { parseGetItemShipping } = await import('../shared/origin-shipping');
  const { mapLimit } = await import('../shared/map-limit');
  const isVariant = isVariantProduct(product.variants, product.variantPrices);
  const listingId = product.ebayListingId ?? null;
  let offers: Array<{ sku: string; merchantLocationKey: string | null; offerPrice: number | null; buyerPrice: number | null }> = [];
  let liveLocation: string | null = null;
  if (product.ebayStatus === 'listed' && listingId && isVariant) {
    const token = await getAccessToken();
    const gi = await getItemBuyerPricesXml(listingId);
    const buyer = gi.httpStatus === 200 ? parseGetItemBuyerPrices(gi.xml) : { rows: [] as Array<{ sku: string; price: number }> };
    liveLocation = gi.httpStatus === 200 ? (parseGetItemShipping(gi.xml)?.locationText ?? null) : null;
    const buyerBySku = new Map(buyer.rows.map(b => [b.sku, b.price]));
    const skus = await getInventoryItemGroupSkus(`stele-${id}-GROUP`, token).catch(() => [] as string[]);
    offers = await mapLimit(skus, 8, async (sku) => {
      const res = await fetch(`${EBAY_API_BASE_URL}/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}&marketplace_id=EBAY_DE`, { headers: { Authorization: `Bearer ${token}` } });
      const data = res.ok ? await res.json() as { offers?: Array<{ merchantLocationKey?: string; pricingSummary?: { price?: { value?: string } }; listing?: { listingId?: string } }> } : { offers: [] };
      const o = (data.offers ?? []).find(x => x.listing?.listingId === listingId) ?? null;
      const price = o ? parseFloat(String(o.pricingSummary?.price?.value ?? '')) : NaN;
      return { sku, merchantLocationKey: o?.merchantLocationKey ?? null, offerPrice: Number.isFinite(price) ? price : null, buyerPrice: buyerBySku.get(sku) ?? null };
    });
  }
  const plan = planRepublish({ productId: id, ebayStatus: product.ebayStatus ?? null, ebayListingId: listingId, isVariant, offers, liveLocation });
  return { product, plan };
}

// Fix 208: NUR LESEN – Offer-Status je SKU (Gruppe bzw. Einzel-SKU) + Entscheidung, ob vor dem nächsten publish ein withdraw käme.
// 050 P4: Pflicht-Daten-Vorschlag statt Stopp — NUR LESEN. Material/Maße aus eBay-Konkurrenzangeboten (Browse API, mind. 2 gleiche
// Angaben), Hersteller-PLZ aus Herstellerangabe bzw. Stadt-PLZ-Verzeichnis. Gespeichert wird erst, wenn der Einsteller „Übernehmen“ klickt
// (PATCH /products/:id pflichtDaten mit Quelle e bzw. gpsrMfrCity). Regeln: shared/pflicht-vorschlag.ts.
app.get('/products/:id/pflicht-vorschlag', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [p] = await db.select().from(schema.products).where(eq(schema.products.id, id));
    if (!p) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { plzVorschlag, konkurrenzVorschlaege, aspectsFromBrowseItem } = await import('../shared/pflicht-vorschlag');
    const j = <T,>(s: string | null | undefined, fb: T): T => { try { const v = JSON.parse(s ?? 'null'); return (v ?? fb) as T; } catch { return fb; } };
    const resolved = resolvePflichtDaten({
      productId: id, title: p.generatedTitle ?? p.title, specs: j<Record<string, string>>(p.specs, {}),
      variants: (() => { const v = j<unknown[]>(p.variants, []); return Array.isArray(v) && v.length > 0 && typeof v[0] === 'object' ? v as VariantGroup[] : []; })(),
      variantPrices: (() => { const v = j<unknown>(p.variantPrices, []); return Array.isArray(v) ? v as Array<{ skuId?: string; attrs?: Record<string, string> }> : []; })(),
      material: p.material, materialSource: j<{ source?: string; location?: string } | null>(p.materialSource, null),
      usePurpose: p.usePurpose, usageNote: p.usageNote, variantDetails: readVariantDetails(p.variantDetails),
      manualAspects: j<Record<string, string> | null>(p.manualAspects, null), pflichtDaten: readPflichtDaten(p.pflichtDaten),
    });
    const fehlt = { material: resolved.ampel.missing.includes('Material'), masse: resolved.ampel.missing.includes('Maße') };
    const plz = plzVorschlag({ gpsrMfrCity: p.gpsrMfrCity, gpsrMfrAddress: p.gpsrMfrAddress, gpsrRaw: p.gpsrRaw });
    let konkurrenz: Array<{ itemId: string; title: string }> = [];
    let vorschlaege: ReturnType<typeof konkurrenzVorschlaege> = [];
    let ebayFehler: string | null = null;
    if (fehlt.material || fehlt.masse) {
      try {
        const { getAppToken } = await import('./ebay');
        const token = await getAppToken();
        const BASE = process.env.EBAY_SANDBOX === 'true' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
        const headers = { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_DE', 'Accept-Language': 'de-DE' };
        const q = (p.generatedTitle ?? p.title ?? '').split(/\s+/).slice(0, 6).join(' ');
        const cat = p.ebayCategory ? `&category_ids=${encodeURIComponent(p.ebayCategory)}` : '';
        const sr = await fetch(`${BASE}/buy/browse/v1/item_summary/search?q=${encodeURIComponent(q)}${cat}&limit=8`, { headers });
        if (!sr.ok) throw new Error(`Suche ${sr.status}`);
        const sj = await sr.json() as { itemSummaries?: Array<{ itemId: string; legacyItemId?: string; title?: string }> };
        const items = (sj.itemSummaries ?? []).slice(0, 6);
        const comps = [];
        for (const it of items) {
          const ir = await fetch(`${BASE}/buy/browse/v1/item/${encodeURIComponent(it.itemId)}`, { headers });
          if (!ir.ok) continue;
          const ij = await ir.json();
          const itemId = it.legacyItemId ?? it.itemId;
          comps.push({ itemId, aspects: aspectsFromBrowseItem(ij) });
          konkurrenz.push({ itemId, title: (it.title ?? '').slice(0, 80) });
        }
        vorschlaege = konkurrenzVorschlaege(comps, fehlt);
      } catch (e) { ebayFehler = String(e); }
    }
    // Maße mit einem Klick speicherbar nur bei EINER Einheit (ohne Varianten-Maße) und lesbarem Maß — sonst nur Hinweis.
    let masseSpeicherbar: { key: string; measure: Record<string, unknown> } | null = null;
    const mv = vorschlaege.find(v => v.feld === 'masse');
    if (mv) {
      const { unitsOf, parseMeasureText } = await import('../shared/pflicht-daten');
      const units = unitsOf({ variants: j<VariantGroup[]>(p.variants, []), variantPrices: j<Array<{ skuId?: string; attrs?: Record<string, string> }>>(p.variantPrices, []) });
      const parsed = parseMeasureText(mv.wert);
      if (units.length === 1 && parsed) masseSpeicherbar = { key: units[0].key, measure: { ...parsed, text: mv.wert, source: 'e', location: `eBay-Angebote ${mv.quellen.join(', ')}`.slice(0, 200) } };
    }
    return c.json({ nurLesen: true, productId: id, fehlt, plz, vorschlaege, masseSpeicherbar, konkurrenz, ebayFehler }, 200);
  } catch (e) {
    console.error('[pflicht-vorschlag]', e);
    return c.json({ error: String(e) }, 500);
  }
});

app.get('/products/:id/offer-status', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { getAccessToken: tok, readOfferStatus } = await import('./ebay');
    const { decideRelistWithdraw } = await import('../shared/relist-guard');
    const token = await tok();
    const isVariant = isVariantProduct(product.variants, product.variantPrices);
    const read = await readOfferStatus(isVariant ? `stele-${id}-GROUP` : `stele-${id}`, token);
    const activeListingId = product.ebayStatus === 'listed' ? (product.ebayListingId ?? null) : null;
    const offers = read.rows.filter(r => r.offerId).map(r => ({ sku: r.sku, offerId: r.offerId as string, status: r.status, listingId: r.listingId, listingStatus: r.listingStatus }));
    const decision = decideRelistWithdraw({ offers, activeListingId });
    return c.json({ nurLesen: true, productId: id, ebayStatus: product.ebayStatus ?? null, ebayListingId: product.ebayListingId ?? null, activeListingId, isVariant, groupKey: read.groupKey, skus: read.skus, offers: read.rows, beimListen: decision }, 200);
  } catch (e) {
    console.error('[offer-status GET]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// 050 P2: Lieferant tauschen (Anlass stele-251, 224 TIEFBLAU). Das eBay-Angebot bleibt (gleiche eBay-SKUs über displayValues).
// GET = nur lesen: neues AliExpress-Angebot (DS API) + Vorschlag + Vorschau. POST = schreibt NUR products (aliexpressItemId, sourceUrl,
// variantPrices, variantSellPrices, Kassen-Faktor zurück) und verschiebt „Preis halten“ auf die neuen skuIds. Nichts an eBay —
// Varianten ohne Gegenstück haben danach Lager 0; an eBay geht das mit dem bestehenden Mengen-Lauf („Mengen an eBay“).
async function loadSwapOffer(itemId: string) {
  await ensureFreshAliToken();
  const token = await getAliAccessToken();
  if (!token) return { error: 'Kein AliExpress-Zugang (Token fehlt)' } as const;
  const data = await getAliProductByApi(itemId, token);
  if (!data) return { error: `AliExpress-Angebot ${itemId} nicht lesbar` } as const;
  const variantPrices = (data.variantPrices ?? []).filter(v => typeof v.skuId === 'string' && typeof v.price === 'number')
    .map(v => ({ skuId: String(v.skuId), attrs: v.attrs as Record<string, string> | undefined, price: v.price as number, stock: v.stock as number | undefined, imageUrl: v.imageUrl as string | undefined }));
  return { offer: { itemId, variantPrices, shipsFrom: data.shipsFrom ?? null }, title: data.title, rating: data.rating ?? null, reviewCount: data.reviewCount ?? null } as const;
}
app.get('/products/:id/supplier-swap', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const { parseAliItemId, suggestMapping, parseEntries, planSupplierSwap, sameOrigin, entryLabel } = await import('../shared/supplier-swap');
  const itemId = parseAliItemId(c.req.query('item') ?? '');
  if (!itemId) return c.json({ error: 'AliExpress-Artikelnummer oder Link fehlt' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    if (product.aliexpressItemId === itemId) return c.json({ error: `Produkt nutzt bereits ${itemId}` }, 400);
    const loaded = await loadSwapOffer(itemId);
    if ('error' in loaded) return c.json({ error: loaded.error }, 502);
    const oldEntries = parseEntries(product.variantPrices);
    const mapping = suggestMapping(oldEntries, loaded.offer.variantPrices);
    const plan = planSupplierSwap(product, loaded.offer, mapping);
    return c.json({
      nurLesen: true, productId: id, altItemId: product.aliexpressItemId ?? null, itemId, title: loaded.title, rating: loaded.rating, reviewCount: loaded.reviewCount,
      shipsFromAlt: product.shipsFrom ?? null, shipsFromNeu: loaded.offer.shipsFrom, gleicheHerkunft: sameOrigin(product.shipsFrom, loaded.offer.shipsFrom),
      alt: oldEntries.map(e => ({ skuId: e.skuId, label: entryLabel(e), price: e.price, stock: e.stock ?? null })),
      neu: loaded.offer.variantPrices.map(e => ({ skuId: e.skuId, label: entryLabel(e), price: e.price, stock: e.stock ?? null })),
      vorschlag: mapping, vorschau: plan.rows, fehler: plan.errors,
    }, 200);
  } catch (e) {
    console.error('[supplier-swap GET]', e);
    return c.json({ error: String(e) }, 500);
  }
});
app.post('/products/:id/supplier-swap', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: { item?: unknown; mapping?: unknown; confirm?: unknown; mode?: unknown };
  try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
  const { parseAliItemId, planSupplierSwap, sameOrigin } = await import('../shared/supplier-swap');
  const itemId = parseAliItemId(typeof body.item === 'string' ? body.item : '');
  if (!itemId) return c.json({ error: 'item fehlt' }, 400);
  if (!body.mapping || typeof body.mapping !== 'object' || Array.isArray(body.mapping)) return c.json({ error: 'mapping { alteSkuId: neueSkuId|null } fehlt' }, 400);
  const mapping: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(body.mapping as Record<string, unknown>)) mapping[k] = typeof v === 'string' && v.trim() ? v.trim() : null;
  const apply = body.mode === 'apply';
  if (apply && body.confirm !== true) return c.json({ error: 'confirm: true fehlt — nichts gespeichert' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, id));
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const loaded = await loadSwapOffer(itemId);
    if ('error' in loaded) return c.json({ error: loaded.error }, 502);
    if (!sameOrigin(product.shipsFrom, loaded.offer.shipsFrom)) {
      return c.json({ error: `Andere Herkunft (${product.shipsFrom ?? 'China'} → ${loaded.offer.shipsFrom ?? 'China'}): Standort/Einfuhr ändern sich — erst „Standort umstellen“, nicht hier tauschen.` }, 422);
    }
    const plan = planSupplierSwap(product, loaded.offer, mapping);
    if (!apply || !plan.ok) return c.json({ gespeichert: false, ok: plan.ok, fehler: plan.errors, vorschau: plan.rows }, plan.ok ? 200 : 422);
    await db.update(schema.products).set({
      aliexpressItemId: itemId,
      sourceUrl: `https://www.aliexpress.com/item/${itemId}.html`,
      variantPrices: plan.variantPrices,
      variantSellPrices: plan.variantSellPrices,
      aliCheckoutFactor: null, aliCheckoutFactorAt: null, aliCheckoutFactorOrder: null, // Kassen-Faktor galt nur für den alten Lieferanten
      updatedAt: new Date().toISOString(),
    }).where(eq(schema.products.id, id));
    // „Preis halten“ auf die neuen skuIds verschieben.
    const { getPriceHolds, setPriceHold } = await import('./price-holds');
    const holds = (await getPriceHolds())[String(id)] ?? {};
    for (const [oldSku, newSku] of Object.entries(plan.rekey)) {
      const h = holds[oldSku];
      if (!h || oldSku === newSku) continue;
      await setPriceHold(id, newSku, h);
      await setPriceHold(id, oldSku, null);
    }
    console.log(`[050 P2] stele-${id}: Lieferant ${product.aliexpressItemId ?? '–'} → ${itemId}, ${Object.keys(plan.rekey).length} Varianten zugeordnet, ${plan.rows.filter(r => !r.newSkuId).length} ohne Gegenstück (Lager 0)`);
    return c.json({ gespeichert: true, ok: true, altItemId: product.aliexpressItemId ?? null, itemId, vorschau: plan.rows, ohneGegenstueck: plan.rows.filter(r => !r.newSkuId).map(r => r.label) }, 200);
  } catch (e) {
    console.error('[supplier-swap POST]', e);
    return c.json({ error: String(e) }, 500);
  }
});

app.get('/products/:id/republish', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const ctx = await republishContext(id);
    if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status);
    return c.json({ mode: 'preview', nurLesen: true, ...ctx.plan }, 200);
  } catch (e) {
    console.error('[republish GET]', e);
    return c.json({ error: String(e) }, 500);
  }
});

app.post('/products/:id/republish', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  const body = await c.req.json().catch(() => ({})) as { confirm?: unknown };
  if (body.confirm !== true) return c.json({ ok: false, error: '"confirm": true fehlt — es wird nichts veröffentlicht' }, 400);
  try {
    const ctx = await republishContext(id);
    if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status);
    if (!ctx.plan.ok) return c.json({ ...ctx.plan, ok: false, status: 'nicht gesendet' }, 409);
    const { publishOfferByInventoryItemGroup } = await import('./ebay');
    const listingId = await publishOfferByInventoryItemGroup(ctx.plan.groupKey);
    console.log(`[AUFTRAG 048] republish stele-${id}: ${ctx.plan.groupKey} → listingId ${listingId} (vorher ${ctx.product.ebayListingId}), Standort vorher "${ctx.plan.liveLocation}"`);
    delete (globalThis as Record<string, unknown>)['ebay_listings'];
    const after = await republishContext(id);
    const nachher = 'error' in after ? null : { liveLocation: after.plan.liveLocation, offers: after.plan.offers };
    return c.json({ ok: true, status: 'gesendet', listingId, gleicheListingId: listingId === ctx.product.ebayListingId, vorher: { liveLocation: ctx.plan.liveLocation, offers: ctx.plan.offers }, nachher }, 200);
  } catch (e) {
    console.error('[republish POST]', e);
    return c.json({ ok: false, error: String(e) }, 502);
  }
});

app.get('/products/:id/raise-buyer-price', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  try {
    const ctx = await raiseBuyerPriceContext(id);
    if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status);
    const { previewBuyerPriceRaise } = await import('./kaeuferpreis-heben');
    const { expectedFromRaisePlan } = await import('../shared/kaeuferpreis-heben');
    const plan = await previewBuyerPriceRaise(id, { readRows: ctx.readRows, log: m => console.log(m) });
    return c.json({ mode: 'preview', nurLesen: true, ...plan, expected: expectedFromRaisePlan(plan.actions) }, 200);
  } catch (e) {
    console.error('[raise-buyer-price GET]', e);
    return c.json({ error: String(e) }, 500);
  }
});

app.post('/products/:id/raise-buyer-price', async (c) => {
  const id = parseInt(c.req.param('id'));
  if (isNaN(id)) return c.json({ error: 'Ungültige ID' }, 400);
  let body: unknown = {};
  try { body = await c.req.json(); } catch { body = {}; }
  const { parseRaiseBuyerBody } = await import('../shared/kaeuferpreis-heben');
  const parsed = parseRaiseBuyerBody(body);
  if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);
  try {
    const ctx = await raiseBuyerPriceContext(id);
    if ('error' in ctx) return c.json({ error: ctx.error }, ctx.status);
    const { runBuyerPriceRaise } = await import('./kaeuferpreis-heben');
    const { reviseBuyerPriceTrading } = await import('./ebay');
    const { setPriceLock } = await import('./price-locks');
    const { parseVariantSellPrices, serializeVariantSellPrices } = await import('../shared/pricing');
    const { db, schema, product } = ctx;
    const out = await runBuyerPriceRaise(id, {
      readRows: ctx.readRows,
      revise: (sku, price) => reviseBuyerPriceTrading(product.ebayListingId as string, sku, price),
      store: async (confirmed) => {
        // Frisch lesen und mergen (andere Einträge bleiben), wie variant-raise.
        const [fresh] = await db.select({ variantSellPrices: schema.products.variantSellPrices }).from(schema.products).where(eq(schema.products.id, id)).limit(1);
        const merged = parseVariantSellPrices(fresh?.variantSellPrices);
        const single = confirmed.find(x => x.skuId == null);
        for (const x of confirmed) if (x.skuId != null) merged[x.skuId] = x.price;
        const patch: { variantSellPrices?: string; sellPrice?: number; updatedAt: string } = { updatedAt: new Date().toISOString() };
        if (confirmed.some(x => x.skuId != null)) patch.variantSellPrices = serializeVariantSellPrices(Object.entries(merged).map(([skuId, sellPrice]) => ({ skuId, sellPrice })));
        if (single) patch.sellPrice = single.price;
        await db.update(schema.products).set(patch).where(eq(schema.products.id, id));
      },
      setLock: (still) => setPriceLock(id, still == null ? null : { at: new Date().toISOString(), rows: still }),
      log: m => console.log(m),
    }, parsed.expected);
    if (out.status === 'abgelehnt') return c.json({ mode: 'apply', ...out }, 409);
    return c.json({ mode: 'apply', ...out }, 200);
  } catch (e) {
    console.error('[raise-buyer-price POST]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// K-008: "Preis halten" je Variante — lesen und an/aus schalten. Schreibt NUR app_settings 'price_holds' (keine Migration),
// sendet nichts an eBay, ändert keinen Preis. Gehalten wird der HEUTIGE VK der Variante (aus derselben Rechnung wie "Erwartet").
// Außerhalb der Hono-Kette registriert (TS2589, siehe checkout-factor/sync); liegt hinter derselben Login-Middleware.
app.get('/price-holds', async (c) => {
  try {
    const { getPriceHolds, getPriceHoldNotices } = await import('./price-holds');
    return c.json({ holds: await getPriceHolds(), notices: await getPriceHoldNotices() }, 200);
  } catch (e) {
    console.error('[price-holds GET]', e);
    return c.json({ error: String(e) }, 500);
  }
});
app.post('/price-holds', async (c) => {
  let body: { productId?: unknown; skuId?: unknown; hold?: unknown; note?: unknown };
  try { body = await c.req.json(); } catch { return c.json({ error: 'Ungültiges JSON' }, 400); }
  const productId = typeof body.productId === 'number' && Number.isInteger(body.productId) ? body.productId : null;
  if (productId == null) return c.json({ error: 'productId fehlt' }, 400);
  const skuId = typeof body.skuId === 'string' && body.skuId.trim() !== '' ? body.skuId.trim() : null;
  // 050b M1: alten Halte-Eintrag exakt wiederherstellen (nach fehlgeschlagenem „Speichern & an eBay senden“). Schreibt nur app_settings.
  const rs = (body as { restore?: unknown }).restore as { sellPrice?: unknown; at?: unknown; note?: unknown } | undefined;
  if (rs !== undefined) {
    if (!skuId) return c.json({ error: 'skuId fehlt' }, 400);
    if (typeof rs?.sellPrice !== 'number' || !(rs.sellPrice > 0) || typeof rs.at !== 'string') return c.json({ error: 'restore {sellPrice, at, note} ungültig' }, 400);
    const { setPriceHold } = await import('./price-holds');
    const holds = await setPriceHold(productId, skuId, { sellPrice: rs.sellPrice, at: rs.at, note: typeof rs.note === 'string' ? rs.note : null });
    console.log(`[050b] stele-${productId} ${skuId}: Preis halten wiederhergestellt bei ${rs.sellPrice.toFixed(2)} €`);
    return c.json({ ok: true, holds: holds[String(productId)] ?? {} }, 200);
  }
  if (typeof body.hold !== 'boolean') return c.json({ error: 'hold (true/false) fehlt' }, 400);
  try {
    const { db, schema } = await import('../db/index').then(async m => ({ db: m.db, schema: await import('../db/schema') }));
    const [product] = await db.select().from(schema.products).where(eq(schema.products.id, productId)).limit(1);
    if (!product) return c.json({ error: 'Produkt nicht gefunden' }, 404);
    const { productProfitRows } = await import('../shared/target-margin-bulk');
    const { SINGLE_ITEM_HOLD_KEY } = await import('../shared/price-hold');
    const { setPriceHold } = await import('./price-holds');
    const { rows, isVariant } = productProfitRows(product);
    const key = isVariant ? skuId : SINGLE_ITEM_HOLD_KEY;
    if (!key) return c.json({ error: 'skuId fehlt (Varianten-Produkt)' }, 400);
    if (!body.hold) return c.json({ ok: true, holds: (await setPriceHold(productId, key, null))[String(productId)] ?? {} }, 200);
    const row = isVariant ? rows.find(r => r.skuId === key) : rows[0];
    if (!row) return c.json({ error: 'Kein heutiger Verkaufspreis für diese Variante bekannt — nichts gehalten (nichts geraten)' }, 422);
    const { PRICE_HOLD_MIN_PROFIT_EUR } = await import('../shared/price-hold');
    if (row.profit < PRICE_HOLD_MIN_PROFIT_EUR - 1e-9) {
      return c.json({ error: `Gewinn bei ${row.sellPrice.toFixed(2)} € ist nur ${row.profit.toFixed(2)} € (< ${PRICE_HOLD_MIN_PROFIT_EUR.toFixed(2)} €) — Halten würde sofort wieder aufgehoben, nichts gesetzt` }, 422);
    }
    const note = typeof body.note === 'string' ? body.note.slice(0, 200) : null;
    const holds = await setPriceHold(productId, key, { sellPrice: row.sellPrice, at: new Date().toISOString(), note });
    console.log(`[K-008] stele-${productId} ${row.label || key}: Preis halten AN bei ${row.sellPrice.toFixed(2)} € (Gewinn ${row.profit.toFixed(2)} €)`);
    return c.json({ ok: true, holds: holds[String(productId)] ?? {} }, 200);
  } catch (e) {
    console.error('[price-holds POST]', e);
    return c.json({ error: String(e) }, 500);
  }
});

// Globaler Fallback für ungefangene Fehler in Routen (z.B. den Sentry-Testfehler) — meldet an Sentry,
// ersetzt aber nicht die lokalen try/catch-Blöcke, die spezifischere Fehlermeldungen liefern.
app.onError((err, c) => {
  console.error('[Hono onError]', err);
  Sentry.captureException(err);
  return c.json({ error: String(err) }, 500);
});

export type AppType = typeof app;
export default app;
