// Bewertet die gesammelten Angebote: Endpreis nach Cashback/Gutscheinen, Bestpreise, Schwellen,
// Preisschutz nach dem Kauf, Ende des Zeitfensters, künstliche Rabatte, Bündel-Möglichkeiten
import { db } from '../db.ts';
import { fmtEur, round2 } from '../util/money.ts';
import { sameShop, normShop, exactShop } from '../util/shop.ts';
import { isGeneralPromo, namesOtherCategory, promoValue, voucherHints, type ShopVoucherRow } from './vouchers.ts';
import { hotWindow, offerMaxAge } from '../util/events.ts';
import { excludeSqlPatterns } from '../util/match.ts';
import { effectiveThresholds } from './sanity.ts';
const num = (x: unknown) => (x == null ? null : Number(x));
import { cheapestBasket, basketText, type Basket } from '../util/pack.ts';
import { createAlert, enoughBetter, similarRecentAlert } from './alerts.ts';
import type { ProductRow } from '../products.ts';

/** Stufen aufsteigend – für „gleich gute oder bessere Meldung schon da?“ */
const LEVEL_ORDER = ['good', 'top', 'instant'];
/** Marktplätze: je Angebot ein anderer Verkäufer – Angebote nie zu einer Bestellung zusammenfassen */
const MARKETPLACE = /^(ebay|kleinanzeigen|rakuten|kaufland|real|otto-marktplatz|amazon-marktplatz)/i;
/** „2026-11“ (Berlin) – Teil der Dedup-Schlüssel */
const monthKey = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }).slice(0, 7);

interface Offer {
  shop_rating?: number | null; shop_reviews?: number | null;
  id: string; product_id: string; source: string; shop: string; country: string; condition: string; url: string | null;
  price: number; shipping: number | null; total: number; list_price: number | null; in_stock: boolean | null; title: string | null;
  pack_size: number;
}
export interface Voucher { id: string; kind: string; shop: string | null; label: string; code: string | null; value: number | null; value_type: string | null; min_order: number | null; valid_until: Date | null }
export interface Rate { portal: string; shop: string; rate_percent: number | null; rate_eur: number | null; rate_text: string }

const LEVEL_LABEL: Record<string, string> = { good: 'Guter Preis', top: 'Top-Preis', instant: 'Sofort zuschlagen!' };

