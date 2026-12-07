# Grocery SaaS Backend

Node.js + Express + TypeScript + **PostgreSQL** (16 recommended; 13+ works). JWT auth (access + refresh), role-based access, and the shop
authorization middleware that enforces tenant isolation on every scoped route.

> **Moved from MySQL to PostgreSQL (Nov 2026).** Start with a fresh PostgreSQL database — the old MySQL data is not carried over. The
> 13 MySQL migrations are replaced by `migrations/001_initial_schema.sql` (the same final tables), `002_analysis_views.sql`, `003_master_products_and_salaries.sql`, `004_cost_access.sql`, `005_temporary_passwords.sql` and `006_expenses.sql`.
> The last MySQL version of this backend is `grocery-backend_18.zip`. Sections below that mention migrations 007–013 describe
> changes that are now all part of `001_initial_schema.sql`.

## Set up PostgreSQL (Windows)

1. Install PostgreSQL 16 from <https://www.postgresql.org/download/windows/> (the EDB installer). Remember the password you give the
   `postgres` user; keep port **5432**. pgAdmin comes with it.
2. Open **SQL Shell (psql)** from the Start menu (press Enter for the defaults, then type the `postgres` password) and run:

   ```sql
   CREATE ROLE grocery_app LOGIN PASSWORD 'choose_a_password';
   CREATE DATABASE grocery_saas OWNER grocery_app;
   CREATE DATABASE grocery_saas_test OWNER grocery_app;
   ```
3. In this folder:

   ```powershell
   npm install
   Copy-Item .env.example .env            # set DB_PASSWORD (and real JWT secrets)
   Copy-Item .env.test.example .env.test  # same DB_PASSWORD; DB_NAME stays grocery_saas_test
   npm run migrate
   npm run migrate:test
   npm run create-admin -- --mobile 9000000001 --password "a-strong-password" --name "Platform Admin"
   npm run dev
   ```
   Sign in to the app with that mobile and password to create the first shop.

`npm run migrate` applies each migration file inside one transaction: a file is applied completely or not at all, so a database can't
be left with half a migration (the trouble MySQL gave). `npm run migrate:status` lists what is applied.

macOS / Linux: install PostgreSQL 16 from your package manager, run the three SQL lines with `sudo -u postgres psql`, then the same
`npm` commands.

## Product names in English, Hindi and Marathi (migration 008)

Products keep their English `name` (required) plus optional `name_hi` / `name_mr`. Screens show one main name and an
optional smaller second name.
- Shop default: `shops.name_language` (`en`/`hi`/`mr`, default `en`) and `shops.second_name_language` (also `none`,
  default `mr`), set by the owner with `PATCH /shops/me {nameLanguage, secondNameLanguage}` (the same language twice is
  refused: `SAME_NAME_LANGUAGE`).
- A person's own choice: `users.name_language` / `second_name_language` (both NULL = follow the shop).
  `PUT /shops/me/names {main, second}` or `{followShop: true}`, for anyone in the shop, customers too.
- `GET /shops/me` returns `names: {main, second, ownChoice}` for the person signed in.
- `GET /products/missing-names` (owner/manager): the shop's own main products with no name in its non-English languages
  (master-list items are left out: the admin names those). Saving is the normal `PUT /products/:id {nameHi, nameMr}`.
- Invoice lines now carry `productNameHi` / `productNameMr`.

Tests: `tests/name-languages.test.ts`.

## Online payment: UPI straight to each shop (migration 007)

Every shop is paid into its own account; the platform never holds the money. The owner saves the shop's UPI ID in
My shop (`PATCH /shops/me {upiId, upiPayeeName}`, owner only, checked as `name@bank`, stored lowercase; empty turns it
off). `GET /shops/me` returns `onlinePayment: 'UPI' | 'GATEWAY' | null` to everyone, and `upiId`/`upiPayeeName` only to
the owner and managers.

- An ONLINE order gets `payments.channel = 'UPI'` when the shop has a UPI ID, `'GATEWAY'` when the platform gateway is
  switched on (`PAYMENTS_GATEWAY_ENABLED=true`, still a stub; leave it off in production), else it is refused
  (`ONLINE_NOT_AVAILABLE`).
