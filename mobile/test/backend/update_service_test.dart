import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:asia_lecture_grabber/backend/update_service.dart';

/// 單一回應規格，供回環伺服器依路徑回傳固定內容。
class _Response {
  const _Response(
    this.body, {
    this.status = HttpStatus.ok,
    this.contentType = 'application/octet-stream',
  });

  final List<int> body;
  final int status;
  final String contentType;
}

/// 測試專用之本機回環 HTTP 伺服器。
///
/// 以路徑比對回傳預先註冊的內容，並記錄所有請求，讓測試能驗證
/// 版本檢查與下載流程實際走過網路層。
class _LoopbackServer {
  _LoopbackServer._(this._server);

  final HttpServer _server;

  /// 路徑對應之回應內容；未註冊的路徑一律回 404。
  final Map<String, _Response> routes = <String, _Response>{};

  /// 依序收到的請求 URI。
  final List<Uri> requests = <Uri>[];

  /// 不含結尾斜線之基底網址。
  String get baseUrl => 'http://${InternetAddress.loopbackIPv4.address}:${_server.port}';

  /// 以隨機埠啟動伺服器。
  static Future<_LoopbackServer> start() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final loopback = _LoopbackServer._(server);
    server.listen((request) async {
      try {
        loopback.requests.add(request.uri);
        final response = loopback.routes[request.uri.path];
        if (response == null) {
          request.response.statusCode = HttpStatus.notFound;
          request.response.headers.set(HttpHeaders.contentTypeHeader, 'text/plain; charset=utf-8');
          request.response.write('not found');
          await request.response.close();
          return;
        }
        request.response.statusCode = response.status;
        request.response.headers.set(HttpHeaders.contentTypeHeader, response.contentType);
        request.response.contentLength = response.body.length;
        request.response.add(response.body);
        await request.response.close();
      } catch (_) {
        // 處理器例外時仍需關閉回應，避免測試無限等待。
        try {
          await request.response.close();
        } catch (_) {}
      }
    });
    return loopback;
  }

  /// 註冊 JSON 回應。
  void json(String path, Object value, {int status = HttpStatus.ok}) {
    routes[path] = _Response(
      utf8.encode(jsonEncode(value)),
      status: status,
      contentType: 'application/json; charset=utf-8',
    );
  }

  /// 註冊二進位回應。
  void bytes(String path, List<int> body, {int status = HttpStatus.ok}) {
    routes[path] = _Response(body, status: status);
  }

  /// 註冊純文字回應。
  void text(String path, String body, {int status = HttpStatus.ok}) {
    routes[path] = _Response(
      utf8.encode(body),
      status: status,
      contentType: 'text/plain; charset=utf-8',
    );
  }

  /// 關閉伺服器並強制結束連線。
  Future<void> close() => _server.close(force: true);
}

/// 單次進度回報紀錄。
class _ProgressRecord {
  _ProgressRecord(this.phase, this.progress, this.received, this.total);

  final String phase;
  final double progress;
  final int received;
  final int total;

  @override
  String toString() => 'phase=$phase progress=$progress received=$received total=$total';
}

/// 建立 GitHub Releases 風格之 JSON 內容。
Map<String, Object?> _releasePayload({
  required String baseUrl,
  String tag = 'v9.9.9',
  bool includeSha256 = true,
  int apkSize = 4096,
}) {
  final assets = <Map<String, Object?>>[
    <String, Object?>{
      'name': 'app-release.apk',
      'browser_download_url': '$baseUrl/downloads/app-release.apk',
      'size': apkSize,
    },
  ];
  if (includeSha256) {
    assets.add(<String, Object?>{
      'name': 'app-release.apk.sha256',
      'browser_download_url': '$baseUrl/downloads/app-release.apk.sha256',
      'size': 96,
    });
  }
  return <String, Object?>{
    'tag_name': tag,
    'name': '版本 $tag',
    'body': '修正若干問題',
    'html_url': 'https://github.com/pinchiu/asia-lecture-grabber/releases/tag/$tag',
    'assets': assets,
  };
}

