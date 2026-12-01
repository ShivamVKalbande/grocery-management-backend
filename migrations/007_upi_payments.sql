-- Online payment straight to the shop's own UPI ID, no payment gateway.
-- The money goes from the customer's UPI app to the shop's account; the platform never holds it.
-- Nothing is marked paid because the customer says so: the owner or a manager checks their own UPI app
-- and taps "Payment received". That is the only way a UPI payment becomes PAID.

-- The shop's UPI ID (e.g. shivgrocery@okaxis) and the name UPI apps show the customer. Owner sets these.
ALTER TABLE shops ADD COLUMN upi_id VARCHAR(100);
ALTER TABLE shops ADD COLUMN upi_payee_name VARCHAR(100);

-- How an ONLINE payment is collected: through a gateway (Razorpay, later) or by UPI to the shop's own ID.
-- NULL for CASH.
ALTER TABLE payments ADD COLUMN channel TEXT CHECK (channel IN ('GATEWAY', 'UPI'));
UPDATE payments SET channel = 'GATEWAY' WHERE method = 'ONLINE';

-- The customer tapped "I have paid" (with the 12-digit UPI reference if they typed it). Only a hint for the
-- shop to look for the money: the payment stays PENDING until the shop confirms.
ALTER TABLE payments ADD COLUMN customer_paid_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN customer_ref VARCHAR(30);
-- Who in the shop confirmed the money arrived (or collected the cash).
ALTER TABLE payments ADD COLUMN confirmed_by BIGINT REFERENCES users (id);
ALTER TABLE payments ADD COLUMN confirmed_at TIMESTAMPTZ;

-- "Payments to check": UPI payments still waiting, per shop.
CREATE INDEX idx_payments_upi_waiting ON payments (shop_id, customer_paid_at) WHERE channel = 'UPI' AND status = 'PENDING';
