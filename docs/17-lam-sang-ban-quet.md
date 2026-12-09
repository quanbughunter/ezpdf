# 17 · Làm sáng bản quét (bản 0.9.9)

Yêu cầu (09/12/2026), sau khi nhờ làm sáng tay một tệp PDF scan nền xám:

> “có thể phát triển tính năng này vào ezpdf luôn được không? … nhiều bản scan đã không chất lượng từ sẵn, ta mở lên để in sẽ cho ra nền xám xịt, vậy thì ta chỉ cần bấm 1 nút là khắc phục được sau đó in thôi.”

Yêu cầu trước đó cho chính tệp ấy: “cho nền sáng lên, còn lại mọi nội dung giữ nguyên màu sắc”.

![Trước và sau](bang-chung/m17-lam-sang-ban-quet.png)

*(Trang thử `tests/fixtures/scan-clean.pdf`, làm từ tệp giả `notice.jpg`; không dùng tệp của người dùng.)*

## 1. Dùng thế nào

- **Máy tính** (Windows, trình duyệt): mở một PDF có trang quét thì trên thanh trên, ngay sau nút In, hiện nút **Làm sáng bản quét** (biểu tượng mặt trời). Tài liệu chữ thường không có trang quét thì không hiện nút, vì thanh đã kín ở cửa sổ 1280 px.
- **Điện thoại** (Android, iPhone): mục **Làm sáng bản quét** trong menu ⋮, cạnh In. Tài liệu không có trang quét thì hộp thoại báo như vậy.
- Hộp thoại cho biết trang nào là trang quét, **xem trước** trang đang xem (hoặc trang quét đầu tiên) với nút **Trước / Sau**, chọn **Kiểu**:
  - **Màu sạch** (mặc định): nền trắng tinh, chữ đậm rõ, con dấu, chữ màu, ảnh giữ nguyên màu;
  - **Làm sáng**: bỏ nền xám và bóng, giữ mọi nét mờ, giấy hơi ngà, tự nhiên;
  - **Xám**: như Màu sạch, thành các sắc xám;
  - **Đen trắng**: chỉ đen và trắng như bản photo (con dấu cũng thành đen).
- Chọn **Trang**: mọi trang quét, trang đang xem, hoặc các trang gõ vào (`1-3, 5`). Chỉ trang quét được tính; trang khác ghi rõ là giữ nguyên.
- Bấm **Làm sáng N trang**. Xong, hộp thoại đóng, thanh báo “Đã làm sáng N trang quét …” có nút **In**: bấm là in luôn. **Hoàn tác** (Ctrl Z) lấy lại ảnh cũ, đúng từng byte. **Xuất PDF** ghi ra tệp mới đã làm sáng.
- Kiểu chọn lần cuối được nhớ trên máy (`ezpdf.brighten.filter`).

## 2. Cách làm

**Trang quét là gì** (`src/engine/scan-clean.ts`): trang có ảnh 8 bit trở lên phủ ít nhất nửa trang (một ảnh, hoặc nhiều dải, mỗi dải từ 1/6 trang). Không tính:

- trang chữ thật, trang chỉ có ảnh nhỏ (logo, ảnh minh họa trong báo cáo);
- ảnh 1 bit (fax, CCITT, JBIG2): vốn đã đen trên trắng.

**Chỉ ảnh quét đổi, mọi thứ khác giữ nguyên.** Không vẽ lại trang thành ảnh, không phủ gì lên trang:

1. PDFium giải mã ảnh quét (`FPDFImageObj_GetBitmap`: đúng điểm ảnh đã lưu, màu đã quy đổi, chưa áp ma trận của trang).
2. Ảnh chạy qua bộ lọc của tính năng Quét (`src/scan/filters.ts`), đúng mã ezPDF dùng khi quét bằng điện thoại.
3. Ảnh mới thay vào **chính đối tượng ảnh đó**, cùng chỗ, cùng cỡ trên trang: JPEG chất lượng 0,85 (`FPDFImageObj_LoadJpegFileInline`, đọc qua một hàm đọc tệp đăng ký bằng `addFunction`); riêng Đen trắng thì ghi ảnh xám không mất mát (`FPDFImageObj_SetBitmap`, PDFium nén Flate khi lưu).
4. Nội dung trang được ghi lại (`FPDFPage_GenerateContent`). Bước này cũng bỏ ảnh cũ khỏi tài nguyên trang, nên tệp không mang cả hai ảnh.

