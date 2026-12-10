import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:asia_lecture_grabber/backend/asia_api.dart';
import 'package:asia_lecture_grabber/config/school_certs.dart';

/// 單次請求的擷取紀錄，供測試以獨立事實驗證方法、路徑、標頭與內容。
class _Captured {
  _Captured({
    required this.method,
    required this.uri,
    required this.headers,
    required this.body,
  });

  final String method;
  final Uri uri;
  final Map<String, String> headers;
  final String body;
}

/// 測試專用之本機回環 HTTP 伺服器，每個案例可替換請求處理器。
class _LoopbackServer {
  _LoopbackServer._(this._server);

  final HttpServer _server;

  /// 目前生效的請求處理器；未設定時一律回 500。
  Future<void> Function(HttpRequest request, String body)? handler;

  /// 不含結尾斜線之基底網址，可直接交給 [AsiaApi]。
  String get baseUrl => 'http://${InternetAddress.loopbackIPv4.address}:${_server.port}';

  static Future<_LoopbackServer> start() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final loopback = _LoopbackServer._(server);
    server.listen((request) async {
      try {
        final body = await utf8.decoder.bind(request).join();
        final handler = loopback.handler;
        if (handler == null) {
          request.response.statusCode = HttpStatus.internalServerError;
          await request.response.close();
          return;
        }
        await handler(request, body);
      } catch (_) {
        // 處理器若意外拋錯，仍需關閉回應避免測試無限等待。
        try {
          await request.response.close();
        } catch (_) {}
      }
    });
    return loopback;
  }

  Future<void> close() => _server.close(force: true);
}

/// 送出指定狀態碼與原始內容之回應。
Future<void> _reply(
  HttpRequest request,
  String body, {
  int status = HttpStatus.ok,
  String contentType = 'application/json; charset=utf-8',
}) async {
  request.response.statusCode = status;
  if (body.isNotEmpty) {
    request.response.headers.set(HttpHeaders.contentTypeHeader, contentType);
  }
  request.response.write(body);
  await request.response.close();
}

