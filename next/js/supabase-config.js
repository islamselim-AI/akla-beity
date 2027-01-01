// إعدادات Supabase لمشروع «أكلة بيتي» (nwjqkafrubuiavrquiuz).
// القيم دي عامة بطبيعتها: الـpublishable key بيعرّف المشروع بس، والحماية الحقيقية
// في RLS جوه قاعدة Postgres (الملف akla-beity-rls.sql).
export const SUPABASE_URL = "https://nwjqkafrubuiavrquiuz.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_2DUBfdN2tWuYyUMeiCwn4A_vAIpH0gw";
export const READY = !SUPABASE_ANON_KEY.startsWith("PASTE_");
