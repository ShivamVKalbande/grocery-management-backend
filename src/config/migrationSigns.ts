// No imports: the migrate script uses this without loading the server's database setup.

/** Something each migration created. Used only to recognise migrations applied by hand before this script. */
export const ALREADY_THERE: Record<string, { table: string; column?: string }> = {
  '001_initial_schema.sql': { table: 'users' },
  '002_phase3_additions.sql': { table: 'products', column: 'is_available' },
  '003_phase4_orders.sql': { table: 'order_status_history' },
  '004_phase5_payments_invoices.sql': { table: 'invoices', column: 'amount' },
  '005_phase7_notifications.sql': { table: 'notifications' },
  '006_counter_sales_and_profit.sql': { table: 'order_items', column: 'cost_price' },
  '007_price_tiers_and_customer_discounts.sql': { table: 'customer_discounts' },
  '008_stock_batches_and_product_languages.sql': { table: 'order_item_batches' },
  '009_mrp_on_sales_and_imports.sql': { table: 'order_items', column: 'mrp' },
  '010_packing_weights_and_order_assignment.sql': { table: 'orders', column: 'assigned_to' },
  '011_batch_selling_price.sql': { table: 'stock_batches', column: 'selling_price' },
};
