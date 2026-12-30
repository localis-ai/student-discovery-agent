# Test toàn bộ stack local bằng Docker

Stack `sda-full-local` chạy UI, Studio/Product API, gateway, runtime, PostgreSQL 16 và MinIO. Database/bucket Product của stack này là dữ liệu local riêng, không dùng volume `sda` hoặc database test B-02 đã có. Script cố định project name, kể cả khi shell có `COMPOSE_PROJECT_NAME`. Các lệnh bên dưới chạy từ root repository.

## Khởi động

```bash
bash scripts/local-stack.sh up
```

Lệnh tạo credential riêng trong `.local-docker/.env` (mode 600, Git ignore), build từ Dockerfiles hiện tại, chờ DB, chạy migration Product, tạo bucket MinIO rồi bật các service. Chạy lại giữ credential và dữ liệu đã có; không tự reset DB. Docker Compose cần hỗ trợ `extends` và `!override` (2.24.4 trở lên); build UI/API cần Buildx vì Dockerfiles dùng named context `contracts`.

Nếu máy chưa cài Buildx, cài từ [Docker Buildx chính thức](https://github.com/docker/buildx#installing). Trong phiên setup này, Buildx v0.29.1 đã được tải vào `/tmp/sda-docker-cli/cli-plugins`, kiểm SHA-256 với file checksums của release chính thức. Script có thể dùng bản tạm đó; sau reboot/xóa `/tmp`, cần có Buildx để rebuild. Chạy image đã build không cần Buildx:

```bash
bash scripts/local-stack.sh up --no-build
```

Nếu runtime standalone từ bước trước vẫn đang giữ cổng 18000, dừng đúng project đó trước khi khởi động full stack:

```bash
docker compose -f docker-compose.runtime-local.yaml down
```

Proxy build dùng biến `http_proxy`/`https_proxy` hiện có trong shell. Không đưa credential Product vào UI/runtime.

`up` tự kiểm tra (`nginx -t`) và reload cấu hình gateway sau khi các service lên, nên gateway đang chạy sẵn cũng nhận `infra/nginx/default.conf` mới. Nếu sửa file này giữa chừng mà không chạy lại `up`, bind mount không tự reload nginx; kiểm tra và reload thủ công:

```bash
docker compose --project-name sda-full-local --env-file .local-docker/.env -f docker-compose.full-local.yaml exec gateway nginx -t
docker compose --project-name sda-full-local --env-file .local-docker/.env -f docker-compose.full-local.yaml exec gateway nginx -s reload
```

Runtime vẫn đọc `apps/agent-runtime/.env` nếu có, gồm cả `RUNTIME_DATABASE_URL` do bạn cấu hình; DB runtime này không được tự tạo hoặc migrate bởi script. Khi chưa cấu hình, runtime chỉ sẵn sàng cho health/docs, chưa chạy toàn luồng conversation/turn.

## Địa chỉ và tài khoản

| Thành phần | URL |
|---|---|
| UI | <http://localhost:3000> |
| Đăng ký / đăng nhập user | <http://localhost:3000/register> / <http://localhost:3000/login> |
| Đăng nhập admin | <http://localhost:3000/admin/login> |
| Product API health | <http://localhost:3000/api/health> |
| Gateway liveness / readiness | <http://localhost:3000/healthz> / <http://localhost:3000/ready> |
| Runtime liveness / readiness / docs | <http://localhost:18000/healthz> / <http://localhost:18000/ready> / <http://localhost:18000/docs> |
| MinIO Console | <http://localhost:19001> |

Username admin là `admin`; password đọc field `SDA_LOCAL_ADMIN_PASSWORD` trong `.local-docker/.env`. User test là `SDA_LOCAL_USER_EMAIL` / `SDA_LOCAL_USER_PASSWORD`; chạy smoke test để tạo tài khoản này. MinIO username `sda-local-minio`, password là `SDA_LOCAL_MINIO_PASSWORD`. Không copy file credential này vào Git hoặc gửi trong log.

API chạy với `NODE_ENV=development` trong **stack local này** để cookie auth dùng được qua HTTP localhost. Image và cấu hình production vẫn giữ chế độ riêng. Thay `SDA_LOCAL_PORT`, `SDA_LOCAL_RUNTIME_PORT`, `SDA_LOCAL_MINIO_PORT` trong file env nếu cổng bị trùng; chạy lại `up --no-build`. `PRODUCT_BASE_URL` tự theo cổng gateway để URL avatar hợp lệ.

## Knowledge Base (Studio)

`up` chạy thêm bước `runtime-provision` (profile `tools`, script [runtime-provision.py](../../scripts/runtime-provision.py)): tạo database `sda_runtime` trong container `db`, tạo role `kb_runtime`/`kb_indexer` (NOLOGIN) và `kb_studio` (Studio đăng nhập bằng role này, chỉ ghi cột nội dung), migrate + grant qua `knowledge_provision`, rồi nạp KB demo `kb_ihrd_demo`. Chạy lại an toàn. Indexing tự động: sau mỗi lần ghi tài liệu trong Studio (lưu, nhập file, thử lại), studio-api gọi runtime và runtime tự embed trong tiến trình (không còn service `knowledge-indexer`). Trang Tài liệu có nút "Chạy index" khi còn tài liệu chờ/lỗi.

Khoá ký Studio↔runtime, keyring/cursor key của runtime và password `kb_studio` được tự thêm vào `.local-docker/.env` (chỉ khi còn thiếu). Các biến tuỳ chọn:

| Biến | Ý nghĩa |
|---|---|
| `GOOGLE_API_KEY` | Key embedding Gemini cho runtime. |
| `VLLM_API_KEY`, `VLLM_BASE_URL` | Endpoint OpenAI-compatible (vLLM/LiteLLM proxy, ví dụ `https://.../v1`): chat model `vllm/<model id>` và embedding `nomic-embed-text-v1.5`, `multilingual-e5-large`. |
| `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL` | OpenRouter API (mặc định `https://openrouter.ai/api/v1`): chat model `openrouter/<model id>`, gồm các model `:free`. |
| `SDA_LOCAL_KNOWLEDGE_EMBEDDING_MODEL` | Danh sách phân tách bằng dấu phẩy, mặc định `gemini-embedding-2`; admin chọn một model cho mỗi KB khi tạo. Hỗ trợ `gemini-embedding-2`, `nomic-embed-text-v1.5`, `multilingual-e5-large`; đặt `fake-embedding` để chạy offline (search chỉ theo từ khoá; runtime tự index bằng embedding giả, không cần biến nào khác). Đổi model trên DB đã seed cần requeue KB. |
| `SDA_LOCAL_PROXY_HOST` / `SDA_LOCAL_PROXY_PORT` | Proxy ra ngoài cho runtime khi container không có route trực tiếp (ví dụ mạng công ty). |

Gửi lại hàng đợi thủ công (ví dụ tài liệu `error` do embed khi chưa có proxy) bằng CLI trong container runtime:

```bash
docker compose --project-name sda-full-local --env-file .local-docker/.env -f docker-compose.full-local.yaml exec agent-runtime python -m agent_runtime.cli.knowledge_indexer --retry-errors kb_ihrd_demo
```

Revision kẹt ở `indexing` do tiến trình index bị dừng giữa chừng được nhận lại sau 120 giây, ở lượt index kế tiếp. Runtime tự chạy một lượt khi khởi động (sau restart hoặc khi instance free tier thức dậy) nên tài liệu đang chờ được index mà không cần bấm. Nút "Chạy index" cũng gửi lại các tài liệu `error` vào hàng đợi trước khi chạy. Lưu trữ (archive) không xoá chunk: khôi phục tài liệu là tìm lại được ngay.

### Nạp KB tư vấn nhu cầu (doanh nghiệp liên kết, metadata)

Mục đích: để `knowledge.search` lọc theo ngành, địa phương, doanh nghiệp, hỗ trợ thực tập, trường và đối tượng đầu vào (DEC-27), seed agent [agent.json](../../infra/local-releases/agent.json) khai báo `auto_filter_fields` và `knowledge.show` cho đúng sáu field này. KB `mastertuyensinh` (là `knowledge_base_id` của seed [agent.json](../../infra/local-releases/agent.json)) cần có bảy field sau (tất cả bật `filterable`; tên và kiểu không đổi được sau khi tạo):

| Field | Kiểu | Giá trị |
|---|---|---|
| `doc_type` | string | Loại tài liệu (không auto-filter, không hiển thị). |
| `university` | string | Trường. |
| `major` | string_list | Ngành. |
| `entry_level` | string_list | Đối tượng đầu vào. |
| `province` | string_list | Địa phương. |
| `enterprise` | string_list | Doanh nghiệp liên kết. |
| `internship_support` | string_list | Hỗ trợ thực tập. |

Chưa tạo `tuition_total_vnd` và `tuition_text` (thuộc T33).

Sinh CSV nhập (mỗi lệnh ghi thêm `import.csv` cạnh các file nguồn):

```bash
python3 scripts/xlsx_to_kb_md.py docs/operations/Data_TUYENSINH_v2.xlsx docs/operations/kb-tuyensinh
python3 scripts/enterprise_kb_to_csv.py docs/operations/kb-doanh-nghiep-lien-ket
```

Nạp: trong Studio, tạo đủ bảy field cho KB `mastertuyensinh`, rồi dùng nhập CSV; ánh xạ `document_id`, `title`, `body`, `source_url` và từng cột metadata sang field cùng tên. Mỗi lần tối đa 200 dòng; xem trước rồi mới ghi.

Sau khi nạp CSV theo từng doanh nghiệp, hãy lưu trữ (archive) các tài liệu cũ theo từng tỉnh `doanh-nghiep-lien-ket-*` nếu trước đó chúng đã được nạp từ các file `.md` (chúng không có metadata và sẽ trả lại cùng nội dung hai lần); tài liệu trường không bị ảnh hưởng vì CSV dùng cùng id với tên file (`tuyen-sinh-<mã>`).

Nếu KB thiếu field: seed agent không kiểm tra nên vẫn thành công; khi lọc theo field không có trong KB, tool trả `invalid_filter` cho model (lượt chat không lỗi); `knowledge.show` không hiện thẻ nếu không field hiển thị nào có trong tài liệu; validate/publish báo `field_not_found`.

Cảnh báo P3: các file doanh nghiệp có nội dung hoàn phí và cam kết việc làm chưa được quản lý xác nhận. Chỉ nạp vào KB dev cục bộ, không nạp vào KB thật.

Hạn chế: bước tạo field và import vào KB đang chạy là thủ công. Chứng cứ lọc đúng nằm ở `apps/agent-runtime/tests/integration/test_knowledge_ihrd_metadata.py` (cần `RUNTIME_TEST_ADMIN_DATABASE_URL` trỏ tới Postgres 16).

### Catalog ngành nghề (tính năng 03)

Catalog ngành → nghề → ngách là một knowledge base riêng, mỗi mục một tài liệu. Thêm, sửa, lưu trữ mục ngay trong Studio; không cần đổi code. Bản nháp 10 ngành ở [infra/local-releases/catalog](../../infra/local-releases/catalog) là **dữ liệu minh họa, chưa được IHRD duyệt**.

1. Trong Studio, tạo KB `catalog-nganh-nghe` rồi tạo đúng chín field (bật `filterable`): `entry_type` (string), `entry_id` (string), `parent_ids` (string_list), `display_name` (string), `aliases` (string_list), `house_ids` (string_list), `ihrd_offered` (string), `related_major_ids` (string_list), `sort_order` (number).
2. Nhập [import.csv](../../infra/local-releases/catalog/import.csv): ánh xạ `document_id`, `title`, `body` và chín field cùng tên; xem trước rồi ghi. Sửa file `.md` thì chạy lại `python3 scripts/catalog_to_csv.py infra/local-releases/catalog`.
3. Bấm **Chạy index**.

KB có field `entry_type` và `entry_id` được kiểm khi lưu và khi nhập:

- `entry_type` là `major`, `occupation` hoặc `niche`; `entry_id` không trùng và không đổi.
- Nghề trỏ `parent_ids` tới ít nhất một ngành đang active; ngách trỏ tới đúng một nghề. Ngành có `ihrd_offered` là `yes` hoặc `no`.
- Ngành phải có mục `## Ngành học gì`, `## Phù hợp với ai`. Nghề và ngách phải có `## Công việc là gì`, `## Một ngày làm việc`, `## Kỹ năng cần có`, `## Cần học gì`, `## Xu hướng`, `## Ví dụ thực tế`.
- Mục `## Media` không bắt buộc; link trong đó phải là `https`.

Agent gợi ý ngành từ KB này bằng tool `career.suggest_majors` (`infra/local-releases/agent.json`: luồng `chon_nganh`, và tự hiện ngay sau lời giải thích kết quả bài khám phá): tối đa 4 ngành mỗi danh sách, học sinh giữ tối đa 3 (`max_items`, `max_selected`). Vì release trỏ tới KB `catalog-nganh-nghe`, **tạo KB trước khi publish `agent.json`**, nếu không validate báo `knowledge_base_not_found`. Catalog rỗng hoặc chưa index thì tool trả lỗi và agent không tự kể tên ngành thay.

Nghề và ngách đọc từ cùng KB. Lưu ngành xong, mỗi ngành đã chọn hiện một danh sách nghề (`career.list_occupations`); học sinh tích tối đa 10 nghề để lưu. Bấm một nghề hoặc ngách mở thẻ nghề (`career.show_occupation`), không gọi model. Hỏi bằng lời thì agent gọi cùng hai tool đó. Ngành chưa có nghề trong catalog được nói rõ là chưa có nội dung. Cần build lại `studio-api` và `agent-runtime` trước khi publish `agent.json`, vì runtime ghi nghề qua route nội bộ mới `career-occupations`.

Học sinh nói bằng lời "mình thích ngành/nghề X" thì agent gọi `career.propose_interest`: tên phải có trong catalog, và chỉ ghi hồ sơ (nguồn `student_confirmed`) sau khi học sinh xác nhận. Agent chỉ mô tả ngành, nghề theo catalog và không nêu lương hay tỉ lệ việc làm. Kiểm bằng model thật (tốn lượt gọi model): `python3 scripts/career_trap_eval.py --base <URL gateway>` hỏi 12 câu bẫy trong [career-trap-questions.json](../../infra/local-releases/career-trap-questions.json), tự gắn cờ câu có số tiền hoặc phần trăm; phần bịa tên nghề phải đọc bằng mắt.

## Chat học sinh

`http://localhost:3000/chat` gọi thật qua BFF studio-api (`/api/v1/conversations*`, `/api/v1/responses/{id}`); UI được build với `NEXT_PUBLIC_CHAT_MOCK=false`. Lần tạo hội thoại đầu tiên cấp cookie ẩn danh `sda_owner` (HttpOnly, `Path=/api/v1`); studio-api ký `X-Caller-Context` cho học sinh bằng `SDA_LOCAL_RUNTIME_INTERNAL_KEY` rồi chuyển sang runtime. Agent không còn đọc từ `infra/local-releases/agent.json`: runtime lấy release agent đang active từ studio-api (xem mục "Cấu hình agent"). Bộ đánh giá vẫn đọc `infra/local-releases/experiences/` (mount read-only); sửa file trong đó rồi `docker compose ... restart agent-runtime` để áp dụng. Model chat dùng credential theo provider (`GOOGLE_API_KEY`, `VLLM_API_KEY` + `VLLM_BASE_URL`, hoặc `OPENROUTER_API_KEY` + `OPENROUTER_BASE_URL`).

Giới hạn hiện tại: UI chỉ dùng JSON (chưa stream SSE); sửa đáp án (`edit_answer`) và xác nhận làm rõ chưa được runtime hỗ trợ ở profile adaptive.

## Cấu hình agent

- Agent (lời chào, prompt, model...) được quản lý trong Studio qua `/api/v1/admin/agent/...` (draft, validate, publish, restore, audit). Runtime đọc release đang active từ studio-api (`RUNTIME_AGENT_RELEASE_SOURCE=product`, `RUNTIME_PRODUCT_URL=http://studio-api:3001`); hội thoại mới dùng release mới nhất, hội thoại cũ giữ release đã ghim.
- `bash scripts/local-stack.sh up` chạy `studio-api-seed-agent` (profile `tools`): nạp draft/v1/pointer từ `infra/local-releases/agent.json` chỉ khi chưa có release agent nào.
- Experience cũng lấy từ studio-api: `up` chạy tiếp `studio-api-seed-experiences`, tạo experience, release và pointer `demo` cho mỗi file `infra/local-releases/experiences/<id>.json` (chạy lại không tạo trùng, không đổi pointer đã có). Đổi release qua `/api/v1/admin/experience-releases/{id}:activate` và `/api/v1/admin/experiences/{id}:rollback`.
- Khoá `SDA_LOCAL_RUNTIME_PRODUCT_KEY` (tự sinh bởi `init`, base64 32 byte) ký yêu cầu runtime -> studio-api; phải khác mọi khoá runtime khác. Phía studio-api là `PRODUCT_DELIVERY_VERIFY_KEY`.
- `/api/v1/internal/` bị gateway (nginx) trả 404; chỉ runtime gọi được qua mạng compose.
- Khi migration 0002 (hoặc baseline) thay đổi, tạo lại DB sản phẩm (không đụng `sda_runtime`):

```bash
C="docker compose --project-name sda-full-local --env-file .local-docker/.env -f docker-compose.full-local.yaml"
$C up -d --wait db
$C exec db psql -U sda_local -d postgres -c "DROP DATABASE IF EXISTS sda_local WITH (FORCE)" -c "CREATE DATABASE sda_local OWNER sda_local"
bash scripts/local-stack.sh up
```

## Cập nhật agent trên database đã có sẵn

Seed chỉ chạy khi chưa có release agent nào. Vì vậy database cũ (kể cả volume local và pilot) **vẫn giữ chatflow cũ** sau khi pull code và build lại: phải publish `agent.json` mới bằng tay. Làm đúng thứ tự:

1. Build và khởi động code mới. Local: `bash scripts/local-stack.sh up` (không dùng `--no-build`); lệnh này cũng migrate runtime và seed experience mới.
   Môi trường khác (pilot): chạy migration runtime, deploy runtime/API/web, rồi chạy `db:seed-experiences` (xem `infra/render/pilot.env.example`).
2. Đăng nhập admin, mở `/admin/agent`. Copy toàn bộ nội dung tab **JSON** ra một file để giữ bản hiện tại.
3. Trong tab **JSON**, thay toàn bộ nội dung bằng `infra/local-releases/agent.json`. Trước khi lưu, so lại với bản đã giữ ở bước 2 và chép lại những gì đã chỉnh riêng cho môi trường này, đặc biệt `model.ref` và `knowledge_base_id`.
4. **Lưu nháp** → **Kiểm tra** → sửa lỗi nếu có → **Phát hành**. Lỗi `field_not_found` nghĩa là KB đang chọn thiếu field lọc (xem mục Knowledge Base ở trên).
5. Kiểm tra bằng một **cuộc trò chuyện mới** (hội thoại cũ vẫn giữ release cũ): làm hết bài đánh giá và xem có lời mời "Làm thêm 9 câu" không.

Muốn quay lại: restore release trước trong lịch sử phiên bản của trang agent.

## Test tự động qua gateway

```bash
bash scripts/local-stack.sh smoke
```

Script gọi HTTP thật qua gateway và kiểm cả response/state liên quan; không bypass auth hoặc DB. Nó tạo user developer, experience/draft mẫu, avatar PNG nhỏ và version khi DB chưa có version. User tạm để kiểm admin CRUD/bulk được soft-delete sau test. Smoke chạy lại dùng cùng developer account/experience; draft của **experience smoke riêng** được cập nhật lại, nên không dùng experience đó cho nội dung cần giữ.

Các nhóm được kiểm:

- Health UI/API; auth register/login/session/refresh/logout, 401 khi chưa đăng nhập và 403 khi user gọi API admin.
- GET/PUT profile, users list, admin users list/create/read/update/delete/restore và bulk create/update/delete.
- Upload avatar → MinIO → đọc avatar và download qua hai alias route.
- Versions GET và POST trên DB mới.
- Experiences create/list/read/patch; draft GET/PUT; replay, key collision và revision conflict.
- Release list, release không tồn tại và publish bị gate chặn (422).

Smoke không chứng minh publish thành công, scoring/card production hoặc E2E chat runtime. Nó chỉ test routes Product đã có. Không yêu cầu model/provider key.

## Test bằng curl / Postman

API base URL: `http://localhost:3000/api/v1`.

```bash
curl -i http://localhost:3000/api/health
curl -i http://localhost:3000/ready
curl -i http://localhost:18000/healthz
curl -i http://localhost:18000/ready

# Điền password admin từ file env; giữ cookie jar cho những request sau.
curl -i -c /tmp/sda-local-admin.cookies \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"YOUR_LOCAL_ADMIN_PASSWORD"}' \
  http://localhost:3000/api/v1/admin/auth/login

curl -i -b /tmp/sda-local-admin.cookies \
  http://localhost:3000/api/v1/admin/experiences

curl -i -b /tmp/sda-local-admin.cookies \
  -H 'Content-Type: application/json' \
  -d '{"name":"My local experience","activity_type":"personality_assessment","idempotency_key":"manual_create_001"}' \
  http://localhost:3000/api/v1/admin/experiences
```

Postman có thể giữ cookie sau login hoặc lấy `data.access_token` và đặt Bearer Token. User login dùng body `{"email":"...","password":"..."}`; admin login dùng `username`.

| Nhóm | Routes hiện có (prefix `/api/v1`) |
|---|---|
| Auth | POST `/auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`; GET `/auth/session`; POST `/admin/auth/login` |
| Profile/users | GET/PUT `/me`; GET `/users`; GET/POST (201) `/admin/users`; GET/PUT/DELETE `/admin/users/{id}`; POST `/admin/users/{id}/restore` |
| Bulk | POST `/admin/users/bulk/create`; PUT `/admin/users/bulk/update`; POST `/admin/users/bulk/delete` |
| Avatar/download | POST `/users/avatar/upload` (`multipart/form-data`, field `file`); GET `/users/{id}/avatar`; GET `/download?object_name=...`; alias `/download` không có prefix |
| Versions | GET/POST `/versions` |
| Experiences | GET/POST `/admin/experiences`; GET/PATCH `/admin/experiences/{id}`; GET/PUT `/admin/experiences/{id}/draft`; GET/POST `/admin/experiences/{id}/releases`; GET `/admin/experience-releases/{release_id}`; GET `/admin/experiences/{id}/active-release`; POST `/admin/experience-releases/{release_id}:activate`; POST `/admin/experiences/{id}:rollback` |

Metadata dùng `metadata_revision` / `expected_metadata_revision`; draft dùng `draft_revision` / `expected_draft_revision`. Hai counter độc lập; no-op giữ revision. Thao tác mới dùng idempotency key mới, retry giữ nguyên key/payload. List dùng `data.items` và `meta.pagination`; bulk dùng `meta.summary`. Session dùng `principal` và `is_admin`. Xem [API review migration](api-review-fixes.md) và [error registry](../../contracts/error-codes.json).

Refresh/logout chỉ nhận refresh cookie HttpOnly, không nhận token trong body. Khi gọi bằng curl/Postman, thêm `Origin: http://localhost:3000` (khớp external gateway origin); access mặc định 30 phút, refresh family 14 ngày. Logout thu hồi cả access và refresh của session. Duplicate email trả 409 `CONFLICT_EMAIL_EXISTS`.

## Những route chưa chạy thành công toàn luồng

- Publish release hiện trả `422 PUBLISH_GATE_FAILED` khi chưa có validation/evaluation report được xác minh. Không giả verifier để làm publish pass.
- Conversation đi qua BFF scaffold trong studio-api; release lấy từ thư mục local, chưa từ Product release. Định dạng cookie owner, CSRF và TTL vẫn chờ DEC-07.
- Runtime `/docs` là FastAPI docs; Studio/Product chưa đăng ký Swagger route. Xem contracts trong `contracts/openapi/public` để biết schema đầy đủ.

## Quản lý stack

```bash
bash scripts/local-stack.sh ps
bash scripts/local-stack.sh logs studio-api
bash scripts/local-stack.sh logs web-ui
bash scripts/local-stack.sh logs agent-runtime
bash scripts/local-stack.sh down
```

`down` giữ volume và dữ liệu local. Không xóa `.local-docker/.env` khi còn dùng volume cũ: đổi password trong file không tự đổi password PostgreSQL/MinIO đã khởi tạo. Không dùng `down -v` nếu muốn giữ dữ liệu.
