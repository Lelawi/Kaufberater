// Shops mit eigener Suche: pro Shop nur eine kleine Konfiguration (Such-Adresse + wie die Treffer ausgelesen werden).
// Gefundene Produktseiten werden danach wie jede Shopseite über die eingebetteten Produktdaten (schema.org) abgefragt.
import { fetchPage } from '../util/http.ts';
import { rememberImage } from '../util/history.ts';
import { jsonLdNodes, loadHtml, embeddedJson, deepFind, absUrl, extractProduct } from '../util/extract.ts';
import { matchTitle, searchQuery, type ProductQuery } from '../util/match.ts';
import { parsePrice } from '../util/money.ts';
import { cleanText, conditionFromTitle } from './common.ts';
import { parseShopPage } from './shops.ts';
import type { Candidate, Condition, ListingRef, OfferData, SourceAdapter } from './types.ts';

export interface SearchHit { title: string; url: string; price?: number | null; externalId?: string; condition?: Condition }

export interface SearchShopConfig {
  key: string;                 // Quellen-Kennung (kb_listings.source)
  label: string;               // Anzeigename des Shops
  base: string;                // https://www.shop.de
  country: string;             // Land des Shops
  kind?: 'shop' | 'refurb' | 'marketplace';
  searchUrl: (term: string) => string;
  /** Eigene Auswertung der Suchseite; ohne: JSON-LD (ItemList/Product) und dann Links nach productLink */
  parseSearch?: (html: string, base: string) => SearchHit[];
  /** Muster für Produkt-Links in der Trefferliste (Rückfall) */
  productLink?: RegExp;
  /** Eigene Auswertung der Produktseite; ohne: schema.org-Produktdaten */
  parseProduct?: (html: string, url: string) => OfferData | null;
  shipping?: number;           // pauschale Versandkosten, falls die Seite keine nennt
  needsHome?: boolean;
  minDelayMs?: number;
  /** Suchbegriff anpassen (z. B. nur Modellnummer) */
  term?: (q: ProductQuery) => string;
  /** HTTP-Status, mit dem die Suchseite „keine Treffer“ meldet (OBI: 404) – kein Fehler */
  emptyStatus?: number[];
}

/** Treffer aus JSON-LD (ItemList mit Produkten oder einzelne Product-Knoten) */
export function hitsFromJsonLd(html: string, base: string): SearchHit[] {
  const out: SearchHit[] = [];
  const push = (p: any) => {
    const url = absUrl(p?.url ?? p?.offers?.url ?? p?.['@id'], base);
    const title = cleanText(p?.name);
    if (!url || !title) return;
    const offer = Array.isArray(p.offers) ? p.offers[0] : p.offers;
    const price = parsePrice(offer?.price ?? offer?.lowPrice);
    out.push({ title, url, price: price ?? null });
  };
  for (const n of jsonLdNodes(html)) {
    if (n['@type'] === 'ItemList' || Array.isArray(n.itemListElement)) {
      for (const it of n.itemListElement ?? []) push(it.item ?? it);
    } else if (n['@type'] === 'Product') push(n);
  }
  return out;
}

/** Treffer aus Links, deren Adresse wie eine Produktseite aussieht (Titel aus Linktext/title-Attribut) */
export function hitsFromLinks(html: string, base: string, re: RegExp): SearchHit[] {
  const $ = loadHtml(html);
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href')!;
    if (!re.test(href)) return;
    const url = absUrl(href, base)?.split('#')[0];
    if (!url || seen.has(url)) return;
    const title = cleanText($(a).attr('title') || $(a).attr('aria-label') || $(a).text());
    if (title.length < 8) return;
    seen.add(url);
    out.push({ title, url });
  });
  return out;
}

/** Treffer aus eingebettetem Zustands-JSON: alle Objekte mit Name + Link (+ Preis) */
export function hitsFromState(html: string, base: string, marker: string, keys: { name: string; url: string; price?: string }): SearchHit[] {
  const state = embeddedJson(html, marker);
  if (!state) return [];
  const objs = deepFind(state, (o) => typeof o?.[keys.name] === 'string' && typeof o?.[keys.url] === 'string');
  return objs.map((o) => ({
    title: cleanText(o[keys.name]), url: absUrl(o[keys.url], base) ?? '',
    price: keys.price ? parsePrice(String(deepGet(o, keys.price) ?? '')) ?? null : null,
  })).filter((h) => h.url && h.title);
}

function deepGet(o: any, path: string): any {
  return path.split('.').reduce((x, k) => (x == null ? x : x[k]), o);
}

