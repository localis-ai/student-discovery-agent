// Sinh từ contracts/catalogs/subjects.v1.json. Test catalogs.test.ts đối chiếu với JSON.
export interface SubjectOption {
  code: string;
  name: string;
}

export const SUBJECTS: readonly SubjectOption[] = [
  {
    "code": "toan",
    "name": "Toán"
  },
  {
    "code": "ngu_van",
    "name": "Ngữ văn"
  },
  {
    "code": "tieng_anh",
    "name": "Tiếng Anh"
  },
  {
    "code": "vat_ly",
    "name": "Vật lý"
  },
  {
    "code": "hoa_hoc",
    "name": "Hóa học"
  },
  {
    "code": "sinh_hoc",
    "name": "Sinh học"
  },
  {
    "code": "lich_su",
    "name": "Lịch sử"
  },
  {
    "code": "dia_ly",
    "name": "Địa lý"
  },
  {
    "code": "gdkt_pl",
    "name": "Giáo dục kinh tế và pháp luật"
  },
  {
    "code": "tin_hoc",
    "name": "Tin học"
  },
  {
    "code": "cong_nghe",
    "name": "Công nghệ"
  },
  {
    "code": "am_nhac",
    "name": "Âm nhạc"
  },
  {
    "code": "my_thuat",
    "name": "Mỹ thuật"
  },
  {
    "code": "gdqp_an",
    "name": "Giáo dục quốc phòng và an ninh"
  },
  {
    "code": "the_duc",
    "name": "Thể dục"
  }
];