export async function runEvaluate(opts: { productId?: string } = {}) {
  const sql = await db();
  const products = await sql<(ProductRow & { bought_shop: string | null })[]>`
    select * from kb_products
    where (status = 'watching' or (status = 'bought' and return_until >= current_date))
      and (${opts.productId ?? null}::uuid is null or id = ${opts.productId ?? null}::uuid)`;
  const rates = await sql<Rate[]>`select portal, shop, rate_percent, rate_eur, rate_text from kb_cashback_rates`;
  const stats = { products: products.length, alerts: 0 };
  const userVouchers = new Map<string, Voucher[]>();
  // Allgemeine Shop-Aktionen (Singles Day, Black Friday …) wie einen Gutschein einrechnen – nur eindeutige (siehe
  // isGeneralPromo), frisch gesehen und mit Obergrenze, damit ein falsch gelesener Wert keinen Fehlalarm macht
  // Gültig: nicht abgelaufen, nicht über „gültig bis“ (Posting-Tag bzw. Datum im Titel) hinaus und vom letzten
  // Gutschein-Lauf noch gesehen (normal alle 8 Std., in der heißen Phase alle 2,5 Std.) – vorher galten sie 2 Tage
  const seenWithin = hotWindow() ? '6 hours' : '26 hours';
  const shopPromos = (await sql<{ shop: string; title: string; value: number; value_type: string; min_order: number | null }[]>`
    select shop, title, value, value_type, min_order from kb_shop_vouchers
    where not expired and conditions = 'allgemein' and value is not null and last_seen_at > now() - ${seenWithin}::interval
      and (valid_until is null or valid_until >= (now() at time zone 'Europe/Berlin')::date)`)
    // gespeicherte Aktionen mit den aktuellen Regeln erneut prüfen (Abteilungs-Aktionen, Wert „ab 50 € 10 €“ → 10 statt 50)
    .filter((v) => isGeneralPromo(v.title))
    .flatMap((v) => { const pv = promoValue(v.title); return pv ? [{ ...v, value: pv.value, value_type: pv.valueType }] : []; })
    .filter((v) => v.value_type === 'percent' ? Number(v.value) <= 25 : Number(v.value) <= 50)
    .map((v): Voucher => ({ id: `promo:${v.shop}:${v.title}`, kind: 'voucher', shop: v.shop, label: `Aktion „${v.title.slice(0, 60)}“`,
      code: null, value: Number(v.value), value_type: v.value_type, min_order: v.min_order != null ? Number(v.min_order) : null, valid_until: null }));
  // Alle gültigen Shop-Gutscheine (auch mit Code/Einschränkung) – für die Hinweise je Angebot
  const hintVouchers = await sql<ShopVoucherRow[]>`
    select shop, title, code, value, value_type, min_order, valid_until::text, verified, audience, kind, conditions, terms, url from kb_shop_vouchers
    where not expired and last_seen_at > now() - ${seenWithin}::interval
      and (valid_until is null or valid_until >= (now() at time zone 'Europe/Berlin')::date) and (valid_from is null or valid_from <= now())`;
  const bundleCandidates = new Map<string, { voucher: Voucher; items: { product: string; name: string; offer: Offer }[] }>();

  for (const p of products) {
    if (!userVouchers.has(p.user_id)) {
      userVouchers.set(p.user_id, await sql<Voucher[]>`
        select id, kind, shop, label, code, value, value_type, min_order, valid_until from kb_vouchers
        where user_id = ${p.user_id} and active and (valid_until is null or valid_until >= current_date)`);
    }
    const vouchers = [...userVouchers.get(p.user_id)!, ...shopPromos];
    // Ausschlusswörter (z. B. nach „Welches Produkt meinst du?“) auf schon gespeicherte Quellen, Angebote und Deals anwenden
    if (p.exclude_terms?.length) {
      // nur ganze Wörter (Review 17.11.: „Pro“ traf „Produkt“, „Max“ traf „Maximal“ → Quellen dauerhaft abgelehnt)
      const { regex, like } = excludeSqlPatterns(p.exclude_terms);
      if (regex.length) {
        const hit = (col: string) => like.length
          ? sql`(${sql(col)} ~* any(${regex}) or regexp_replace(upper(${sql(col)}), '[^A-Z0-9]', '', 'g') like any(${like}))`
          : sql`${sql(col)} ~* any(${regex})`;
        await sql`update kb_listings set rejected = true, active = false where product_id = ${p.id} and not rejected and discovered_by <> 'user' and ${hit('title')}`;
        await sql`update kb_offers set gone = true where product_id = ${p.id} and not gone and ${hit('title')}`;
        await sql`delete from kb_price_history h using kb_deals d where d.product_id = ${p.id} and ${hit('d.title')}
                  and h.product_id = d.product_id and h.series = 'deal:' || d.portal and h.total = d.price`;
        await sql`delete from kb_deals where product_id = ${p.id} and ${hit('title')}`;
      }
    }
    // Angebote abgelehnter Quellen zählen nicht (auch wenn ihr Titel das Ausschlusswort nicht enthält)
    await sql`update kb_offers o set gone = true from kb_listings l where l.id = o.listing_id and l.rejected and o.product_id = ${p.id} and not o.gone`;
    // abgelehnt (auch in der App) = abgeschaltet
    await sql`update kb_listings set active = false where product_id = ${p.id} and rejected and active`;
    // Preisverlauf von abgewählten/falschen Quellen entfernen – sonst verfälschen deren Preise Diagramm, Tiefstpreis und Schwellen
    const h1 = await sql`delete from kb_price_history h using kb_offers o, kb_listings l
                         where h.product_id = ${p.id} and h.offer_id = o.id and o.listing_id = l.id and l.rejected`;
    const h2 = await sql`delete from kb_price_history h using kb_listings l
                         where l.product_id = ${p.id} and l.rejected and h.product_id = ${p.id}
                           and h.series = 'hist:' || l.source and h.shop = l.external_id`;
    if (h1.count + h2.count > 0) {
      // Tiefstpreis neu aufbauen und vorläufige Schwellen neu berechnen lassen
      await sql`update kb_products set lowest_seen = null, lowest_seen_at = null,
                  threshold_good = case when threshold_source = 'auto' and not thresholds_manual then null else threshold_good end,
                  threshold_top = case when threshold_source = 'auto' and not thresholds_manual then null else threshold_top end,
                  threshold_instant = case when threshold_source = 'auto' and not thresholds_manual then null else threshold_instant end
                where id = ${p.id}`;
      p.lowest_seen = null;
      if (p.threshold_source === 'auto' && !p.thresholds_manual) { p.threshold_good = null; p.threshold_top = null; p.threshold_instant = null; }
    }
    const offers = await sql<Offer[]>`
      select id, product_id, source, shop, country, condition, url, price, shipping, total, list_price, in_stock, title, shop_rating, shop_reviews, pack_size
      from kb_offers where product_id = ${p.id} and not gone and coalesce(in_stock, true)
        -- nur kürzlich bestätigte Preise (Review 11.11.): Quelle gesperrt/Listing deaktiviert → Angebot blieb sonst
        -- wochenlang „lieferbar“ und konnte Bestpreis bleiben oder Alarme auslösen
        -- in der heißen Phase nur 2 Std. (Deals sind oft nach Stunden ausverkauft, die Shopseite liefert dann „kein Preis“)
        and last_seen_at > now() - ${offerMaxAge()}::interval
        -- Quelle abgeschaltet (404 „Produkt nicht verfügbar“, 20 Fehler in Folge) → Angebot zählt nicht mehr, auch wenn es
        -- erst vor Kurzem gesehen wurde (11.11.: LG G6 bei Berlet 404, stand trotzdem als Bestpreis da)
        and listing_id not in (select id from kb_listings where product_id = ${p.id} and not active)
        and listing_id not in (select id from kb_listings where product_id = ${p.id} and rejected)
        -- vom Nutzer als falsch gemeldet: bleibt draußen, bis der Preis um mehr als 10 % fällt (16.11.: 20 Cent weniger
        -- bei einem nicht nach DE liefernden Marktplatz-Angebot hoben die Meldung auf, es war sofort wieder Bestpreis)
        -- Grund (16.11.): stock = bis wieder lieferbar (jobs/restock.ts, höchstens 30 Tage), shipping/wrong = dauerhaft, price/leer = bis −10 %
        and (disputed_total is null
          or (disputed_reason = 'stock' and disputed_at < now() - interval '30 days')
          or (coalesce(disputed_reason, 'price') = 'price' and total < disputed_total * 0.9))
      `;

    // 1) Effektiver Endpreis je Angebot
    const enriched = offers.map((o) => ({ o, ...effective(o, vouchers, rates, p.name) }));
    if (enriched.length) {
      // alle Endpreise in einer Abfrage aktualisieren
      const upd = enriched.map((e) => {
        const h = voucherHints({ shop: e.o.shop, price: Number(e.o.price) }, hintVouchers, p, e.notes, exactShop);
        return { id: e.o.id, eff: e.eff, notes: e.notes || null, hints: h.length ? h : null };
      });
      await sql`update kb_offers o set effective_total = v.eff, effective_notes = v.notes, voucher_hints = v.hints
                from jsonb_to_recordset(${sql.json(upd as any)}) as v(id uuid, eff numeric, notes text, hints jsonb)
                where o.id = v.id and (o.effective_total is distinct from v.eff or o.effective_notes is distinct from v.notes
                                       or o.voucher_hints is distinct from v.hints)`;
    }

    // 2) Bestpreise
    // Ausreißer (Review 11.11.): Zubehör mit Modellnummer im Titel („WH-1000XM6 Ohrpolster“) oder falsch erkannte
    // Packungsgröße („inkl. 2x AA Batterien“) ergaben absurd niedrige Stückpreise → „Sofort zuschlagen“.
    // Ab 3 Angeboten zählt nichts unter 40 % des Medians (pro Stück).
    const unitOf = (e: (typeof enriched)[number]) => e.eff / Math.max(1, Number(e.o.pack_size ?? 1));
    const sane = (list: typeof enriched) => {
      if (list.length < 3) return list;
      const u = list.map(unitOf).sort((a, b) => a - b);
      const median = u[Math.floor(u.length / 2)];
      return list.filter((e) => unitOf(e) >= median * 0.4);
    };
    const newOnes = sane(enriched.filter((e) => e.o.condition === 'new')).sort((a, b) => a.eff - b.eff);
    const refurb = sane(enriched.filter((e) => e.o.condition !== 'new')).sort((a, b) => a.eff - b.eff);
    // Für Bestpreis und Meldungen nur Händler mit ordentlichen Bewertungen (unbekannte Bewertung zählt als ok)
    // Unsicher = kaum Bewertungen (< 20) oder schlecht bewertet bei wenigen Bewertungen. Große Ketten mit
    // tausenden Bewertungen bleiben drin, auch wenn ihr Schnitt mäßig ist.
    // Import-Marktplätze (AliExpress …) zählen nie als Bestpreis/Meldung: Versand aus dem Ausland, Länderversion, keine
    // deutsche Garantie (9.11.: Klipsch „USA Stock“ bei AliExpress als „Sofort zuschlagen“ gemeldet – in DE nicht lieferbar)
    // AliExpress & Co. zählen wie jeder Shop (11.11., Wunsch Lars): Angebote aus Lagern außerhalb der EU filtert schon
    // der Adapter („USA Stock“ …), nicht nach DE lieferbare Deals fallen über `foreign` raus
    const trusted = (e: (typeof enriched)[number]) =>
      !(e.o.shop_reviews != null && e.o.shop_reviews < 20) &&
      !(e.o.shop_rating != null && e.o.shop_rating < 3.5 && (e.o.shop_reviews ?? 0) < 500);
    // Mengen-Produkte (z. B. 40 Lampen): je Händler den günstigsten Einkauf aus allen Packungsgrößen berechnen;
    // verglichen wird dann der Preis pro benötigtem Stück (eff), gemeldet auch die Gesamtsumme (sum)
    const quantity = Math.max(1, Number(p.quantity ?? 1));
    const multi = quantity > 1;
    // by = 'eff': nach Endpreis (Bestpreis in der App), 'raw': nach Rohpreis (Stufe der Meldung, Tiefstpreis)
    const pickBest = (list: typeof enriched, by: 'eff' | 'raw' = 'eff'): Cand | undefined => {
      const ok = list.filter(trusted);
      if (!multi) {
        const key = (e: (typeof enriched)[number]) => (by === 'raw' ? Number(e.o.total) : e.eff) + shipPenalty(e.o);
        const e = [...ok].sort((a, b) => key(a) - key(b) || a.eff - b.eff)[0];
        return e ? { ...e, sum: e.eff, raw: Number(e.o.total), rawSum: Number(e.o.total) } : undefined;
      }
      // Gruppe = eine Bestellung: Händler + Land. Marktplätze (eBay …) haben je Angebot einen anderen Verkäufer →
      // nie mit anderen Angeboten kombinieren, Versand je Packung (Review 11.11.: 13× dasselbe eBay-3er mit einmal Versand)
      const byShop = new Map<string, typeof enriched>();
      for (const e of ok) {
        const s = normShop(e.o.shop) || e.o.shop;
        const k = MARKETPLACE.test(s) ? `${s}|${e.o.id}` : `${s}|${e.o.country ?? 'DE'}`;
        byShop.set(k, [...(byShop.get(k) ?? []), e]);
      }
      let bestC: Cand | undefined;
      for (const group of byShop.values()) {
        const market = MARKETPLACE.test(normShop(group[0].o.shop) || group[0].o.shop);
        const b = cheapestBasket(group.map((e) => ({ id: e.o.id, shop: e.o.shop, pack: Number(e.o.pack_size ?? 1),
          price: Number(e.o.price) + (market ? Number(e.o.shipping ?? 0) : 0), shipping: market ? 0 : e.o.shipping })), quantity);
        if (!b) continue;
        const main = group.find((e) => e.o.id === b.items[0].id)!;
        // Gutscheine/Cashback auf die ganze Bestellung (nicht je Packung)
        const ef = effective({ ...main.o, price: b.goods, shipping: b.shipping, total: b.total }, vouchers, rates, p.name);
        const c: Cand = { o: main.o, eff: round2(ef.eff / quantity), sum: ef.eff, notes: ef.notes, basket: b, raw: round2(b.total / quantity), rawSum: b.total };
        const k = (x: Cand) => (by === 'raw' ? x.rawSum : x.sum) + (market ? 0 : shipPenalty(x.o));
        if (!bestC || k(c) < k(bestC)) bestC = c;
      }
      return bestC;
    };
    const best = pickBest(newOnes);
    const bestR = p.include_refurb ? pickBest(refurb) : undefined;
    // Stufen und Tiefstpreis nach Rohpreis: Gutscheine/Cashback/Aktionen haben oft Bedingungen → nur als „effektiv …“ im Text
    const bestRaw = pickBest(newOnes, 'raw');
    const bestRRaw = p.include_refurb ? pickBest(refurb, 'raw') : undefined;
    const prevLowest = p.lowest_seen;
    const basketJson = best?.basket ? { ...best.basket, effective: best.sum, unit: best.eff, need: quantity, text: basketText(best.basket) } : null;
    await sql`update kb_products set
      best_price = ${best?.eff ?? null}, best_offer_id = ${best?.o.id ?? null}, best_basket = ${basketJson ? sql.json(basketJson as any) : null},
      best_refurb_price = ${bestR?.eff ?? null}, best_refurb_offer_id = ${bestR?.o.id ?? null},
      lowest_seen = case when ${bestRaw?.raw ?? null}::numeric is not null and (lowest_seen is null or ${bestRaw?.raw ?? null}::numeric < lowest_seen) then ${bestRaw?.raw ?? null}::numeric else lowest_seen end,
      lowest_seen_at = case when ${bestRaw?.raw ?? null}::numeric is not null and (lowest_seen is null or ${bestRaw?.raw ?? null}::numeric < lowest_seen) then now() else lowest_seen_at end,
      last_checked_at = now()
      where id = ${p.id}`;

    if (p.status === 'bought') {
      // 3) Preisschutz: nach dem Kauf deutlich günstiger?
      if (best && p.bought_price) {
        const diff = p.bought_price - best.sum;
        if (diff >= Math.max(10, p.bought_price * 0.03)) {
          const sameShopBest = newOnes.find((e) => sameShop(e.o.shop, p.bought_shop));
          const days = p.return_until ? Math.ceil((new Date(p.return_until).getTime() - Date.now()) / 86400000) : null;
          stats.alerts += await createAlert({
            userId: p.user_id, productId: p.id, kind: 'price_protection', level: 'top',
            title: `${p.name}: jetzt ${fmtEur(diff)} günstiger als dein Kauf`,
            body: `Du hast ${fmtEur(p.bought_price)} bezahlt. Jetzt: ${fmtEur(best.sum)} bei ${best.o.shop}${multi ? ` (für ${quantity} Stück)` : ''}` +
              (sameShopBest ? ` (bei ${sameShopBest.o.shop}: ${fmtEur(sameShopBest.eff)} – frag dort nach Preisanpassung)` : '') +
              (days !== null ? `. Rückgabe noch ${days} Tag(e) möglich: zurückschicken und neu kaufen lohnt sich.` : '.'),
            url: best.o.url, dedupKey: `pp:${p.id}:${Math.floor(best.sum / 5)}`,
          });
        }
      }
      continue;
    }

    if (!best && !bestR) continue;

    // 4) Schwellen
    const fakeNote = best && !multi ? fakeDiscountNote(best.o, await maxSeen(p.id)) : '';
    // Schwellen gelten bei Mengen-Produkten pro Stück, der Höchstpreis für die ganze Menge
    // Analyse-Schwellen plausibilisiert („gut“ nie auf/über dem Normalpreis), nur für diese Bewertung – nicht gespeichert
    const th = await effectiveThresholds(p);
    // Gesenkte Analyse-Schwellen speichern, damit App/Web die gültigen zeigen (30.11.: zeigte „sofort 385 €“ trotz Deals um 330 €)
    if (p.threshold_source === 'analysis' && !p.thresholds_manual &&
        (th.good !== num(p.threshold_good) || th.top !== num(p.threshold_top) || th.instant !== num(p.threshold_instant))) {
      await sql`update kb_products set threshold_good = ${th.good}, threshold_top = ${th.top}, threshold_instant = ${th.instant}
                where id = ${p.id} and threshold_source = 'analysis' and not thresholds_manual`;
    }
    const levels: [string, number | null][] = [['instant', th.instant], ['top', th.top], ['good', th.good ?? (p.max_price ? p.max_price / quantity : null)]];
    const where = (c: Cand) => `${c.o.shop}${c.o.country !== 'DE' ? ` (${c.o.country})` : ''}`;
    const perPiece = multi ? '/Stück' : '';
    for (const cand of [bestRaw, bestRRaw].filter(Boolean) as Cand[]) {
      const isRefurb = cand.o.condition !== 'new';
      // Wunschpreis erreicht → dafür kommt unten eine eigene Meldung, nicht zweimal für dasselbe Angebot melden
      if (p.max_price && cand.rawSum <= p.max_price) continue;
      const hit = levels.find(([, t]) => t !== null && cand.raw <= (isRefurb ? t! * 0.9 : t!));
      if (!hit) continue;
      const level = hit[0];
      // nicht erneut melden, wenn in den letzten 7 Tagen schon ein gleich guter/besserer Preis gemeldet wurde – und auch
      // nicht bei jedem Euro weniger: erneut erst ab ≥ 2 % oder ≥ 5 € Verbesserung (Review 17.11.: Meldungsflut bei
      // schwankenden Preisen). Eine höhere Stufe kommt trotz Sperre durch (Review 11.11.).
      const priceKey = cand.raw.toFixed(2);
      const sameOrHigher = LEVEL_ORDER.slice(LEVEL_ORDER.indexOf(level));
      const [prev] = await sql`select min(split_part(dedup_key, ':', 5)::numeric) as m from kb_alerts where product_id = ${p.id} and kind = 'threshold'
        and created_at > now() - interval '7 days'
        and dedup_key like ${`thr:${p.id}:${isRefurb ? 'r' : 'n'}:%`}
        and split_part(dedup_key, ':', 4) in ${sql(sameOrHigher)}`;
      if (prev?.m != null && !enoughBetter(Number(prev.m), cand.raw, multi)) continue;
      // Deal-Meldung zum selben Shop/Preis in den letzten 6 Std. → keine zweite Meldung
      if (await similarRecentAlert(p.id, cand.raw, cand.o.shop, level)) continue;
      const context = isRefurb ? '' : await priceContext(p.id, multi, cand.raw, (multi ? newOnes : newOnes.filter((e) => Number(e.o.pack_size ?? 1) === 1)).filter(trusted).map((e) => Number(e.o.total) / (multi ? Math.max(1, Number(e.o.pack_size ?? 1)) : 1)));
      stats.alerts += await createAlert({
        userId: p.user_id, productId: p.id, kind: 'threshold', level: level as any,
        title: `${LEVEL_LABEL[level]} ${isRefurb ? '(Refurbished) ' : ''}${p.name}: ${fmtEur(cand.raw)}${perPiece}`,
        body: (cand.basket
          ? `${quantity} Stück bei ${where(cand)}: ${basketText(cand.basket)} = ${fmtEur(cand.basket.total)}` +
            (cand.notes ? `, nach ${cand.notes} effektiv ${fmtEur(cand.sum)}` : '') +
            (cand.basket.pieces > quantity ? ` (du bekommst ${cand.basket.pieces} Stück)` : '')
          : `Bei ${where(cand)}: ${fmtEur(cand.o.total)}` + (cand.o.shipping == null ? ' (Versandkosten unbekannt)' : '') +
            (cand.notes ? `, nach ${cand.notes} effektiv ${fmtEur(cand.eff)}` : '')) +
          (p.lowest_seen ? `. Bisher günstigster beobachteter Preis: ${fmtEur(p.lowest_seen)}${perPiece}.` : '.') +
          context + (fakeNote && !isRefurb ? ` ${fakeNote}` : ''),
        // Monat im Schlüssel: derselbe Preis später wieder (Black Week → Weihnachten) wird erneut gemeldet
        url: cand.o.url, dedupKey: `thr:${p.id}:${isRefurb ? 'r' : 'n'}:${level}:${priceKey}:${monthKey()}`,
        data: { price: cand.raw, shop: cand.o.shop, offer: cand.o.id, total: Number(cand.o.total) },
      });
    }

    // 4b) Eigener Wunschpreis (Höchstpreis) erreicht – unabhängig von den Schwellen
    if (p.max_price) {
      for (const cand of [bestRaw, bestRRaw].filter(Boolean) as Cand[]) {
        if (cand.rawSum > p.max_price) continue;
        const isRefurb = cand.o.condition !== 'new';
        stats.alerts += await createAlert({
          userId: p.user_id, productId: p.id, kind: 'threshold', level: 'instant',
          title: `Dein Wunschpreis ist erreicht: ${p.name}${isRefurb ? ' (Refurbished)' : ''} für ${fmtEur(cand.rawSum)}${multi ? ` (${quantity} Stück)` : ''}`,
          body: `Bei ${where(cand)}${cand.basket ? `: ${basketText(cand.basket)}` : ''}. Dein Höchstpreis: ${fmtEur(p.max_price)}.` + (cand.notes ? ` Effektiv ${fmtEur(cand.sum)} nach ${cand.notes}.` : ''),
          url: cand.o.url, dedupKey: `max:${p.id}:${isRefurb ? 'r' : 'n'}:${Math.floor(cand.rawSum / 10)}:${monthKey()}`,
        });
      }
    }

    // 5) Ohne Schwellen (noch keine Analyse): neuer Tiefstpreis deutlich unter bisherigem Minimum
    if (bestRaw && p.threshold_good === null && p.max_price === null && prevLowest && bestRaw.raw < prevLowest * 0.95) {
      stats.alerts += await createAlert({
        userId: p.user_id, productId: p.id, kind: 'threshold', level: 'good',
        title: `Neuer Tiefstpreis: ${p.name} für ${fmtEur(bestRaw.raw)}${perPiece}`,
        body: `Bei ${bestRaw.o.shop}. Bisheriges Minimum seit Beobachtung: ${fmtEur(prevLowest)}.`,
        url: bestRaw.o.url, dedupKey: `low:${p.id}:${Math.floor(bestRaw.raw)}:${monthKey()}`,
      });
    }

    // 5b) Von der Tiefenanalyse empfohlener Kaufzeitpunkt ist da
    const [rec] = await sql`select best_buy_date, best_buy_window from kb_analyses where product_id = ${p.id} order by created_at desc limit 1`;
    if (best && rec?.best_buy_date) {
      const d0 = new Date(rec.best_buy_date).getTime();
      if (Date.now() >= d0 - 12 * 3600_000 && Date.now() <= d0 + 4 * 86400_000) {
        const lvl = levels.find(([, t]) => t !== null && (bestRaw ?? best).raw <= t!)?.[0];
        stats.alerts += await createAlert({
          userId: p.user_id, productId: p.id, kind: 'analysis', level: lvl === 'instant' || lvl === 'top' ? 'top' : lvl === 'good' ? 'good' : 'info',
          title: `Jetzt ist der empfohlene Kaufzeitraum: ${p.name}`,
          body: `${rec.best_buy_window ?? ''}. Aktuell bester Preis: ${fmtEur(best.eff)}${perPiece} bei ${best.o.shop}${multi ? ` (${quantity} Stück: ${fmtEur(best.sum)})` : ''}` +
            (lvl && lvl !== 'wait' ? ` – das ist ein ${LEVEL_LABEL[lvl] ?? 'guter Preis'}.` : `. Die Schwellen sind noch nicht erreicht; schau dir die Angebote trotzdem an.`),
          url: best.o.url, dedupKey: `when:${p.id}:${new Date(rec.best_buy_date).toISOString().slice(0, 10)}`,
        });
      }
    }

    // 6) Hartes Zeitfenster läuft ab
    if (p.window_type === 'hard' && p.window_end && best) {
      const daysLeft = Math.ceil((new Date(p.window_end).getTime() - Date.now()) / 86400000);
      if (daysLeft <= 3 && daysLeft >= 0) {
        stats.alerts += await createAlert({
          userId: p.user_id, productId: p.id, kind: 'threshold', level: 'warning',
          title: `Zeitfenster endet in ${daysLeft} Tag(en): ${p.name}`,
          body: `Aktuell bester Preis: ${fmtEur(multi ? best.sum : best.eff)} bei ${best.o.shop}${multi ? ` für ${quantity} Stück` : ''}. Wenn du es bis dahin brauchst, ist jetzt der Moment.`,
          url: best.o.url, dedupKey: `win:${p.id}:${p.window_end}`,
        });
      }
    }

    // 7) Bündel-Kandidaten sammeln (Gutschein mit Mindestbestellwert)
    for (const v of vouchers.filter((x) => x.kind === 'voucher' && x.min_order && x.shop)) {
      if (namesOtherCategory(v.label, p.name)) continue;
      const atShop = newOnes.find((e) => exactShop(e.o.shop, v.shop));
      if (!atShop || atShop.o.total >= v.min_order!) continue;
      const k = `${p.user_id}:${v.id}`;
      const entry = bundleCandidates.get(k) ?? { voucher: v, items: [] };
      entry.items.push({ product: p.id, name: p.name, offer: atShop.o });
      bundleCandidates.set(k, entry);
    }
  }

  for (const [k, { voucher, items }] of bundleCandidates) {
    if (items.length < 2) continue;
    const sum = round2(items.reduce((s, i) => s + i.offer.total, 0));
    if (sum < voucher.min_order!) continue;
    const userId = k.split(':')[0];
    stats.alerts += await createAlert({
      userId, productId: null, kind: 'bundle', level: 'info',
      title: `Bündeln lohnt sich bei ${voucher.shop}`,
      body: `${items.map((i) => i.name).join(' + ')} = ${fmtEur(sum)} – damit greift dein Gutschein „${voucher.label}“ (ab ${fmtEur(voucher.min_order)}).`,
      url: items[0].offer.url, dedupKey: `bundle:${voucher.id}:${items.map((i) => i.product).sort().join(',')}`,
    });
  }
  return stats;
}