/** Rückfall: Angebot als eigener JSON-LD-Knoten (nicht im Produkt verschachtelt), Titel aus dem Produkt-Knoten */
export function offerNode(html: string, url: string): OfferData | null {
  const nodes = jsonLdNodes(html);
  const offer = nodes.find((n) => n['@type'] === 'Offer' && parsePrice(n.price));
  if (!offer) return null;
  const prod = nodes.find((n) => n['@type'] === 'Product');
  const title = cleanText(prod?.name ?? loadHtml(html)('h1').first().text());
  return {
    offerKey: 'page', shop: new URL(url).hostname, country: 'DE', condition: conditionFromTitle(title), title, url,
    price: parsePrice(offer.price)!, inStock: /InStoreOnly/i.test(String(offer.availability ?? '')) ? false : /InStock|LimitedAvailability|PreOrder/i.test(String(offer.availability ?? '')) ? true : /OutOfStock|SoldOut|Discontinued/i.test(String(offer.availability ?? '')) ? false : null,
  };
}

export function makeSearchShop(cfg: SearchShopConfig): SourceAdapter {
  const delay = cfg.minDelayMs ?? 4000;
  const searchOnce = async (term: string, q: ProductQuery): Promise<Candidate[]> => {
    const p = await fetchPage(cfg.searchUrl(term), { country: cfg.country, minDelayMs: delay, allowStatus: cfg.emptyStatus });
    if (cfg.emptyStatus?.includes(p.status)) return [];
    let hits = cfg.parseSearch ? cfg.parseSearch(p.text, cfg.base) : hitsFromJsonLd(p.text, cfg.base);
    if (!hits.length && cfg.productLink) hits = hitsFromLinks(p.text, cfg.base, cfg.productLink);
    // Suche leitet manchmal direkt auf die Produktseite weiter
    if (!hits.length) {
      const info = extractProduct(p.text);
      if (info?.title && info.price) hits = [{ title: info.title, url: p.url, price: info.price }];
    }
    return hits.slice(0, 30).map((h) => {
      const r = matchTitle(q, h.title);
      return {
        externalId: h.externalId ?? new URL(h.url).pathname.replace(/\/$/, '').slice(-120),
        url: h.url, title: h.title, country: cfg.country, price: h.price ?? null,
        condition: h.condition ?? (cfg.kind === 'refurb' ? 'refurbished' : conditionFromTitle(h.title)),
        score: r.score, reason: r.reason,
      };
    });
  };
  return {
    key: cfg.key, label: cfg.label, kind: cfg.kind ?? 'shop', countries: [cfg.country], minDelayMs: delay, needsHome: cfg.needsHome,
    async search(q: ProductQuery): Promise<Candidate[]> {
      // Erst der normale Suchbegriff, dann (falls nichts Passendes) bis zu zwei gelernte Modellvarianten (z. B. OLED77G68LW)
      const first = cfg.term ? cfg.term(q) : searchQuery(q);
      const terms = [first, ...(q.terms ?? []).filter((t) => t.length >= 6)].filter((t, i, a) => a.findIndex((x) => x.toLowerCase() === t.toLowerCase()) === i).slice(0, 3);
      const all: Candidate[] = [];
      for (const term of terms) {
        const cands = await searchOnce(term, q);
        all.push(...cands);
        if (cands.some((c) => c.score >= 0.75)) break;
      }
      // Mengen-Produkte: auch nach Mehrfachpackungen suchen (höchstens zwei weitere Anfragen pro Shop)
      for (const term of (q.packQueries ?? []).slice(0, 2)) all.push(...await searchOnce(term, q));
      const seen = new Set<string>();
      return all.filter((c) => !seen.has(c.url) && seen.add(c.url));
    },
    async fetch(l: ListingRef): Promise<OfferData[]> {
      const p = await fetchPage(l.url, { country: cfg.country, minDelayMs: delay });
      rememberImage(l.url, p.text);
      const o = (cfg.parseProduct ? cfg.parseProduct(p.text, p.url) : parseShopPage(p.text, p.url)) ?? offerNode(p.text, p.url);
      if (!o) throw noPriceError(p.url, p.status, p.text);
      o.shop = cfg.label;
      o.country = cfg.country;
      o.offerKey = 'page';
      if (o.shipping == null && cfg.shipping != null) o.shipping = cfg.shipping;
      if (l.condition !== 'new' && o.condition === 'new') o.condition = l.condition;
      return [o];
    },
  };
}

/** Fehler „kein Preis“ mit Seitenanfang, damit die Fehlersuche (kb_debug) sieht, was der Shop geliefert hat */
export function noPriceError(url: string, status: number, html: string): Error {
  const e = new Error('kein Preis auf der Seite gefunden') as Error & { url?: string; status?: number; body?: string };
  e.url = url; e.status = status; e.body = html.slice(0, 200_000);
  return e;
}
