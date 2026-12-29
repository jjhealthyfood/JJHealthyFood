import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";

export function stripeEnabled() {
  return process.env.STRIPE_CHECKOUT_ENABLED === "true";
}
export function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) throw new Error("Missing Stripe configuration");
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}
function adminDatabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing server database configuration");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
export async function startStripeCheckout(
  pedido: Record<string, unknown>, comidas: Record<string, unknown>[], amountCents: number
) {
  if (!stripeEnabled() || !process.env.STRIPE_WEBHOOK_SECRET || !process.env.APP_URL)
    throw new Error("Stripe checkout is not configured");
  const origin = new URL(process.env.APP_URL).origin;
  const stripe = getStripe();
  const db = adminDatabase();
  const id = crypto.randomUUID();
  const expiry = Math.floor(Date.now() / 1000) + 31 * 60;
  const { error } = await db.rpc("reservar_checkout_stripe", {
    p_id: id, p_pedido: pedido, p_comidas: comidas,
    p_amount_cents: amountCents, p_expires_at: new Date(expiry * 1000).toISOString(),
  });
  if (error) throw new Error(error.message);
  let session: Stripe.Checkout.Session | undefined;
  try {
    session = await stripe.checkout.sessions.create({
      mode: "payment",
      ui_mode: "hosted",
      payment_method_types: ["card"],
      line_items: [{ quantity: 1, price_data: {
        currency: "usd", unit_amount: amountCents,
        product_data: { name: "JJ Healthy Food meal order" },
      }}],
      client_reference_id: id,
      metadata: { jj_checkout_id: id },
      expires_at: expiry,
      success_url: origin + "/pedido/pago?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: origin + "/pedido/pago?cancelled=1",
    }, { idempotencyKey: id });
    if (!session.url) throw new Error("Missing Checkout URL");
    const { error: saveError } = await db.from("stripe_checkout_drafts")
      .update({ session_id: session.id }).eq("id", id);
    if (saveError) throw saveError;
    return session.url;
  } catch (e) {
    // Do not give a checkout URL when its DB reference could not be saved.
    // Leave the reservation to expire if there is any uncertainty.
    if (session) {
      try { await stripe.checkout.sessions.expire(session.id); } catch { /* expiry is automatic */ }
    }
    throw e;
  }
}
export async function recordStripePayment(session: Stripe.Checkout.Session) {
  const id = session.metadata?.jj_checkout_id;
  if (!id) return null; // Other checkouts in the same Stripe account are unrelated.
  if (session.mode !== "payment" || session.payment_status !== "paid" ||
      session.currency !== "usd" || session.amount_total === null) return null;
  if (session.client_reference_id !== id) throw new Error("Checkout reference mismatch");
  const { data, error } = await adminDatabase().rpc("confirmar_checkout_stripe", {
    p_id: id, p_session_id: session.id, p_amount_cents: session.amount_total,
  });
  if (error) throw error;
  return data as string;
}
export async function releaseStripeReservation(session: Stripe.Checkout.Session) {
  const id = session.metadata?.jj_checkout_id;
  if (!id) return;
  const { error } = await adminDatabase().from("stripe_checkout_drafts")
    .update({ expires_at: new Date().toISOString(), pedido: {}, comidas: [] })
    .eq("id", id).eq("session_id", session.id).is("paid_at", null);
  if (error) throw error;
}