/** Versand unbekannt (Shop nennt keinen): typische Pauschale nur für den Vergleich ansetzen – so schlägt ein Angebot
 *  ohne Versandangabe eines mit bekanntem Versand nur, wenn es um mehr als die übliche Pauschale günstiger ist */
export const TYPICAL_SHIPPING = 5.95;
/** Möbelhäuser liefern große Teile per Spedition (40–110 €): dort höhere Pauschale ansetzen, solange der Versand unbekannt ist */
export const TYPICAL_FREIGHT = 59.95;
const FURNITURE_SHOP = /m(?:ö|oe)bel|xxxlutz|zurbr(?:ü|ue)ggen|home24|segm(?:ü|ue)ller|h(?:ö|oe)ffner|m(?:ö|oe)max|megasb|wohnorama|roller\.de|porta\.de|poco\.de/i;
export function shipPenalty(o: Pick<Offer, 'shipping'> & { shop?: string | null; price?: number | string }): number {
  if (o.shipping != null) return 0;
  return FURNITURE_SHOP.test(o.shop ?? '') && Number(o.price ?? 0) >= 150 ? TYPICAL_FREIGHT : TYPICAL_SHIPPING;
}

type Cand = { o: Offer; eff: number; sum: number; notes: string; basket?: Basket; raw: number; rawSum: number };

