/* أكلة بيتي — ترحيل التطبيق على Supabase: تعديلات المخطط + RLS + دوال الكتابة */
BEGIN;

/* ١) ملف المطبخ: بلد/محافظة/منطقة نصية + area_id اختياري */
ALTER TABLE cook ALTER COLUMN area_id DROP NOT NULL;
ALTER TABLE cook ADD COLUMN IF NOT EXISTS country_code varchar(2) NOT NULL DEFAULT 'EG';
ALTER TABLE cook ADD COLUMN IF NOT EXISTS governorate varchar(80);
ALTER TABLE cook ADD COLUMN IF NOT EXISTS area_name varchar(80);

/* ٢) الأكلة: اسم التصنيف زي ما التطبيق بيستخدمه */
ALTER TABLE dish ADD COLUMN IF NOT EXISTS category_name varchar(60);

/* ٣) العروض */
DROP VIEW IF EXISTS v_dish_market;
CREATE VIEW v_dish_market AS
SELECT d.id, d.name, d.description, d.price_cents, d.image_url, d.active,
       d.cook_id, u.name AS cook_name, k.kitchen_name, k.show_contact,
       k.country_code, k.governorate, COALESCE(k.area_name, a.name_ar) AS area_name,
       d.category_id, COALESCE(d.category_name, cat.name_ar) AS category_name,
       d.created_at, d.updated_at
FROM dish d
JOIN cook k ON k.user_id = d.cook_id
JOIN app_user u ON u.id = d.cook_id
LEFT JOIN area a ON a.id = k.area_id
LEFT JOIN category cat ON cat.id = d.category_id;

DROP VIEW IF EXISTS v_order_details;
CREATE VIEW v_order_details WITH (security_invoker = true) AS
SELECT o.id, o.created_at, o.state,
       CASE o.state
            WHEN 'placed' THEN 'في انتظار رد المطبخ'
            WHEN 'accepted' THEN 'المطبخ وافق على الطلب'
            WHEN 'rejected' THEN 'المطبخ اعتذر عن الطلب'
            WHEN 'delivered' THEN 'تم التسليم'
            WHEN 'payment_pending' THEN 'في انتظار الدفع'
            WHEN 'payment_failed' THEN 'الدفع ما تمّش'
            WHEN 'cancelled' THEN 'الطلب ملغي'
       END AS state_ar,
       o.method, COALESCE(co.payment, ca.payment) AS payment,
       o.qty, o.unit_cents, o.total_cents, o.dish_id, o.dish_name,
       d.name AS dish_current_name,
       o.buyer_id, b.name AS buyer_name, b.email AS buyer_email,
       o.cook_id, k.name AS cook_name, o.address, o.phone
FROM orders o
JOIN app_user b ON b.id = o.buyer_id
JOIN app_user k ON k.id = o.cook_id
LEFT JOIN dish d ON d.id = o.dish_id
LEFT JOIN cash_order co ON co.order_id = o.id
LEFT JOIN card_order ca ON ca.order_id = o.id;

/* ٤) دوال الكتابة (تتجاوز RLS بحساب المالك، وبتتحقق من المستخدم بنفسها) */
CREATE OR REPLACE FUNCTION api_place_order(p_dish_id uuid, p_qty integer, p_method varchar, p_address varchar, p_phone varchar)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_dish dish;
    v_order uuid;
    v_state varchar(16);
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'لازم تسجل دخول الأول.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM buyer b WHERE b.user_id = v_uid) THEN
        RAISE EXCEPTION 'الطلب متاح من حساب المشتري بس.';
    END IF;
    IF p_qty IS NULL OR p_qty < 1 OR p_qty > 20 THEN RAISE EXCEPTION 'راجع الكمية (١ إلى ٢٠).'; END IF;
    IF p_method NOT IN ('cod','card') THEN RAISE EXCEPTION 'اختار طريقة دفع.'; END IF;
    SELECT * INTO v_dish FROM dish d WHERE d.id = p_dish_id AND d.active;
    IF NOT FOUND THEN RAISE EXCEPTION 'الأكلة مش متاحة دلوقتي.'; END IF;
    IF v_dish.cook_id = v_uid THEN RAISE EXCEPTION 'ماتقدرش تطلب من مطبخك.'; END IF;

    v_state := CASE WHEN p_method = 'cod' THEN 'placed' ELSE 'payment_pending' END;

    INSERT INTO orders (buyer_id, cook_id, dish_id, dish_name, unit_cents, qty, total_cents, method, state, address, phone)
    VALUES (v_uid, v_dish.cook_id, v_dish.id, v_dish.name, v_dish.price_cents, p_qty,
            v_dish.price_cents * p_qty, p_method, v_state, p_address, p_phone)
    RETURNING id INTO v_order;

    IF p_method = 'cod' THEN
        INSERT INTO cash_order (order_id, payment) VALUES (v_order, 'due_on_delivery');
    ELSE
        INSERT INTO card_order (order_id, payment) VALUES (v_order, 'sandbox_pending');
    END IF;
    RETURN v_order;
