import {initializeApp} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged, connectAuthEmulator} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {getFirestore, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, collection, query, where, limit, getDocs, serverTimestamp, connectFirestoreEmulator} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import {FIREBASE_CONFIG, USE_EMULATOR, EMULATOR_PROJECT_ID, READY} from "./firebase-config.js";
import {GEO} from "./geo-data.js";

const money = c => `${new Intl.NumberFormat("ar-EG",{maximumFractionDigits:2}).format((c||0)/100)} ج.م.`;
const esc = s => String(s??"").replace(/[&<>"']/g, m => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]));
const STATE = {placed:"في انتظار رد المطبخ", accepted:"المطبخ وافق على الطلب", rejected:"المطبخ اعتذر عن الطلب", delivered:"تم التسليم", payment_pending:"في انتظار الدفع", payment_failed:"الدفع ما تمّش"};
const PAY = {due_on_delivery:"الدفع عند الاستلام", paid_on_delivery:"تم تحصيل النقد عند الاستلام", not_collected:"مرفوض، مفيش تحصيل", sandbox_pending:"دفع إلكتروني (تجريبي)", sandbox_paid:"دفع إلكتروني تجريبي ناجح", sandbox_failed:"الدفع التجريبي ما تمّش", sandbox_released:"الدفع التجريبي أُلغي"};
const TONE = {placed:"gold", accepted:"", rejected:"rust", delivered:"", payment_pending:"gold", payment_failed:"rust"};

// ===== فلترة البحث: البلد ← المحافظة ← المنطقة + السعر + الأكلة/التصنيف =====
const FILTERS = {q:"", country:"EG", gov:"", area:"", cat:"", pmin:"", pmax:""};
let MARKET = null;
const CATEGORIES = ["مشويات","محشي وورق عنب","أكل بيتي","حلويات","فطائر ومعجنات","مقبلات وسلطات","مشروبات"];
const norm = s => String(s||"").toLowerCase()
  .replace(/[\u064B-\u0652\u0670\u0640]/g,"")
  .replace(/[أإآٱ]/g,"ا").replace(/ى/g,"ي").replace(/ة/g,"ه")
  .replace(/\s+/g," ").trim();
const hasFilters = () => !!(FILTERS.q || FILTERS.gov || FILTERS.area || FILTERS.cat || FILTERS.pmin !== "" || FILTERS.pmax !== "");

// ===== البيانات الجغرافية: بلد ← محافظة ← منطقة (من js/geo-data.js) =====
const COUNTRY_BY_CODE = new Map(GEO.map(c => [c[0], c]));
const DEFAULT_COUNTRY = "EG";
const countryOf = code => COUNTRY_BY_CODE.get(code) || COUNTRY_BY_CODE.get(DEFAULT_COUNTRY);
const govsOf = code => (countryOf(code) || [])[4] || [];
const areasOf = (code, gov) => {
  const g = govsOf(code).find(x => norm(x[0]) === norm(gov));
  return g ? g[1] : [];
};
// فهرس اسم المنطقة ← البلد والمحافظة، عشان الأكلات القديمة اللي فيها اسم المنطقة بس تتقرأ صح
const GEO_INDEX = (() => {
  const m = new Map();
  for (const c of GEO) for (const g of c[4]) for (const a of g[1]) {
    const k = norm(a);
    if (!m.has(k)) m.set(k, {c:c[0], g:g[0]});
  }
  return m;
})();
function dishGeo(d){
  if (d.countryCode && d.governorate) return {c:d.countryCode, g:d.governorate};
  return GEO_INDEX.get(norm(d.area||"")) || {c:"", g:""};
}
const priceNum = v => { const t = String(v ?? "").replace(/[^0-9.]/g,""); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : null; };

function matchDish(d){
  const p = Number(d.priceCents||0);
  const min = priceNum(FILTERS.pmin), max = priceNum(FILTERS.pmax);
  if (min !== null && p < min * 100) return false;
  if (max !== null && p > max * 100) return false;
  if (FILTERS.country || FILTERS.gov) {
    const dg = dishGeo(d);
    if (FILTERS.country && dg.c !== FILTERS.country) return false;
    if (FILTERS.gov && (!dg.g || norm(dg.g) !== norm(FILTERS.gov))) return false;
  }
  if (FILTERS.area && norm(d.area||"") !== norm(FILTERS.area)) return false;
  if (FILTERS.cat && norm(d.category||"") !== norm(FILTERS.cat)) return false;
  if (FILTERS.q) {
    const q = norm(FILTERS.q);
    const hay = [d.name, d.kitchenName, d.area, d.description, d.category].map(norm).join(" ");
    if (!hay.includes(q)) return false;
  }
  return true;
}
const fpill = (label, on, attrs) => `<button type="button" class="pill${on?" selected":""}" ${attrs}>${esc(label)}</button>`;
const catOptions = () => ['<option value="">بدون تصنيف</option>'].concat(CATS.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`)).join("");

// ===== قوائم المناطق والتصنيفات: بتتقرأ من Firestore (areas / categories) مع بديل محلي لو القراءة فشلت =====
let CATS = CATEGORIES.slice();
let listsLoaded = false;
async function loadLists(){
  if (listsLoaded) return;
  listsLoaded = true;
  try {
    const [a, c] = await Promise.all([getDocs(collection(db,"areas")), getDocs(collection(db,"categories"))]);
    const aa = a.docs.map(d=>(d.data().nameAr||"").trim()).filter(Boolean).sort((x,y)=>x.localeCompare(y,"ar"));
    const cc = c.docs.map(d=>({n:(d.data().nameAr||"").trim(), s:Number(d.data().sortOrder)||99})).filter(x=>x.n).sort((x,y)=>x.s-y.s).map(x=>x.n);
    // مناطق Firestore القديمة بتتضاف لمناطق الإسكندرية، عشان الأكلات والمطابخ اللي عليها تفضل قابلة للفلترة
    if (aa.length) {
      const alex = govsOf("EG").find(g => g[0] === "الإسكندرية");
      aa.forEach(n => { if (alex && !alex[1].some(x => norm(x) === norm(n))) alex[1].push(n); });
    }
    if (cc.length) CATS = cc;
  } catch(e) { /* الفشل مش بيوقف الموقع: بنكمل بالقوايم الافتراضية */ }
}

function resultsHtml(items){
  const list = items.filter(matchDish);
  const cards = list.map(d => `<article class="card"><img src="${esc(d.imageUrl || "images/vine-leaves.jpg")}" alt="${esc(d.name)}" onerror="this.src='images/vine-leaves.jpg'"><div class="cardbody"><h3>${esc(d.name)}</h3><p>${esc(d.kitchenName||"مطبخ بيتي")}${d.area?` · ${esc(d.area)}`:""}</p><div class="cardfoot"><span class="price">${money(d.priceCents)}</span><a class="pill button ghost" href="#/dish/${d.id}">عرض وطلب</a></div></div></article>`).join("");
  const note = list.length === items.length ? `${list.length} أكلة متاحة` : `${list.length} من ${items.length} أكلة`;
  const empty = items.length
    ? `<p class="empty">مفيش نتائج للفلاتر دي. جرّب بلد أو محافظة أو منطقة تانية، أو امسح الفلاتر.</p>`
    : `<p class="empty">مفيش أكلات معروضة لسه.${prof?.role==="cook"?` <a href="#/cook">اعرض أكلاتك.</a>`:""}</p>`;
  return `<section><div class="section-head"><h2>أكلات مميزة</h2><span class="leaf-note market-note"><span class="leaf-dot" aria-hidden="true"></span>${esc(note)}</span></div>${list.length?`<div class="cards">${cards}</div>`:panel(empty)}</section>`;
}

function filtersBar(){
  const c = countryOf(FILTERS.country);
  const cats = CATS.slice();
  const countryOpts = GEO.map(x=>`<option value="${x[0]}"${x[0]===FILTERS.country?" selected":""}>${esc(x[1])}</option>`).join("");
  const govOpts = ['<option value="">كل المحافظات</option>'].concat(govsOf(FILTERS.country).map(g=>`<option value="${esc(g[0])}"${norm(FILTERS.gov)===norm(g[0])?" selected":""}>${esc(g[0])}</option>`)).join("");
  const areaList = FILTERS.gov ? areasOf(FILTERS.country, FILTERS.gov) : [];
  const areaOpts = FILTERS.gov
    ? ['<option value="">كل المناطق</option>'].concat(areaList.map(a=>`<option value="${esc(a)}"${norm(FILTERS.area)===norm(a)?" selected":""}>${esc(a)}</option>`)).join("")
    : `<option value="">اختار ${esc(c[2]||"المحافظة")} الأول</option>`;
  const catRow = cats.length ? `<div class="filtergroup"><span class="filterlabel">التصنيف</span><div class="search">${fpill("كل التصنيفات", !FILTERS.cat, 'data-cat=""')}${cats.map(x=>fpill(x, norm(FILTERS.cat)===norm(x), `data-cat="${esc(x)}"`)).join("")}</div></div>` : "";
  return `<section class="filters" id="filters" aria-label="فلترة الأكلات">
    <div class="filterhead"><span class="step" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.6 15.6 21 21"/></svg></span><h3>فلتر الأكلات</h3></div>
    <div class="filtergrid geo3">
      <label class="filterfield">البلد<select id="f-country">${countryOpts}</select></label>
      <label class="filterfield">${esc(c[2]||"المحافظة")}<select id="f-gov">${govOpts}</select></label>
      <label class="filterfield">${esc(c[3]||"المنطقة")}<select id="f-area"${FILTERS.gov?"":" disabled"}>${areaOpts}</select></label>
    </div>
    <div class="filtergrid">
      <label class="filterfield">اسم الأكلة أو الشيف<input id="f-q" type="search" value="${esc(FILTERS.q)}" placeholder="مثال: محشي، كباب، أم علي" maxlength="60" autocomplete="off"></label>
      <div class="filtergroup pricepair"><span class="filterlabel">السعر بالجنيه (من / إلى)</span><div class="priceinputs">
        <input id="f-pmin" type="number" inputmode="decimal" min="0" max="99999" step="5" placeholder="من" value="${esc(FILTERS.pmin)}" aria-label="أقل سعر">
        <input id="f-pmax" type="number" inputmode="decimal" min="0" max="99999" step="5" placeholder="إلى" value="${esc(FILTERS.pmax)}" aria-label="أعلى سعر">
      </div></div>
    </div>
    ${catRow}
    <div class="filterfoot"><button class="button ghost smallbtn" type="button" data-clear-filters ${hasFilters()?"":"hidden"}>امسح الفلاتر</button></div>
  </section>`;
}

// بنعيد بناء شريط الفلتر لما البلد أو المحافظة تتغير (خيارات المستويات اللي تحتها بتتغير)
function rerenderFilters(){
  const el = document.getElementById("filters");
  if (el) el.outerHTML = filtersBar();
}

// ===== نفس القايمة الثلاثية في النماذج (ملف الشيف وعنوان المشتري) =====
function geoFields(prefix, o){
  const code = COUNTRY_BY_CODE.has(o.country) ? o.country : DEFAULT_COUNTRY;
  const c = countryOf(code);
  const govs = govsOf(code);
  const areas = o.gov ? areasOf(code, o.gov) : [];
  const req = o.required ? " required" : "";
  const countryOpts = GEO.map(x=>`<option value="${x[0]}"${x[0]===code?" selected":""}>${esc(x[1])}</option>`).join("");
  const govOpts = ['<option value="">اختار '+(c[2]||"المحافظة")+'</option>'].concat(govs.map(g=>`<option value="${esc(g[0])}"${norm(o.gov||"")===norm(g[0])?" selected":""}>${esc(g[0])}</option>`)).join("");
  const extra = (o.area && o.gov && !areas.some(a=>norm(a)===norm(o.area))) ? `<option value="${esc(o.area)}" selected>${esc(o.area)}</option>` : "";
  const areaOpts = ['<option value="">اختار '+(c[3]||"المنطقة")+'</option>'].concat(areas.map(a=>`<option value="${esc(a)}"${norm(o.area||"")===norm(a)?" selected":""}>${esc(a)}</option>`)).join("") + extra;
  return `<label>البلد<select name="country" id="${prefix}-country">${countryOpts}</select></label>
      <label>${esc(c[2]||"المحافظة")}<select name="gov" id="${prefix}-gov"${req}>${govOpts}</select></label>
      <label>${esc(c[3]||"المنطقة")}<select name="area" id="${prefix}-area"${req}>${areaOpts}</select></label>`;
}

// بيتنادى لما البلد يتغير في أي نموذج: بيعيد بناء المحافظات والمناطق
function cascadeCountry(prefix){
  const cs = document.getElementById(prefix+"-country");
  const gs = document.getElementById(prefix+"-gov");
  const as = document.getElementById(prefix+"-area");
  if (!cs || !gs || !as) return;
  const c = countryOf(cs.value);
  const keepGov = govsOf(cs.value).some(g=>norm(g[0])===norm(gs.value)) ? gs.value : "";
  gs.innerHTML = ['<option value="">اختار '+(c[2]||"المحافظة")+'</option>'].concat(govsOf(cs.value).map(g=>`<option value="${esc(g[0])}"${norm(g[0])===norm(keepGov)?" selected":""}>${esc(g[0])}</option>`)).join("");
  cascadeGov(prefix);
  const gl = gs.closest("label"), al = as.closest("label");
  if (gl && gl.firstChild) gl.firstChild.textContent = c[2]||"المحافظة";
  if (al && al.firstChild) al.firstChild.textContent = c[3]||"المنطقة";
}
// بيتنادى لما المحافظة تتغير: بيعيد بناء المناطق
function cascadeGov(prefix){
  const cs = document.getElementById(prefix+"-country");
  const gs = document.getElementById(prefix+"-gov");
  const as = document.getElementById(prefix+"-area");
  if (!cs || !gs || !as) return;
  const c = countryOf(cs.value);
  const list = gs.value ? areasOf(cs.value, gs.value) : [];
  as.innerHTML = ['<option value="">'+(gs.value?"كل المناطق":"اختار "+(c[2]||"المحافظة")+" الأول")+'</option>'].concat(list.map(a=>`<option value="${esc(a)}">${esc(a)}</option>`)).join("");
  as.disabled = !gs.value;
}

function refreshMarket(){
  const box = document.getElementById("market-results");
  if (!box || !MARKET) return;
  box.innerHTML = resultsHtml(MARKET);
  document.querySelectorAll("[data-cat]").forEach(b => b.classList.toggle("selected", norm(b.dataset.cat||"") === norm(FILTERS.cat)));
  const clr = document.querySelector("[data-clear-filters]");
  if (clr) clr.hidden = !hasFilters();
}


const view = document.getElementById("view");
const bar = document.getElementById("authbar");
let me = null, prof = null, notice = null, busy = false;

const app = READY ? initializeApp(USE_EMULATOR ? {...FIREBASE_CONFIG, projectId: EMULATOR_PROJECT_ID, authDomain: `${EMULATOR_PROJECT_ID}.firebaseapp.com`} : FIREBASE_CONFIG) : null;
const auth = app ? getAuth(app) : null;
const db = app ? getFirestore(app) : null;
if (app && USE_EMULATOR) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", {disableWarnings:true});
  connectFirestoreEmulator(db, "127.0.0.1", 8081);
}

function msgFor(e){
  const c = e?.code || "";
  if (c.includes("email-already-in-use")) return "البريد ده معمول بيه حساب بالفعل. جرّب تسجيل الدخول.";
  if (c.includes("invalid-credential") || c.includes("wrong-password") || c.includes("user-not-found") || c.includes("invalid-email")) return "البريد أو كلمة السر غلط.";
  if (c.includes("weak-password")) return "كلمة السر لازم ١٢ حرف على الأقل.";
  if (c.includes("permission-denied")) return "ماعندكش صلاحية للخطوة دي.";
  if (c.includes("failed-precondition")) return "السيرفر محتاج فهرس للاستعلام ده. بلّغ الإدارة.";
  if (c.includes("unavailable") || c.includes("network")) return "مفيش اتصال. جرّب تاني.";
  if (c.includes("too-many-requests")) return "محاولات كتير. استنى شوية.";
  return e?.message ? String(e.message) : "حصلت مشكلة. جرّب تاني.";
}
const msgHtml = m => `<div class="msg ${m.type}">${esc(m.text)}</div>`;
const pagehead = (tag,t,p) => `<div class="pagehead"><span class="tag">${esc(tag)}</span><h1>${esc(t)}</h1>${p?`<p>${esc(p)}</p>`:""}</div>`;
const panel = (body, cls="") => `<section class="panel ${cls}">${body}</section>`;
const stateBadge = s => `<span class="badge ${TONE[s]||""}">${esc(STATE[s]||s)}</span>`;

function setupNotice(){
  return pagehead("إعداد مطلوب","الموقع مستني إعدادات Firebase","")+panel(`<p class="muted">لسه مفيش مشروع Firebase متوصل بالموقع. لما يتم إنشاء المشروع في حسابك، بنحط إعداداته في ملف <bdi>firebase-config.js</bdi> والموقع يشتغل.</p>`);
}

function navBar(){
  if (!me) return `<a class="button ghost smallbtn" href="#/login">دخول</a><a class="button alt smallbtn" href="#/signup">اعمل حساب</a>`;
  const role = prof?.role === "cook" ? "شيف" : prof?.role === "buyer" ? "مشتري" : "";
  const home = prof?.role === "cook" ? `<a class="button ghost smallbtn" href="#/cook">مطبخي</a>` : `<a class="button ghost smallbtn" href="#/orders">طلباتي</a>`;
  return `<span class="navnote">${esc(prof?.name || me.email || "")}${role?` · ${role}`:""}</span>${home}<form data-action="logout" class="inline-form"><button class="button ghost smallbtn" type="submit">خروج</button></form>`;
}

function hero(){
  return `<section class="hero"><div class="hero-text"><span class="tag">أكلة بيتي · سوق الأكل البيتي</span><h1>أكل بيتي من مطابخ قريبة</h1><p>شوف الأكلات المميزة، اعرف مين بيعملها، واطلب من حسابك بالدفع عند الاستلام.</p><div class="actions"><a class="button" href="#/signup">اعمل حساب</a><a class="button alt" href="#/login">دخول</a></div></div><figure class="hero-photo"><img src="images/vine-leaves.jpg" alt="محشي ورق عنب من مطبخ بيتي"></figure></section>`;
}

const VIEWS = {
  async market(){
    await loadLists();
    const snap = await getDocs(query(collection(db,"dishes"), where("active","==",true), limit(300)));
    MARKET = snap.docs.map(d => ({id:d.id, ...d.data()})).sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0));
    return hero()
      + filtersBar(MARKET)
      + `<div id="market-results">${resultsHtml(MARKET)}</div>`;
  },

  async signup(){
    if (me && prof) { location.hash = prof.role === "cook" ? "#/cook" : "#/orders"; return ""; }
    return pagehead("حساب جديد","ابدأ مع أكلة بيتي","اختار هتستخدم الموقع إزاي، واملأ بياناتك.")+panel(`<form class="form" data-action="signup">
      <label>نوع الحساب<select name="role"><option value="buyer">مشتري · بطلب أكل</option><option value="cook">شيف · بعرض أكلاتي</option></select></label>
      <label>اسمك<input name="name" required minlength="2" maxlength="70" autocomplete="name"></label>
      <label>البريد الإلكتروني<input name="email" type="email" required maxlength="150" autocomplete="email" dir="ltr"></label>
      <label>كلمة السر (١٢ حرف على الأقل)<input name="password" type="password" required minlength="12" maxlength="128" autocomplete="new-password" dir="ltr"></label>
      <button class="button full" type="submit">اعمل الحساب</button></form>`, "highlight");
  },

  async login(){
    return pagehead("دخول","دخول حسابك","اكتب بيانات حسابك عشان تكمل.")+panel(`<form class="form" data-action="login">
      <label>البريد الإلكتروني<input name="email" type="email" required maxlength="150" autocomplete="email" dir="ltr"></label>
      <label>كلمة السر<input name="password" type="password" required maxlength="128" autocomplete="current-password" dir="ltr"></label>
      <button class="button full" type="submit">دخول</button></form>`);
  },

  async cook(){
    if (!me) { location.hash = "#/login"; return ""; }
    if (prof?.role !== "cook") return pagehead("مطبخي","الصفحة دي للشيفات","اعمل حساب شيف عشان تعرض أكلاتك.")+panel(`<p class="empty">حسابك حساب مشتري.</p>`);
    await loadLists();
    const kSnap = await getDoc(doc(db,"kitchens",me.uid));
    const k = kSnap.exists() ? kSnap.data() : null;
    let contact = "";
    if (k) { try { const c = await getDoc(doc(db,"kitchens",me.uid,"private","contact")); contact = c.exists()? c.data().contact : ""; } catch {} }
    const dishes = (await getDocs(query(collection(db,"dishes"), where("cookId","==",me.uid), limit(300)))).docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0));
    const orders = (await getDocs(query(collection(db,"orders"), where("cookId","==",me.uid), limit(50)))).docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0));
    const profileForm = `<form class="form" data-action="save-kitchen">
      <label>اسم المطبخ<input name="name" required minlength="2" maxlength="70" value="${esc(k?.name||"")}"></label>
      ${geoFields("k", {country:k?.countryCode, gov:k?.governorate, area:k?.area, required:true})}
      <label>وسيلة التواصل (واتساب/تليفون)<input name="contact" maxlength="90" value="${esc(contact)}" dir="ltr"></label>
      <label class="inline"><input type="checkbox" name="showContact" value="yes" ${k?.showContact?"checked":""}> شاركها مع المشترين المسجلين</label>
      <button class="button" type="submit">${k?"حفظ التعديل":"احفظ ملف المطبخ"}</button></form>`;
    const dishForm = k ? `<form class="form" data-action="add-dish">
      <label>اسم الأكلة<input name="name" required minlength="2" maxlength="80"></label>
      <label>الوصف والمكونات والحصة<textarea name="description" required minlength="4" maxlength="400"></textarea></label>
      <label>السعر بالجنيه<input name="price" required inputmode="decimal" pattern="[0-9]{1,5}(\\.[0-9]{1,2})?" dir="ltr" placeholder="120"></label>
      <label>التصنيف (اختياري)<select name="category">${catOptions()}</select></label>
      <label>رابط صورة (اختياري)<input name="imageUrl" maxlength="500" dir="ltr" placeholder="https://…"></label>
      <button class="button" type="submit">اعرض الأكلة</button></form>` : `<p class="empty">احفظ ملف المطبخ الأول عشان تضيف أكلات.</p>`;
    const dishList = dishes.length ? dishes.map(d=>`<div class="row details"><span>${esc(d.name)} · ${money(d.priceCents)} ${d.active?'<span class="badge">معروضة</span>':'<span class="badge rust">مخفية</span>'}</span><form data-action="toggle-dish" data-id="${d.id}"><input type="hidden" name="active" value="${d.active?"0":"1"}"><button class="button ghost smallbtn" type="submit">${d.active?"إخفاء":"إعادة عرض"}</button></form><a class="button ghost smallbtn" href="#/dish-edit/${d.id}">تعديل أو حذف</a></div>`).join("") : `<p class="empty">مفيش أكلات لسه.</p>`;
    const orderList = orders.length ? orders.map(o=>panel(`<div class="row topline"><h3>${esc(o.dishName)} · ${o.qty} حصة</h3><span class="price">${money(o.totalCents)}</span></div><p class="muted">${esc(o.address)} · <bdi>${esc(o.phone)}</bdi></p><div class="row"><span>${stateBadge(o.state)} <span class="badge gold">${esc(PAY[o.payment]||o.payment)}</span></span><a class="button ghost smallbtn" href="#/order/${o.id}">تفاصيل الطلب</a></div>`)).join("") : `<p class="empty">مفيش طلبات لسه.</p>`;
    return pagehead("حساب الشيف","لوحة مطبخي", k ? `${k.name} · ${k.area}` : "ابدأ بملف مطبخك")
      + panel(`<div class="panelhead"><span class="step">١</span><h3>ملف المطبخ</h3></div>${profileForm}`)
      + panel(`<div class="panelhead"><span class="step">٢</span><h3>أكلاتي المميزة</h3></div>${dishForm}<hr class="sep">${dishList}`)
      + `<div class="section-head"><h2>الطلبات الواردة</h2></div>${orderList}`;
  },

  async "dish-edit"(id){
    if (!me) { location.hash = "#/login"; return ""; }
    if (!id) { location.hash = "#/cook"; return ""; }
    await loadLists();
    const s = await getDoc(doc(db,"dishes",id));
    if (!s.exists()) return pagehead("تعديل أكلة","الأكلة مش موجودة","")+panel(`<p class="empty">يمكن اتمسحت. <a href="#/cook">رجوع للوحة الشيف.</a></p>`);
    const d = s.data();
    if (d.cookId !== me.uid) return pagehead("تعديل أكلة","الأكلة دي مش بتاعتك","الشيف صاحب الأكلة بس اللي يقدر يعدّلها أو يحذفها.")+panel(`<p class="empty"><a href="#/cook">رجوع للوحة الشيف.</a></p>`);
    const catOpts = ['<option value="">بدون تصنيف</option>'].concat(CATS.map(c=>`<option value="${esc(c)}"${norm(d.category||"")===norm(c)?" selected":""}>${esc(c)}</option>`)).join("");
    const priceVal = (Number(d.priceCents||0)/100).toFixed(2).replace(/\.00$/,"");
    return pagehead("تعديل أكلة","عدّل أكلتك أو امسحها","التعديل بيظهر للمشترين على طول.")
      + panel(`<form class="form" data-action="update-dish" data-id="${esc(id)}">
      <label>اسم الأكلة<input name="name" required minlength="2" maxlength="80" value="${esc(d.name||"")}"></label>
      <label>الوصف والمكونات والحصة<textarea name="description" required minlength="4" maxlength="400">${esc(d.description||"")}</textarea></label>
      <label>السعر بالجنيه<input name="price" required inputmode="decimal" pattern="[0-9]{1,5}(\.[0-9]{1,2})?" dir="ltr" value="${priceVal}"></label>
      <label>التصنيف (اختياري)<select name="category">${catOpts}</select></label>
      <label>رابط صورة (اختياري)<input name="imageUrl" maxlength="500" dir="ltr" value="${esc(d.imageUrl||"")}"></label>
      <button class="button" type="submit">حفظ التعديل</button> <a class="button ghost" href="#/cook">رجوع</a></form>`)
      + panel(`<div class="panelhead"><h3>حذف الأكلة</h3></div><p class="muted">الحذف نهائي ومش بيرجع. لو عايز تخفيها بس، استخدم «إخفاء» من لوحة الشيف.</p><form data-action="delete-dish" data-id="${esc(id)}"><button class="button ghost" type="submit">حذف الأكلة نهائيًا</button></form>`);
  },

  async orders(){
    if (!me) { location.hash = "#/login"; return ""; }
    const snap = await getDocs(query(collection(db,"orders"), where("buyerId","==",me.uid), limit(50)));
    const items = snap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0));
    return pagehead("حساب المشتري","طلباتي","تابع حالة كل طلب من هنا.")
      + (items.length ? items.map(o=>panel(`<div class="row topline"><h3>${esc(o.dishName)} · ${o.qty} حصة</h3><span class="price">${money(o.totalCents)}</span></div><p class="muted">${esc(o.address)}</p><div class="row"><span>${stateBadge(o.state)} <span class="badge gold">${esc(PAY[o.payment]||o.payment)}</span></span><a class="button ghost smallbtn" href="#/order/${o.id}">تفاصيل الطلب</a></div>`)).join("") : panel(`<p class="empty">مفيش طلبات لسه. <a href="#/">شوف الأكلات.</a></p>`));
  },

  async dish(id){
    if (!id) { location.hash = "#/"; return ""; }
    const s = await getDoc(doc(db,"dishes",id));
    if (!s.exists()) return pagehead("أكلة","الأكلة مش موجودة","يمكن الشيف شالها من العرض.");
    const d = s.data();
    let k = null, contact = "";
    try { const ks = await getDoc(doc(db,"kitchens",d.cookId)); k = ks.exists()? ks.data():null; } catch {}
    if (me) { try { const c = await getDoc(doc(db,"kitchens",d.cookId,"private","contact")); contact = c.exists()? c.data().contact:""; } catch {} }
    const info = `<div class="orderprod"><img class="miniimg thumb" src="${esc(d.imageUrl||"images/vine-leaves.jpg")}" alt="${esc(d.name)}" onerror="this.src='images/vine-leaves.jpg'"><div><h3>${esc(d.name)}</h3><p class="muted">${esc(k?.name||d.kitchenName||"مطبخ بيتي")}${(k?.area||d.area)?` · ${esc(k?.area||d.area)}`:""}</p></div></div><div class="row rule"><span class="qty">سعر الحصة</span><span class="price">${money(d.priceCents)}</span></div><p class="muted">${esc(d.description)}</p>${contact?`<p class="details">التواصل: <bdi>${esc(contact)}</bdi></p>`:""}`;
    let buy;
    if (!me) buy = `<p class="empty">سجّل دخولك كمشتري عشان تطلب. <a href="#/login">دخول</a> · <a href="#/signup">حساب جديد</a></p>`;
    else if (prof?.role !== "buyer") buy = `<p class="empty">الطلب متاح من حساب المشتري بس.</p>`;
    else buy = `<form class="form" data-action="place-order" data-id="${id}">
      <label>الكمية<input name="qty" type="number" min="1" max="20" value="1" required></label>
      ${geoFields("o", {country:prof?.countryCode||DEFAULT_COUNTRY, gov:prof?.governorate||"", area:prof?.area||"", required:true})}
      <label>اسم الشارع والعمارة<input name="address" required minlength="4" maxlength="200" autocomplete="street-address" placeholder="مثال: ١٢ شارع فؤاد، الدور التالت"></label>
      <label>رقم التواصل<input name="phone" type="tel" required minlength="8" maxlength="23" autocomplete="tel" dir="ltr" value="${esc(me.phoneNumber||"")}"></label>
      <label>طريقة الدفع<select name="method"><option value="cod">نقدًا عند الاستلام</option><option value="card">بطاقة أونلاين (تجريبي)</option></select></label>
      <button class="button full" type="submit">تأكيد الطلب</button></form><p class="fine">الدفع الإلكتروني في وضع تجريبي: مفيش خصم حقيقي ومفيش بيانات بطاقة بتتخزن.</p>`;
    return pagehead("أكلة مميزة", d.name, "من مطبخ بيتي")+panel(info)+panel(`<h3>اطلب الأكلة</h3>${buy}`);
  },

  async order(id){
    if (!me) { location.hash = "#/login"; return ""; }
    const s = await getDoc(doc(db,"orders",id));
    if (!s.exists()) return pagehead("طلب","الطلب مش موجود","");
    const o = s.data();
    const isCook = o.cookId === me.uid, isBuyer = o.buyerId === me.uid;
    let actions = "";
    if (isCook && o.state === "placed") actions = `<div class="actions-row"><form data-action="cook-state" data-id="${id}"><input type="hidden" name="state" value="accepted"><button class="button smallbtn" type="submit">قبول الطلب</button></form><form data-action="cook-state" data-id="${id}"><input type="hidden" name="state" value="rejected"><button class="button ghost smallbtn" type="submit">رفض الطلب</button></form></div>`;
    if (isCook && o.state === "accepted") actions = `<div class="actions-row"><form data-action="cook-state" data-id="${id}"><input type="hidden" name="state" value="delivered"><button class="button smallbtn" type="submit">${o.method==="cod"?"تأكيد التسليم واستلام النقد":"تأكيد التسليم"}</button></form></div>`;
    if (isBuyer && o.state === "payment_pending") actions = `<div class="actions-row"><a class="button" href="#/pay/${id}">كمّل الدفع</a></div>`;
    return pagehead("طلب", `طلب ${esc(o.dishName)}`, STATE[o.state]||"")
      + panel(`<div class="kv"><span>الأكلة</span><b>${esc(o.dishName)}</b></div><div class="kv"><span>الكمية</span><b>${o.qty}</b></div><div class="kv"><span>الإجمالي</span><b class="price">${money(o.totalCents)}</b></div><div class="kv"><span>الدفع</span><b>${esc(PAY[o.payment]||o.payment)}</b></div><div class="kv"><span>الحالة</span><b>${stateBadge(o.state)}</b></div>`)
      + panel(`<h3>التوصيل</h3><p class="details">${esc(o.address)}</p><p class="details"><bdi>${esc(o.phone)}</bdi></p>`)
      + (actions?panel(actions):"");
  },

  async pay(id){
    if (!me) { location.hash = "#/login"; return ""; }
    const s = await getDoc(doc(db,"orders",id));
    if (!s.exists()) return pagehead("دفع","الطلب مش موجود","");
    const o = s.data();
    if (o.buyerId !== me.uid) return pagehead("دفع","الطلب مش بتاعك","");
    if (o.method !== "card" || o.state !== "payment_pending") { location.hash = `#/order/${id}`; return ""; }
    return pagehead("دفع تجريبي","الدفع بالبطاقة (تجريبي)","مفيش خصم حقيقي. البيانات مش بتتخزن ومش بتتبعت لأي جهة.")
      + panel(`<div class="kv"><span>الأكلة</span><b>${esc(o.dishName)}</b></div><div class="kv"><span>الإجمالي</span><b class="price">${money(o.totalCents)}</b></div>`)
      + panel(`<form class="form" data-action="pay" data-id="${id}">
        <label>رقم البطاقة التجريبية<input name="card" required inputmode="numeric" maxlength="23" dir="ltr" placeholder="4242 4242 4242 4242"></label>
        <button class="button full" type="submit">ادفع تجريبيًا</button></form>
        <p class="fine">للتجربة: <bdi>4242 4242 4242 4242</bdi> = نجاح، <bdi>4000 0000 0000 0002</bdi> = رفض.</p>`);
  }
};

const ACTIONS = {
  async signup(fd){
    const name = String(fd.get("name")||"").trim(), email = String(fd.get("email")||"").trim().toLowerCase(), password = String(fd.get("password")||""), role = String(fd.get("role")||"");
    if (name.length < 2 || !["cook","buyer"].includes(role) || password.length < 12) throw new Error("راجع الاسم وكلمة السر (١٢ حرف على الأقل).");
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    await setDoc(doc(db,"profiles",cred.user.uid), {name, role, email, createdAt: serverTimestamp()});
    notice = {type:"ok", text:"تم إنشاء الحساب."};
    location.hash = role === "cook" ? "#/cook" : "#/";
  },
  async login(fd){
    const cred = await signInWithEmailAndPassword(auth, String(fd.get("email")||"").trim().toLowerCase(), String(fd.get("password")||""));
    const ps = await getDoc(doc(db,"profiles",cred.user.uid));
    notice = {type:"ok", text:"أهلًا بيك."};
    location.hash = ps.exists() && ps.data().role === "cook" ? "#/cook" : "#/orders";
  },
  async logout(){
    await signOut(auth);
    notice = {type:"ok", text:"خرجت من الحساب."};
    location.hash = "#/";
  },
  async "save-kitchen"(fd){
    const name = String(fd.get("name")||"").trim(), area = String(fd.get("area")||"").trim(), contact = String(fd.get("contact")||"").trim(), showContact = fd.get("showContact") === "yes";
    const countryCode = String(fd.get("country")||"").trim(), governorate = String(fd.get("gov")||"").trim();
    if (name.length < 2) throw new Error("اكتب اسم المطبخ.");
    if (!countryCode || !governorate || area.length < 2) throw new Error("اختار البلد والمحافظة والمنطقة.");
    const country = (countryOf(countryCode)||[])[1] || "";
    await setDoc(doc(db,"kitchens",me.uid), {name, area, countryCode, governorate, country, showContact, updatedAt: serverTimestamp()});
    await setDoc(doc(db,"kitchens",me.uid,"private","contact"), {contact});
    // الأكلات المعلنة بتاخد نفس المنطقة الجديدة، عشان الفلترة تفضل مظبوطة
    try {
      const ds = await getDocs(query(collection(db,"dishes"), where("cookId","==",me.uid), limit(300)));
      await Promise.all(ds.docs.map(x => updateDoc(doc(db,"dishes",x.id), {area, countryCode, governorate, kitchenName:name})));
    } catch(e) {}
    notice = {type:"ok", text:"تم حفظ ملف المطبخ."};
  },
  async "add-dish"(fd){
    const name = String(fd.get("name")||"").trim(), description = String(fd.get("description")||"").trim(), raw = String(fd.get("price")||"").trim(), imageUrl = String(fd.get("imageUrl")||"").trim(), category = String(fd.get("category")||"").trim();
    if (name.length < 2 || description.length < 4) throw new Error("اكتب اسم الأكلة ووصفها.");
    if (!/^\d{1,5}(\.\d{1,2})?$/.test(raw)) throw new Error("السعر لازم يكون بالجنيه، مثال 120 أو 120.50");
    const priceCents = Math.round(parseFloat(raw) * 100);
    if (priceCents < 100) throw new Error("أقل سعر جنيه واحد.");
    const ks = await getDoc(doc(db,"kitchens",me.uid));
    const kd = ks.exists() ? ks.data() : {};
    await addDoc(collection(db,"dishes"), {cookId: me.uid, name, description, priceCents, active: true, imageUrl, category, kitchenName: kd.name||"", area: kd.area||"", countryCode: kd.countryCode||"", governorate: kd.governorate||"", createdAt: serverTimestamp()});
    notice = {type:"ok", text:"تم عرض الأكلة."};
  },
  async "update-dish"(fd, id){
    const name = String(fd.get("name")||"").trim(), description = String(fd.get("description")||"").trim(), raw = String(fd.get("price")||"").trim(), imageUrl = String(fd.get("imageUrl")||"").trim(), category = String(fd.get("category")||"").trim();
    if (name.length < 2 || description.length < 4) throw new Error("اكتب اسم الأكلة ووصفها.");
    if (!/^\d{1,5}(\.\d{1,2})?$/.test(raw)) throw new Error("السعر لازم يكون بالجنيه، مثال 120 أو 120.50");
    const priceCents = Math.round(parseFloat(raw) * 100);
    if (priceCents < 100) throw new Error("أقل سعر جنيه واحد.");
    const s = await getDoc(doc(db,"dishes",id));
    if (!s.exists()) throw new Error("الأكلة مش موجودة.");
    if (s.data().cookId !== me.uid) throw new Error("ماتقدرش تعدّل أكلة مش بتاعتك.");
    await updateDoc(doc(db,"dishes",id), {name, description, priceCents, category, imageUrl, updatedAt: serverTimestamp()});
    notice = {type:"ok", text:"تم حفظ التعديل."};
    location.hash = "#/cook";
  },
  async "delete-dish"(fd, id){
    const s = await getDoc(doc(db,"dishes",id));
    if (!s.exists()) throw new Error("الأكلة مش موجودة.");
    if (s.data().cookId !== me.uid) throw new Error("ماتقدرش تمسح أكلة مش بتاعتك.");
    await deleteDoc(doc(db,"dishes",id));
    notice = {type:"ok", text:"تم حذف الأكلة."};
    location.hash = "#/cook";
  },
  async "toggle-dish"(fd, id){
    await updateDoc(doc(db,"dishes",id), {active: fd.get("active") === "1"});
    notice = {type:"ok", text:"تم تحديث العرض."};
  },
  async "place-order"(fd, id){
    const qty = Number(fd.get("qty")), method = String(fd.get("method")), street = String(fd.get("address")||"").trim(), phone = String(fd.get("phone")||"").trim();
    const countryCode = String(fd.get("country")||"").trim(), governorate = String(fd.get("gov")||"").trim(), area = String(fd.get("area")||"").trim();
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error("راجع الكمية (١ إلى ٢٠).");
    if (!countryCode || !governorate || !area) throw new Error("اختار البلد والمحافظة والمنطقة.");
    if (street.length < 4) throw new Error("اكتب اسم الشارع والعمارة.");
    const country = (countryOf(countryCode)||[])[1] || "";
    const address = `${area}، ${governorate}، ${country} — ${street}`;
    if (phone.replace(/\D/g,"").length < 8) throw new Error("راجع رقم التواصل.");
    if (!["cod","card"].includes(method)) throw new Error("اختار طريقة دفع.");
    const ds = await getDoc(doc(db,"dishes",id));
    if (!ds.exists() || !ds.data().active) throw new Error("الأكلة مش متاحة دلوقتي.");
    const d = ds.data();
    const ref = await addDoc(collection(db,"orders"), {
      buyerId: me.uid, cookId: d.cookId, dishId: id, dishName: d.name,
      unitCents: d.priceCents, qty, totalCents: d.priceCents * qty,
      method, state: method === "cod" ? "placed" : "payment_pending",
      payment: method === "cod" ? "due_on_delivery" : "sandbox_pending",
      address, addressCountry: country, addressCountryCode: countryCode, addressGov: governorate, addressArea: area, addressStreet: street, phone, createdAt: serverTimestamp()
    });
    notice = {type:"ok", text: method === "cod" ? "تم إرسال الطلب للمطبخ." : "الطلب محتاج إتمام الدفع التجريبي."};
    location.hash = method === "cod" ? `#/order/${ref.id}` : `#/pay/${ref.id}`;
  },
  async "cook-state"(fd, id){
    const target = String(fd.get("state"));
    const s = await getDoc(doc(db,"orders",id));
    if (!s.exists()) throw new Error("الطلب مش موجود.");
    const o = s.data();
    let payment = o.payment;
    if (target === "rejected") payment = o.method === "cod" ? "not_collected" : "sandbox_released";
    if (target === "delivered" && o.method === "cod") payment = "paid_on_delivery";
    await updateDoc(doc(db,"orders",id), {state: target, payment, updatedAt: serverTimestamp()});
    notice = {type:"ok", text:"تم تحديث الطلب."};
  },
  async pay(fd, id){
    const raw = String(fd.get("card")||"").replace(/\s|-/g,"");
    if (!/^\d{13,19}$/.test(raw) || !luhn(raw)) throw new Error("رقم البطاقة التجريبية غير صحيح.");
    const ok = raw === "4242424242424242";
    const declined = raw === "4000000000000002";
    if (!ok && !declined) throw new Error("استخدم أرقام التجربة المكتوبة تحت الحقل.");
    await updateDoc(doc(db,"orders",id), ok ? {state:"placed", payment:"sandbox_paid", updatedAt: serverTimestamp()} : {state:"payment_failed", payment:"sandbox_failed", updatedAt: serverTimestamp()});
    notice = ok ? {type:"ok", text:"الدفع التجريبي نجح، والطلب راح للمطبخ."} : {type:"err", text:"الدفع التجريبي اترفض. الطلب ما اتبعتش."};
    location.hash = `#/order/${id}`;
  }
};

function luhn(s){let sum=0,alt=false;for(let i=s.length-1;i>=0;i--){let d=+s[i];if(alt){d*=2;if(d>9)d-=9;}sum+=d;alt=!alt;}return sum%10===0;}

async function render(){
  bar.innerHTML = READY ? navBar() : "";
  if (!READY) { view.innerHTML = setupNotice(); return; }
  const route = location.hash.replace(/^#\/?/,"");
  const [page, id] = route.split("/");
  let html = "";
  try { html = await (VIEWS[page||"market"] || VIEWS.market)(id); }
  catch (e) { html = `<div class="msg err">${esc(msgFor(e))}</div>`; }
  view.innerHTML = (notice ? msgHtml(notice) : "") + html;
  notice = null;
  if (USE_EMULATOR) bar.insertAdjacentHTML("beforeend", `<span class="badge rust">تجريبي محلي</span>`);
}

document.addEventListener("submit", async e => {
  const f = e.target.closest("form[data-action]");
  if (!f) return;
  e.preventDefault();
  if (busy) return;
  busy = true;
  try { await ACTIONS[f.dataset.action](new FormData(f), f.dataset.id, f); }
  catch (err) { notice = {type:"err", text: msgFor(err)}; }
  finally { busy = false; }
  await render();
});

document.addEventListener("input", e => {
  const t = e.target; if (!t) return;
  if (t.id === "f-q") { FILTERS.q = t.value; refreshMarket(); }
  else if (t.id === "f-pmin") { FILTERS.pmin = t.value; refreshMarket(); }
  else if (t.id === "f-pmax") { FILTERS.pmax = t.value; refreshMarket(); }
});
document.addEventListener("change", e => {
  const t = e.target; if (!t || !t.id) return;
  if (t.id === "f-country") { FILTERS.country = t.value; FILTERS.gov = ""; FILTERS.area = ""; rerenderFilters(); refreshMarket(); return; }
  if (t.id === "f-gov") { FILTERS.gov = t.value; FILTERS.area = ""; rerenderFilters(); refreshMarket(); return; }
  if (t.id === "f-area") { FILTERS.area = t.value; refreshMarket(); return; }
  if (t.id.endsWith("-country")) { cascadeCountry(t.id.slice(0, -8)); return; }
  if (t.id.endsWith("-gov")) { cascadeGov(t.id.slice(0, -4)); return; }
});
document.addEventListener("click", e => {
  const cat = e.target.closest("[data-cat]");
  if (cat) { FILTERS.cat = cat.dataset.cat || ""; refreshMarket(); return; }
  if (e.target.closest("[data-clear-filters]")) {
    FILTERS.q = ""; FILTERS.country = DEFAULT_COUNTRY; FILTERS.gov = ""; FILTERS.area = ""; FILTERS.cat = ""; FILTERS.pmin = ""; FILTERS.pmax = "";
    rerenderFilters();
    refreshMarket();
  }
});
window.addEventListener("hashchange", render);
if (READY) {
  onAuthStateChanged(auth, async u => {
    me = u;
    prof = null;
    if (u) { try { const p = await getDoc(doc(db,"profiles",u.uid)); prof = p.exists() ? p.data() : null; } catch {} }
    await render();
  });
} else { render(); }
