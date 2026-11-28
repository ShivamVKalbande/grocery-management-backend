-- Who sees purchase prices: the owner and managers always; staff only if the owner allows it.
-- Stock a staff member records without a price waits in "Costs to fill in" (stock_batches.purchase_price IS NULL).
ALTER TABLE shops ADD COLUMN staff_can_see_costs BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX idx_batches_missing_cost ON stock_batches (shop_id, received_at) WHERE purchase_price IS NULL;
