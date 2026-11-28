-- Ready-made views for data analysis (read them like tables: SELECT * FROM analysis.daily_sales …).
-- They live in their own schema, "analysis", so they never get in the way of the app's tables.
-- Every view keeps shop_id: filter or group by it — each shop's data is its own.
CREATE SCHEMA IF NOT EXISTS analysis;

-- Sales, cost and profit per shop per day (cancelled orders left out). Days are in the database's time zone
-- setting for the session (the app uses DB_TIMEZONE, Asia/Kolkata by default).
CREATE VIEW analysis.daily_sales AS
SELECT o.shop_id,
       s.name                                         AS shop_name,
       o.created_at::date                             AS day,
       COUNT(DISTINCT o.id)                           AS orders,
       SUM(oi.line_total)                             AS sales,
       SUM(oi.discount * oi.quantity)                 AS discounts_given,
       SUM(oi.cost_total) + COALESCE(SUM(oi.packing_cost), 0) AS cost,
       SUM(oi.line_total) FILTER (WHERE oi.cost_total IS NOT NULL)
         - SUM(oi.cost_total) - COALESCE(SUM(oi.packing_cost), 0) AS profit_on_costed_lines,
       COUNT(*) FILTER (WHERE oi.cost_total IS NULL)  AS lines_without_cost
FROM orders o
JOIN shops s ON s.id = o.shop_id
JOIN order_items oi ON oi.order_id = o.id
WHERE o.status <> 'CANCELLED'
GROUP BY o.shop_id, s.name, o.created_at::date;

-- Every sold line with its product, size, category, customer and payment — the "flat table" most analysis starts from.
CREATE VIEW analysis.order_lines AS
SELECT o.shop_id,
       o.id               AS order_id,
       o.order_number,
       o.created_at       AS ordered_at,
       o.status           AS order_status,
       o.customer_id,
       c.name             AS customer_name,
       p.id               AS product_id,
       p.product_code,
       p.name             AS product_name,
       p.size_label,
       COALESCE(p.size_of, p.id) AS product_group_id, -- all sizes of one product share this
       cat.name           AS category,
       p.unit,
       oi.quantity,
       oi.unit_price,
       oi.mrp,
       oi.discount        AS discount_per_unit,
       oi.discount_source,
       oi.line_total,
       oi.cost_total,
       pay.method         AS payment_method,
       pay.status         AS payment_status
FROM orders o
JOIN order_items oi ON oi.order_id = o.id
JOIN products p ON p.id = oi.product_id
LEFT JOIN categories cat ON cat.id = p.category_id
LEFT JOIN customers c ON c.id = o.customer_id
LEFT JOIN LATERAL (SELECT method, status FROM payments WHERE order_id = o.id ORDER BY id DESC LIMIT 1) pay ON TRUE;

-- Stock right now, with the minimum and whether it is low.
CREATE VIEW analysis.stock_now AS
SELECT p.shop_id,
       p.id            AS product_id,
       p.product_code,
       p.name          AS product_name,
       p.size_label,
       cat.name        AS category,
       p.unit,
       i.current_stock,
       p.min_stock_threshold,
       i.current_stock <= p.min_stock_threshold AS is_low,
       p.selling_price,
       p.purchase_price,
       p.status
FROM products p
JOIN inventory i ON i.product_id = p.id
LEFT JOIN categories cat ON cat.id = p.category_id
WHERE p.deleted_at IS NULL;
