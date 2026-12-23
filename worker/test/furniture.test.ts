import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withShippingFallback } from '../src/jobs/check.ts';
import { shipPenalty, TYPICAL_FREIGHT, TYPICAL_SHIPPING } from '../src/jobs/evaluate.ts';
import { parseShopPage, needsHomeUrl } from '../src/adapters/shops.ts';

const offer = (shipping: number | null) => ({ offerKey: 'page', shop: 'Zurbrüggen', country: 'DE', condition: 'new' as const, title: 'x', url: 'u', price: 475, shipping });

test('Versand: Shop-Angabe geht vor, sonst hinterlegter Wert', () => {
  assert.equal(withShippingFallback(offer(null), '39.95').shipping, 39.95);
  assert.equal(withShippingFallback(offer(0), 39.95).shipping, 0);
  assert.equal(withShippingFallback(offer(111.9), 39.95).shipping, 111.9);
  assert.equal(withShippingFallback(offer(null), null).shipping, null);
});

test('Versand unbekannt: Speditionspauschale nur bei Möbelhäusern und großen Teilen', () => {
  assert.equal(shipPenalty({ shipping: null, shop: 'Zurbrüggen', price: 475 }), TYPICAL_FREIGHT);
  assert.equal(shipPenalty({ shipping: null, shop: 'moebelando.de', price: '739.95' }), TYPICAL_FREIGHT);
  assert.equal(shipPenalty({ shipping: null, shop: 'XXXLutz', price: 20 }), TYPICAL_SHIPPING);
  assert.equal(shipPenalty({ shipping: null, shop: 'MediaMarkt', price: 2000 }), TYPICAL_SHIPPING);
  assert.equal(shipPenalty({ shipping: 39.95, shop: 'Zurbrüggen', price: 475 }), 0);
});

const group = (variants: object[]) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'ProductGroup', name: 'Insel', hasVariant: variants })}</script>`;
const v = (name: string, price: number, extra: object, url?: string) => ({ '@type': 'Product', name, ...extra, offers: { '@type': 'Offer', price, priceCurrency: 'EUR', url } });

test('Farbvarianten: Preis der Variante, die zur Seite gehört', () => {
  const html = group([v('Artisan', 549.99, {}, 'https://www.home24.de/produkt/insel-artisan'), v('Schwarz', 619.99, {}, 'https://www.home24.de/produkt/insel-schwarz')]);
  assert.equal(parseShopPage(html, 'https://www.home24.de/produkt/insel-schwarz')?.price, 619.99);
  assert.equal(parseShopPage(html, 'https://www.home24.de/produkt/unbekannt')?.price, 549.99);
  const sku = group([v('Anthrazit', 475, { sku: '001279018201' }), v('Schwarz', 469, { sku: '001279005206' })]);
  const o = parseShopPage(sku, 'https://www.xxxlutz.de/p/insel-schwarz-001279005206');
  assert.equal(o?.price, 469);
  assert.equal(o?.title, 'Schwarz');
});

test('XXXLutz nur über Heimanschluss', () => {
  assert.equal(needsHomeUrl('https://www.xxxlutz.de/p/x-1'), true);
  assert.equal(needsHomeUrl('https://www.zurbrueggen.de/x/1'), false);
});
