// billiger.de: zweiter großer Preisvergleich (andere Händlerauswahl als idealo)
import { fetchPage } from '../util/http.ts';
import { pageHistory, rememberImage } from '../util/history.ts';
import { loadHtml, jsonLdNodes } from '../util/extract.ts';
import { matchTitle, searchQuery, type ProductQuery } from '../util/match.ts';
import { parsePrice } from '../util/money.ts';
import { cleanText, conditionFromTitle } from './common.ts';
import type { Candidate, ListingRef, OfferData, SourceAdapter } from './types.ts';

const BASE = 'https://www.billiger.de';
const GO_URL = 'https://lelawi.github.io/Kaufberater-app/go.html';

export function parseBilligerSearch(html: string, q: ProductQuery): Candidate[] {
  const $ = loadHtml(html);
  const out: Candidate[] = [];
  $('a[href^="/products/"], a[href^="https://www.billiger.de/products/"]').each((_, a) => {
    const href = $(a).attr('href')!;
    const m = href.match(/\/products\/(\d+)-/);
    if (!m || out.some((c) => c.externalId === m[1])) return;
    const slugTitle = href.split('?')[0].replace(/.*\/products\/\d+-/, '').replace(/-/g, ' ');
    const title = cleanText($(a).attr('title') || $(a).text()) || slugTitle;
    const r = matchTitle(q, `${title} ${slugTitle}`);
    out.push({ externalId: m[1], url: new URL(href, BASE).toString().split('?')[0], title, country: 'DE', score: r.score, reason: r.reason });
  });
  return out;
}

export function parseBilligerOffers(html: string, pageUrl: string): { offers: OfferData[]; gtin?: string } {
  const $ = loadHtml(html);
  const gtin = jsonLdNodes(html).find((n) => n.gtin13)?.gtin13 as string | undefined;
  const out: OfferData[] = [];
  $('[data-offer-row]').each((_, el) => {
    const row = $(el);
    const id = row.attr('data-offer-id');
    const text = cleanText(row.text());
    const shop = cleanText(row.find('[data-open-shop-info]').attr('aria-label')?.replace(/\s*Shop-Infos?$/, '')) ||
      cleanText(row.find('img[alt^="Shop "]').attr('alt')?.replace(/^Shop /, '')) || 'unbekannt';
    // "2.699,00 €* ab 79,90 € Versand 2.778,90 € Gesamt"
    const price = parsePrice(text.match(/([\d.]+,\d{2})\s*€\*/)?.[1]);
    if (!price) return;
    const shipM = text.match(/ab\s*([\d.]+,\d{2})\s*€\s*Versand/);
    const shipping = shipM ? parsePrice(shipM[1]) ?? 0 : null;
    const title = cleanText(row.find('[data-offer-title], h3, .line-clamp-2').first().text()) || text.split(/\d+[.,]\d{2}\s*€/)[0].slice(0, 200);
    // billiger.de leitet per Formular weiter (data-submit = Weiterleitungs-Token) → eigene Weiterleitungsseite der App
    const token = row.find('[data-submit]').first().attr('data-submit');
    const link = token && /^[A-Za-z0-9_-]{20,2000}$/.test(token) ? `${GO_URL}?b=${token}` : undefined;
    // Anzahl Shop-Bewertungen steht in Klammern hinter dem Angebotstitel, z. B. "(1.326)"
    const reviewsM = cleanText(row.find('a[href^="/shops/"]').first().text()).match(/([\d.]+)/);
    const shopReviews = reviewsM ? Number(reviewsM[1].replace(/\./g, '')) : null;
    const delivery = text.match(/Lieferzeit:\s*([^]+?)(?:Abholung|Shop-Info|Zum Anbieter|$)/)?.[1]?.trim();
    out.push({
      offerKey: `o:${row.attr('data-shop-id') ?? shop}`,
      shop, country: 'DE', condition: conditionFromTitle(title), title,
      url: link ?? pageUrl,
      price, shipping: shipping === 0 && shipM ? 0 : shipping,
      inStock: !/nicht lieferbar|ausverkauft/i.test(text),
      deliveryText: delivery?.slice(0, 120),
      shopReviews,
      offerId: id,
    } as OfferData);
  });
  return { offers: out, gtin };
}

async function search(q: ProductQuery): Promise<Candidate[]> {
  const out = new Map<string, Candidate>();
  for (const t of [searchQuery(q), ...(q.packQueries ?? [])]) {
    const p = await fetchPage(`${BASE}/search?searchstring=${encodeURIComponent(t)}`, { minDelayMs: 3000 });
    for (const c of parseBilligerSearch(p.text, q)) if (!out.has(c.externalId)) out.set(c.externalId, c);
  }
  return [...out.values()];
}

/** Preisverlauf der Produktseite (billiger.de zeigt den günstigsten Preis je Tag, ca. 6 Monate zurück) */
export function parseBilligerHistory(html: string): { date: string; price: number }[] {
  const m = html.match(/<script type="application\/json" data-pricehistory-data>([\s\S]*?)<\/script>/);
  if (!m) return [];
  try {
    const d = JSON.parse(m[1]);
    const labels: string[] = d.labels ?? [];
    const data: (number | null)[] = d.series?.find((x: any) => x.name === 'billiger')?.data ?? d.series?.[0]?.data ?? [];
    const out: { date: string; price: number }[] = [];
    labels.forEach((l, i) => {
      const v = data[i];
      const dm = l.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
      if (dm && typeof v === 'number' && v > 0) out.push({ date: `${dm[3]}-${dm[2]}-${dm[1]}`, price: v });
    });
    return out;
  } catch { return []; }
}

async function fetchOffers(l: ListingRef): Promise<OfferData[]> {
  const p = await fetchPage(l.url, { minDelayMs: 3000 });
  const hist = parseBilligerHistory(p.text);
  if (hist.length) pageHistory.set(l.url, hist);
  rememberImage(l.url, p.text);
  const r = parseBilligerOffers(p.text, p.url);
  if (!r.offers.length) {
    // Rückfall: Angebotsliste aus den Produktdaten (ohne Versand)
    for (const n of jsonLdNodes(p.text)) {
      for (const o of ([] as any[]).concat(n.offers?.offers ?? [])) {
        const price = parsePrice(o.price);
        if (price) r.offers.push({ offerKey: `ld:${o.seller?.name}`, shop: o.seller?.name ?? 'unbekannt', country: 'DE', condition: 'new', url: p.url, price });
      }
    }
  }
  return r.offers;
}

export const billigerAdapter: SourceAdapter = {
  // Seit 5.11.2026 sperrt billiger.de die GitHub-Rechner (403) → nur noch mit Heim-Rechner
  key: 'billiger', label: 'billiger.de', kind: 'aggregator', countries: ['DE'], minDelayMs: 3000, needsHome: true,
  search, fetch: fetchOffers,
};
