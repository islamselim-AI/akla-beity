// طبقة البيانات: Supabase (Postgres + Auth) بدل Firestore.
// كل الاستعلامات هنا، والصفحات في app.js بتشتغل بنفس أشكال البيانات القديمة
// (camelCase) عشان الواجهة ماتتغيرش.
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { SUPABASE_URL, SUPABASE_ANON_KEY, READY } from "./supabase-config.js";

export { READY };

export const sb = READY ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
}) : null;

const fail = (error) => { if (error) throw error; };

/* ===================== المصادقة ===================== */
export function onAuthChange(cb){
  if (!sb) return;
  sb.auth.getSession().then(({ data }) => cb(data?.session?.user || null));
  sb.auth.onAuthStateChange((_evt, session) => cb(session?.user || null));
}

export async function signUpUser(email, password, name, role){
  const { data, error } = await sb.auth.signUp({ email, password, options: { data: { name, role } } });
  fail(error);
  const user = data?.user;
  if (!user || !user.id) throw new Error("ماعرفناش نعمل الحساب. جرّب تاني.");
  if (!data.session) {
    // تأكيد الإيميل مطلوب: البروفايل بيتعمل أول دخول بعد ما يفتح رابط التأكيد
    return { needsConfirm: true, email: user.email, user };
  }
  const profile = await ensureProfile(user);
  return { needsConfirm: false, user, profile };
}

// بيعمل صف البروفايل لو مش موجود (أول دخول بعد تأكيد الإيميل)
export async function ensureProfile(user){
  const { data, error } = await sb.from("app_user").select("id,name,role,email").eq("id", user.id).maybeSingle();
  if (error) return null;
  if (data) return { id: data.id, name: data.name, role: data.role, email: data.email };
  const meta = user.user_metadata || {};
  const name = String(meta.name || "").trim() || String(user.email || "").split("@")[0];
  const role = meta.role === "cook" ? "cook" : "buyer";
  const ins = await sb.from("app_user").insert({ id: user.id, name, role, email: user.email });
  if (ins.error) return null;
  if (role === "buyer") await sb.from("buyer").insert({ user_id: user.id });
  return { id: user.id, name, role, email: user.email };
}

export async function signInUser(email, password){
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  fail(error);
  return ensureProfile(data.user);
}

export async function signOutUser(){ if (sb) await sb.auth.signOut(); }

export async function getProfile(uid){
  const { data, error } = await sb.from("app_user").select("id,name,role,email").eq("id", uid).maybeSingle();
  fail(error);
  return data ? { id: data.id, name: data.name, role: data.role, email: data.email } : null;
}

/* ===================== القوائم المرجعية ===================== */
export async function listAreas(){
  const { data, error } = await sb.from("area").select("name_ar").order("name_ar");
  fail(error);
  return (data || []).map(r => (r.name_ar || "").trim()).filter(Boolean);
}
export async function listCategories(){
  const { data, error } = await sb.from("category").select("name_ar,sort_order").order("sort_order");
  fail(error);
  return (data || []).map(r => (r.name_ar || "").trim()).filter(Boolean);
}

/* ===================== العملات ===================== */
export const CURRENCY_SYMBOLS = {};
export const CURRENCY_EXPONENTS = {};
export async function listCurrencies(){
  const { data, error } = await sb.from("country_currency").select("country_code,currency,symbol,exponent");
  if (error) return CURRENCY_SYMBOLS;
  (data || []).forEach(r => {
    CURRENCY_SYMBOLS[r.country_code] = r.symbol;
    CURRENCY_EXPONENTS[r.country_code] = Number(r.exponent ?? 2);
  });
  return CURRENCY_SYMBOLS;
}

/* ===================== السوق ===================== */
const rowToDish = r => ({
  id: r.id, cookId: r.cook_id, name: r.name, description: r.description,
  priceCents: Number(r.price_cents || 0), active: !!r.active, imageUrl: r.image_url || "",
  category: r.category_name || "", kitchenName: r.kitchen_name || "",
  area: r.area_name || "", countryCode: r.country_code || "", governorate: r.governorate || "",
  licenseStatus: r.license_status || "unlicensed", isDemo: !!(r.dish_is_demo || r.cook_is_demo),
  currency: r.currency || "EGP", currencySymbol: r.currency_symbol || "ج.م",
  currencyExponent: Number(r.currency_exponent ?? 2),
  createdAt: r.created_at, updatedAt: r.updated_at
});
const newest = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""));

export async function listMarket(){
  const { data, error } = await sb.from("v_dish_market").select("*").eq("active", true).limit(300);
  fail(error);
  return (data || []).map(rowToDish).sort(newest);
}

export async function getDish(id){
  const { data, error } = await sb.from("v_dish_market").select("*").eq("id", id).maybeSingle();
  fail(error);
  return data ? rowToDish(data) : null;
}

