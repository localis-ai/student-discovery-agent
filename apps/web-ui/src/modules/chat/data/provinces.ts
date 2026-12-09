// Sinh từ contracts/catalogs/provinces.vn-2025.json (34 tỉnh/thành sau sáp nhập). Test catalogs.test.ts đối chiếu với JSON.
// Tên cũ chỉ được xử lý phía server; client chỉ cho chọn đơn vị hiện hành.
export interface ProvinceOption {
  code: string;
  name: string;
  aliases: string[];
}

export const PROVINCES: readonly ProvinceOption[] = [
  {
    "code": "ha_noi",
    "name": "Hà Nội",
    "aliases": [
      "ha noi",
      "hn",
      "hanoi",
      "tp ha noi",
      "thanh pho ha noi",
      "thu do ha noi"
    ]
  },
  {
    "code": "hue",
    "name": "Huế",
    "aliases": [
      "hue",
      "tp hue",
      "thanh pho hue"
    ]
  },
  {
    "code": "lai_chau",
    "name": "Lai Châu",
    "aliases": [
      "lai chau",
      "tinh lai chau"
    ]
  },
  {
    "code": "dien_bien",
    "name": "Điện Biên",
    "aliases": [
      "dien bien",
      "tinh dien bien"
    ]
  },
  {
    "code": "son_la",
    "name": "Sơn La",
    "aliases": [
      "son la",
      "tinh son la"
    ]
  },
  {
    "code": "lang_son",
    "name": "Lạng Sơn",
    "aliases": [
      "lang son",
      "tinh lang son"
    ]
  },
  {
    "code": "quang_ninh",
    "name": "Quảng Ninh",
    "aliases": [
      "quang ninh",
      "tinh quang ninh"
    ]
  },
  {
    "code": "thanh_hoa",
    "name": "Thanh Hóa",
    "aliases": [
      "thanh hoa",
      "tinh thanh hoa"
    ]
  },
  {
    "code": "nghe_an",
    "name": "Nghệ An",
    "aliases": [
      "nghe an",
      "tinh nghe an"
    ]
  },
  {
    "code": "ha_tinh",
    "name": "Hà Tĩnh",
    "aliases": [
      "ha tinh",
      "tinh ha tinh"
    ]
  },
  {
    "code": "cao_bang",
    "name": "Cao Bằng",
    "aliases": [
      "cao bang",
      "tinh cao bang"
    ]
  },
  {
    "code": "tuyen_quang",
    "name": "Tuyên Quang",
    "aliases": [
      "tuyen quang",
      "tinh tuyen quang"
    ]
  },
  {
    "code": "lao_cai",
    "name": "Lào Cai",
    "aliases": [
      "lao cai",
      "tinh lao cai"
    ]
  },
  {
    "code": "thai_nguyen",
    "name": "Thái Nguyên",
    "aliases": [
      "thai nguyen",
      "tinh thai nguyen"
    ]
  },
  {
    "code": "phu_tho",
    "name": "Phú Thọ",
    "aliases": [
      "phu tho",
      "tinh phu tho"
    ]
  },
  {
    "code": "bac_ninh",
    "name": "Bắc Ninh",
    "aliases": [
      "bac ninh",
      "tinh bac ninh"
    ]
  },
  {
    "code": "hung_yen",
    "name": "Hưng Yên",
    "aliases": [
      "hung yen",
      "tinh hung yen"
    ]
  },
  {
    "code": "hai_phong",
    "name": "Hải Phòng",
    "aliases": [
      "hai phong",
      "tp hai phong",
      "thanh pho hai phong",
      "haiphong"
    ]
  },
  {
    "code": "ninh_binh",
    "name": "Ninh Bình",
    "aliases": [
      "ninh binh",
      "tinh ninh binh"
    ]
  },
  {
    "code": "quang_tri",
    "name": "Quảng Trị",
    "aliases": [
      "quang tri",
      "tinh quang tri"
    ]
  },
  {
    "code": "da_nang",
    "name": "Đà Nẵng",
    "aliases": [
      "da nang",
      "danang",
      "tp da nang",
      "thanh pho da nang"
    ]
  },
  {
    "code": "quang_ngai",
    "name": "Quảng Ngãi",
    "aliases": [
      "quang ngai",
      "tinh quang ngai"
    ]
  },
  {
    "code": "gia_lai",
    "name": "Gia Lai",
    "aliases": [
      "gia lai",
      "tinh gia lai"
    ]
  },
  {
    "code": "khanh_hoa",
    "name": "Khánh Hòa",
    "aliases": [
      "khanh hoa",
      "tinh khanh hoa"
    ]
  },
  {
    "code": "lam_dong",
    "name": "Lâm Đồng",
    "aliases": [
      "lam dong",
      "tinh lam dong"
    ]
  },
  {
    "code": "dak_lak",
    "name": "Đắk Lắk",
    "aliases": [
      "dak lak",
      "tinh dak lak",
      "daklak",
      "dac lac",
      "dak lac"
    ]
  },
  {
    "code": "ho_chi_minh",
    "name": "Hồ Chí Minh",
    "aliases": [
      "ho chi minh",
      "hcm",
      "tp hcm",
      "tphcm",
      "tp.hcm",
      "tp ho chi minh",
      "thanh pho ho chi minh",
      "sai gon",
      "saigon",
      "sg",
      "hcmc"
    ]
  },
  {
    "code": "dong_nai",
    "name": "Đồng Nai",
    "aliases": [
      "dong nai",
      "tinh dong nai"
    ]
  },
  {
    "code": "tay_ninh",
    "name": "Tây Ninh",
    "aliases": [
      "tay ninh",
      "tinh tay ninh"
    ]
  },
  {
    "code": "can_tho",
    "name": "Cần Thơ",
    "aliases": [
      "can tho",
      "tp can tho",
      "thanh pho can tho",
      "cantho"
    ]
  },
  {
    "code": "vinh_long",
    "name": "Vĩnh Long",
    "aliases": [
      "vinh long",
      "tinh vinh long"
    ]
  },
  {
    "code": "dong_thap",
    "name": "Đồng Tháp",
    "aliases": [
      "dong thap",
      "tinh dong thap"
    ]
  },
  {
    "code": "ca_mau",
    "name": "Cà Mau",
    "aliases": [
      "ca mau",
      "tinh ca mau"
    ]
  },
  {
    "code": "an_giang",
    "name": "An Giang",
    "aliases": [
      "an giang",
      "tinh an giang"
    ]
  }
];
