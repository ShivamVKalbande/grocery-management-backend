-- The three team roles (migration 001 already adds them; safe to run again).
INSERT INTO roles (id, name) VALUES
  (1, 'SHOP_OWNER'),
  (2, 'SHOP_MANAGER'),
  (3, 'SHOP_STAFF')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;
