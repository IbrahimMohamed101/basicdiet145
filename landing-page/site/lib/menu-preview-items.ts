/** Cashier preview candidates, POS ID and price preserved from official source.
 * Original matching photos are not yet visually approved.
 * illustrativeImage=true explicitly marks an illustrative or representative visual, NOT a confirmed POS dish photo.
 */
export type MenuPreviewItem = { id: string; name: string; category: string; priceSar: number | null; image: string | null; illustrativeImage?: boolean };
export const menuPreviewItems: MenuPreviewItem[] = [
  {
    "id": "2",
    "name": "آيس كريم فانيليا 100 جرام",
    "category": "الآيس كريم",
    "priceSar": 13,
    "image": "/menu-images/pos_2.webp",
    "illustrativeImage": true
  },
  {
    "id": "3",
    "name": "آيس كريم شوكولاته 100 جرام",
    "category": "الآيس كريم",
    "priceSar": 13,
    "image": "/menu-images/pos_3.webp",
    "illustrativeImage": true
  },
  {
    "id": "16",
    "name": "كوكيز بيسك",
    "category": "الحلويات",
    "priceSar": 14,
    "image": "/api/meal-image?id=1U8htEPZ4p9xG3G8aTFAHBt_odPxmSnIW"
  },
  {
    "id": "18",
    "name": "براوني داكن",
    "category": "الحلويات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1YfqmYzRPFcG1TSGU3lJWp-80kQ4WS33-"
  },
  {
    "id": "19",
    "name": "تشيز كيك بالفروله",
    "category": "الحلويات",
    "priceSar": 17,
    "image": "/api/meal-image?id=1r2WcoxoHFG8iM2RfqzYfKo6tiKqZ7ohF"
  },
  {
    "id": "20",
    "name": "تشيز كيك بالتوت",
    "category": "الحلويات",
    "priceSar": 17,
    "image": "/api/meal-image?id=1GPoa36urXJ-H_pZQc1N3t4qc98yI_1WX"
  },
  {
    "id": "37",
    "name": "كيك برتقال",
    "category": "الحلويات",
    "priceSar": 9,
    "image": "/api/meal-image?id=1KMT7ukfz2OiHWbrLpN21flnZwKTcjYJD"
  },
  {
    "id": "219",
    "name": "كرانشى شوكلت",
    "category": "الحلويات",
    "priceSar": 17,
    "image": "/api/meal-image?id=1YkyR9OEOMKTP3yg-FAFe_Luya8cJOULs"
  },
  {
    "id": "220",
    "name": "شوكو بودينج",
    "category": "الحلويات",
    "priceSar": 17,
    "image": "/api/meal-image?id=1BqFpoYmbRArFaXDVZxnSrPsehrXoRDNp"
  },
  {
    "id": "221",
    "name": "ترامسيو",
    "category": "الحلويات",
    "priceSar": 17,
    "image": "/api/meal-image?id=1SNJsJ7co4FrNqRkztymUtN2Sxknd3fNv"
  },
  {
    "id": "15",
    "name": "كيك شوكلاته بروتين",
    "category": "الحلويات",
    "priceSar": 17,
    "image": "/menu-images/pos_15.webp",
    "illustrativeImage": true
  },
  {
    "id": "17",
    "name": "بروتين بار",
    "category": "الحلويات",
    "priceSar": 15,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_gvnvpk"
  },
  {
    "id": "51",
    "name": "بسبوسه",
    "category": "الحلويات",
    "priceSar": 11,
    "image": "/menu-images/pos_51.webp",
    "illustrativeImage": true
  },
  {
    "id": "222",
    "name": "كرات الحلى",
    "category": "الحلويات",
    "priceSar": 15,
    "image": "/menu-images/pos_222.webp",
    "illustrativeImage": true
  },
  {
    "id": "34",
    "name": "زبادي يوناني",
    "category": "الزبادي",
    "priceSar": 17,
    "image": "/api/meal-image?id=1zI0zretDPXUzYLTlJMQBlqPj0SI35Wmm"
  },
  {
    "id": "26",
    "name": "دجاج مشوي",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/api/meal-image?id=1Jk3Xg_v-3dQRVx41KNlq_cr5F3aGYZHC"
  },
  {
    "id": "29",
    "name": "بيض اسكربل",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/api/meal-image?id=1n57qM_IYM4srSeCIR6InAisYXaGDY49Z"
  },
  {
    "id": "30",
    "name": "تونا",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/api/meal-image?id=1qkbs_f6Twt50ujTPlEezn2HFydP6c_tB"
  },
  {
    "id": "31",
    "name": "حلوم كلاسيك",
    "category": "الساندويتشات",
    "priceSar": 15,
    "image": "/api/meal-image?id=16cU7tDnUdsHgBVusLxZHsnPVT1JVNssw"
  },
  {
    "id": "32",
    "name": "بيض مسلوق",
    "category": "الساندويتشات",
    "priceSar": 9,
    "image": "/api/meal-image?id=1L6iBu7T7xAmu0nx67fHMgvpxBNCSa0fL"
  },
  {
    "id": "33",
    "name": "تركي",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/api/meal-image?id=18NreM3mE8ojn2xLMg3mAFsPHv0vTqTIZ"
  },
  {
    "id": "200",
    "name": "بيض مسلوق",
    "category": "الساندويتشات",
    "priceSar": 11,
    "image": "/api/meal-image?id=1L6iBu7T7xAmu0nx67fHMgvpxBNCSa0fL"
  },
  {
    "id": "202",
    "name": "كبدة",
    "category": "الساندويتشات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1YTWcy9AbrDhSr_SMyYfYJn8AFfHzy12D"
  },
  {
    "id": "203",
    "name": "لبنة بالخضار",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/api/meal-image?id=15TkpTJ9XXeIzZ0mNBZC1MJ8t8awZbBwt"
  },
  {
    "id": "27",
    "name": "دجاج مكسيكي",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/menu-images/pos_27.webp",
    "illustrativeImage": true
  },
  {
    "id": "28",
    "name": "دجاج فاهيتا",
    "category": "الساندويتشات",
    "priceSar": 13,
    "image": "/menu-images/pos_28.webp",
    "illustrativeImage": true
  },
  {
    "id": "49",
    "name": "ساور دو بيض",
    "category": "الساندويتشات",
    "priceSar": 22,
    "image": "/menu-images/pos_49.webp",
    "illustrativeImage": true
  },
  {
    "id": "76",
    "name": "برجر لحم",
    "category": "الساندويتشات",
    "priceSar": 23,
    "image": "/menu-images/pos_76.webp",
    "illustrativeImage": true
  },
  {
    "id": "199",
    "name": "لحم",
    "category": "الساندويتشات",
    "priceSar": 17,
    "image": "/menu-images/pos_199.webp",
    "illustrativeImage": true
  },
  {
    "id": "201",
    "name": "سندوتش على مزاجك",
    "category": "الساندويتشات",
    "priceSar": 21,
    "image": "/menu-images/pos_201.webp",
    "illustrativeImage": true
  },
  {
    "id": "1",
    "name": "سلطه خضراء كبير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1ZBMwQc-yIT1QjphDRNRZLTeXCbUFVRCU"
  },
  {
    "id": "35",
    "name": "سلطه فواكه 200 جرام",
    "category": "السلطات",
    "priceSar": 17,
    "image": "/api/meal-image?id=1n2d5Ptmlto1yUpt-RU2iqBhqP9F1ELjx"
  },
  {
    "id": "48",
    "name": "سلطه خضراء صغير",
    "category": "السلطات",
    "priceSar": 7,
    "image": "/api/meal-image?id=1ZBMwQc-yIT1QjphDRNRZLTeXCbUFVRCU"
  },
  {
    "id": "90",
    "name": "سلطه بيسك 100 جرام",
    "category": "السلطات",
    "priceSar": 29,
    "image": "/api/meal-image?id=1wCFHNOyUeKD87rLuGVvWAWGVLnndI8a5"
  },
  {
    "id": "169",
    "name": "سلطة سيزر بالدجاج صغير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1IxuZvbSI85kxn9pwF97kGCeScVpz0fdv"
  },
  {
    "id": "170",
    "name": "سلطة الورقيات بالدجاج صغير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=15DKTySV0UFCKvVrDO0HS4N4hvX7lFEbl"
  },
  {
    "id": "171",
    "name": "سلطة الجولدن صغير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1Z8g0vsxglmgktkzMSGOoLLMYyQegmC3Q"
  },
  {
    "id": "172",
    "name": "سلطة باستا بالدجاج صغير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1sy-3ZQPMpkkUTLqYy872SYM1D2Utdnl0"
  },
  {
    "id": "173",
    "name": "سلطة يونانية",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=1QSkqR9fYxMC2mR-0cgLGMPaOZ7qJNWT3"
  },
  {
    "id": "174",
    "name": "سلطة التونا صغير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/api/meal-image?id=18agybLqHrPNAxEgKfhzZnQY6Fpg5noV9"
  },
  {
    "id": "176",
    "name": "سلطة سيزر بالدجاج",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/api/meal-image?id=1IxuZvbSI85kxn9pwF97kGCeScVpz0fdv"
  },
  {
    "id": "177",
    "name": "سلطة الورقيات بالدجاج",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/api/meal-image?id=15DKTySV0UFCKvVrDO0HS4N4hvX7lFEbl"
  },
  {
    "id": "178",
    "name": "سلطة الجولدن كبير",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/api/meal-image?id=1Z8g0vsxglmgktkzMSGOoLLMYyQegmC3Q"
  },
  {
    "id": "179",
    "name": "سلطة باستا الدجاج كبير",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/api/meal-image?id=1sy-3ZQPMpkkUTLqYy872SYM1D2Utdnl0"
  },
  {
    "id": "180",
    "name": "سلطة يونانية كبير",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/api/meal-image?id=1QSkqR9fYxMC2mR-0cgLGMPaOZ7qJNWT3"
  },
  {
    "id": "181",
    "name": "سلطة التونا كبير",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/api/meal-image?id=18agybLqHrPNAxEgKfhzZnQY6Fpg5noV9"
  },
  {
    "id": "175",
    "name": "سلطة الجرجير مع الشمندر صغير",
    "category": "السلطات",
    "priceSar": 15,
    "image": "/menu-images/pos_175.webp",
    "illustrativeImage": true
  },
  {
    "id": "182",
    "name": "سلطة الجرجير مع الشمندر كبير",
    "category": "السلطات",
    "priceSar": 25,
    "image": "/menu-images/pos_182.webp",
    "illustrativeImage": true
  },
  {
    "id": "204",
    "name": "بيض اسكرامبل",
    "category": "الفطور",
    "priceSar": 11,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_j6ibop"
  },
  {
    "id": "205",
    "name": "بيض بالطماطم والزعتر",
    "category": "الفطور",
    "priceSar": 11,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_aygrl9"
  },
  {
    "id": "206",
    "name": "بيض تركى",
    "category": "الفطور",
    "priceSar": 13,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_achn2y"
  },
  {
    "id": "207",
    "name": "حمص",
    "category": "الفطور",
    "priceSar": 11,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_lqwzsx"
  },
  {
    "id": "209",
    "name": "فرايز صحى",
    "category": "الفطور",
    "priceSar": 9,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_vablvl"
  },
  {
    "id": "210",
    "name": "لبنة بالسماق",
    "category": "الفطور",
    "priceSar": 17,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_fwldig"
  },
  {
    "id": "211",
    "name": "شكشوكة",
    "category": "الفطور",
    "priceSar": 11,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_pwtdt4"
  },
  {
    "id": "212",
    "name": "بيض اومليت بالخضار",
    "category": "الفطور",
    "priceSar": 11,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_pnny9i"
  },
  {
    "id": "213",
    "name": "فول",
    "category": "الفطور",
    "priceSar": 9,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_yrcp3s"
  },
  {
    "id": "214",
    "name": "كبدة",
    "category": "الفطور",
    "priceSar": 17,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_ozv9um"
  },
  {
    "id": "215",
    "name": "فلافل 6 حبات",
    "category": "الفطور",
    "priceSar": 9,
    "image": "/api/meal-image?id=1YKPJ9BsoRyqu9BQHBtuJm1aOoVMXJ2QY"
  },
  {
    "id": "216",
    "name": "ماش بوتيتو بالبارميزان والبيضالمسلوق",
    "category": "الفطور",
    "priceSar": 17,
    "image": "/api/meal-image?id=11PrvdVeUBEzD2YeRZBnMo4rEJGzcgx_b"
  },
  {
    "id": "217",
    "name": "شوفان مع الحليب",
    "category": "الفطور",
    "priceSar": 15,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_orrv5w"
  },
  {
    "id": "218",
    "name": "جرا نولا مع الفواكه والعسل",
    "category": "الفطور",
    "priceSar": 17,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_vpdf6p"
  },
  {
    "id": "208",
    "name": "تونا",
    "category": "الفطور",
    "priceSar": 17,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/100_wcztkt"
  },
  {
    "id": "5",
    "name": "مياه عاديه",
    "category": "المشروبات",
    "priceSar": 2,
    "image": "/menu-images/pos_5.webp",
    "illustrativeImage": true
  },
  {
    "id": "6",
    "name": "صودا دايت",
    "category": "المشروبات",
    "priceSar": 3,
    "image": "/menu-images/pos_6.webp",
    "illustrativeImage": true
  },
  {
    "id": "7",
    "name": "آيس تي دايت",
    "category": "المشروبات",
    "priceSar": 4,
    "image": "/menu-images/pos_7.webp",
    "illustrativeImage": true
  },
  {
    "id": "8",
    "name": "مشروب بروتين",
    "category": "المشروبات",
    "priceSar": 19,
    "image": "/menu-images/pos_8.webp",
    "illustrativeImage": true
  },
  {
    "id": "9",
    "name": "عصير بطيخ بالنعناع",
    "category": "المشروبات",
    "priceSar": 11,
    "image": "/menu-images/pos_9.webp",
    "illustrativeImage": true
  },
  {
    "id": "10",
    "name": "عصير برتقال وجزر",
    "category": "المشروبات",
    "priceSar": 11,
    "image": "/menu-images/pos_10.webp",
    "illustrativeImage": true
  },
  {
    "id": "11",
    "name": "عصير بينت بنش",
    "category": "المشروبات",
    "priceSar": 11,
    "image": "/menu-images/pos_11.webp",
    "illustrativeImage": true
  },
  {
    "id": "12",
    "name": "عصير كلاسيك جرين",
    "category": "المشروبات",
    "priceSar": 11,
    "image": "/menu-images/pos_12.webp",
    "illustrativeImage": true
  },
  {
    "id": "13",
    "name": "عصير بيري بروت",
    "category": "المشروبات",
    "priceSar": 13,
    "image": "/menu-images/pos_13.webp",
    "illustrativeImage": true
  },
  {
    "id": "14",
    "name": "عصير بيري بلاست",
    "category": "المشروبات",
    "priceSar": 11,
    "image": "/menu-images/pos_14.webp",
    "illustrativeImage": true
  },
  {
    "id": "52",
    "name": "مياه صغير",
    "category": "المشروبات",
    "priceSar": 1,
    "image": "/menu-images/pos_52.webp",
    "illustrativeImage": true
  },
  {
    "id": "53",
    "name": "صودا دايت صغير",
    "category": "المشروبات",
    "priceSar": 2.5,
    "image": "/menu-images/pos_53.webp",
    "illustrativeImage": true
  },
  {
    "id": "38",
    "name": "وجبة تونا 100 جرام",
    "category": "الوجبات",
    "priceSar": 19,
    "image": "/api/meal-image?id=1niUYE8DPHKnOuXEA-8DO9DYDJs3xv82U"
  },
  {
    "id": "39",
    "name": "وجبة بيض مسلوق",
    "category": "الوجبات",
    "priceSar": 19,
    "image": "/menu-images/pos_39.webp",
    "illustrativeImage": true
  },
  {
    "id": "77",
    "name": "جمبرى 100 جرام",
    "category": "الوجبات",
    "priceSar": 39,
    "image": "/api/meal-image?id=1bezXaW35QSvbEV7yEWtShjbltYsN5E1b"
  },
  {
    "id": "78",
    "name": "سالمون 100 جرام",
    "category": "الوجبات",
    "priceSar": 39,
    "image": "/api/meal-image?id=1y1jr9EftvmqVYpckSnuwi7SUwDoBpvzH"
  },
  {
    "id": "83",
    "name": "جمبري 150 جرام",
    "category": "الوجبات",
    "priceSar": 49,
    "image": "/api/meal-image?id=1bezXaW35QSvbEV7yEWtShjbltYsN5E1b"
  },
  {
    "id": "84",
    "name": "جمبري 200 جرام",
    "category": "الوجبات",
    "priceSar": 59,
    "image": "/api/meal-image?id=1bezXaW35QSvbEV7yEWtShjbltYsN5E1b"
  },
  {
    "id": "85",
    "name": "سمك فيليه 100 جرام",
    "category": "الوجبات",
    "priceSar": 19,
    "image": "/api/meal-image?id=1POU5X9gYEz1ohchifjwDVbCR_jTnJ7Bg"
  },
  {
    "id": "86",
    "name": "سمك فيليه 150",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "/api/meal-image?id=1POU5X9gYEz1ohchifjwDVbCR_jTnJ7Bg"
  },
  {
    "id": "87",
    "name": "سمك فيليه 200 جرام",
    "category": "الوجبات",
    "priceSar": 29,
    "image": "/api/meal-image?id=1POU5X9gYEz1ohchifjwDVbCR_jTnJ7Bg"
  },
  {
    "id": "88",
    "name": "سالمون 150 جرام",
    "category": "الوجبات",
    "priceSar": 49,
    "image": "/api/meal-image?id=1y1jr9EftvmqVYpckSnuwi7SUwDoBpvzH"
  },
  {
    "id": "89",
    "name": "سالمون 200جرام",
    "category": "الوجبات",
    "priceSar": 59,
    "image": "/api/meal-image?id=1y1jr9EftvmqVYpckSnuwi7SUwDoBpvzH"
  },
  {
    "id": "42",
    "name": "وجبة دجاج 100 جرام",
    "category": "الوجبات",
    "priceSar": 20,
    "image": "/menu-images/pos_42.webp",
    "illustrativeImage": true
  },
  {
    "id": "43",
    "name": "وجبة دجاج 150 جرام",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "/menu-images/pos_43.webp",
    "illustrativeImage": true
  },
  {
    "id": "44",
    "name": "وجبة دجاج 200 جرام",
    "category": "الوجبات",
    "priceSar": 30,
    "image": "/menu-images/pos_44.webp",
    "illustrativeImage": true
  },
  {
    "id": "79",
    "name": "وجبة لحم 150جرام",
    "category": "الوجبات",
    "priceSar": 28,
    "image": "/menu-images/pos_79.webp",
    "illustrativeImage": true
  },
  {
    "id": "80",
    "name": "وجبة لحم 200جرام",
    "category": "الوجبات",
    "priceSar": 34,
    "image": "/menu-images/pos_80.webp",
    "illustrativeImage": true
  },
  {
    "id": "129",
    "name": "وجبة لحم 100 جم",
    "category": "الوجبات",
    "priceSar": 22,
    "image": "/menu-images/pos_129.webp",
    "illustrativeImage": true
  },
  {
    "id": "183",
    "name": "مسقعة باللحمة المفروم",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_m6bono"
  },
  {
    "id": "184",
    "name": "مكرونة باشميل باللحم المفروم",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_gt7zvd"
  },
  {
    "id": "185",
    "name": "كفتة بالطحينة مع ارز ابيض",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_znvi2h"
  },
  {
    "id": "186",
    "name": "باستا وايت صوص بالدجاج",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_lltkbm"
  },
  {
    "id": "187",
    "name": "باستا بنك صوص دجاج",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_rjcuw8"
  },
  {
    "id": "188",
    "name": "سليق",
    "category": "الوجبات",
    "priceSar": 35,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_qgpvhg"
  },
  {
    "id": "189",
    "name": "كبسة لحم",
    "category": "الوجبات",
    "priceSar": 35,
    "image": "/menu-images/pos_189.webp",
    "illustrativeImage": true
  },
  {
    "id": "190",
    "name": "كفتة داوود باشا",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "/menu-images/pos_190.webp",
    "illustrativeImage": true
  },
  {
    "id": "191",
    "name": "لازانيا باللحم المفروم",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_tcrkqh"
  },
  {
    "id": "192",
    "name": "محشى كوسا باللحم المفروم",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_ydavl5"
  },
  {
    "id": "193",
    "name": "فوتوتشينى بالدجاج",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_zlgh7u"
  },
  {
    "id": "194",
    "name": "باستا رد صوص دجاج",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_gczbth"
  },
  {
    "id": "195",
    "name": "برجر لحم صحى",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_gwoegu"
  },
  {
    "id": "196",
    "name": "كباب هندى",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "https://res.cloudinary.com/da8tyika6/image/upload/f_auto,q_auto:eco,c_limit,w_900/f_auto,q_auto/v1/basicdiet145/menu/file_gmcp7b"
  },
  {
    "id": "197",
    "name": "كبسة دجاج",
    "category": "الوجبات",
    "priceSar": 25,
    "image": "/menu-images/pos_197.webp",
    "illustrativeImage": true
  },
  {
    "id": "198",
    "name": "بطاطس باللحمة",
    "category": "الوجبات",
    "priceSar": 35,
    "image": "/menu-images/pos_198.webp",
    "illustrativeImage": true
  },
  {
    "id": "223",
    "name": "رز كركم",
    "category": "الكارب",
    "priceSar": null,
    "image": null
  },
  {
    "id": "224",
    "name": "كينوا",
    "category": "الكارب",
    "priceSar": null,
    "image": null
  },
  {
    "id": "225",
    "name": "مكرونة صوص أحمر",
    "category": "الكارب",
    "priceSar": null,
    "image": null
  },
  {
    "id": "226",
    "name": "رز برياني",
    "category": "الكارب",
    "priceSar": null,
    "image": null
  },
  {
    "id": "227",
    "name": "ساور دو حلوم",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "228",
    "name": "ساور دو تركي",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "229",
    "name": "ساور دو تونة",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "230",
    "name": "ساور دو دجاج مشوي",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "231",
    "name": "تشيز كيك مانجو",
    "category": "الحلويات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "232",
    "name": "مافن تفاح وقرفة (قطعتين)",
    "category": "الحلويات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "233",
    "name": "بان كيك صحي",
    "category": "الحلويات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "234",
    "name": "بيبسي زيرو",
    "category": "المشروبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "235",
    "name": "كوكا كولا زيرو",
    "category": "المشروبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "236",
    "name": "كينزا ليمون زيرو",
    "category": "المشروبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "237",
    "name": "كينزا كولا زيرو",
    "category": "المشروبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "238",
    "name": "مياه غازية",
    "category": "المشروبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "239",
    "name": "وجبة دجاج آسيوي",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "240",
    "name": "وجبة دجاج بالأعشاب الإيطالية",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "241",
    "name": "وجبة دجاج حار",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "242",
    "name": "وجبة دجاج كاري وجوز الهند",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "243",
    "name": "وجبة دجاج بالفول السوداني",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "244",
    "name": "وجبة دجاج فاهيتا",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "245",
    "name": "وجبة ستيك لحم",
    "category": "الوجبات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "246",
    "name": "سامولي تونة",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "247",
    "name": "سامولي بيض اسكرامبل",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "248",
    "name": "سامولي بيض مسلوق",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "249",
    "name": "سامولي حلومي بيستو",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "250",
    "name": "سامولي ديك رومي",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "251",
    "name": "سامولي لحمة بصوص المشروم",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "252",
    "name": "سامولي على كيفك",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "253",
    "name": "كرواسون ديك رومي",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "254",
    "name": "كرواسون بيض سكرامبل",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  },
  {
    "id": "255",
    "name": "كرواسون دارك شوكليت وموز",
    "category": "الساندويتشات",
    "priceSar": null,
    "image": null
  }
];
