import { getStripe, recordStripePayment, releaseStripeReservation } from "@/lib/stripe/checkout";

export const runtime = "nodejs";
export async function POST(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const signature = request.headers.get("stripe-signature");
  if (!secret || !signature) return Response.json({ error: "Webhook unavailable" }, { status: 400 });
  const stripe = getStripe();
  let event;
  try {
    event = stripe.webhooks.constructEvent(await request.text(), signature, secret);
  } catch {
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }
  try {
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      await recordStripePayment(event.data.object);
    } else if (event.type === "checkout.session.expired") {
      await releaseStripeReservation(event.data.object);
    }
    return Response.json({ received: true });
  } catch {
    console.error("Stripe event processing failed", event.id);
    return Response.json({ error: "Payment processing failed" }, { status: 500 });
  }
}