- `GET /payments/:orderId/upi` (that order's customer): the `upi://pay?pa=…&pn=…&am=…&cu=INR&tn=Order …` link, built on
  the server from the saved UPI ID and the order's own amount (`src/modules/payments/upi.ts`).
- `POST /payments/:orderId/upi-paid {reference?}` (customer): "I have paid". Sets `customer_paid_at`/`customer_ref` and
  sends `UPI_TO_CHECK` to the shop. The payment stays **PENDING**.
- `POST /payments/:orderId/confirm-upi` (owner/manager): the money is in the shop's UPI app → PAID, `confirmed_by`,
  invoice, audit `PAYMENT_RECEIVED_UPI`, customer notified. **The only way a UPI payment becomes PAID.**
- `POST /payments/:orderId/upi-not-received` (owner/manager): clears the claim, tells the customer (`PAYMENT_NOT_RECEIVED`).
- `GET /payments/upi-waiting` (owner/manager): UPI payments not confirmed yet, the ones customers say they paid first.
- `mark-cash-paid` also works on a waiting UPI order (switches it to CASH), except while the customer says they paid.
- A customer who said they paid can't cancel the order themselves; a shop cancel of a paid/claimed UPI order sends
  `REFUND_NEEDED` (the refund itself is done by the owner in their UPI app).
- `GET /orders/:id` `payment` adds `channel`, `customerPaidAt`, `customerRef`, `confirmedAt`, `confirmedBy` (shop only).

Tests: `tests/upi-payments.test.ts`. Later: each shop connecting its own Razorpay account (OAuth, per-shop tokens), which
fills `channel = 'GATEWAY'` per shop.

## Expenses and net profit

`src/modules/expenses` (owner and managers): `GET /expenses?month=2026-11` (expenses, totals by category against last
month, monthly bills due), `POST/PATCH/DELETE /expenses`, `GET/POST /expenses/bills`, `PATCH /expenses/bills/:id`
(`active: false` stops it), `POST /expenses/bills/:id/pay` (one payment per bill per month: `uq_expenses_bill_month`).
A bill counts from the month it was added if its day hadn't passed, else from the next. `remindDueBills()` runs at
start-up and hourly (`server.ts`) and sends a `BILL_DUE` notification to owner and managers once a month.
`GET /reports/profit` totals and `GET /reports/dashboard` `thisMonth` add `expenses`, `salariesPaid` (owner only,
else null), `profitAfterExpenses` and `netProfit` (owner only). View `analysis.expenses` for data analysis.

## Temporary passwords

Nobody chooses a password for someone else. When the platform admin creates a shop, the owner adds a team member, or anyone in
the shop adds a customer with a mobile number, `src/modules/auth/tempPassword.ts` makes a random 8-character password (no look-alike
characters), stores only its hash with `users.must_change_password = TRUE` and `temp_password_expires_at` (7 days), and returns it
once in that response (`tempPassword`, `tempPasswordExpiresAt`). `POST /auth/login` with it returns `{ mustChangePassword, setPasswordToken }`
and **no** access token; `POST /auth/set-password` with that token and a new password signs them in. The token carries a `purpose`, and
`verifyAccessToken` refuses any token with a purpose. Forgot password: `POST /customers/:id/temp-password` (owner/manager),
`POST /team/:userId/temp-password` (owner), `POST /shops/:id/owner-password` (platform admin) make a new one; refresh tokens of a
user waiting for a new password are refused, so their old sign-ins end. `scripts/create-admin.ts` still sets the admin's own password.

## Purchase prices (who sees them)

The purchase price shows the shop's margin, so it belongs to the owner. `src/modules/shops/costAccess.ts` → `canSeeCosts(ctx)`:
owner and managers always; staff only when the owner sets `staffCanSeeCosts` (My shop). For anyone else the API leaves
`purchasePrice`, `profitPerUnit`, `marginPercent` and batch costs out (`null`, with `costsHidden: true`) and ignores any cost they
send. A delivery staff record is saved with `stock_batches.purchase_price = NULL` and the owner and managers get a `COST_MISSING`
notification. `GET /inventory/missing-costs` lists such stock; `PUT /inventory/batches/:id/cost` fills one in, re-costs every sale
that used it (through `order_item_batches`) and, if it's the newest delivery, sets the product's purchase price.
`GET /shops/me` includes `youCanSeeCosts` for the screens.

## Data analysis

- **Ready-made views** in the `analysis` schema (`migrations/002_analysis_views.sql`):
  `analysis.daily_sales` (orders, sales, discounts, cost and profit per shop per day), `analysis.order_lines` (every sold line with
  product, size, category, customer and payment — the usual starting table), `analysis.stock_now` (stock, minimum, low or not).
  Every view keeps `shop_id`; group or filter by it.
- **A read-only login** for analysts and BI tools (Metabase, Power BI, Excel, Python, DBeaver): edit the password in
  `scripts/create-analyst.sql`, then `psql -U postgres -d grocery_saas -f scripts/create-analyst.sql`. It can read every table and view
  (not password hashes) and change nothing. Run it again after future migrations so new tables are readable. It sees **all shops** —
  share it only with people allowed to.
- Times are stored as `TIMESTAMPTZ` (exact moments); days are counted in `DB_TIMEZONE` (`Asia/Kolkata` by default). In your own
  queries: `SET TimeZone = 'Asia/Kolkata';` first, or `created_at AT TIME ZONE 'Asia/Kolkata'`.

## How the code talks to PostgreSQL

`src/config/database.ts` keeps the same calls the repositories always used — `pool.query(sql, { name: value })` with `:name`
placeholders, `[rows]` back, `insertId` from INSERTs, `withTransaction()` — and turns them into PostgreSQL `$1…` parameters
(arrays expand for `IN (:ids)`; text inside quotes and `::type` casts are left alone). BIGINT ids and counts come back as numbers;
money and quantities (`NUMERIC`) as strings, so nothing is ever rounded in JavaScript. Shop codes, product codes and category names
are unique ignoring upper/lower case (as with MySQL), and searches use `ILIKE`. Database errors: `23505` duplicate → 409,
`23503` foreign key → 400/409, `23514`/`22P02`/`22003` bad value → 400.

## What's here

- `src/config/` — env loading, PostgreSQL pool (`withTransaction` helper for
  multi-statement writes like order placement)
- `src/middleware/auth.middleware.ts` — verifies JWT, attaches `req.auth`
- `src/middleware/shopAuth.middleware.ts` — **the tenant-isolation gate**.
  Derives `req.context.shopId` from the verified token only; a client-supplied
  `shop_id` anywhere in the request is never consulted for authorization
- `src/modules/auth/` — login (staff + customer, one endpoint), customer
  registration (shop resolved from `shopCode`, never client-supplied),
  token refresh
- `src/modules/shops/` — platform-admin shop+owner onboarding, `/shops/me`

## Manual smoke test

```bash
# Platform admin creates a shop (seed a users row with is_platform_admin=1 first)
curl -X POST localhost:4000/api/v1/shops \
  -H "Authorization: Bearer <platform-admin-token>" -H "Content-Type: application/json" \
  -d '{"shopName":"Shiv Grocery Store","shopCode":"SHIV001","ownerName":"Shiv","ownerMobile":"9000000001","ownerPassword":"changeme123"}'

# Customer registers against that shop
curl -X POST localhost:4000/api/v1/auth/register -H "Content-Type: application/json" \
  -d '{"shopCode":"SHIV001","name":"Rahul","mobile":"9000000002","password":"changeme123"}'

# Confirm isolation: this token can only ever see shop SHIV001's data
curl localhost:4000/api/v1/shops/me -H "Authorization: Bearer <rahul-access-token>"
```

## Next

All 8 backend phases from the spec are now done. Natural next steps: the
React frontend, or CI (run `npm test` on every push — see below).

## Changes made during frontend Milestone 3

- **Customers no longer see staff-only product data.** `GET /products` and
  `/products/:id` returned the same payload to every role, so a customer token could read
  `purchasePrice`, exact stock, thresholds, product codes, and inactive/unavailable
  products. Customers now get a reduced shape (`inStock` boolean instead of quantities),
  only ACTIVE + available products, 404 on hidden ones, and the `lowStock` filter is
  ignored for them (it would let them probe stock levels). One deliberate exception: the
  checkout error for over-ordering says "available X, requested Y".
- `GET /orders/:id` now includes `payment: {method, status}` (UPI details added in migration 007, see above).
- New `GET /customers/me` (name, mobile, email, and the customer's one shop).
- `GET /inventory/:id/transactions` is camelCase like everything else.
- 6 new tests in `tests/customer-visibility.test.ts`.
- Registering with a mobile number that's already used (at another shop, or by a staff login) now returns `MOBILE_IN_USE` with a plain-language message instead of the database's generic duplicate error. The restriction itself is unchanged: a mobile number is one account on the whole platform. 43 tests total, all passing.

## Changes made during frontend Milestone 4

- **`GET /customers`** (owner/manager): the shop's customers with order count, total spent
  (cancelled orders excluded), last order date, and name/mobile search. Scoped to the caller's shop.
- **Orders now say who they're for** — staff-facing order list and detail include the customer's
  name (and mobile on detail); a customer never gets that block. Needed for handing over a pickup.
- **Daily sales report bug fixed:** day labels came back as full timestamps
  (`2026-10-09T00:00:00.000Z`), which shows the *previous* day on any server running east of UTC.
  They are now plain `YYYY-MM-DD` strings. Report totals are also summed with the fixed-point
  helper instead of JS floats.
- `customers` module restructured to the same controller/service/repository layout as the others.
- 4 new tests in `tests/vendor-views.test.ts` (47 total, all passing).

## Voice parser: forgiving phrasing and unit conversion

- The parser used to accept only five exact sentence shapes. It now also takes the natural variations
  ("Change sugar price to 52" with no "rupees", "Add 20 kg of sugar", "Add 20 kg sugar", "Add sugar 20 kg to
  stock", "Increase sugar stock by 20", "How much sugar do we have?", "Sugar stock", "Remove 2 kg rice as
  expired", packets/boxes/bottles as pieces, ₹/Rs). It still never guesses at anything that changes data:
  product lookup and the confirmation step are unchanged.
- **Bug fixed: spoken units were thrown away.** "Remove 500 grams sugar" was read as quantity 500 and applied
  in the product's own unit, i.e. 500 *kilograms* for a product sold per kg. Quantities are now converted
  exactly (g↔kg, ml↔litre) *before* the preview, so it reads "Remove 0.500 KG" and that is what is saved.
  A unit from a different family (packets of something sold by weight) is refused with an explanation, and an
  amount too fine to store (0.5 g in kg) is refused rather than rounded. If no unit is spoken, the product's
  own unit is assumed and shown in the preview.
- "Add 20 kg **of** sugar" no longer becomes a product called "of sugar".
- 47 new tests (94 total, all passing): a table of phrasings, exact conversion cases, and three end-to-end checks.

## Roles and permissions (as enforced by the API today)

| | Owner | Manager | Staff |
|---|:-:|:-:|:-:|
| Create / edit / remove products, discounts and categories | ✅ | ✅ | ✅ |
| Adjust stock | ✅ | ✅ | ✅ |
| View and progress orders, mark cash received, view invoices | ✅ | ✅ | ✅ |
| Notifications | ✅ | ✅ | ✅ |
| Customer list | ✅ | ✅ | ❌ |
| Dashboard and all reports, low-stock report | ✅ | ✅ | ❌ |
| Voice commands (including adding a product by voice) | ✅ | ✅ | ❌ |
| Add customers and enter a sale for a customer | ✅ | ✅ | ✅ |
| Profit report and today's profit | ✅ | ✅ | ❌ |
| **Manage the team** (add managers/staff, change roles, deactivate, reset passwords) | ✅ | ❌ | ❌ |
| Edit the shop's name, address and phone | ✅ | ❌ (can view) | ❌ |
| Quantity price slabs on products | ✅ | ✅ | ✅ |
| Discounts for one customer | ✅ | ✅ | ❌ |

Customers can only browse their own shop, order, and manage their own orders. Only the platform admin
creates shops. Every product/stock change is written to `audit_logs` with the user who made it
(there is no screen to view the audit log yet).

- **Staff were given the product list on request** (previously owner/manager only). Staff can also
  see a product's cost price in the API response; the screens don't display it.
- **The Team API (`/api/v1/team`, owner only)** lists the shop's people, adds a manager or staff member
  (name, mobile, password, role), and changes a member's role, access (active/deactivated) or password.
  There is one owner per shop, created with the shop; it can't be handed out, changed or deactivated
  here (which also stops an owner locking themselves out). Nobody is ever deleted — deactivating keeps
  their history. Passwords are never written to the audit log (only "reset"). Mobile numbers are unique
  across the whole platform, so a number already used by anyone (customer, owner, staff) is refused.
- **Changes apply immediately.** Tokens last 15 minutes, so for everyone who works in a shop the shop's
  own records are checked on every request (one indexed query): a deactivated person is refused on their
  very next call, and a demoted one loses the old role's rights at once. Customers aren't checked this way.
- **No "forgot password" exists for anyone yet.** The owner can reset a team member's password; a
  forgotten owner or customer password currently has no recovery route.
- Tests: `tests/roles.test.ts` (staff/manager rights) and `tests/team.test.ts` (the team API, immediate
  deactivation and demotion, owner lock-out, cross-shop access, audit log). **112 tests, all passing.**
  manager roles against the real API.

## Setting up or upgrading a database: `npm run migrate`

```bash
npm run migrate          # the database in .env (the one you use by hand)
npm run migrate:test     # the database in .env.test (the one the tests wipe; its name must contain "test")
npm run migrate:status   # list which migrations are applied and which are missing
```

It applies only the files in `migrations/` that the database doesn't have yet, in order, records them in a
`schema_migrations` table, and makes sure the three roles exist. Databases you set up by hand earlier are recognised
the first time (it looks for what each migration created), so nothing runs twice. **Run both commands after every
update**; that replaces running each new `.sql` file yourself. If the tests say tables are missing, it's this.

## Startup migration check

On start the server compares `migrations/*.sql` with `schema_migrations` (or, for hand-built databases, the table/column each migration creates, `src/config/migrationSigns.ts`). If anything is missing it refuses to start with: "The database is missing a migration: 011_….sql. Stop the server, run npm run migrate…". This replaces the "Unknown column …" errors on the first request.

## New price: now or after the old stock (migration 012)

One price on screen at a time. `POST /inventory/:id/adjust` with a new `sellingPrice`/`mrp` takes `priceStarts`: `NOW` (default; everything sells at it) or `AFTER_OLD_STOCK` (stored as `products.next_selling_price` / `next_mrp` / `next_price_batch_id`; customers keep seeing and paying today's price). `startWaitingPriceIfDue()` (`src/modules/products/waitingPrice.ts`) runs after any stock goes out (orders, removals, stock count) and starts the new price when no stock older than that delivery is left, with an audit entry and a vendor notification. An order is always charged at the price shown when it was placed. Staff product shape: `waitingPrice {sellingPrice, mrp, oldStockLeft}`. `POST /products/:id/waiting-price/start`, `DELETE /products/:id/waiting-price`. A real change of selling price/MRP anywhere else (form, voice, import) replaces the waiting price. (Migration 011's per-batch selling price is no longer used for charging; older orders that stored `price_steps` still show them on their bills.) Tests: `tests/old-stock-price.test.ts`.

## Sizes and packs (migration 013)

`products.size_of` (the main product) and `products.size_label` ("100 g", "Pack of 4"). Each size is a normal product row with its own code, prices, stock, batches, discounts and threshold, so pricing, orders, stock and reports need nothing special. `POST /products` with `sizeOf` + `sizeLabel` adds a size (`mainSizeLabel` if the main product has no size yet → otherwise `400 MAIN_NEEDS_SIZE`); name, Hindi/Marathi names, search words, description and category are copied from the main product and kept in step (`copyMainToSizes`) — a size's own update ignores them. Labels are unique per product (`409 SIZE_EXISTS`); the main product can't be removed while it has sizes (`409 HAS_SIZES`). Staff lists are flat, sizes ordered under their main product. **Customers** get one entry per main product (`listGroups`): the fields of the first size in stock, plus `groupId` and `sizes[]` (each visible size's customer shape) when there's more than one; search matches any size's label/code; offers-first and in-stock-first look at all sizes. Bills, orders, low-stock lists, reports and customer discounts show `name + ' ' + size_label`. CSV has `size` and `size_of` (main product's code) columns; main products are created before their sizes. Tests: `tests/product-sizes.test.ts`.

**Product list order**: `GET /products?sort=offers` puts products with an active shop offer or this customer's own product discount first; customers always get in-stock before out-of-stock, then by name.

## Master product list (migration 003)

`master_products`: product details only (name, Hindi/Marathi names, brand, size, category name, unit, search words, description), never prices or stock. Sizes point at a main item (`size_of`), like products. **Visibility:** APPROVED items to every shop; a shop's own suggestion (PENDING, or REJECTED with `reject_reason`) to that shop only. Shop team (owner/manager/staff): `GET /master-products` (with `myProductId` = already in this shop), `POST /master-products` (suggest; 409 `MASTER_EXISTS` with `details.existingId` if an approved item has the same name and size, case-insensitive), `PUT /master-products/:id` (own, not yet approved; a rejected one goes back to PENDING). **Adding to a shop:** `POST /products/from-master {items:[{masterProductId, mrp?, purchasePrice, sellingPrice, openingStock, minStockThreshold, productCode?, categoryId?}]}` — everything checked first (400 `CANNOT_ADD` lists the problems), mains before sizes, a master size goes under the shop's product for its main item, a code like `TATA-SALT-1-KG` is generated, the category is the shop's own (found or created by name). `products.master_product_id` links them (unique per shop); names, size and search words of a linked product can't be changed by the shop and follow the master item when it changes (`syncToShops`). **Admin** (`/master-products/admin…`): list (with `waitingForApproval`, `usedByShops`, and `similar` approved items for each suggestion), create (approved), edit (unit locked once stocked), approve (409 if it would duplicate — merge instead), reject with reason, merge a suggestion into an approved item (shops relinked; a shop that had both keeps its product unlinked), remove (only if unused), CSV template + import (dry run first; rows with the same name become sizes; existing items skipped). `analysis.order_lines` now has `master_product_id` to compare one item across shops. Tests: `tests/master-products.test.ts`.

## Staff details and salary (migration 003, owner only)

`staff_profiles` (joining date, address, emergency contact, ID proof, notes), `staff_salaries` (monthly amount from a month — a raise is a new row, earlier months keep theirs), `salary_payments` (SALARY / ADVANCE / BONUS / DEDUCTION for a salary month, paid on a date by CASH / UPI / BANK). For a month: due = salary + bonuses − deductions; paid = salary paid + advances; balance = due − paid. Routes under `/team` (owner only): `GET /team/salaries?month=YYYY-MM`, `GET /team/:userId/details`, `PUT /team/:userId/profile`, `POST|DELETE /team/:userId/salary`, `GET|POST|DELETE /team/:userId/payments`. Only managers and staff of the owner's own shop (404 otherwise); every change is audit-logged. Code: `src/modules/team/salary.ts`. Tests: `tests/staff-salary.test.ts`.

## Order assignment, stock adjustment, stock shown to customers (migration 010)

**Assignment.** `orders.assigned_to`. `GET /orders/workload` lists active team members with open-order counts, least busy first, and marks the suggested one (staff before managers; tie → longest since their last assignment). `PATCH /orders/:id/assign {userId|null}`: owner/manager may assign anyone active in the shop; staff may only take an unassigned order for themselves. With `shops.auto_assign_orders` on, each new customer order goes to the least busy staff member; counter sales go to whoever enters them. Deactivating a member releases (or, with auto-assign, reassigns) their open orders. The assignee gets a personal notification (`notifications.user_id`). `GET /orders?assigned=me|none|<userId>`. Code: `src/modules/orders/assignment.ts`.

**Stock adjustment.** `POST /inventory/count {items:[{productId, countedStock}], reason?}` (owner, manager, staff) sets each product's stock to what was counted, row-locked, writing one `ADJUSTMENT` per product that differs (batches taken oldest first, or a new batch at the purchase price) and skipping the rest; returns `{changed:[{productId,name,before,after,change}], unchanged}`. All product ids are checked first, so an unknown id changes nothing. Audit `STOCK_COUNT`. This is the intended way to absorb small weighing differences. Tests: `tests/stock-count.test.ts`.

**Stock for customers.** The customer product shape now has `stockLeft` (rounded down: whole pieces, one decimal otherwise) and `fewLeft` (at or below the minimum), but still not the exact stock or the minimum.

**Not used by the app:** `PUT /orders/:id/packing` (per-order packed weight with a tolerance %) and the `weigh_tolerance_percent` / `packed_*` columns stay in the API and database, tested, but no screen calls them. They can be switched back on later.

## MRP, bulk import / export, sample products

**Run `migrations/009_mrp_on_sales_and_imports.sql` on every database** (after 008).

- **MRP rule**: when a product has an MRP, its selling price and every quantity price must be at or below it
  (`400 SELLING_ABOVE_MRP`), on create, edit, quantity prices and new stock. New stock's prices are checked before the
  stock is added. Empty MRP = loose goods.
- **Savings vs MRP**: sale lines store the MRP at the time of sale (`order_items.mrp`). Quotes return
  `totals.mrpSavings`, orders and bills return `mrpSavings` (lines without an MRP count as 0).
- **CSV import / export** (`src/modules/products/bulk.ts`, `src/utils/csv.ts`; owner and manager only):
  - `GET /products/export` — every product with English/Marathi/Hindi names, other words, category, unit, MRP,
    purchase and selling price, min stock, status and current stock. UTF-8 with BOM so Excel shows Devanagari.
    `?template=1` = the header and two example rows.
  - `POST /products/import` `{ csv, apply }` — `apply: false` checks only and returns per-row results (new / update with
    the fields that change / unchanged / problem with reasons and line numbers). `apply: true` saves only when every
    row is fine. Existing products are matched by code and only filled-in cells change; stock of existing products is
    never changed; unit can't change; missing categories are created. Accepts `;` files, `₹` and thousands commas,
    "kg"/"pcs"/"ltr" and common column names. At most 2,000 rows / 1 MB. Cells starting with `= + - @` are exported
    with a leading `'` so a spreadsheet won't run them as formulas.
- `seeds/sample-grocery-products.csv`: 68 common grocery products in 10 categories, with Marathi and Hindi names and
  search words. Prices are realistic estimates; check before use. Import it from the Products page.
- Tests: `tests/mrp-and-bulk.test.ts` (9 new, including importing the sample file). **180 tests, all passing.**

## Stock batches, product names in Hindi and Marathi, multilingual search

**Run `migrations/008_stock_batches_and_product_languages.sql` on every database** (after 007). It turns the stock you
already have into one batch per product at the product's current purchase price.

- **Stock batches (first in, first out)** — `src/modules/inventory/batches.ts`. Every stock-in (opening stock, purchase,
  manual add, return) is a batch with its own purchase price; every stock-out (sale, damage, expiry, manual remove,
  adjustment) takes from the oldest batch first. A sale line stores `cost_total` (the exact cost of the units it used)
  and which batches it used (`order_item_batches`), so cancelling puts stock back into those same batches. The profit
  report uses `cost_total` (older lines fall back to `cost_price × quantity`). Batches always add up to the stock figure
  (tested after every kind of movement).
- **New stock at a new price**: `POST /inventory/:productId/adjust` with `type: PURCHASE` accepts `purchasePrice` (the
  delivery's cost per unit) and optional `sellingPrice` / `mrp`. These update the product from now on; old stock keeps
  its cost. Prices with any other type → 400. `GET /inventory/:productId` returns `batches` on hand, oldest first.
  Editing the purchase price on the product only fills in stock whose cost was unknown; it never re-prices known stock.
- **Names and search words**: products have `nameHi`, `nameMr`, `keywords` (staff only; tidied to "a, b, c"). Search
  splits the query into words; every word must match the English/Hindi/Marathi name, a search word or the code (LIKE
  wildcards escaped). Quotes and order lines carry `nameHi` / `nameMr` (`productNameHi` / `productNameMr`).
- **Customer voice search** drops filler words in English, Hindi and Marathi ("मला … दाखवा", "मुझे … चाहिए", numbers,
  units) before searching. Vendor voice commands are still English only.
- **Quote** lines now include `options`: every discount that could apply and what each saves per unit (for the
  "What will a customer pay?" explanation).
- Tests: `tests/batches-and-languages.test.ts` (11 new); the profit tests now expect first-in-first-out costs.
  **171 tests, all passing.**

## Quantity prices and customer discounts

**Run `migrations/007_price_tiers_and_customer_discounts.sql` on every database you use.** Full write-up for the shop:
the "Customer discounts and quantity pricing" document.

- **One price engine** (`src/modules/pricing/engine.ts`): quantity slab → single best discount (product offer or this
  customer's own) worked out on the slab price → line total, each part rounded half-up to the paisa. Checkout, counter
  sales, the new quote endpoint and the product listing all call it, so the cart and the bill can't disagree.
- **Price slabs**: `PUT /products/:id/price-tiers` (owner/manager/staff) replaces a product's slabs (max 10; quantity > 0;
  price > 0; no two at the same quantity). Products now return `priceTiers`.
- **Customer discounts**: `GET/POST /customers/:id/discounts`, `DELETE /customers/:id/discounts/:discountId` (owner/manager),
  `GET /customers/me/discounts` (customer, no staff note). On everything (percent only) or one product (percent or ₹ per unit),
  optional start/end dates and note. Not allowed on the shared "Walk-in customer" record. Customers' product prices include
  their own discount (and only theirs); `appliedDiscount.source` says `OFFER` or `CUSTOMER`. The customer list has `activeDiscounts`.
- **`POST /orders/quote`**: prices a cart exactly as checkout would, writes and locks nothing. Customers are priced as
  themselves (a `customerId` they send is ignored) and only told whether stock is enough; staff may pass `customerId`
  and also see `available`.
- Orders: the same product listed twice is merged into one line before pricing (so 6 kg + 4 kg gets the 10 kg slab, and
  stock is checked on the total). Lines store `list_price` and `discount_source`; order and bill lines return
  `unit`, `listPrice`, `discountSource`.
- **Bug fixed**: a discount value with three decimals (e.g. `5.555`) crashed with a 500 instead of a validation error.
- Tests: `tests/pricing.test.ts` (11 new). **160 tests, all passing.**

## Platform admin, shop details and registration links

**No new migration** (everything uses columns that already exist). Nothing to run on existing databases.

- **Platform admin API** (`/api/v1/shops`, platform admin only; every other role gets 403):
  - `GET /shops?q=&status=` — every shop with its owner, registered-customer count (walk-ins excluded), active team
    size, products, non-cancelled orders and sales, last order date. `q` searches shop name, code, owner name and mobile.
  - `GET /shops/:id`, `PATCH /shops/:id` (name, address, phone, `status: ACTIVE|INACTIVE`).
  - `POST /shops/:id/owner-password` — sets a new owner password (owners had no recovery route). Never logged, only "reset".
  - `GET /shops/stats` — shops (total/active), registered customers, orders and sales (all time and today), cancelled excluded.
  - `POST /shops` now also takes optional `address`/`phone`, and refuses a taken shop code (`SHOP_CODE_TAKEN`) or owner
    mobile (`MOBILE_IN_USE`) in plain words before inserting anything. All admin actions are written to `audit_logs`
    against the shop concerned (`SHOP_CREATED`, `SHOP_DEACTIVATED`, `SHOP_REACTIVATED`, `SHOP_DETAILS_UPDATED`, `OWNER_PASSWORD_RESET`).
- **Switching a shop off is immediate and complete.** The shop middleware now checks the shop's status on every
  request, for staff *and* customers (customers previously had no per-request check; it's one indexed join). Open sessions
  get `401 SHOP_INACTIVE` on their next call, sign-in and token refresh return `403 SHOP_INACTIVE` with a plain message,
  registration with that code is refused. Nothing is deleted; switching it back on restores everything. A customer
  record set to INACTIVE is now also refused per request (groundwork for blocking a customer; no screen for that yet).
- **Owner edits their shop**: `PATCH /shops/me` (owner only) — name, address, phone (these print on every bill). The shop
  code and status can't be changed this way; any `shopId`/`shopCode` in the body is ignored. `GET /shops/me` now also
  returns camelCase `shopCode` (the old `shop_code` key is kept).
- **Registration by link / QR / code only.** `GET /shops/public/:shopCode` returns one active shop's public details.
  **The public list of all shops (`GET /shops/public`) is removed**: the spec says customers never choose a shop, and the
  list handed every shop's name to anyone who asked.
- Tests: `tests/platform-admin.test.ts` (9 new). The old duplicate-shop-code test now expects `SHOP_CODE_TAKEN` and
  separately checks the database constraint still rejects a direct insert. **149 tests, all passing.**

## Counter sales, customers you add yourselves, and profit

**Run `migrations/006_counter_sales_and_profit.sql` on every database you use** (your working one and the
test one). It makes `customers.user_id` optional and adds `order_items.cost_price`.

- **Purchase price is required** when adding a product (screen, API and voice). Without it profit can't be
  worked out. A product with a purchase price of 0 is allowed. Older products that have none show "No
  purchase price" in the list and must be given one the next time they're edited.
- **Profit uses the cost at the moment of sale.** Every sale line records the product's purchase price
  then, so changing a purchase price later only affects future sales; past sales keep the cost they were
  made at. Profit = sales (after discounts) minus that cost; cancelled orders are excluded; the cost line is
  rounded to 2 decimals the same way the sale line is. Lines with no known cost (sold before this version, or
  from an old product with no purchase price) are left out of cost and profit and counted separately
  ("uncosted lines"), so profit is never overstated.
  - It is *not* an average cost across stock bought at different prices. If your purchase price moves, update
    it on the product when it does.
  - Sales made before this version have no recorded cost and stay that way (no automatic backfill).
- **`GET /reports/profit`** (owner/manager): totals, margin %, per-day or per-month figures, and the most
  profitable products. **`GET /reports/dashboard`** now includes `todaysProfit`. Staff API responses for
  products include `profitPerUnit` and `marginPercent`; customers never see any cost or profit figure.
- **Customers you add** — `POST /customers` (owner, manager, staff): a name and an optional mobile number.
  They have no account and can't sign in. `GET /customers/lookup?q=` (2+ characters, all three roles) returns a
  few matches so staff can pick one to bill without being able to browse the full list or see anyone's spend.
  The owner/manager list shows who has no app account. The same mobile number can't be added twice in one shop.
  - If you record a mobile number for someone and they later try to register themselves with it at your
    shop, they're told it already exists. Leave the number blank for people who won't use the app.
- **Entering an order for a customer** — `POST /orders/counter` (owner, manager, staff): customer (or none,
  which uses the shop's single "Walk-in customer" record), products and quantities, and `paidNow`. It uses the
  same pricing, stock locking and numbering as a customer's own order and accepts no prices.
  - `paidNow: true`: completed immediately, cash recorded as received, bill created.
  - `paidNow: false`: an ordinary order that moves through the usual steps.
  - **A completed counter sale can't be undone in the app yet** (no returns/refunds), the same as any
    completed order.
- Staff and manager roles: both can add customers and enter sales; only owner/manager see profit.
- The server now checks at startup that the three roles exist and says what to run if they don't; tests
  insert the roles themselves, so a fresh test database no longer needs `seeds/001_roles.sql` first.
- **140 tests, all passing** (`tests/counter-sales-and-profit.test.ts` and `tests/startup-checks.test.ts` are new).

## Phase 8 — testing & security

**206 automated tests, all passing, run against a real PostgreSQL
database (not mocked)** — I actually stood one up and ran the full suite
rather than just writing test code and assuming it works; two real bugs
turned up and are fixed (see below).

```bash
npm install
cp .env.test.example .env.test   # PowerShell: Copy-Item .env.test.example .env.test — then edit DB_PASSWORD
npm run migrate:test             # creates the tables in grocery_saas_test (see "Set up PostgreSQL")
npm test                         # 206 tests, against real PostgreSQL
```

**The tests delete every row in the database they run against, so they now refuse to run unless
it is clearly a throwaway one.** They need a `.env.test` (they will not fall back to your normal
`.env`), and its `DB_NAME` must contain "test". Under test, configuration is read only from
`.env.test`, so a setting missing there is an error rather than being quietly borrowed from your
real config. Without these guards, running `npm test` with no `.env.test` used your normal `.env`
and emptied your development database.

`tests/helpers.ts` wipes all business data between tests (one `TRUNCATE … RESTART IDENTITY CASCADE`)
while keeping the seeded `roles` table — no mocking of the
database or HTTP layer; every test goes through `supertest` against the real
Express app and a real PostgreSQL connection pool.

**What's covered** (`tests/*.test.ts`), matching the Phase 8 checklist in
the Phase 1 doc:
- **Tenant isolation** — Shop B cannot see or delete Shop A's category even
  with a valid token and a guessed numeric id (404, not 403 — so Shop B
  can't even learn it exists); a client-supplied `shop_id` query param is
  silently ignored; a customer of Shop A sees zero of Shop B's products.
- **Auth & authorization** — wrong password rejected; no/garbage JWT
  rejected; a platform admin token rejected on shop-scoped routes; a
  customer blocked from creating a category or marking cash paid.
- **Inventory** — low-stock flag on opening stock and clearing after a
  purchase; an adjustment that would go negative is rejected with the stock
  left untouched; `ADJUSTMENT` requires an explicit direction.
- **Discounts & order math** — a 10% discount on ₹50 computes to exactly
  ₹45.00 server-side, and checkout ignores a client-sent fake price entirely.
- **Orders** — insufficient stock rejects the whole order with zero side
  effects; the full `PLACED → ... → COMPLETED` workflow, including that
  skipping a step (`PLACED` straight to `PREPARING`) is rejected; a customer
  can self-cancel only while `PLACED` and stock is restocked; once accepted,
  only the shop can cancel; a customer cannot fetch another customer's order.
- **Concurrency** — two simultaneous checkouts for the last unit of stock:
  exactly one succeeds, the other gets `INSUFFICIENT_STOCK`, final stock is
  `0.000` not negative. Five simultaneous checkouts all get unique order
  numbers. This is the test that actually exercises the `FOR UPDATE` row
  locking, not just the business logic around it.
- **Payments & invoices** — no invoice exists before a payment is confirmed;
  cash can't be marked paid twice; a webhook with a bad signature is
  rejected before touching the database; a correctly-signed webhook marks
  `PAID`, generates an invoice, and is a no-op when the gateway retries it.
- **Voice** — `/command` never mutates data (stock unchanged until
  `/confirm`); a stock query answers immediately with no token; a
  confirmation token signed for Shop A is rejected if replayed against
  Shop B; gibberish input is rejected with a helpful error rather than
  guessed at.
- **SQL injection / constraints** — a product name containing
  `'); DROP TABLE products; --` is stored as inert data (parameterized
  queries hold); duplicate `shop_code` and duplicate `product_code`
  *within one shop* are rejected at the DB constraint level; the same
  `product_code` in a *different* shop is correctly allowed.

**Two real bugs this suite caught:**
1. **`migrations/001_initial_schema.sql` didn't exist.** The core schema
   (shops, users, products, orders, etc.) had only ever lived in the Phase 1
   markdown doc — every earlier phase's setup instructions had you
   copy-paste it by hand. It's now a proper migration file, first in
   sequence. If you've been maintaining your DB by hand from the markdown,
   diff it against this file once.
2. **The `/api/v1/auth` rate limit (20 req/15min) was hardcoded**, not
   driven by `RATE_LIMIT_MAX` like every other limiter — the test suite
   itself started getting `429`s partway through a run. Now configurable
   via `AUTH_RATE_LIMIT_MAX` (`.env.example` updated). Worth deciding
   deliberately for production: 20/15min per IP is reasonable
   anti-credential-stuffing default, but could throttle legitimate users
   behind a shared/office IP — your call.

**Security checklist from the spec, status:**
- ✅ JWT auth, bcrypt hashing, RBAC, shop authorization middleware — Phase 2
- ✅ Input validation (Zod) on every route — all phases
- ✅ SQL injection protection — parameterized queries throughout, verified
  by test
- ✅ Rate limiting — now consistently configurable
- ✅ Secure HTTP headers — `helmet()` in `app.ts`
- ✅ Secrets via environment variables — never committed (`.env` git-ignored)
- ✅ Payment webhook signature verification — Phase 5, verified by test
- ✅ Audit logging on sensitive operations — Phase 3 onward
- **N/A CSRF** — this is a stateless Bearer-token API, not cookie-session
  based, so CSRF (which exploits ambient cookie auth) doesn't apply here.
  It would become relevant only if you later add a cookie-based auth mode.
- **XSS** — not directly applicable to a JSON API with no server-rendered
  HTML; becomes the frontend's responsibility (React escapes by default;
  just don't use `dangerouslySetInnerHTML` on anything server-provided).

**Not covered by this suite** (judgment calls on where effort was best
spent, not oversights): voice command parsing for Hindi/Marathi (not
implemented yet, see Phase 6); load/performance testing; a real payment
gateway integration test (the gateway is still a stub — see Phase 5); full
coverage of every validation edge case (Zod's own test suite already covers
the validation library itself).

## Phase 7 — what's here (dashboard, reports, notifications)

- **`GET /reports/dashboard`** (owner/manager) — today's sales, today's
  orders, pending orders, orders completed today, low-stock product count,
  total products, total active customers. Matches every tile from your
  spec's Vendor Dashboard section.
- **`GET /reports/sales?dateFrom=&dateTo=&groupBy=day|month`** — sales
  totals grouped by day or month, cancelled orders excluded.
- **`GET /reports/orders?dateFrom=&dateTo=`** — total/completed/cancelled/
  pending counts for a date range.
- **`GET /reports/inventory/transactions`** — shop-wide stock transaction
  history (the existing per-product history from Phase 3 is still at
  `GET /inventory/:productId/transactions`; this is the all-products view).
- **`GET /reports/payments`** — unchanged from Phase 5.
- **`src/modules/notifications/`** — `GET /notifications`, `PATCH /:id/read`,
  `PATCH /read-all`. Vendor notifications are shop-wide (any
  owner/manager/staff sees them); customer notifications target one
  customer. Written as a **best-effort side effect** (via `pool`, not the
  triggering transaction's connection) right after the real transaction
  commits — a failed notification write is logged and swallowed, never lets
  a notification failure roll back an order/payment/stock change. Wired into:
  - **Orders**: `NEW_ORDER` (vendor) + `ORDER_PLACED` (customer) on checkout;
    `ORDER_ACCEPTED`/`ORDER_PREPARING`/`ORDER_READY`/`ORDER_COMPLETED`
    (customer) on each status transition; `ORDER_CANCELLED` to whichever
    side didn't do the cancelling.
  - **Payments**: `PAYMENT_RECEIVED` (vendor) + `PAYMENT_CONFIRMATION`
    (customer) on both cash confirmation and the online webhook.
  - **Inventory**: `LOW_STOCK` (vendor) whenever an adjustment leaves a
    product at or below its threshold.
- **Customer Dashboard**: no new backend work — it's a composition of
  endpoints you already have (`GET /shops/me`, `/categories`, `/products`,
  `/orders`, `/notifications`). Worth knowing before frontend work starts so
  you don't look for a dedicated endpoint that isn't needed.
- New migration: `migrations/005_phase7_notifications.sql`.

## Phase 6 — what's here (voice)

**Speech-to-text happens client-side for this MVP** — the browser's Web
Speech API (or a mobile equivalent) transcribes the mic input to text, and
the backend only ever receives `{ text: "..." }`. This matches the spec's
"abstract the voice provider" intent without needing a server-side STT
vendor/API key right now; wiring one in later (for audio-upload support) is
an additive change, not a rework — see "Swapping in server-side STT" below.

- **`src/modules/voice/parser.ts`** — regex/keyword intent parser (English
  only for now). Tested directly against your spec's own five example
  commands ("Add Tata Salt, one kilogram, selling price 30 rupees, stock
  50.", "Add 20 kilograms sugar to stock.", "Remove 500 grams sugar because
  it is damaged.", "How much sugar is available?", "Change sugar price to 52
  rupees.") — all five parse correctly, including the word-number "one
  kilogram" (`numberWords.ts` converts spoken number words to digits).
- **`POST /voice/command`** (owner/manager) — parses the text. A read-only
  query (`STOCK_QUERY`) answers immediately. Everything that mutates data
  (`ADD_PRODUCT`, `ADD_STOCK`, `REMOVE_STOCK`, `PRICE_UPDATE`) returns a
  human-readable `preview` + a `confirmationToken` **without touching the
  database** — matching the spec's "show confirmation before saving" for
  every mutating voice command.
- **`POST /voice/confirm`** — takes that token and actually executes the
  command, by calling the *same* `productsService`/`inventoryService`
  functions the regular REST endpoints use (so voice ops get identical
  validation, pricing math, and audit logging — no parallel code path).
  The token is a short-lived (5 min) signed JWT carrying the already-resolved
  command (`commandToken.ts`) rather than a DB-persisted pending-action row;
  it's tied to the same shop + user who requested it, so it can't be
  replayed by someone else or against a different shop.
- **Product-name resolution** (`productLookup.ts`) happens at `/command`
  time, not at confirm time: an exact case-insensitive name match wins
  outright; otherwise a *unique* partial match is accepted; anything
  ambiguous or not found is rejected immediately with the matching names
  listed, rather than ever guessing which product you meant.
- **`POST /voice/search`** (customer) — read-only product search, shop-scoped
  like every other customer-facing endpoint, no confirmation needed.
- Staff can use voice stock queries via `/command` (read-only) but not
  mutating voice ops, matching your role matrix (voice product/stock
  management is Owner/Manager only).

### Swapping in server-side STT later
If you want audio-upload support (not just browser STT) add a
`SpeechToTextProvider` interface analogous to `payments/gateway.ts`
(`transcribe(audioBuffer, language): Promise<string>`), call it at the top of
a new `/voice/command/audio` route to get `text`, then hand that straight to
the existing `parseVendorCommand(text)` — nothing downstream of parsing
changes.

### Hindi/Marathi
Not implemented yet. `parser.ts` is deliberately a standalone module so
adding Hindi/Marathi means writing an equivalent pattern set there and
selecting one by a `language` parameter — it doesn't touch the
confirm/execute pipeline.

## Phase 5 — what's here

- `src/modules/payments/gateway.ts` — **`PaymentGateway` interface** abstracting
  the actual provider (Razorpay/Cashfree). `RazorpayGateway.createOrder()` is
  currently a **stub** that fabricates a gateway order id without calling any
  real API — swap its body for the real SDK call when you have live
  credentials; nothing else in the payment flow needs to change.
  `verifyWebhookSignature()` is NOT a stub — it already implements the real
  HMAC-SHA256-over-raw-body scheme most gateways (Razorpay included) use, with
  a constant-time comparison.
- **`POST /payments/:orderId/initiate`** (customer) — creates a gateway order
  for an `ONLINE` payment and returns `{gatewayOrderId, amount, currency,
  keyId}` for the frontend's checkout SDK. Never marks anything paid.
- **`POST /payments/:orderId/mark-cash-paid`** (staff/owner/manager) — the
  only way a `CASH` payment becomes `PAID`.
- **`POST /payments/webhook`** — public, no auth, mounted with
  `express.raw()` **before** the global `express.json()` so the signature
  check runs against the gateway's exact bytes. Rejects anything with a bad
  signature before touching the DB; idempotent (a retried webhook for an
  already-processed payment is a no-op); unrecognized `gatewayOrderId`s are
  logged and dropped rather than erroring, so the gateway doesn't keep
  retrying a request we can never fulfill. **Online payment is only ever
  confirmed here — never from a frontend "success" callback.**
- `src/modules/invoices/` — an invoice is generated automatically (same DB
  transaction) the moment a payment — cash or online — is confirmed `PAID`.
  `GET /invoices/:orderId` 404s with `INVOICE_NOT_FOUND` until that happens.
  Invoice amount is snapshotted at generation time so it can't drift if the
  order is touched later.
- `src/modules/reports/` — `GET /reports/payments?dateFrom=&dateTo=`
  (owner/manager only): cash vs online sales, pending amount/count,
  successful count. Sales/inventory/order reports are Phase 7.
- New migration: `migrations/004_phase5_payments_invoices.sql` (adds
  `payments.gateway_order_id` + `updated_at`, and `invoices.amount`).

### Wiring a real gateway later
1. Add the gateway's SDK as a dependency, replace `RazorpayGateway.createOrder()`'s
   body with the real API call (comment in `gateway.ts` shows the shape).
2. Set real values for `PAYMENTS_GATEWAY_KEY_ID` (public) and
   `PAYMENTS_WEBHOOK_SECRET` (private) in `.env`.
3. Point the gateway's webhook config at `POST /api/v1/payments/webhook`.
4. Adjust `webhookPayloadSchema` in `payments/validation.ts` and the parsing
   in `paymentsController.webhook` to match that gateway's real payload shape
   — they currently expect the generic `{gatewayOrderId, status}` this stub
   produces.

## Phase 4 — what's here

- `src/modules/orders/` — checkout, listing, detail, and status transitions
  - **Checkout is all-or-nothing**: one transaction locks the shop row (for a
    gapless per-shop order number like `SHIV001-ORD-000001`) and every
    requested product's inventory row (`FOR UPDATE`), so two customers can't
    both oversell the last unit of something
  - **Prices are never trusted from the client** — only `productId` +
    `quantity` are accepted; unit price and the best active discount are
    looked up and computed server-side at the moment of order placement
    (`src/utils/decimal.ts` gained `addMoney`/`subtractMoney`/
    `multiplyMoneyByQuantity`, all BigInt-based, no floats)
  - Stock is decremented as a `SALE` inventory transaction in the same
    transaction as the order; cancelling restocks via a `RETURN` transaction
  - Status workflow enforced server-side: `PLACED → ACCEPTED → PREPARING →
    READY_FOR_PICKUP → COMPLETED`, or `CANCELLED`. Customers may only cancel
    their own order, and only while it's still `PLACED` — once the shop
    accepts it, only staff/owner/manager can cancel. Every transition is
    recorded in `order_status_history` and `audit_logs`
  - No delivery address/fields anywhere, per the explicit exclusions in your
    spec — pickup only
- Migration: `migrations/003_phase4_orders.sql` adds `order_status_history`
  (orders/order_items/payments already existed from the Phase 1 schema)

## Phase 3 — what's here

- `src/modules/categories/` — CRUD, blocks deleting a category that still
  has live (non-deleted) products
- `src/modules/products/` — CRUD with soft delete, `pricing.ts` computes the
  best active discount using fixed-point arithmetic (`src/utils/decimal.ts` —
  DECIMAL columns are never touched as JS floats), opening stock is created
  atomically with the product
- `src/modules/inventory/` — stock adjustments (`PURCHASE`, `SALE`,
  `ADJUSTMENT` [requires an explicit `direction`], `DAMAGE`, `EXPIRY`,
  `RETURN`, `MANUAL_ADD`, `MANUAL_REMOVE`), each one row-locked
  (`SELECT ... FOR UPDATE`) so concurrent adjustments can't push stock
  negative; low-stock listing; full transaction history per product
- `src/modules/audit/service.ts` — `writeAuditLog()`, called (inside the
  same transaction where relevant) from product creation/update and every
  stock adjustment
- All list/detail routes are open to any shop-scoped role; create/update/
  delete/adjust routes are gated to Owner/Manager (stock adjustments also
  allow Staff), per your role matrix
