// إعدادات Firebase لمشروع «أكلة بيتي» (akla-beity-app) — Firestore في أوروبا (eur3).
// القيم دي عامة بطبيعتها: مفتاح apiKey بيعرّف المشروع بس، والحماية الحقيقية في قواعد Firestore.
export const FIREBASE_CONFIG = {
  apiKey: "AIzaSyAMv9KNRkJnDYXQCZ1Fok4Zxyp0TQJwdmg",
  authDomain: "akla-beity-app.firebaseapp.com",
  projectId: "akla-beity-app",
  storageBucket: "akla-beity-app.firebasestorage.app",
  messagingSenderId: "650446460049",
  appId: "1:650446460049:web:b578344fe6dd16206ddb30"
};

// على localhost بنشتغل على Firebase Emulator Suite بدل المشروع الحقيقي.
export const USE_EMULATOR = ["localhost", "127.0.0.1"].includes(location.hostname);
export const EMULATOR_PROJECT_ID = "demo-akla";
export const READY = !String(FIREBASE_CONFIG.projectId).startsWith("PASTE_");
