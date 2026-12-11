'use client';

import { createContext, useContext, useReducer, useState, useEffect } from 'react';
import { bundlePct, bundleUnitPrice, payUnitPrice } from '../../lib/pricing';
import { supabase } from '../../lib/supabase';
import { normalizeSetting } from '../../lib/site-defaults';

const CartContext = createContext(null);

// Two of the same product configured differently (a black bow vs a red one) are
// different line items, so the cart is keyed by the configuration, not the slug.
export function cartLineId(item) {
  const opts = item?.options && Object.keys(item.options).length ? JSON.stringify(item.options) : '';
  return [item?.slug, item?.variation || '', opts, item?.customNote || ''].join('|');
}

// The chosen configuration as one readable line — used in the cart, on the order
// and in emails, so staff packing the box can see exactly what was picked.
export function itemOptionsText(item) {
  const parts = [];
  if (item?.variation) parts.push(item.variation);
  for (const [label, value] of Object.entries(item?.options || {})) {
    if (value) parts.push(`${label}: ${value}`);
  }
  return parts.join(' · ') || null;
}

function cartReducer(state, action) {
  switch (action.type) {
    case 'ADD': {
      const addQty = action.qty || 1;
      const lineId = cartLineId(action.item);
      const existing = state.find((i) => i.lineId === lineId);
      if (existing) {
        // Adding a bundle over a product already in the cart folds it into the bundle.
        const bundleFields = action.item.bundleTiers
          ? { bundleTiers: action.item.bundleTiers, bulkDiscountQty: null, bulkDiscountPct: null }
          : {};
        return state.map((i) =>
          i.lineId === lineId ? { ...i, ...bundleFields, qty: i.qty + addQty } : i
        );
      }
      return [...state, { ...action.item, lineId, qty: addQty }];
    }
    case 'REMOVE':
      return state.filter((i) => i.lineId !== action.lineId);
    case 'UPDATE_QTY': {
      if (action.qty < 1) return state.filter((i) => i.lineId !== action.lineId);
      return state.map((i) =>
        i.lineId === action.lineId ? { ...i, qty: action.qty } : i
      );
    }
    default:
      return state;
  }
}

// The price to strike through: the pre-sale list price when the product was on
// sale, otherwise the plain unit price. `numericPrice` is already sale-adjusted,
// so without `listPrice` the cart could never show what the customer saved.
export function itemCompareAtPrice(item) {
  const list = Number(item?.listPrice) || 0;
  return list > item.numericPrice ? list : item.numericPrice;
}

// Total discount off the list price, sale and bulk combined, as a percentage.
export function itemDiscountPct(item) {
  const compareAt = itemCompareAtPrice(item);
  const eff = itemEffectivePrice(item);
  if (!(compareAt > eff)) return 0;
  return Math.round((1 - eff / compareAt) * 100);
}

// Online (Bank Transfer) unit price for an item with payment-based pricing, else null.
export function itemOnlineUnitPrice(item) {
  return item?.payPct ? payUnitPrice(item.listPrice, item.payPct.online) : null;
}

// Effective unit price: the bundle discount while the bundle still qualifies,
// otherwise the bulk discount once its quantity threshold is met.
export function itemEffectivePrice(item) {
  if (item.bundlePct > 0) {
    return bundleUnitPrice(item.numericPrice, item.bundlePct);
  }
  if (
    item.bulkDiscountQty >= 2 &&
    item.bulkDiscountPct > 0 &&
    item.qty >= item.bulkDiscountQty
  ) {
    return Math.round(item.numericPrice * (1 - item.bulkDiscountPct / 100));
  }
  return item.numericPrice;
}

export function CartProvider({ children }) {
  const [cartItems, dispatch] = useReducer(cartReducer, []);
  const [open, setOpen] = useState(false);
  // A promo code verified on the product page, carried through to checkout.
  // { code, pct } or null. Checkout still re-derives the discount from `pct`.
  const [promo, setPromo] = useState(null);
  // Per-product price by payment method (admin -> Site Content): { slug: { cod, online } }.
  const [payPricing, setPayPricing] = useState({});

  useEffect(() => {
    let alive = true;
    supabase.from('site_settings').select('value').eq('key', 'payment_pricing').maybeSingle()
      .then(({ data }) => { if (alive && data) setPayPricing(normalizeSetting('payment_pricing', data.value)); });
    return () => { alive = false; };
  }, []);

  function addToCart(item, qty) {
    dispatch({ type: 'ADD', item, qty });
    setOpen(true);
  }
  function removeFromCart(lineId) {
    dispatch({ type: 'REMOVE', lineId });
  }
  function updateQty(lineId, qty) {
    dispatch({ type: 'UPDATE_QTY', lineId, qty });
  }

  // The bundle discount is re-derived from what is still in the cart, so removing
  // bundle items drops the rest to the tier they now qualify for (or none).
  const bundleCount = cartItems.reduce((s, i) => s + (i.bundleTiers ? i.qty : 0), 0);
  const items = cartItems.map((raw) => {
    const i = raw.bundleTiers ? { ...raw, bundlePct: bundlePct(bundleCount, raw.bundleTiers) } : raw;
    const pp = payPricing[i.slug];
    if (!pp || i.noPayPricing) return i;
    // The cart carries the Cash on Delivery price (COD is the checkout default); the
    // original price is the list price, and checkout takes the online price from `payPct`.
    // Derived here, from the item's own prices, so every "add to cart" path agrees.
    // A COD % of 0 keeps the product's normal price (its sale price, if it has one).
    const orig = Math.max(Number(i.listPrice) || 0, Number(i.numericPrice) || 0);
    return { ...i, listPrice: orig, numericPrice: pp.cod > 0 ? payUnitPrice(orig, pp.cod) : i.numericPrice, payPct: pp };
  });

  const totalItems = items.reduce((s, i) => s + i.qty, 0);
  const totalPrice = items.reduce((s, i) => s + itemEffectivePrice(i) * i.qty, 0);
  // What the same basket would have cost at list price — drives the "you saved" line.
  const totalCompareAt = items.reduce((s, i) => s + itemCompareAtPrice(i) * i.qty, 0);
  const totalSavings = Math.max(0, totalCompareAt - totalPrice);

  return (
    <CartContext.Provider
      value={{ items, open, setOpen, promo, setPromo, addToCart, removeFromCart, updateQty, totalItems, totalPrice, totalCompareAt, totalSavings }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  return useContext(CartContext);
}