export async function listDishesByCook(uid){
  const { data, error } = await sb.from("dish").select("id,cook_id,name,description,price_cents,active,image_url,category_name,created_at,updated_at").eq("cook_id", uid).limit(300);
  fail(error);
  return (data || []).map(r => ({
    id: r.id, cookId: r.cook_id, name: r.name, description: r.description,
    priceCents: Number(r.price_cents || 0), active: !!r.active, imageUrl: r.image_url || "",
    category: r.category_name || "", createdAt: r.created_at, updatedAt: r.updated_at
  })).sort(newest);
}

/* ===================== المطبخ ===================== */
export async function getKitchen(uid){
  const { data, error } = await sb.from("cook")
    .select("user_id,kitchen_name,show_contact,country_code,governorate,area_name,license_status,is_demo,currency,updated_at")
    .eq("user_id", uid).maybeSingle();
  fail(error);
  if (!data) return null;
  return { name: data.kitchen_name, showContact: !!data.show_contact,
           countryCode: data.country_code || "", governorate: data.governorate || "", area: data.area_name || "",
           licenseStatus: data.license_status || "unlicensed", isDemo: !!data.is_demo,
           currency: data.currency || "EGP", currencySymbol: CURRENCY_SYMBOLS[data.country_code] || "ج.م",
           currencyExponent: CURRENCY_EXPONENTS[data.country_code] ?? 2 };
}

export async function getContact(cookId){
  const { data, error } = await sb.from("cook_contact").select("contact").eq("cook_id", cookId).maybeSingle();
  if (error) return "";           // RLS بيرفض لو مش مسموح — مش خطأ بيكسر الصفحة
  return data?.contact || "";
}

export async function saveKitchen({ name, countryCode, governorate, area, contact, showContact }){
  const uid = (await sb.auth.getUser()).data?.user?.id;
  if (!uid) throw new Error("لازم تسجل دخول.");
  const { error } = await sb.from("cook").upsert({
    user_id: uid, kitchen_name: name, country_code: countryCode, governorate, area_name: area,
    show_contact: !!showContact, updated_at: new Date().toISOString()
  }, { onConflict: "user_id" });
  fail(error);
  const { error: e2 } = await sb.from("cook_contact").upsert({ cook_id: uid, contact, updated_at: new Date().toISOString() }, { onConflict: "cook_id" });
  if (e2) throw e2;
}

/* ===================== الأكلات (كتابة) ===================== */
export async function addDish({ name, description, priceCents, category, imageUrl }){
  const uid = (await sb.auth.getUser()).data?.user?.id;
  if (!uid) throw new Error("لازم تسجل دخول.");
  const { error } = await sb.from("dish").insert({
    cook_id: uid, name, description, price_cents: priceCents, active: true,
    image_url: imageUrl || null, category_name: category || null
  });
  fail(error);
}

export async function updateDish(id, { name, description, priceCents, category, imageUrl }){
  const { error } = await sb.from("dish").update({
    name, description, price_cents: priceCents, category_name: category || null,
    image_url: imageUrl || null, updated_at: new Date().toISOString()
  }).eq("id", id);
  fail(error);
}

export async function setDishActive(id, active){
  const { error } = await sb.from("dish").update({ active }).eq("id", id);
  fail(error);
}

export async function deleteDish(id){
  const { error } = await sb.from("dish").delete().eq("id", id);
  fail(error);
}

/* ===================== الطلبات ===================== */
const rowToOrder = r => ({
  id: r.id, dishId: r.dish_id, dishName: r.dish_name, qty: r.qty,
  unitCents: Number(r.unit_cents || 0), totalCents: Number(r.total_cents || 0),
  method: r.method, state: r.state, payment: r.payment,
  buyerId: r.buyer_id, cookId: r.cook_id, buyerName: r.buyer_name, cookName: r.cook_name,
  address: r.address, phone: r.phone, createdAt: r.created_at,
  currency: r.currency || "EGP", currencySymbol: r.currency_symbol || "ج.م",
  currencyExponent: Number(r.currency_exponent ?? 2)
});

export async function listOrdersByCook(uid){
  const { data, error } = await sb.from("v_order_details").select("*").eq("cook_id", uid).order("created_at", { ascending: false }).limit(50);
  fail(error);
  return (data || []).map(rowToOrder);
}
export async function listOrdersByBuyer(uid){
  const { data, error } = await sb.from("v_order_details").select("*").eq("buyer_id", uid).order("created_at", { ascending: false }).limit(50);
  fail(error);
  return (data || []).map(rowToOrder);
}
export async function getOrder(id){
  const { data, error } = await sb.from("v_order_details").select("*").eq("id", id).maybeSingle();
  fail(error);
  return data ? rowToOrder(data) : null;
}

export async function placeOrder({ dishId, qty, method, address, phone }){
  const { data, error } = await sb.rpc("api_place_order", {
    p_dish_id: dishId, p_qty: qty, p_method: method, p_address: address, p_phone: phone
  });
  fail(error);
  return data;
}

export async function cookSetState(id, target){
  const { error } = await sb.rpc("api_cook_set_state", { p_order: id, p_target: target });
  fail(error);
}

export async function simulatePayment(id, ok){
  const { error } = await sb.rpc("api_simulate_payment", { p_order: id, p_ok: ok });
  fail(error);
}