END $$;

CREATE OR REPLACE FUNCTION api_cook_set_state(p_order uuid, p_target varchar)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_order orders;
    v_payment varchar(20);
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'لازم تسجل دخول الأول.'; END IF;
    IF p_target NOT IN ('accepted','rejected','delivered') THEN RAISE EXCEPTION 'حالة غير معروفة.'; END IF;
    SELECT * INTO v_order FROM orders o WHERE o.id = p_order FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'الطلب مش موجود.'; END IF;
    IF v_order.cook_id <> v_uid THEN RAISE EXCEPTION 'ماعندكش صلاحية على الطلب ده.'; END IF;

    IF v_order.method = 'cod' THEN
        SELECT payment INTO v_payment FROM cash_order WHERE order_id = p_order;
        IF p_target = 'rejected' THEN v_payment := 'not_collected';
        ELSIF p_target = 'delivered' THEN v_payment := 'paid_on_delivery'; END IF;
        UPDATE cash_order SET payment = v_payment WHERE order_id = p_order;
    ELSE
        SELECT payment INTO v_payment FROM card_order WHERE order_id = p_order;
        IF p_target = 'rejected' THEN v_payment := 'sandbox_released'; END IF;
        UPDATE card_order SET payment = v_payment WHERE order_id = p_order;
    END IF;

    UPDATE orders SET state = p_target WHERE id = p_order;
END $$;

CREATE OR REPLACE FUNCTION api_simulate_payment(p_order uuid, p_ok boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_uid uuid := auth.uid();
    v_order orders;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'لازم تسجل دخول الأول.'; END IF;
    SELECT * INTO v_order FROM orders o WHERE o.id = p_order FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'الطلب مش موجود.'; END IF;
    IF v_order.buyer_id <> v_uid THEN RAISE EXCEPTION 'الطلب مش بتاعك.'; END IF;
    IF v_order.method <> 'card' OR v_order.state <> 'payment_pending' THEN
        RAISE EXCEPTION 'الطلب مش في انتظار دفع.';
    END IF;
    IF p_ok THEN
        UPDATE card_order SET payment = 'sandbox_paid' WHERE order_id = p_order;
        UPDATE orders SET state = 'placed' WHERE id = p_order;
    ELSE
        UPDATE card_order SET payment = 'sandbox_failed' WHERE order_id = p_order;
        UPDATE orders SET state = 'payment_failed' WHERE id = p_order;
    END IF;
END $$;

/* ٥) RLS */
ALTER TABLE app_user      ENABLE ROW LEVEL SECURITY;
ALTER TABLE cook          ENABLE ROW LEVEL SECURITY;
ALTER TABLE cook_contact  ENABLE ROW LEVEL SECURITY;
ALTER TABLE buyer         ENABLE ROW LEVEL SECURITY;
ALTER TABLE dish          ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders        ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_order    ENABLE ROW LEVEL SECURITY;
ALTER TABLE card_order    ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_event   ENABLE ROW LEVEL SECURITY;
ALTER TABLE area          ENABLE ROW LEVEL SECURITY;
ALTER TABLE category      ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS p_app_user_self ON app_user;
CREATE POLICY p_app_user_self ON app_user FOR SELECT USING (id = auth.uid());
DROP POLICY IF EXISTS p_app_user_ins ON app_user;
CREATE POLICY p_app_user_ins ON app_user FOR INSERT WITH CHECK (id = auth.uid());
DROP POLICY IF EXISTS p_app_user_upd ON app_user;
CREATE POLICY p_app_user_upd ON app_user FOR UPDATE USING (id = auth.uid()) WITH CHECK (id = auth.uid());

DROP POLICY IF EXISTS p_cook_read ON cook;
CREATE POLICY p_cook_read ON cook FOR SELECT USING (true);
DROP POLICY IF EXISTS p_cook_ins ON cook;
CREATE POLICY p_cook_ins ON cook FOR INSERT WITH CHECK (user_id = auth.uid());
DROP POLICY IF EXISTS p_cook_upd ON cook;
CREATE POLICY p_cook_upd ON cook FOR UPDATE USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS p_contact_read ON cook_contact;
CREATE POLICY p_contact_read ON cook_contact FOR SELECT USING (
    cook_id = auth.uid()
    OR (auth.uid() IS NOT NULL AND EXISTS (SELECT 1 FROM cook k WHERE k.user_id = cook_contact.cook_id AND k.show_contact))
);
DROP POLICY IF EXISTS p_contact_ins ON cook_contact;
CREATE POLICY p_contact_ins ON cook_contact FOR INSERT WITH CHECK (cook_id = auth.uid());
DROP POLICY IF EXISTS p_contact_upd ON cook_contact;
CREATE POLICY p_contact_upd ON cook_contact FOR UPDATE USING (cook_id = auth.uid()) WITH CHECK (cook_id = auth.uid());

DROP POLICY IF EXISTS p_buyer_self ON buyer;
CREATE POLICY p_buyer_self ON buyer FOR SELECT USING (user_id = auth.uid());
DROP POLICY IF EXISTS p_buyer_ins ON buyer;
CREATE POLICY p_buyer_ins ON buyer FOR INSERT WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS p_dish_read ON dish;
CREATE POLICY p_dish_read ON dish FOR SELECT USING (active = true OR cook_id = auth.uid());
DROP POLICY IF EXISTS p_dish_ins ON dish;
CREATE POLICY p_dish_ins ON dish FOR INSERT WITH CHECK (cook_id = auth.uid() AND EXISTS (SELECT 1 FROM cook k WHERE k.user_id = auth.uid()));
DROP POLICY IF EXISTS p_dish_upd ON dish;
CREATE POLICY p_dish_upd ON dish FOR UPDATE USING (cook_id = auth.uid()) WITH CHECK (cook_id = auth.uid());
DROP POLICY IF EXISTS p_dish_del ON dish;
CREATE POLICY p_dish_del ON dish FOR DELETE USING (cook_id = auth.uid());

DROP POLICY IF EXISTS p_orders_read ON orders;
CREATE POLICY p_orders_read ON orders FOR SELECT USING (buyer_id = auth.uid() OR cook_id = auth.uid());

DROP POLICY IF EXISTS p_area_read ON area;
CREATE POLICY p_area_read ON area FOR SELECT USING (true);
DROP POLICY IF EXISTS p_cat_read ON category;
CREATE POLICY p_cat_read ON category FOR SELECT USING (true);

/* ٦) الصلاحيات */
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT ON area, category, cook, dish, v_dish_market TO anon, authenticated;
GRANT SELECT ON app_user, buyer, cook_contact, orders, v_order_details TO authenticated;
GRANT INSERT, UPDATE, DELETE ON dish TO authenticated;
GRANT INSERT, UPDATE ON cook TO authenticated;
GRANT INSERT, UPDATE ON cook_contact TO authenticated;
GRANT INSERT ON app_user, buyer TO authenticated;
GRANT EXECUTE ON FUNCTION api_place_order(uuid, integer, varchar, varchar, varchar) TO authenticated;
GRANT EXECUTE ON FUNCTION api_cook_set_state(uuid, varchar) TO authenticated;
GRANT EXECUTE ON FUNCTION api_simulate_payment(uuid, boolean) TO authenticated;

COMMIT;
/* أكلة بيتي — إصلاحات العرض والصلاحيات بعد الترحيل */
BEGIN;

GRANT SELECT ON cash_order, card_order TO authenticated;

DROP POLICY IF EXISTS p_cash_read ON cash_order;
CREATE POLICY p_cash_read ON cash_order FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = cash_order.order_id
            AND (o.buyer_id = auth.uid() OR o.cook_id = auth.uid())));