Vì thế lớp chữ OCR của máy scan (chữ ẩn, chế độ 3), ghi chú, chữ ký ezPDF đã thêm, chữ thật và hình vẽ trên trang giữ nguyên. Trang không phải trang quét không bị mở ra sửa.

**Ảnh quá lớn.** Ảnh trên 16 triệu điểm ảnh (A4 khoảng 400 dpi) được thu nhỏ về chừng đó trước khi lọc. Lý do: canvas trên iPhone dừng ở 16,7 triệu điểm ảnh, và bộ lọc cần khoảng 20 byte mỗi điểm ảnh khi chạy. Ảnh trên 80 triệu điểm ảnh thì báo lỗi, không đọc.

**Chạy ở đâu.** Trong worker PDFium riêng của ezPDF (`export.worker.ts`, các lệnh `clean-open`, `clean-preview`, `clean-page`, `clean-save`, `clean-close`):

- Mở hộp thoại: tài liệu (ghi chú đã gộp vào) được chép sang worker một lần; worker cho biết trang nào là trang quét.
- Xem trước: mở một bản tạm, vẽ trang, làm sáng, vẽ lại, rồi đóng bản tạm.
- Làm sáng: từng trang trên bản làm việc, có tiến độ và nút **Dừng**. Dừng thì tài liệu không đổi.
- Xong: cả tài liệu thay bằng bản mới qua `replaceContent`, thành một bước hoàn tác, bản nháp tự lưu như mọi thay đổi khác.

Tài liệu không rời khỏi máy.

**Nút trên máy tính** (`src/app/brighten/has-scans.ts`): sau khi mở tài liệu 1,2 giây, và mỗi lần trang đổi, worker xem tài liệu có trang quét không. Có thì nút hiện. Thanh trên bây giờ cũng không còn tràn ở 1280 px: khoảng đệm giữa hai cụm nút 8 px thay vì 16 px; tên tệp và trạng thái nháp co lại (cắt bớt chữ) thay vì đẩy thanh rộng ra.

## 3. Bộ lọc tốt hơn (dùng chung với Quét)

Thử với tệp thật của người dùng thì **Màu sạch** của 0.9.7 xóa mất gần hết con dấu xanh xám rất mờ, cùng với nền xám. Nay sửa ở chính bộ lọc, nên ảnh quét bằng điện thoại cũng được lợi:

- **Con dấu mờ có màu** (`tintedMarks`): từng điểm của con dấu chỉ hơi tối và hơi xanh hơn giấy, nên nhìn từng điểm thì giống vết bẩn. Gộp một vùng nhỏ lại thì mọi nét của con dấu cùng ngả về một màu; còn thớ giấy và nhiễu máy ảnh thì triệt tiêu nhau, vết bẩn xám không ngả màu nào, viền màu JPEG quanh chữ đen thì chìm trong độ đậm của chính chữ. Chỗ ngả màu rõ được tính là mực sớm hơn (ngưỡng ×0,2, như chữ màu).
- **Phần con dấu đã phai xám**: quanh chỗ có nhiều nét ngả màu (trong 2 % trang), các nét xám cũng được tính là nửa có màu.
- **Ánh sáng dưới nét dày** (`liftUnderStrokes`): chữ dày đặc của con dấu làm xám cả ô lưới (cạnh dài 480) nên ánh sáng tính ra hơi tối, nét trông mờ hơn thật. Nay mỗi ô còn lấy trung bình của nửa sáng hơn, tức là giấy giữa các nét. Ánh sáng được nâng lên tới đó, tối đa 12 %. Ở mép bóng sắc, chỗ nâng sai cũng chỉ tối hơn giấy dưới ngưỡng, nên vẫn là giấy. Ảnh (vùng picture) giữ ánh sáng cũ. Độ lệch do nhiễu trên giấy trơn được đo trên trang rồi trừ đi.
- **Mép bàn lọt vào mép ảnh** (`clearEdges`): mép bàn, nắp máy scan, trang bên cạnh thường lọt vào thành một dải sát mép. Từ mỗi điểm của mép, đi vào trong theo các điểm không trắng, tối đa 2,5 % trang. Đoạn mép nào có dải như vậy dài từ 1/10 cạnh trở lên thì thành trắng tới độ sâu đó. Chữ in không bao giờ chạm tới chính điểm ảnh ở mép.

## 4. Kiểm chứng

