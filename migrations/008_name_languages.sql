-- Which language product names are shown in. Every product keeps its English name (required) and optional
-- Hindi and Marathi names; screens show one main name and, if wanted, a smaller second name under it.

-- The shop's default for everyone in it (owner sets it in My shop). 'none' = no second name.
ALTER TABLE shops ADD COLUMN name_language TEXT NOT NULL DEFAULT 'en' CHECK (name_language IN ('en', 'hi', 'mr'));
ALTER TABLE shops ADD COLUMN second_name_language TEXT NOT NULL DEFAULT 'mr' CHECK (second_name_language IN ('en', 'hi', 'mr', 'none'));

-- A person's own choice (customer, staff, manager, owner), kept on their account so it follows them to any phone.
-- Both NULL = follow the shop's default.
ALTER TABLE users ADD COLUMN name_language TEXT CHECK (name_language IN ('en', 'hi', 'mr'));
ALTER TABLE users ADD COLUMN second_name_language TEXT CHECK (second_name_language IN ('en', 'hi', 'mr', 'none'));
ALTER TABLE users ADD CONSTRAINT chk_users_name_languages_together CHECK ((name_language IS NULL) = (second_name_language IS NULL));