void main() {
  group('ReleaseInfo 模型物件', () {
    test('正確封裝所有版本資訊屬性', () {
      final info = ReleaseInfo(
        tagName: 'v1.3.3',
        name: '版本 1.3.3 更新',
        body: '修復日曆與衝堂問題',
        apkUrl: 'https://example.com/app.apk',
        apkSize: 10485760,
        htmlUrl: 'https://github.com/pinchiu/asia-lecture-grabber/releases/tag/v1.3.3',
        hasUpdate: true,
        sha256Url: 'https://example.com/app.apk.sha256',
      );

      expect(info.tagName, equals('v1.3.3'));
      expect(info.name, equals('版本 1.3.3 更新'));
      expect(info.body, equals('修復日曆與衝堂問題'));
      expect(info.apkUrl, equals('https://example.com/app.apk'));
      expect(info.apkSize, equals(10485760));
      expect(info.htmlUrl, equals('https://github.com/pinchiu/asia-lecture-grabber/releases/tag/v1.3.3'));
      expect(info.hasUpdate, isTrue);
      expect(info.sha256Url, equals('https://example.com/app.apk.sha256'));
    });

    test('未提供 sha256Url 時預設為空字串，代表略過校驗', () {
      final info = ReleaseInfo(
        tagName: 'v1.4.0',
        name: '版本 1.4.0',
        body: '',
        apkUrl: 'https://example.com/app.apk',
        apkSize: 0,
        htmlUrl: 'https://example.com',
        hasUpdate: false,
      );

      expect(info.sha256Url, isEmpty);
    });
  });

  group('UpdateService SHA-256 純 Dart 實作（NIST FIPS 180-4 標準向量）', () {
    test('空字串摘要', () {
      expect(
        UpdateService.sha256Bytes(const <int>[]),
        equals('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'),
      );
    });

    test('abc 摘要', () {
      expect(
        UpdateService.sha256Bytes(utf8.encode('abc')),
        equals('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'),
      );
    });

    test('448 位元多區塊摘要（跨填充邊界）', () {
      expect(
        UpdateService.sha256Bytes(utf8.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
        equals('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'),
      );
    });

    test('896 位元多區塊摘要', () {
      expect(
        UpdateService.sha256Bytes(
          utf8.encode(
            'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmno'
            'ijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
          ),
        ),
        equals('cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1'),
      );
    });

    test('一百萬個 a 字元摘要（大量區塊）', () {
      expect(
        UpdateService.sha256Bytes(List<int>.filled(1000000, 0x61)),
        equals('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'),
      );
    });

    test('高位位元組（0x80 以上）正確處理', () {
      // 已知向量：位元組 0x00 0xff 0x10 0x80 的 SHA-256，
      // 用以確認實作不會因 Dart 有號整數而誤判最高位位元。
      expect(
        UpdateService.sha256Bytes(const <int>[0x00, 0xff, 0x10, 0x80]),
        equals('a33bb2aed757bc839807d7a9deab0688c3cf06d36e53cb428f2e539c8dc76c5b'),
      );
    });

    test('sha256File 串流結果與一次性摘要一致（跨多個讀取區塊）', () async {
      final bytes = List<int>.generate(300 * 1024, (i) => (i * 37 + 11) & 0xff);
      final expected = UpdateService.sha256Bytes(bytes);
      final dir = await Directory.systemTemp.createTemp('asia_sha256_stream_');
      addTearDown(() async {
        if (await dir.exists()) await dir.delete(recursive: true);
      });
      final file = File('${dir.path}/payload.bin');
      await file.writeAsBytes(bytes, flush: true);

      expect(await UpdateService.sha256File(file), equals(expected));
    });

    test('sha256File 對空檔案回傳空字串摘要', () async {
      final dir = await Directory.systemTemp.createTemp('asia_sha256_empty_');
      addTearDown(() async {
        if (await dir.exists()) await dir.delete(recursive: true);
      });
      final file = File('${dir.path}/empty.bin');
      await file.writeAsBytes(const <int>[], flush: true);

      expect(
        await UpdateService.sha256File(file),
        equals('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'),
      );
    });
  });

  group('UpdateService.verifySha256', () {
    test('大小寫不同仍視為相符', () {
      const upper = 'BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD';
      const lower = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
      expect(UpdateService.verifySha256(upper, lower), isTrue);
    });

    test('長度不符或空值一律視為不相符（fail-closed）', () {
      const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
      expect(UpdateService.verifySha256(digest, ''), isFalse);
      expect(UpdateService.verifySha256('', digest), isFalse);
      expect(UpdateService.verifySha256('${digest}0', digest), isFalse);
      expect(UpdateService.verifySha256(digest, 'zzzz'), isFalse);
    });
  });

  group('UpdateService.parseSha256Text', () {
    const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

    test('接受純摘要格式', () {
      expect(UpdateService.parseSha256Text(digest), equals(digest));
    });

    test('接受兩空白加檔名之 sha256sum 格式', () {
      expect(
        UpdateService.parseSha256Text('$digest  app-release.apk'),
        equals(digest),
      );
    });

    test('接受星號二進位標記與前後空白', () {
      expect(
        UpdateService.parseSha256Text('  $digest *app-release.apk\r\n'),
        equals(digest),
      );
    });

    test('大寫摘要正規化為小寫', () {
      expect(
        UpdateService.parseSha256Text(digest.toUpperCase()),
        equals(digest),
      );
    });

    test('略過空白行並取第一個有效行', () {
      expect(
        UpdateService.parseSha256Text('\n\n$digest  app-release.apk\n$digest  other.apk'),
        equals(digest),
      );
    });

    test('格式錯誤時回傳 null', () {
      expect(UpdateService.parseSha256Text(''), isNull);
      expect(UpdateService.parseSha256Text('   '), isNull);
      expect(UpdateService.parseSha256Text(digest.substring(0, 63)), isNull);
      expect(UpdateService.parseSha256Text('${digest}0  app.apk'), isNull);
      expect(UpdateService.parseSha256Text('zzzz${digest.substring(4)}'), isNull);
      expect(UpdateService.parseSha256Text('sha256:$digest'), isNull);
      expect(UpdateService.parseSha256Text('${digest}extra'), isNull);
    });
  });

  group('UpdateService.parseVersion 與 isNewer', () {
    test('正確解析一般與帶有前綴之版本號碼', () {
      expect(UpdateService.parseVersion('1.3.2'), equals([1, 3, 2]));
      expect(UpdateService.parseVersion('v2.0.1'), equals([2, 0, 1]));
      expect(UpdateService.parseVersion('release-3.14.0'), equals([3, 14, 0]));
    });

    test('缺少部分版號時以 0 補齊', () {
      expect(UpdateService.parseVersion('2'), equals([2, 0, 0]));
      expect(UpdateService.parseVersion('2.1'), equals([2, 1, 0]));
    });

    test('空字串或無效字串回傳預設 [0, 0, 0]', () {
      expect(UpdateService.parseVersion(''), equals([0, 0, 0]));
      expect(UpdateService.parseVersion('alpha'), equals([0, 0, 0]));
    });

    test('遠端修訂號較大時判定為有更新', () {
      expect(UpdateService.isNewer('1.4.1', '1.4.0'), isTrue);
      expect(UpdateService.isNewer('v1.4.10', '1.4.9'), isTrue);
    });

    test('遠端次版號或主版號較大時判定為有更新', () {
      expect(UpdateService.isNewer('1.5.0', '1.4.0'), isTrue);
      expect(UpdateService.isNewer('2.0.0', '1.4.0'), isTrue);
    });

    test('版本相同判定為無更新', () {
      expect(UpdateService.isNewer('1.4.0', '1.4.0'), isFalse);
      expect(UpdateService.isNewer('v1.4.0', '1.4.0'), isFalse);
    });

    test('遠端版本較舊時判定為無更新', () {
      expect(UpdateService.isNewer('1.3.9', '1.4.0'), isFalse);
      expect(UpdateService.isNewer('1.2.9', '1.4.0'), isFalse);
      expect(UpdateService.isNewer('0.9.9', '1.4.0'), isFalse);
    });
  });

  group('UpdateService.checkUpdate 回環整合', () {
    late _LoopbackServer server;

    setUp(() async {
      server = await _LoopbackServer.start();
    });

    tearDown(() async {
      await server.close();
    });

    test('解析 .apk 與同名 .sha256 資產，並判定有更新', () async {
      server.json('/releases/latest', _releasePayload(baseUrl: server.baseUrl, tag: 'v9.9.9'));

      final info = await UpdateService.checkUpdate(
        apiUrl: '${server.baseUrl}/releases/latest',
        currentVersionOverride: '1.0.0',
      );

      expect(info, isNotNull);
      expect(info!.tagName, equals('v9.9.9'));
      expect(info.apkUrl, equals('${server.baseUrl}/downloads/app-release.apk'));
      expect(info.sha256Url, equals('${server.baseUrl}/downloads/app-release.apk.sha256'));
      expect(info.apkSize, equals(4096));
      expect(info.hasUpdate, isTrue);
      expect(server.requests.map((u) => u.path), contains('/releases/latest'));
    });

    test('本地版本較新時 hasUpdate 為 false', () async {
      server.json('/releases/latest', _releasePayload(baseUrl: server.baseUrl, tag: 'v1.4.1'));

      final info = await UpdateService.checkUpdate(
        apiUrl: '${server.baseUrl}/releases/latest',
        currentVersionOverride: '1.4.1',
      );

      expect(info, isNotNull);
      expect(info!.hasUpdate, isFalse);
    });

    test('缺少 .sha256 資產時 sha256Url 為空字串', () async {
      server.json(
        '/releases/latest',
        _releasePayload(baseUrl: server.baseUrl, includeSha256: false),
      );

      final info = await UpdateService.checkUpdate(apiUrl: '${server.baseUrl}/releases/latest');

      expect(info, isNotNull);
      expect(info!.sha256Url, isEmpty);
    });

    test('HTTP 狀態碼非 200 時回傳 null', () async {
      server.json(
        '/releases/latest',
        <String, Object?>{'message': 'boom'},
        status: HttpStatus.internalServerError,
      );

      final info = await UpdateService.checkUpdate(apiUrl: '${server.baseUrl}/releases/latest');

      expect(info, isNull);
    });

    test('JSON 格式錯誤時回傳 null 而非崩潰', () async {
      server.text('/releases/latest', 'this is not json');

      final info = await UpdateService.checkUpdate(apiUrl: '${server.baseUrl}/releases/latest');

      expect(info, isNull);
    });

    test('JSON 根節點非物件時回傳 null', () async {
      server.text('/releases/latest', '[1, 2, 3]');

      final info = await UpdateService.checkUpdate(apiUrl: '${server.baseUrl}/releases/latest');

      expect(info, isNull);
    });
  });

  group('UpdateService.downloadAndVerifyApk 回環整合', () {
    late _LoopbackServer server;
    late Directory tempDir;

    setUp(() async {
      server = await _LoopbackServer.start();
      tempDir = await Directory.systemTemp.createTemp('asia_update_download_');
    });

    tearDown(() async {
      await server.close();
      if (await tempDir.exists()) await tempDir.delete(recursive: true);
    });

    /// 建立含 APK 與其 SHA-256 之發布資訊。
    ReleaseInfo buildInfo(
      List<int> apkBytes, {
      bool includeSha256Url = true,
      String? shaText,
    }) {
      server.bytes('/downloads/app-release.apk', apkBytes);
      if (shaText != null) {
        server.text('/downloads/app-release.apk.sha256', shaText);
      }
      return ReleaseInfo(
        tagName: 'v9.9.9',
        name: '版本 9.9.9',
        body: '',
        apkUrl: '${server.baseUrl}/downloads/app-release.apk',
        apkSize: apkBytes.length,
        htmlUrl: 'https://example.com',
        hasUpdate: true,
        sha256Url: includeSha256Url ? '${server.baseUrl}/downloads/app-release.apk.sha256' : '',
      );
    }

    test('下載成功且 SHA-256 相符時回傳檔案路徑與完整進度', () async {
      final apkBytes = utf8.encode('APK-PAYLOAD-0123456789');
      final digest = UpdateService.sha256Bytes(apkBytes);
      final info = buildInfo(apkBytes, shaText: '$digest  app-release.apk\n');
      final records = <_ProgressRecord>[];

      final path = await UpdateService.downloadAndVerifyApk(
        info,
        targetDir: tempDir,
        onProgress: (phase, progress, received, total) {
          records.add(_ProgressRecord(phase, progress, received, total));
        },
      );

      expect(path, equals('${tempDir.path}${Platform.pathSeparator}app-update.apk'));
      final file = File(path);
      expect(await file.exists(), isTrue);
      expect(await file.readAsBytes(), equals(apkBytes));
      expect(await file.length(), equals(apkBytes.length));

      expect(records.where((r) => r.phase == 'downloading'), isNotEmpty);
      expect(records.where((r) => r.phase == 'verifying'), hasLength(1));
      final downloading = records.where((r) => r.phase == 'downloading').toList();
      expect(downloading.last.received, equals(apkBytes.length));
      expect(downloading.last.total, equals(apkBytes.length));
      expect(downloading.last.progress, closeTo(1.0, 1e-9));
      for (final record in downloading) {
        expect(record.progress, inInclusiveRange(0.0, 1.0));
      }

      // 校驗檔不落地，目錄內僅留下 APK。
      final entries = await tempDir.list().toList();
      expect(entries, hasLength(1));
      expect(entries.single.path, equals(path));
    });

    test('SHA-256 不符時 fail-closed 刪除 APK 並拋出例外', () async {
      final apkBytes = utf8.encode('TAMPERED-APK');
      final wrongDigest = UpdateService.sha256Bytes(utf8.encode('EXPECTED-OTHER-APK'));
      final info = buildInfo(apkBytes, shaText: '$wrongDigest  app-release.apk\n');

      await expectLater(
        UpdateService.downloadAndVerifyApk(
          info,
          targetDir: tempDir,
          onProgress: (_, __, ___, ____) {},
        ),
        throwsA(isA<Exception>()),
      );

      expect(File('${tempDir.path}${Platform.pathSeparator}app-update.apk').existsSync(), isFalse);
      expect(await tempDir.list().toList(), isEmpty);
    });

    test('校驗檔內容格式錯誤時刪除 APK 並拋出例外', () async {
      final apkBytes = utf8.encode('APK-WITH-BAD-CHECKSUM');
      final info = buildInfo(apkBytes, shaText: 'not-a-valid-checksum\n');

      await expectLater(
        UpdateService.downloadAndVerifyApk(
          info,
          targetDir: tempDir,
          onProgress: (_, __, ___, ____) {},
        ),
        throwsA(isA<Exception>()),
      );

      expect(File('${tempDir.path}${Platform.pathSeparator}app-update.apk').existsSync(), isFalse);
      expect(await tempDir.list().toList(), isEmpty);
    });

    test('校驗檔缺失（HTTP 404）時刪除 APK 並拋出例外', () async {
      final apkBytes = utf8.encode('APK-WITHOUT-CHECKSUM');
      final info = buildInfo(apkBytes, shaText: null);

      await expectLater(
        UpdateService.downloadAndVerifyApk(
          info,
          targetDir: tempDir,
          onProgress: (_, __, ___, ____) {},
        ),
        throwsA(isA<Exception>()),
      );

      expect(File('${tempDir.path}${Platform.pathSeparator}app-update.apk').existsSync(), isFalse);
      expect(await tempDir.list().toList(), isEmpty);
    });

    test('APK 下載回應 HTTP 500 時拋出例外且不留下檔案', () async {
      server.bytes('/downloads/app-release.apk', utf8.encode('error'), status: HttpStatus.internalServerError);
      final info = ReleaseInfo(
        tagName: 'v9.9.9',
        name: '',
        body: '',
        apkUrl: '${server.baseUrl}/downloads/app-release.apk',
        apkSize: 0,
        htmlUrl: '',
        hasUpdate: true,
      );

      await expectLater(
        UpdateService.downloadAndVerifyApk(
          info,
          targetDir: tempDir,
          onProgress: (_, __, ___, ____) {},
        ),
        throwsA(isA<Exception>()),
      );

      expect(await tempDir.list().toList(), isEmpty);
    });

    test('未提供 sha256Url 時僅下載不校驗，仍回傳可用檔案', () async {
      final apkBytes = utf8.encode('APK-NO-CHECKSUM-REQUIRED');
      final info = buildInfo(apkBytes, includeSha256Url: false);
      final records = <_ProgressRecord>[];

      final path = await UpdateService.downloadAndVerifyApk(
        info,
        targetDir: tempDir,
        onProgress: (phase, progress, received, total) {
          records.add(_ProgressRecord(phase, progress, received, total));
        },
      );

      expect(await File(path).exists(), isTrue);
      expect(await File(path).readAsBytes(), equals(apkBytes));
      expect(records.where((r) => r.phase == 'verifying'), isEmpty);
      expect(records.where((r) => r.phase == 'downloading'), isNotEmpty);
    });

    test('未指定 targetDir 且無原生快取目錄時退回系統暫存目錄', () async {
      final apkBytes = utf8.encode('APK-FALLBACK-DIR');
      final digest = UpdateService.sha256Bytes(apkBytes);
      final info = buildInfo(apkBytes, shaText: digest);

      String? path;
      try {
        path = await UpdateService.downloadAndVerifyApk(
          info,
          onProgress: (_, __, ___, ____) {},
        );

        expect(path.startsWith(Directory.systemTemp.path), isTrue);
        final file = File(path);
        expect(await file.exists(), isTrue);
        expect(await file.readAsBytes(), equals(apkBytes));
      } finally {
        if (path != null) {
          final file = File(path);
          if (await file.exists()) await file.delete();
        }
      }
    });

    test('下載位址為空時直接拋出例外', () async {
      final info = ReleaseInfo(
        tagName: 'v9.9.9',
        name: '',
        body: '',
        apkUrl: '',
        apkSize: 0,
        htmlUrl: '',
        hasUpdate: true,
      );

      await expectLater(
        UpdateService.downloadAndVerifyApk(
          info,
          targetDir: tempDir,
          onProgress: (_, __, ___, ____) {},
        ),
        throwsA(isA<Exception>()),
      );

      expect(await tempDir.list().toList(), isEmpty);
    });
  });
}