- `npm run test:scan-filter` **194/194**: thêm trang thử thứ ba `notice` (bản sao xám cả trang, con dấu xanh xám rất mờ dưới chữ ký, mã vạch, mép bàn ở mép dưới). Màu sạch, Xám, Đen trắng cho giấy trắng 99,97–100 %, chữ và mã vạch đen; con dấu còn thấy ≥ 0,5 lần so với bản gốc (Màu sạch 0,75; Làm sáng 0,88; Xám 0,72; trước khi sửa Màu sạch chỉ còn 0,14); dải mép bàn thành trắng (thử ngược: tắt `clearEdges` thì 2 điểm trượt). 7 trang thử cũ vẫn đạt hết (giấy trắng 99,24–99,83 %; trước khi sửa 99,55–99,93 %, ngưỡng 99 %).
- `npm run test:scan-clean` = `tests/scan-clean-probe.ts` **8/8** + `scripts/verify_scan_clean.py` **71/71**, trên `tests/fixtures/scan-clean.pdf` (`scripts/make_scan_clean_fixture.py`). Năm trang: bản sao xám có lớp chữ OCR ẩn và ghi chú; trang chữ; ảnh chụp điện thoại ở trang lưu xoay 90°; bản quét 1 bit; trang chữ có ảnh nhỏ. Với cả 4 kiểu, đọc lại bằng qpdf, pikepdf, MuPDF:
  - tệp không lỗi; trang giữ cỡ và /Rotate;
  - trang chữ giữ nguyên nội dung từng byte; ảnh 1 bit và ảnh nhỏ giữ nguyên;
  - trang quét có đúng một ảnh mới, cùng số điểm ảnh, cùng chỗ trên trang, JPEG (Đen trắng: Flate); ảnh cũ không còn trong tệp;
  - lớp chữ OCR đọc ra y hệt và vẫn ẩn; ghi chú còn;
  - trong ảnh: giấy trắng, chữ đen, con dấu còn;
  - tệp nhỏ hơn bản xám (Làm sáng giữ thớ giấy nên có thể nặng hơn, tối đa 1,5 lần).
- `npm run e2e:brighten` (Chromium thật) **16/16**, dev và bản build:
  - nút nằm sau In, thanh vừa 1280 px; tài liệu chữ thường không có nút;
  - xem trước: trước xám (160), sau trắng (255); đổi kiểu thì vẽ lại;
  - chọn trang chỉ tính trang quét;
  - bấm xong có thanh báo và nút In. Tệp xuất: ảnh mới cùng chỗ, giấy 161 → 255, lớp chữ OCR và ghi chú còn, các trang khác nguyên vẹn; Hoàn tác trả ảnh cũ đúng từng byte;
  - điện thoại: mục trong ⋮, hộp thoại vừa màn hình, làm sáng trang lưu xoay;
  - không có request nào ra ngoài, không lỗi trang.
- Tệp thật của người dùng (bản scan nền xám có con dấu mờ, chỉ thử trên máy cloud, không đưa vào repo): giấy trắng, chữ đen, con dấu còn cả vòng, dải mép bàn ở đáy mất. Tệp 128 KB → khoảng 110 KB.

## 5. Giới hạn

- Chỉ làm sáng **ảnh quét trong PDF**. Trang chữ thật in ra vốn đã trắng.
- Trang quét ghép từ nhiều dải được lọc từng dải riêng, nên ở chỗ nối có thể lệch nhẹ.
- Ảnh có mặt nạ trong suốt (hiếm ở bản scan) mất mặt nạ khi thay.
- PDF kiểu MRC (một ảnh nền thấp và một lớp chữ 1 bit) chỉ làm sáng ảnh nền. Như vậy là đủ để giấy trắng.
- Xem trước trên điện thoại chưa phóng to được.
- Ảnh trên 16 triệu điểm ảnh bị thu nhỏ (có báo).
- Con dấu xám hẳn, không chút màu, ở xa mọi nét có màu thì vẫn bị coi là vết mờ và nhạt đi. Khi đó chọn **Làm sáng**: kiểu này giữ mọi nét.
- Viền đen dày hơn 2,5 % trang (bản photo lệch) chỉ trắng đi phần sát mép.

## 6. Tự kiểm trên máy thật

1. Windows: mở một PDF scan nền xám. Nút mặt trời hiện cạnh In → bấm → xem Trước/Sau → **Làm sáng** → thanh báo → bấm **In**: giấy in nền trắng.
2. Android (APK) và iPhone (web app): ⋮ → **Làm sáng bản quét** → như trên. Thử một tệp nhiều trang để xem tiến độ và nút **Dừng**.
3. Bấm **Hoàn tác**: trang trở lại xám. **Xuất PDF**: tệp mới đã sáng.