void main() {
  group('AsiaApi TLS 驗證設定', () {
    test('校方中繼憑證可載入 SecurityContext', () {
      expect(schoolIntermediatePem, contains('BEGIN CERTIFICATE'));
      final context = buildSchoolSecurityContext();
      expect(context, isA<SecurityContext>());
    });

    test('AsiaApi 使用預設校方網址建立', () {
      final api = AsiaApi();
      expect(api.baseUrl, equals(AsiaApi.defaultBaseUrl));
    });

    test('AsiaApi 原始碼未使用 badCertificateCallback 放行任何網域', () async {
      final source = await File('lib/backend/asia_api.dart').readAsString();
      expect(RegExp(r'badCertificateCallback\s*[:=]').hasMatch(source), isFalse);
      expect(source.contains('buildSchoolSecurityContext()'), isTrue);
    });
  });

  group('AsiaApi 回環 HTTP 整合測試', () {
    late _LoopbackServer server;
    late AsiaApi api;
    late List<_Captured> captured;

    setUp(() async {
      server = await _LoopbackServer.start();
      api = AsiaApi(baseUrl: server.baseUrl);
      captured = [];
    });

    tearDown(() async {
      await server.close();
    });

    /// 設定本次案例之回應處理器，並自動紀錄請求內容。
    void respond(Future<void> Function(HttpRequest request, String body) handler) {
      server.handler = (request, body) async {
        final headers = <String, String>{};
        request.headers.forEach((name, values) {
          headers[name.toLowerCase()] = values.join(',');
        });
        captured.add(_Captured(
          method: request.method,
          uri: request.uri,
          headers: headers,
          body: body,
        ));
        await handler(request, body);
      };
    }

    test('login 送出學號與密碼並解析 token', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({
              'res': {'token': 'jwt-token-abc', 'p_no': '10901234'},
            }),
          ));

      final result = await api.login(' 10901234 ', 'p@ssw0rd');

      expect(result['token'], equals('jwt-token-abc'));
      expect(result['p_no'], equals('10901234'));
      expect(captured, hasLength(1));

      final record = captured.single;
      expect(record.method, equals('POST'));
      expect(record.uri.path, equals('/api/Login/Auth'));
      expect(record.headers['content-type'], contains('application/json'));
      expect(record.headers['authorization'], isNull);

      final sent = jsonDecode(record.body) as Map<String, dynamic>;
      expect(sent['username'], equals('10901234'));
      expect(sent['password'], equals('p@ssw0rd'));
    });

    test('login 遇到 401 時拋出帶校方訊息的 ApiError', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({'message': '帳號或密碼錯誤'}),
            status: HttpStatus.unauthorized,
          ));

      await expectLater(
        api.login('10901234', 'wrong'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', HttpStatus.unauthorized)
            .having((e) => e.message, 'message', '帳號或密碼錯誤')),
      );
    });

    test('login 回應缺少 token 時拋出登入失敗', () async {
      respond((request, body) => _reply(request, jsonEncode({'res': <String, dynamic>{}})));

      await expectLater(
        api.login('10901234', 'p@ssw0rd'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', 401)
            .having((e) => e.message, 'message', '登入失敗')),
      );
    });

    test('login 可容忍回應開頭的 BOM 字元', () async {
      respond((request, body) => _reply(
            request,
            '\uFEFF${jsonEncode({'res': {'token': 'bom-token'}})}',
          ));

      final result = await api.login('10901234', 'p@ssw0rd');
      expect(result['token'], equals('bom-token'));
    });

    test('listLectures 解析資料陣列並於登入後附上 Bearer 憑證', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({
              'data': [
                {'eid01': 'L01', 'title': '健康促進講座'},
                {'eid01': 'L02', 'title': '環境永續講座'},
              ],
            }),
          ));

      final rows = await api.listLectures('token-123');

      expect(rows, hasLength(2));
      expect(rows.first['eid01'], equals('L01'));
      expect(rows.last['title'], equals('環境永續講座'));

      final record = captured.single;
      expect(record.method, equals('POST'));
      expect(record.uri.path, equals('/api/Cfd01/Load'));
      expect(record.uri.queryParameters['op'], equals('X01F00'));
      expect(record.headers['authorization'], equals('Bearer token-123'));

      final sent = jsonDecode(record.body) as Map<String, dynamic>;
      expect(sent['op'], equals('X01F00'));
      expect(sent['eid01'], isEmpty);
    });

    test('listLectures 於訪客模式不送出授權標頭', () async {
      respond((request, body) => _reply(request, jsonEncode({'data': <dynamic>[]})));

      final rows = await api.listLectures(null);

      expect(rows, isEmpty);
      expect(captured.single.headers['authorization'], isNull);
    });

    test('listLectures 對非陣列 data 回傳空清單', () async {
      respond((request, body) => _reply(request, jsonEncode({'data': 'unexpected'})));

      expect(await api.listLectures('token-123'), isEmpty);
    });

    test('getLecture 以 GET 取得單場資料並正確編碼 eid01', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({
              'data': [
                {'eid01': 'L 01', 'title': '通識講座'},
              ],
            }),
          ));

      final lecture = await api.getLecture('token-123', 'L 01');

      expect(lecture, isNotNull);
      expect(lecture!['title'], equals('通識講座'));

      final record = captured.single;
      expect(record.method, equals('GET'));
      expect(record.uri.path, equals('/api/Cfd01/GetRes'));
      expect(record.uri.queryParameters['eid01'], equals('L 01'));
    });

    test('getLecture 查無資料時回傳 null', () async {
      respond((request, body) => _reply(request, jsonEncode({'data': <dynamic>[]})));

      expect(await api.getLecture('token-123', 'X99'), isNull);
    });

    test('verifyIdentity 回傳學生資料並附上 p_no 與 p_id', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({
              'data': [
                {'p_no': '10901234', 'p_name': '王小明', 'errmsg': ''},
              ],
            }),
          ));

      final info = await api.verifyIdentity('token-123', pNo: '10901234', pId: '1234');

      expect(info['p_name'], equals('王小明'));
      final sent = jsonDecode(captured.single.body) as Map<String, dynamic>;
      expect(sent['p_no'], equals('10901234'));
      expect(sent['p_id'], equals('1234'));
      expect(sent['p_type'], equals('S'));
      expect(captured.single.headers['authorization'], equals('Bearer token-123'));
    });

    test('verifyIdentity 於 errmsg 非空時拋出 ApiError', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({
              'data': [
                {'errmsg': '身分證末四碼不正確'},
              ],
            }),
          ));

      await expectLater(
        api.verifyIdentity('token-123', pNo: '10901234', pId: '0000'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', 400)
            .having((e) => e.message, 'message', '身分證末四碼不正確')),
      );
    });

    test('registerLecture 成功時回報 ok 並補上預設無障礙旗標', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({'success': true, 'message': '報名成功'}),
          ));

      final result = await api.registerLecture(
        'token-123',
        stdInfo: {'p_no': '10901234', 'p_name': '王小明'},
        eid01: 'L01',
        reseid: 'R01',
      );

      expect(result['ok'], isTrue);
      expect(result['message'], equals('報名成功'));

      final record = captured.single;
      expect(record.uri.path, equals('/api/Cfd10/Save'));

      final sent = jsonDecode(record.body) as Map<String, dynamic>;
      expect(sent['eid01'], equals('L01'));
      expect(sent['reseid'], equals('R01'));
      final stdInfo = sent['std_info'] as Map<String, dynamic>;
      expect(stdInfo['bfree'], equals('N'));
      expect(stdInfo['p_no'], equals('10901234'));
    });

    test('registerLecture 保留使用者自訂之無障礙旗標', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({'success': true, 'message': '報名成功'}),
          ));

      await api.registerLecture(
        'token-123',
        stdInfo: {'p_no': '10901234', 'bfree': 'Y'},
        eid01: 'L01',
        reseid: 'R01',
      );

      final sent = jsonDecode(captured.single.body) as Map<String, dynamic>;
      expect((sent['std_info'] as Map<String, dynamic>)['bfree'], equals('Y'));
    });

    test('registerLecture 對失敗訊息回報 ok 為 false 而不拋錯', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({'success': true, 'message': '報名未成功：活動已額滿'}),
          ));

      final result = await api.registerLecture(
        'token-123',
        stdInfo: {'p_no': '10901234'},
        eid01: 'L01',
        reseid: 'R01',
      );

      expect(result['ok'], isFalse);
      expect(result['message'], equals('報名未成功：活動已額滿'));
    });

    test('registerLecture 於 success 為 false 時拋出 ApiError', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({'success': false, 'message': '系統忙碌中'}),
          ));

      await expectLater(
        api.registerLecture('token-123', stdInfo: {'p_no': '10901234'}, eid01: 'L01', reseid: 'R01'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', 200)
            .having((e) => e.message, 'message', '系統忙碌中')),
      );
    });

    test('cancelLecture 接受空字串回應視為退選成功', () async {
      respond((request, body) => _reply(request, ''));

      final result = await api.cancelLecture('token-123', 'ID20250101001');

      expect(result['ok'], isTrue);
      expect(result['message'], equals('已成功取消報名'));

      final record = captured.single;
      expect(record.method, equals('POST'));
      expect(record.uri.path, equals('/api/cfd10/DeleteData'));
      expect(record.uri.queryParameters['reseid'], equals('ID20250101001'));
      expect(record.headers['authorization'], equals('Bearer token-123'));
      expect(record.body, equals('{}'));
    });

    test('cancelLecture 接受 JSON 雙引號回應視為退選成功', () async {
      respond((request, body) => _reply(request, '""'));

      final result = await api.cancelLecture('token-123', 'ID20250101002');

      expect(result['ok'], isTrue);
      expect(captured.single.uri.queryParameters['reseid'], equals('ID20250101002'));
    });

    test('cancelLecture 對失敗文字拋出 ApiError', () async {
      respond((request, body) => _reply(request, '退選失敗：查無報名資料'));

      await expectLater(
        api.cancelLecture('token-123', 'ID20250101003'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', 400)
            .having((e) => e.message, 'message', contains('退選失敗'))),
      );
    });

    test('cancelLecture 對非 2xx 狀態拋出帶狀態碼的 ApiError', () async {
      respond((request, body) => _reply(request, '退選失敗：伺服器錯誤', status: HttpStatus.internalServerError));

      await expectLater(
        api.cancelLecture('token-123', 'ID20250101004'),
        throwsA(isA<ApiError>().having((e) => e.status, 'status', 500)),
      );
    });

    test('cancelLecture 對 JSON 失敗內容仍以 ApiError 回報', () async {
      respond((request, body) => _reply(request, jsonEncode({'message': '退選失敗'})));

      await expectLater(
        api.cancelLecture('token-123', 'ID20250101005'),
        throwsA(isA<ApiError>().having((e) => e.status, 'status', 400)),
      );
    });

    test('listRegistered 以授權憑證取得含加密流水號之清冊', () async {
      respond((request, body) => _reply(
            request,
            jsonEncode({
              'data': [
                {'eid01': 'L01', 'reseid': 'ID20250101001'},
              ],
            }),
          ));

      final rows = await api.listRegistered('token-123');

      expect(rows, hasLength(1));
      expect(rows.first['reseid'], equals('ID20250101001'));

      final record = captured.single;
      expect(record.uri.path, equals('/api/Cfd01/Load_del'));
      expect(record.headers['authorization'], equals('Bearer token-123'));
      expect((jsonDecode(record.body) as Map<String, dynamic>)['op'], equals('X01F00DEL'));
    });

    test('非 2xx 且回應為 IIS HTML 錯誤頁時保留原始內容', () async {
      respond((request, body) => _reply(
            request,
            '<html><body>500 - 內部伺服器錯誤</body></html>',
            status: HttpStatus.internalServerError,
            contentType: 'text/html; charset=utf-8',
          ));

      await expectLater(
        api.listLectures('token-123'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', 500)
            .having((e) => e.message, 'message', contains('內部伺服器錯誤'))),
      );
    });

    test('2xx 但回應不是 JSON 時拋出格式錯誤', () async {
      respond((request, body) => _reply(request, '系統維護中', contentType: 'text/plain; charset=utf-8'));

      await expectLater(
        api.listLectures('token-123'),
        throwsA(isA<ApiError>()
            .having((e) => e.status, 'status', 200)
            .having((e) => e.message, 'message', '校方伺服器回應非 JSON 格式')),
      );
    });
  });
}
