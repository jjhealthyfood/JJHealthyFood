import Link from "next/link";
import { getStripe, recordStripePayment } from "@/lib/stripe/checkout";

export const dynamic = "force-dynamic";

export default async function PagoPage({ searchParams }: { searchParams: Promise<{ session_id?: string; cancelled?: string }> }) {
  const { session_id, cancelled } = await searchParams;
  let heading = "Payment confirmation pending";
  let message = "If you completed checkout, please wait for confirmation. Do not submit another payment until you've checked your receipt.";
  if (cancelled === "1") {
    heading = "Checkout cancelled";
    message = "Your order has not been confirmed. If you already paid, check your Stripe receipt before placing another order.";
  } else if (typeof session_id === "string" && /^cs_(test|live)_[A-Za-z0-9]+$/.test(session_id)) {
    try {
      const session = await getStripe().checkout.sessions.retrieve(session_id);
      const id = await recordStripePayment(session);
      if (id) {
        heading = "Payment confirmed!";
        message = "Thank you! Your order #" + id.slice(0, 5).toUpperCase() + " has been received.";
      }
    } catch {
      // The webhook will retry order fulfillment.
    }
  }
  return <main className="min-h-screen bg-surface flex items-center justify-center px-6">
    <section className="max-w-md w-full rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 text-center space-y-5">
      <h1 className="font-display text-2xl font-semibold text-primary">{heading}</h1>
      <p className="text-on-surface-variant">{message}</p>
      <Link href="/pedido" className="inline-block bg-primary text-on-primary rounded-2xl px-6 py-3 font-semibold">Back to JJ Healthy Food</Link>
    </section>
  </main>;
}
