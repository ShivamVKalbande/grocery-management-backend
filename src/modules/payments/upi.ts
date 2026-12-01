/**
 * The standard UPI payment link (NPCI's "upi://pay" deep link). Opening it on a phone shows the list of UPI
 * apps (GPay, PhonePe, Paytm, BHIM…) with the shop, the amount and the order number already filled in.
 * The same text inside a QR code works for a customer on a computer: they scan it with their phone.
 *
 * Built on the server from the shop's saved UPI ID and the order's own amount, so the customer's screen
 * can't change who gets paid or how much.
 *
 *   pa = payee address (the shop's UPI ID)   pn = payee name   am = amount in rupees (2 decimals)
 *   cu = currency (always INR)               tn = note the shop sees in their UPI app
 */
export function upiPayLink(p: { upiId: string; payeeName: string; amount: string; note: string }): string {
  const enc = (v: string) => encodeURIComponent(v); // %20 for spaces: some UPI apps show a literal "+"
  return `upi://pay?pa=${enc(p.upiId)}&pn=${enc(p.payeeName)}&am=${enc(p.amount)}&cu=INR&tn=${enc(p.note)}`;
}

/** What a customer may type as the UPI reference: the 12-digit UTR / transaction ID their app shows. */
export const UPI_REF = /^[A-Za-z0-9]{6,30}$/;
