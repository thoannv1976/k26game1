# OPERATIONS – Vận hành & quản trị

## Vai trò hằng ngày

| Việc | Ai | Ở đâu |
|---|---|---|
| Tạo tài khoản, nhập CSV, khóa/xóa tài khoản | Quản trị trường | Quản trị → Người dùng |
| Tạo lớp, gán giảng viên/sinh viên, ngân sách học phần | Quản trị trường | Quản trị → Lớp học |
| Duyệt / sửa nội dung nhiệm vụ | Giảng viên, quản trị trường | Quản trị → Nhiệm vụ |
| Giao nhiệm vụ, theo dõi, thẩm định điểm, xuất CSV | Giảng viên | Giảng viên → Lớp |
| Cấu hình AI, hạn mức, ngân sách, xem chi phí | Quản trị trường (trong giới hạn) | Quản trị → AI & hạn mức, Sử dụng |
| Trần chi phí, hãng/model, bảng giá, quản trị trường, chi phí mọi trường | Quản trị nền tảng | Các trường → Giới hạn |
| Xem chi phí của lớp | Giảng viên | Lớp của tôi → lớp |
| Tạo trường mới | Quản trị nền tảng | Nền tảng |

## Quy trình duyệt nhiệm vụ

1. Mở Quản trị → Nhiệm vụ → chọn nhiệm vụ → xem nội dung (JSON) → sửa nếu cần → **Lưu nháp** (tạo phiên bản mới).
2. Kiểm tra lại (có thể chơi thử bằng tài khoản giảng viên sau khi duyệt).
3. **Duyệt** phiên bản → sinh viên thấy nội dung mới. Phiên đang chơi dở vẫn dùng phiên bản cũ.
4. Lưu trữ (archive) để ẩn nhiệm vụ.

Các trường nội dung quan trọng: `studentCard` (thông tin SV được cấp), `npcFacts` (dữ kiện cố định của nhân vật),
`stages[].objectives` (mục tiêu + `evidenceKeywords`), `stages[].twist`, `limits`, `rubric` (tổng 100).

## Theo dõi

- **Cloud Run → ecs-api → Logs/Metrics:** lỗi 5xx, độ trễ, số instance. Log dạng JSON (`message`, `level`).
- **Quản trị → Sử dụng:** số lượt, chi phí ước tính theo loại/ngày/sinh viên, tỉ lệ lỗi AI (`failures`).
- **Billing → Reports:** chi phí thực tế (Vertex AI, Speech, TTS, Cloud Run).
- Nên tạo cảnh báo Cloud Monitoring: tỉ lệ 5xx > 2%, độ trễ p95 > 8 s.

## Xử lý sự cố

| Triệu chứng | Kiểm tra |
|---|---|
| Nhân vật chỉ nói câu "Sorry, could you repeat…" | Mở Quản trị → Sử dụng & chi phí: cảnh báo đỏ nếu lỗi **thanh toán** hoặc **khóa**. Nếu không: log `AI converse failed`; kiểm tra model/vùng (`GEMINI_MODEL`, `VERTEX_LOCATION`), quota Vertex AI, quyền `aiplatform.user`; nút "Kiểm tra kết nối AI" |
| Không nghe được giọng nhân vật | TTS lỗi → log `TTS failed`; web tự dùng giọng của trình duyệt. Kiểm tra API Text-to-Speech, tên giọng trong nhiệm vụ |
| "Không nghe rõ" liên tục | Micro/ồn; thử tai nghe; kiểm tra log `stt` |
| Sinh viên báo hết lượt | Quản trị → AI & hạn mức: `aiCallsPerStudentPerDay`, `attemptsPerMissionPerDay` |
| Toàn trường bị chặn AI | Ngân sách tháng đã hết (`BUDGET_EXCEEDED`) → quản trị trường tăng ngân sách trong trần; nếu chạm trần thì chủ hệ thống nâng ở Các trường → Giới hạn. `warn_only` không vượt được trần |
| Phiên bị kẹt "đang xử lý" | Khóa tự hết hạn sau 90 giây (lượt) / 120 giây (đánh giá); sinh viên tải lại trang |
| Lỗi index Firestore | `npx firebase deploy --only firestore:indexes --project <id>` |

## AI: chi phí, chọn hãng, dự phòng

- **Giá:** `packages/shared/src/aiCatalog.ts` (có ngày hiệu lực và nguồn). Giá đổi thì thêm dòng mới, không sửa dòng cũ; từng trường có
  thể đặt giá riêng. Đối chiếu với hóa đơn hằng tháng; lệch quá 10% thì tìm nguyên nhân.