DROP POLICY IF EXISTS p_card_read ON card_order;
CREATE POLICY p_card_read ON card_order FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = card_order.order_id
            AND (o.buyer_id = auth.uid() OR o.cook_id = auth.uid())));

CREATE OR REPLACE VIEW v_order_details WITH (security_invoker = true) AS
SELECT o.id, o.created_at, o.state,
       CASE o.state
            WHEN 'placed' THEN 'في انتظار رد المطبخ'
            WHEN 'accepted' THEN 'المطبخ وافق على الطلب'
            WHEN 'rejected' THEN 'المطبخ اعتذر عن الطلب'
            WHEN 'delivered' THEN 'تم التسليم'
            WHEN 'payment_pending' THEN 'في انتظار الدفع'
            WHEN 'payment_failed' THEN 'الدفع ما تمّش'
            WHEN 'cancelled' THEN 'الطلب ملغي'
       END AS state_ar,
       o.method, COALESCE(co.payment, ca.payment) AS payment,
       o.qty, o.unit_cents, o.total_cents, o.dish_id, o.dish_name,
       d.name AS dish_current_name,
       o.buyer_id, b.name AS buyer_name, b.email AS buyer_email,
       o.cook_id, k.name AS cook_name, o.address, o.phone
FROM orders o
LEFT JOIN app_user b ON b.id = o.buyer_id
LEFT JOIN app_user k ON k.id = o.cook_id
LEFT JOIN dish d ON d.id = o.dish_id
LEFT JOIN cash_order co ON co.order_id = o.id
LEFT JOIN card_order ca ON ca.order_id = o.id;

COMMIT;

/* أكلة بيتي — حالة الترخيص + علامة البيانات التجريبية + منع الشيف من تعديل ترخيصه */
BEGIN;

