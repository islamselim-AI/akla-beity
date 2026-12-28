# أكلة بيتي

سوق الأكل البيتي: الطباخ يعرض أكلاته، والمشتري يطلب بالدفع عند الاستلام.
Front end: static site served by GitHub Pages. Backend: Firebase Auth + Firestore (europe multi-region eur3).
Security rules: firestore.rules in this repository.

---

# أكلة بيتي

**سوق أكل بيتي: مطابخ قريبة، أكلات مميزة، وطلب أونلاين بالدفع عند الاستلام.**

Home-food marketplace: nearby home kitchens, featured dishes and online ordering with cash on delivery.

## الرابط الحي / Live site

https://islamselim-ai.github.io/akla-beity/

## شكل المجلدات / Folder structure

```
├── css/
│   ├── app.css
│   ├── chicken-palette.css
│   └── preview.css
├── images/
│   ├── chicken.jpg
│   ├── pastry.jpg
│   └── vine-leaves.jpg
├── js/
│   ├── app.js
│   └── firebase-config.js
├── README.md
└── index.html
```

## قاعدة إضافة أي ملف جديد / Where a new file goes

| النوع / Type | المكان / Folder |
|---|---|
| الصفحة الرئيسية / Main page | `index.html` في جذر المستودع — لازم يفضل في الجذر عشان GitHub Pages يفتحه |
| صفحات HTML تانية / Other HTML pages | `html/` |
| ملفات التنسيق / Stylesheets | `css/` |
| ملفات JavaScript | `js/` (مكتبات خارجية في `js/vendor/`) |
| صور / Images | `images/` |
| فيديو / Videos | `videos/` |
| ملفات PDF ومستندات / Documents | `docs/` |
| خطوط / Fonts | `fonts/` |

> كل ملف جديد لازم يتحط في مجلده، وكل رابط في الصفحات يشاور على المسار الجديد.

> Every new file goes in its folder, and every reference in the pages must point at the new path.


## ملاحظات / Notes

إعدادات Firebase في `js/firebase-config.js`، وبيانات الأكلات والصور بتيجي من Firestore، وصورة الاحتياطي في `images/vine-leaves.jpg`.