- **Dự phòng:** có AI dự phòng thì AI chính chỉ được thử 1 lần rồi chuyển. Lỗi 3 lần liên tiếp → bỏ qua AI đó 5 phút (mỗi instance tự đếm).
  STT, TTS, Firestore, Cloud Run vẫn ở Google nên AI dự phòng không che được sự cố của cả dự án.
- **Chấm bài:** dự phòng tắt mặc định vì mỗi AI chấm khác nhau; AI đã chấm lưu ở `versions.model` của bài.
- **Đo thật (trang So sánh AI):** trần 0,50 USD mỗi lần là hằng số `BENCHMARK_CAP_USD` trong `services/benchmark.ts`, không đổi được từ
  giao diện. Trước mỗi lượt gọi, server cộng sẵn chi phí tối đa của lượt đó và dừng nếu vượt trần. Trần tính theo bảng giá trong app, nên
  **cập nhật bảng giá trước khi đo** và vẫn đặt hạn mức chi tiêu ở trang của từng hãng. Trình duyệt gọi từng lượt: đóng trang là tạm dừng,
  mở lại bấm "Đo tiếp". Chi phí tính vào ngân sách tháng, không tính vào hạn mức lượt của người dùng.
- **Quyền xem:** `npx tsx scripts/set-role.mts --project … --tenant …` liệt kê tài khoản; thêm `--uid … --role school_admin` để xem thử,
  thêm `--apply` để đổi (có audit log, người đó phải đăng nhập lại). Cách thường dùng là trang Các trường → Giới hạn (xem mục cuối).
- **Sau khi quay lui về bản không có `usage_daily`:** những ngày chạy bản cũ thiếu tổng ngày. Xóa các tài liệu `usage_daily` của trường để
  báo cáo đọc lại từ `usage_logs` (bản ghi gốc không mất).

## Sao lưu

Bật Firestore Point-in-time recovery hoặc lịch export:

```bash
gcloud firestore databases update --database='(default)' --enable-pitr
```

```bash
gcloud firestore export gs://k26game1-backups/$(date +%F)
```

## Cập nhật phiên bản

Mọi thay đổi qua Pull Request → CI xanh → merge `main` → tự triển khai dev → kiểm thử → chạy **Deploy production** (cần duyệt).
Quay lui: Cloud Run → ecs-api → Revisions → chuyển 100% traffic về revision trước; Hosting → Release history → Rollback.

## Kiểm soát chi phí theo trường

- **Ai trả tiền:** mọi trường dùng chung khóa API và tài khoản billing của chủ hệ thống, nên giới hạn do quản trị nền tảng đặt.
- **Chỉ định quản trị nền tảng:** người đó đăng nhập trang game một lần bằng Google (tài khoản không thuộc trường nào), rồi chạy
  `npx tsx scripts/set-platform-admin.mts --project … --email …` (thêm `--apply` để ghi). Quyền này nằm trong claims nên có hiệu lực ở cả Game 2, 3.
- **Chỉ định quản trị trường:** người đó mở game từ LMS một lần với vai trò giảng viên, sau đó vào Các trường → Giới hạn → Cho làm quản trị.
  Có hiệu lực ngay, không cần đăng nhập lại, không đổi quyền ở Game 2, 3. Nếu LMS hạ người đó xuống người học thì mất quyền ở lần mở sau.
- **Trần tháng:** kiểm tra trước mỗi lượt AI, khi bắt đầu ván, khi thử kết nối và khi đo so sánh. Các lượt đang chạy vẫn hoàn tất, nên số cuối có thể
  nhỉnh hơn trần. Lượt quá giờ mà hãng vẫn tính tiền thì app không biết số token: luôn đặt thêm hạn mức chi tiêu ở trang của từng hãng.
- **Khi chạm trần giữa ván:** sinh viên vẫn nộp được bài nhưng phần AI chấm ở trạng thái `skipped`; giảng viên cần chấm bổ sung. Nên nâng trần trước khi chạm.
- **Ván nào tính vào lớp:** ván từ bài được giao tính vào lớp của bài đó; ván tự chơi của sinh viên **chỉ thuộc một lớp** tính vào lớp đó.
  Ván của giảng viên, quản trị và sinh viên thuộc nhiều lớp (hoặc không lớp nào) chỉ tính vào trường. Ván bắt đầu trước bản này giữ nguyên.
- **Số đếm và số tính lại:** trần so với số app đã ghi. Các tháng ghi bằng giá cũ có thêm dòng "Tính lại theo giá đúng"; số đã ghi không bị sửa.