ALTER TABLE cook ADD COLUMN IF NOT EXISTS license_status varchar(12) NOT NULL DEFAULT 'unlicensed';
ALTER TABLE cook ADD COLUMN IF NOT EXISTS is_demo boolean NOT NULL DEFAULT false;
ALTER TABLE dish ADD COLUMN IF NOT EXISTS is_demo boolean NOT NULL DEFAULT false;

DO $$ BEGIN
  ALTER TABLE cook ADD CONSTRAINT ck_cook_license CHECK (license_status IN ('licensed','unlicensed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DROP VIEW IF EXISTS v_dish_market;
CREATE VIEW v_dish_market AS
SELECT d.id, d.name, d.description, d.price_cents, d.image_url, d.active,
       d.cook_id, u.name AS cook_name, k.kitchen_name, k.show_contact,
       k.country_code, k.governorate, COALESCE(k.area_name, a.name_ar) AS area_name,
       k.license_status, k.is_demo AS cook_is_demo, d.is_demo AS dish_is_demo,
       d.category_id, COALESCE(d.category_name, cat.name_ar) AS category_name,
       d.created_at, d.updated_at
FROM dish d
JOIN cook k ON k.user_id = d.cook_id
JOIN app_user u ON u.id = d.cook_id
LEFT JOIN area a ON a.id = k.area_id
LEFT JOIN category cat ON cat.id = d.category_id;

GRANT SELECT ON v_dish_market TO anon, authenticated;

/* الشيف يعدّل بيانات مطبخه بس — مش حالة ترخيصه ولا علامة «تجريبي» */
REVOKE INSERT, UPDATE ON cook FROM authenticated;
GRANT INSERT (user_id, kitchen_name, country_code, governorate, area_name, show_contact, updated_at) ON cook TO authenticated;
GRANT UPDATE (user_id, kitchen_name, country_code, governorate, area_name, show_contact, updated_at) ON cook TO authenticated;

COMMIT;

/* أكلة بيتي — سوق تجريبي: ٥ مطابخ في ٣ بلاد، و١٤ أكلة في كل التصنيفات السبعة */
BEGIN;

DELETE FROM dish WHERE is_demo = true;
DELETE FROM cook_contact WHERE cook_id IN (SELECT id FROM app_user WHERE email LIKE '%@akla-beity.demo');
DELETE FROM cook WHERE is_demo = true;
DELETE FROM app_user WHERE email LIKE '%@akla-beity.demo';

INSERT INTO app_user (id, name, role, email) VALUES
 ('a1111111-1111-4111-8111-111111111111','أم أحمد','cook','demo.1@akla-beity.demo'),
 ('a2222222-2222-4222-8222-222222222222','الشيف محمود','cook','demo.2@akla-beity.demo'),
 ('a3333333-3333-4333-8333-333333333333','أبو نورة','cook','demo.3@akla-beity.demo'),
 ('a4444444-4444-4444-8444-444444444444','أم سلطان','cook','demo.4@akla-beity.demo'),
 ('a5555555-5555-4555-8555-555555555555','دبي بيتي','cook','demo.5@akla-beity.demo');

INSERT INTO cook (user_id, kitchen_name, country_code, governorate, area_name, show_contact, license_status, is_demo) VALUES
 ('a1111111-1111-4111-8111-111111111111','مطبخ أم أحمد (تجريبي)','EG','الإسكندرية','سموحة', false,'licensed', true),
 ('a2222222-2222-4222-8222-222222222222','مطبخ الشيف محمود (تجريبي)','EG','القاهرة','المعادي', false,'unlicensed', true),
 ('a3333333-3333-4333-8333-333333333333','مطبخ أبو نورة (تجريبي)','SA','الرياض','الرياض', false,'licensed', true),
 ('a4444444-4444-4444-8444-444444444444','مطبخ أم سلطان (تجريبي)','SA','الرياض','الخرج', false,'unlicensed', true),
 ('a5555555-5555-4555-8555-555555555555','مطبخ دبي بيتي (تجريبي)','AE','دبى','القوز', false,'licensed', true);

INSERT INTO dish (cook_id, name, description, price_cents, category_name, image_url, active, is_demo) VALUES
 ('a1111111-1111-4111-8111-111111111111','محشي ورق عنب (تجريبي)','ورق عنب باللحمة والليمون، الحصة ٦ قطع — بيانات تجريبية',12000,'محشي وورق عنب','https://islamselim-ai.github.io/akla-beity/images/vine-leaves.jpg',true,true),
 ('a1111111-1111-4111-8111-111111111111','فراخ مشوية (تجريبي)','فرخة بلدي على الفحم مع صوص تومية، الحصة ٤ قطع — بيانات تجريبية',20000,'مشويات','https://islamselim-ai.github.io/akla-beity/images/chicken.jpg',true,true),
 ('a1111111-1111-4111-8111-111111111111','بسبوسة بالقشطة (تجريبي)','صينية بسبوسة بالسمن البلدي والقشطة — بيانات تجريبية',6000,'حلويات','https://islamselim-ai.github.io/akla-beity/images/dishes/basbousa.jpg',true,true),
 ('a2222222-2222-4222-8222-222222222222','كباب وكفتة (تجريبي)','طبق مشاوي مشكل مع أرز بالشعرية — بيانات تجريبية',24000,'مشويات','https://islamselim-ai.github.io/akla-beity/images/chicken.jpg',true,true),
 ('a2222222-2222-4222-8222-222222222222','فطيرة سبانخ (تجريبي)','فطيرة سبانخ بالسمسم من الفرن البلدي — بيانات تجريبية',4500,'فطائر ومعجنات','https://islamselim-ai.github.io/akla-beity/images/pastry.jpg',true,true),
 ('a2222222-2222-4222-8222-222222222222','سلطة بلدي (تجريبي)','طماطم وخيار وبصل مع دقة بلدي — بيانات تجريبية',2500,'مقبلات وسلطات','https://islamselim-ai.github.io/akla-beity/images/vine-leaves.jpg',true,true),
 ('a3333333-3333-4333-8333-333333333333','كبسة لحم (تجريبي)','كبسة لحم غنم مع أرز بسمتي — بيانات تجريبية',32000,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/chicken.jpg',true,true),
 ('a3333333-3333-4333-8333-333333333333','معمول بالتمر (تجريبي)','معمول بالتمر والهيل، علبة ١٢ قطعة — بيانات تجريبية',7000,'حلويات','https://islamselim-ai.github.io/akla-beity/images/pastry.jpg',true,true),
 ('a3333333-3333-4333-8333-333333333333','عصير ليمون بالنعناع (تجريبي)','ليمون طازة بالنعناع، كوب كبير — بيانات تجريبية',2000,'مشروبات','https://islamselim-ai.github.io/akla-beity/images/vine-leaves.jpg',true,true),
 ('a4444444-4444-4444-8444-444444444444','ورق عنب سعودي (تجريبي)','ورق عنب بالخضار والزيت، طبق عائلي — بيانات تجريبية',15000,'محشي وورق عنب','https://islamselim-ai.github.io/akla-beity/images/vine-leaves.jpg',true,true),
 ('a4444444-4444-4444-8444-444444444444','مشاوي مشكلة (تجريبي)','تشكيلة مشاوي مع خبز طازج — بيانات تجريبية',28000,'مشويات','https://islamselim-ai.github.io/akla-beity/images/chicken.jpg',true,true),
 ('a5555555-5555-4555-8555-555555555555','مجبوس دجاج (تجريبي)','مجبوس دجاج بالبهارات الإماراتية — بيانات تجريبية',30000,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/chicken.jpg',true,true),
 ('a5555555-5555-4555-8555-555555555555','لقيمات (تجريبي)','لقيمات بالدبس والسمسم — بيانات تجريبية',5500,'حلويات','https://islamselim-ai.github.io/akla-beity/images/pastry.jpg',true,true),
 ('a5555555-5555-4555-8555-555555555555','فتوش (تجريبي)','فتوش بالخبز المحمص ودبس الرمان — بيانات تجريبية',3500,'مقبلات وسلطات','https://islamselim-ai.github.io/akla-beity/images/vine-leaves.jpg',true,true);

SELECT 'cooks' AS t, count(*)::text AS n FROM cook WHERE is_demo
UNION ALL SELECT 'dishes', count(*)::text FROM dish WHERE is_demo
UNION ALL SELECT 'categories_covered', count(DISTINCT category_name)::text FROM dish WHERE is_demo;

COMMIT;

/* أكلة بيتي — عملة لكل بلد + شارة رمادية لغير المرخّص */
BEGIN;

CREATE TABLE IF NOT EXISTS country_currency (
    country_code varchar(2) PRIMARY KEY,
    currency     varchar(3)  NOT NULL,
    symbol       varchar(12) NOT NULL
);
INSERT INTO country_currency (country_code, currency, symbol) VALUES
 ('EG','EGP','ج.م'), ('SA','SAR','ر.س'), ('AE','AED','د.إ'), ('KW','KWD','د.ك'),
 ('QA','QAR','ر.ق'), ('BH','BHD','د.ب'), ('OM','OMR','ر.ع'), ('YE','YER','ر.ي'),
 ('JO','JOD','د.أ'), ('LB','LBP','ل.ل'), ('SY','SYP','ل.س'), ('IQ','IQD','د.ع'),
 ('PS','ILS','₪'),   ('LY','LYD','د.ل'), ('TN','TND','د.ت'), ('DZ','DZD','د.ج'),
 ('MA','MAD','د.م'), ('SD','SDG','ج.س'), ('MR','MRU','أ.م'), ('SO','SOS','ش.ص'),
 ('DJ','DJF','ف.ج'), ('KM','KMF','ف.ق')
ON CONFLICT (country_code) DO UPDATE SET currency = EXCLUDED.currency, symbol = EXCLUDED.symbol;

ALTER TABLE country_currency ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_currency_read ON country_currency;
CREATE POLICY p_currency_read ON country_currency FOR SELECT USING (true);

ALTER TABLE cook ADD COLUMN IF NOT EXISTS currency varchar(3);
UPDATE cook SET currency = cc.currency FROM country_currency cc WHERE cc.country_code = cook.country_code AND cook.currency IS NULL;

DROP VIEW IF EXISTS v_dish_market;
CREATE VIEW v_dish_market AS
SELECT d.id, d.name, d.description, d.price_cents, d.image_url, d.active,
       d.cook_id, u.name AS cook_name, k.kitchen_name, k.show_contact,
       k.country_code, k.governorate, COALESCE(k.area_name, a.name_ar) AS area_name,
       k.license_status, k.is_demo AS cook_is_demo, d.is_demo AS dish_is_demo,
       d.category_id, COALESCE(d.category_name, cat.name_ar) AS category_name,
       COALESCE(k.currency, cc.currency, 'EGP') AS currency,
       COALESCE(cc.symbol, 'ج.م') AS currency_symbol,
       d.created_at, d.updated_at
FROM dish d
JOIN cook k ON k.user_id = d.cook_id
JOIN app_user u ON u.id = d.cook_id
LEFT JOIN area a ON a.id = k.area_id
LEFT JOIN category cat ON cat.id = d.category_id
LEFT JOIN country_currency cc ON cc.country_code = k.country_code;

GRANT SELECT ON country_currency TO anon, authenticated;
GRANT SELECT ON v_dish_market TO anon, authenticated;

CREATE OR REPLACE VIEW v_order_details WITH (security_invoker = true) AS
SELECT o.id, o.created_at, o.state,
       CASE o.state
            WHEN 'placed' THEN 'في انتظار رد المطبخ'
            WHEN 'accepted' THEN 'المطبخ وافق على الطلب'
            WHEN 'rejected' THEN 'المطبخ اعتذر عن الطلب'
            WHEN 'delivered' THEN 'تم التسليم'
            WHEN 'payment_pending' THEN 'في انتظار الدفع'
            WHEN 'payment_failed' THEN 'الدفع ما تمّش'
            WHEN 'cancelled' THEN 'الطلب ملغي'
       END AS state_ar,
       o.method, COALESCE(co.payment, ca.payment) AS payment,
       o.qty, o.unit_cents, o.total_cents, o.dish_id, o.dish_name,
       d.name AS dish_current_name,
       o.buyer_id, b.name AS buyer_name, b.email AS buyer_email,
       o.cook_id, k.name AS cook_name, o.address, o.phone,
       COALESCE(ck.currency, cc.currency, 'EGP') AS currency,
       COALESCE(cc.symbol, 'ج.م') AS currency_symbol
FROM orders o
LEFT JOIN app_user b ON b.id = o.buyer_id
LEFT JOIN app_user k ON k.id = o.cook_id
LEFT JOIN dish d ON d.id = o.dish_id
LEFT JOIN cook ck ON ck.user_id = o.cook_id
LEFT JOIN country_currency cc ON cc.country_code = ck.country_code
LEFT JOIN cash_order co ON co.order_id = o.id
LEFT JOIN card_order ca ON ca.order_id = o.id;

/* أسعار واقعية لسوق كل بلد */
UPDATE dish SET price_cents = 5500  WHERE is_demo AND name LIKE 'كبسة لحم%';
UPDATE dish SET price_cents = 2500  WHERE is_demo AND name LIKE 'معمول بالتمر%';
UPDATE dish SET price_cents = 800   WHERE is_demo AND name LIKE 'عصير ليمون%';
UPDATE dish SET price_cents = 3000  WHERE is_demo AND name LIKE 'ورق عنب سعودي%';
UPDATE dish SET price_cents = 8500  WHERE is_demo AND name LIKE 'مشاوي مشكلة%';
UPDATE dish SET price_cents = 4500  WHERE is_demo AND name LIKE 'مجبوس دجاج%';
UPDATE dish SET price_cents = 1200  WHERE is_demo AND name LIKE 'لقيمات%';
UPDATE dish SET price_cents = 1500  WHERE is_demo AND name LIKE 'فتوش%';

SELECT cc.symbol AS currency, count(*) AS dishes, min(d.price_cents)/100.0 AS min_price, max(d.price_cents)/100.0 AS max_price
FROM dish d JOIN cook k ON k.user_id = d.cook_id JOIN country_currency cc ON cc.country_code = k.country_code
WHERE d.is_demo GROUP BY cc.symbol ORDER BY cc.symbol;

COMMIT;

/* ===== ٢) أكلات البلد الأصلية (دفعة ١) — بنفس أسماء اللهجة المحلية ===== */
INSERT INTO dish (cook_id, name, description, price_cents, category_name, image_url, active, is_demo)
SELECT v.cook_id::uuid, v.name, v.description, v.price_cents, v.category_name, v.image_url, true, true
FROM (VALUES
 ('a2222222-2222-4222-8222-222222222222','كشري (تجريبي)','كشري مصري بالعدس والأرز والمكرونة، بالشطة والدقة والبصل المحمر، طبق كبير — بيانات تجريبية',4500,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/dishes/koshari.jpg'),
 ('a1111111-1111-4111-8111-111111111111','فتة باللحمة (تجريبي)','فتة باللحمة والرز والعيش المحمص، بصوص الثوم والزبادي — بيانات تجريبية',18000,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/dishes/fatta.jpg'),
 ('a1111111-1111-4111-8111-111111111111','أم علي (تجريبي)','أم علي بالمكسرات والقشطة من الفرن، صينية تكفي ٣ أفراد — بيانات تجريبية',8000,'حلويات','https://islamselim-ai.github.io/akla-beity/images/dishes/om-ali.jpg'),
 ('a3333333-3333-4333-8333-333333333333','مندي لحم (تجريبي)','مندي لحم غنم على الرز بالفحم، باللوز والزبيب — بيانات تجريبية',7500,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/dishes/mandi.jpg'),
 ('a4444444-4444-4444-8444-444444444444','جريش (تجريبي)','جريش باللحم والبصل المحمر والسمن — بيانات تجريبية',3500,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/dishes/jareesh.jpg'),
 ('a3333333-3333-4333-8333-333333333333','مطازيز (تجريبي)','مطازيز باللحم والخضار في مرق الطماطم — بيانات تجريبية',4000,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/dishes/matazeez.jpg'),
 ('a5555555-5555-4555-8555-555555555555','هريس (تجريبي)','هريس باللحم والسمن والقرفة على الطريقة الإماراتية — بيانات تجريبية',3500,'أكل بيتي','https://islamselim-ai.github.io/akla-beity/images/dishes/harees.jpg'),
 ('a5555555-5555-4555-8555-555555555555','خبيصة (تجريبي)','خبيصة بالسمن والزعفران والهيل مع الفستق — بيانات تجريبية',2500,'حلويات','https://islamselim-ai.github.io/akla-beity/images/dishes/khabeesa.jpg')
) AS v(cook_id,name,description,price_cents,category_name,image_url)
WHERE NOT EXISTS (SELECT 1 FROM dish d WHERE d.is_demo AND d.name = v.name);

UPDATE dish SET name='فطاير سبانخ (تجريبي)' WHERE is_demo AND name='فطيرة سبانخ (تجريبي)';
UPDATE dish SET name='ليمون بالنعناع (تجريبي)' WHERE is_demo AND name='عصير ليمون بالنعناع (تجريبي)';

/* ===== ٣) خانات العملة العشرية + مطابخ الشام التجريبية ===== */
BEGIN;
ALTER TABLE country_currency ADD COLUMN IF NOT EXISTS exponent smallint NOT NULL DEFAULT 2;
UPDATE country_currency SET exponent = 3 WHERE country_code IN ('JO','KW','BH','OM');
UPDATE country_currency SET exponent = 2 WHERE country_code NOT IN ('JO','KW','BH','OM');

DROP VIEW IF EXISTS v_dish_market;
CREATE VIEW v_dish_market AS
SELECT d.id, d.name, d.description, d.price_cents, d.image_url, d.active,
       d.cook_id, u.name AS cook_name, k.kitchen_name, k.show_contact,
       k.country_code, k.governorate, COALESCE(k.area_name, a.name_ar) AS area_name,
       k.license_status, k.is_demo AS cook_is_demo, d.is_demo AS dish_is_demo,
       d.category_id, COALESCE(d.category_name, cat.name_ar) AS category_name,
       COALESCE(k.currency, cc.currency, 'EGP') AS currency,
       COALESCE(cc.symbol, 'ج.م') AS currency_symbol,
       COALESCE(cc.exponent, 2)::int AS currency_exponent,
       d.created_at, d.updated_at
FROM dish d
JOIN cook k ON k.user_id = d.cook_id
JOIN app_user u ON u.id = d.cook_id
LEFT JOIN area a ON a.id = k.area_id
LEFT JOIN category cat ON cat.id = d.category_id
LEFT JOIN country_currency cc ON cc.country_code = k.country_code;
GRANT SELECT ON v_dish_market TO anon, authenticated;

DROP VIEW IF EXISTS v_order_details;
CREATE VIEW v_order_details WITH (security_invoker = true) AS
SELECT o.id, o.created_at, o.state,
       CASE o.state
            WHEN 'placed' THEN 'في انتظار رد المطبخ'
            WHEN 'accepted' THEN 'المطبخ وافق على الطلب'
            WHEN 'rejected' THEN 'المطبخ اعتذر عن الطلب'
            WHEN 'delivered' THEN 'تم التسليم'
            WHEN 'payment_pending' THEN 'في انتظار الدفع'
            WHEN 'payment_failed' THEN 'الدفع ما تمّش'
            WHEN 'cancelled' THEN 'الطلب ملغي'
       END AS state_ar,
       o.method, COALESCE(co.payment, ca.payment) AS payment,
       o.qty, o.unit_cents, o.total_cents, o.dish_id, o.dish_name,
       d.name AS dish_current_name,
       o.buyer_id, b.name AS buyer_name, b.email AS buyer_email,
       o.cook_id, k.name AS cook_name, o.address, o.phone,
       COALESCE(kc.currency, cur.currency, 'EGP') AS currency,
       COALESCE(cur.symbol, 'ج.م') AS currency_symbol,
       COALESCE(cur.exponent, 2)::int AS currency_exponent
FROM orders o
LEFT JOIN app_user b ON b.id = o.buyer_id
LEFT JOIN app_user k ON k.id = o.cook_id
LEFT JOIN dish d ON d.id = o.dish_id
LEFT JOIN cash_order co ON co.order_id = o.id
LEFT JOIN card_order ca ON ca.order_id = o.id
LEFT JOIN cook kc ON kc.user_id = o.cook_id
LEFT JOIN country_currency cur ON cur.country_code = kc.country_code;
GRANT SELECT ON v_order_details TO anon, authenticated;
COMMIT;

UPDATE dish SET name='ورق عنب (تجريبي)' WHERE is_demo AND name='ورق عنب سعودي (تجريبي)';

INSERT INTO app_user (id, name, role, email) VALUES
 ('a6666666-6666-4666-8666-666666666666','أم رامي','cook','demo.6@akla-beity.demo'),
 ('a7777777-7777-4777-8777-777777777777','ستّي نوال','cook','demo.7@akla-beity.demo'),
 ('a8888888-8888-4888-8888-888888888888','أبو زيد','cook','demo.8@akla-beity.demo'),
 ('a9999999-9999-4999-8999-999999999999','أم يوسف','cook','demo.9@akla-beity.demo')
ON CONFLICT (id) DO NOTHING;

INSERT INTO cook (user_id, kitchen_name, country_code, governorate, area_name, show_contact, license_status, is_demo) VALUES
 ('a6666666-6666-4666-8666-666666666666','مطبخ أم رامي (تجريبي)','SY','دمشق','المزة', false,'licensed', true),
 ('a7777777-7777-4777-8777-777777777777','مطبخ ستّي نوال (تجريبي)','LB','بيروت','الأشرفية', false,'unlicensed', true),
 ('a8888888-8888-4888-8888-888888888888','مطبخ أبو زيد (تجريبي)','JO','عمّان','عبدون', false,'licensed', true),
 ('a9999999-9999-4999-8999-999999999999','مطبخ أم يوسف (تجريبي)','PS','رام الله','البييرة', false,'unlicensed', true)
ON CONFLICT (user_id) DO NOTHING;

/* ===== ٤) مناطق المطابخ التجريبية + أكلات مشتركة بين شيفين ===== */
UPDATE cook SET governorate = 'الإسكندرية', area_name = 'سيدي بشر'
WHERE user_id = 'a1111111-1111-4111-8111-111111111111';
UPDATE cook SET governorate = 'الإسكندرية', area_name = 'سموحة'
WHERE user_id = 'a2222222-2222-4222-8222-222222222222';

INSERT INTO dish (cook_id, name, description, price_cents, category_name, image_url, active, is_demo)
SELECT v.cook_id::uuid, v.name, v.description, v.price_cents, v.category_name, v.image_url, true, true
FROM (VALUES
 ('a2222222-2222-4222-8222-222222222222','محشي ورق عنب (تجريبي)','ورق عنب باللحمة والليمون، الحصة ٦ قطع — بيانات تجريبية',13500,'محشي وورق عنب','https://islamselim-ai.github.io/akla-beity/images/vine-leaves.jpg'),
 ('a2222222-2222-4222-8222-222222222222','بسبوسة بالقشطة (تجريبي)','صينية بسبوسة بالسمن البلدي والقشطة — بيانات تجريبية',5500,'حلويات','https://islamselim-ai.github.io/akla-beity/images/dishes/basbousa.jpg'),
 ('a2222222-2222-4222-8222-222222222222','أم علي (تجريبي)','أم علي بالمكسرات والقشطة من الفرن، صينية تكفي ٣ أفراد — بيانات تجريبية',9000,'حلويات','https://islamselim-ai.github.io/akla-beity/images/dishes/om-ali.jpg')
) AS v(cook_id,name,description,price_cents,category_name,image_url)
WHERE NOT EXISTS (SELECT 1 FROM dish d WHERE d.cook_id = v.cook_id::uuid AND d.name = v.name AND d.is_demo);