/**
 * Endpreis nach Abzügen. Nie global (Regel): Gutscheine/Aktionen/Cashback nur bei exakt passendem Shop,
 * Gutscheine ohne Shop werden ignoriert, Texte mit anderer Abteilung/Kategorie („Backshop“) zählen nicht,
 * Cashback „bis zu …“ wird nicht abgezogen (unklar, welcher Satz gilt).
 */
export function effective(o: Pick<Offer, 'source' | 'shop' | 'price' | 'shipping' | 'total'>, vouchers: Voucher[], rates: Rate[], productName = ''): { eff: number; notes: string } {
  let eff = Number(o.total);
  const notes: string[] = [];
  // Prime: kostenloser Versand bei Amazon
  if (o.source.startsWith('amazon') && o.shipping && vouchers.some((v) => v.kind === 'membership' && /prime/i.test(v.label))) {
    eff -= Number(o.shipping); notes.push('Prime-Versand');
  }
  // Bester einzelner Gutschein
  let bestV: { amount: number; label: string } | null = null;
  for (const v of vouchers.filter((x) => x.kind === 'voucher' && x.value)) {
    if (!v.shop || !exactShop(v.shop, o.shop)) continue;
    if (namesOtherCategory(v.label, productName)) continue;
    if (v.min_order && o.price < v.min_order) continue;
    const amount = v.value_type === 'percent' ? o.price * Number(v.value) / 100 : Number(v.value);
    if (!bestV || amount > bestV.amount) bestV = { amount, label: v.label };
  }
  if (bestV) { eff -= bestV.amount; notes.push(`Gutschein ${bestV.label} (−${fmtEur(bestV.amount)})`); }
  // Cashback über eigene Cashback-Konten
  const portals = vouchers.filter((v) => v.kind === 'cashback').map((v) => v.label.toLowerCase());
  let bestC: { amount: number; label: string } | null = null;
  for (const r of rates) {
    if (!portals.some((p) => r.portal.toLowerCase().includes(p) || p.includes(r.portal.toLowerCase()))) continue;
    if (!exactShop(r.shop, o.shop)) continue;
    if (/bis zu|up to|max\.? ?\d/i.test(r.rate_text ?? '')) continue;
    const amount = r.rate_percent ? o.price * Number(r.rate_percent) / 100 : Number(r.rate_eur ?? 0);
    if (amount > 0 && (!bestC || amount > bestC.amount)) bestC = { amount, label: `${r.portal} ${r.rate_text}` };
  }
  if (bestC) { eff -= bestC.amount; notes.push(`Cashback ${bestC.label} (−${fmtEur(bestC.amount)})`); }
  return { eff: round2(Math.max(0, eff)), notes: notes.join(', ') };
}

