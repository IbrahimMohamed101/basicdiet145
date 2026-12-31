"use strict";
// The shift checklist lives here only: the dashboard renders what the API sends,
// and every saved handover keeps its own copy of the titles it was signed with.
const SHIFT_CHECKLIST = Object.freeze([
  { key: "expiry", title: "إكسباير الثلاجات",
    description: "راجع تواريخ الصلاحية في التلاجة والبار والآيس كريم." },
  { key: "cleaning", title: "نظافة المطعم",
    description: "الميكروويف، التلاجة، الأرض، الترابيزات، والشكل العام للمكان كله." },
  { key: "bar_items", title: "أصناف البار",
    description: "كل الأصناف كاملة، والمطبخ اتبلّغ بالنواقص." },
  { key: "app_items", title: "أصناف التطبيقات",
    description: "كل صنف موجود في المطعم مفتوح في التطبيقات، ومفيش صنف مفتوح وهو مش موجود أو العكس." },
].map(Object.freeze));

const NOTES_FIELD = Object.freeze({ title: "ملاحظات التسليم",
  description: "أي مشكلة أو خطأ أو متابعة تخص المطعم لازم اللي بعدك يعرفها." });

module.exports = { SHIFT_CHECKLIST, NOTES_FIELD };