/**
 * Einordnung für die Meldung: 30-/90-Tage-Tief (Neuware, Angebote + Preisvergleich-Verlauf, ohne abgelehnte Quellen)
 * und „x % unter dem üblichen Preis“ (Median der aktuellen Angebote seriöser Shops, ab 4 Angeboten).
 */
async function priceContext(productId: string, multi: boolean, price: number, trustedTotals: number[]): Promise<string> {
  const sql = await db();
  const [r] = await sql`
    select min(u) filter (where observed_at > now() - interval '30 days') as low30, min(u) as low90 from (
      select h.observed_at, h.total / case when ${multi} then greatest(h.pack_size, 1) else 1 end as u
      from kb_price_history h
      where h.product_id = ${productId} and h.condition = 'new' and h.observed_at > now() - interval '90 days'
        and (h.series = 'offer' or h.series like 'hist:%') and (${multi} or h.pack_size = 1)
        and not exists (select 1 from kb_offers o join kb_listings l on l.id = o.listing_id where o.id = h.offer_id and l.rejected)
        and not exists (select 1 from kb_listings l where l.product_id = ${productId} and l.rejected
                          and h.series = 'hist:' || l.source and h.shop = l.external_id)
    ) x`;
  const parts: string[] = [];
  const pp = multi ? '/Stück' : '';
  if (r?.low30 != null) parts.push(`30-Tage-Tief ${fmtEur(Number(r.low30))}${pp}`);
  if (r?.low90 != null && (r.low30 == null || Number(r.low90) < Number(r.low30) - 0.005)) parts.push(`90-Tage-Tief ${fmtEur(Number(r.low90))}${pp}`);
  let out = parts.length ? ` ${parts.join(', ')}.` : '';
  if (trustedTotals.length >= 4) {
    const t = [...trustedTotals].sort((a, b) => a - b);
    const median = t.length % 2 ? t[(t.length - 1) / 2] : (t[t.length / 2 - 1] + t[t.length / 2]) / 2;
    const pct = Math.round((1 - price / median) * 100);
    if (pct >= 3) out += ` ${pct} % unter dem üblichen Preis (Median ${fmtEur(median)}${pp} bei ${t.length} seriösen Shops).`;
  }
  return out;
}

async function maxSeen(productId: string): Promise<number | null> {
  const sql = await db();
  const r = await sql`select max(total) as m from kb_price_history h where product_id = ${productId} and observed_at > now() - interval '120 days'
                      and not exists (select 1 from kb_offers o join kb_listings l on l.id = o.listing_id where o.id = h.offer_id and l.rejected)
                      and not exists (select 1 from kb_listings l where l.product_id = ${productId} and l.rejected and h.series = 'hist:' || l.source and h.shop = l.external_id)`;
  return r[0]?.m ? Number(r[0].m) : null;
}

/** Streichpreise, die nie real verlangt wurden, entlarven */
function fakeDiscountNote(o: Offer, maxObserved: number | null): string {
  if (!o.list_price || !maxObserved) return '';
  if (o.list_price > maxObserved * 1.15 && o.list_price > o.total * 1.2) {
    const claimed = Math.round((1 - o.total / o.list_price) * 100);
    return `Achtung: Der Shop wirbt mit −${claimed} % gegenüber ${fmtEur(o.list_price)}, dieser Preis wurde aber nie beobachtet (max. ${fmtEur(maxObserved)}).`;
  }
  return '';
}
